import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const logic = require("../features/room/logic.js");

function close(actual, expected, epsilon = 1e-12) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} to be close to ${expected}`);
}

function miner(id, powerPh, bonusPercent, width, extra = {}) {
  return {
    itemId: id,
    name: `Miner ${id}`,
    power: powerPh * 1000000,
    powerPh,
    bonusPercent,
    width,
    level: 0,
    rarity: "Common",
    ...extra,
  };
}

test("module exports attach pure logic to CommonJS and globalThis", () => {
  assert.equal(typeof logic.addMiner, "function");
  assert.equal(typeof logic.computeRoomStats, "function");
  assert.equal(globalThis.RollertoolsFeatureLogic.room, logic);
});

test("default plan has one 12-cell rack and empty stats", () => {
  const plan = logic.defaultPlan();
  assert.equal(plan.version, 1);
  assert.equal(plan.racks.length, 1);
  assert.equal(plan.racks[0].capacity, 12);
  assert.equal(plan.budgetRlt, null);
  assert.equal(plan.baseline, null);

  const stats = logic.computeRoomStats(plan);
  assert.equal(stats.rackCount, 1);
  assert.equal(stats.minerCount, 0);
  assert.equal(stats.cellsUsed, 0);
  assert.equal(stats.capacity, 12);
  assert.equal(stats.rawPowerPh, 0);
  assert.equal(stats.effectivePowerPh, 0);
  assert.equal(stats.minerBonusSumPercent, 0);
  assert.equal(stats.rltPerPh, null);
});

test("computeRoomStats handles a completely empty racks array as zeros", () => {
  const stats = logic.computeRoomStats({ racks: [], budgetRlt: 50 });
  assert.equal(stats.rackCount, 0);
  assert.equal(stats.minerCount, 0);
  assert.equal(stats.cellsUsed, 0);
  assert.equal(stats.capacity, 0);
  assert.equal(stats.rawPowerPh, 0);
  assert.equal(stats.effectivePowerPh, 0);
  assert.equal(stats.rltPerPh, null);
  assert.equal(stats.racks.length, 0);
});

test("placement enforces 1-cell and 2-cell capacities", () => {
  let plan = logic.defaultPlan();
  // 12 one-cell miners fit exactly.
  for (let i = 0; i < 12; i += 1) {
    const res = logic.addMiner(plan, "rack1", miner(`m${i}`, 0.01, 0, 1));
    assert.equal(res.ok, true, res.error);
    plan = res.plan;
  }
  assert.equal(logic.computeRackStats(plan.racks[0]).cellsUsed, 12);
  const overflow = logic.addMiner(plan, "rack1", miner("extra", 0.01, 0, 1));
  assert.equal(overflow.ok, false);
  assert.match(overflow.error, /needs 1 cell/);
  assert.match(overflow.error, /0 free of 12/);

  // Custom 4-cell rack: two 2-cell miners fill it, third fails even with a 1-cell miner.
  let plan2 = logic.defaultPlan();
  const updated = logic.updateRack(plan2, "rack1", { capacity: 4 });
  assert.equal(updated.ok, true);
  plan2 = updated.plan;
  plan2 = logic.addMiner(plan2, "rack1", miner("wide-a", 0.02, 5, 2)).plan;
  plan2 = logic.addMiner(plan2, "rack1", miner("wide-b", 0.03, 5, 2)).plan;
  assert.equal(logic.computeRackStats(plan2.racks[0]).cellsUsed, 4);
  const wideOverflow = logic.addMiner(plan2, "rack1", miner("wide-c", 0.04, 5, 2));
  assert.equal(wideOverflow.ok, false);
  assert.match(wideOverflow.error, /needs 2 cell/);
  const smallOverflow = logic.addMiner(plan2, "rack1", miner("small", 0.01, 0, 1));
  assert.equal(smallOverflow.ok, false);
});

test("miner width defaults to 1 when missing or invalid and is capped at 2", () => {
  const missing = logic.normalizeMiner({ itemId: "a", name: "No width", power: 1000 });
  assert.equal(missing.width, 1);
  close(missing.powerPh, 0.001);
  assert.equal(logic.normalizeMiner({ itemId: "b", width: 5 }).width, 2);
  assert.equal(logic.normalizeMiner({ itemId: "c", width: 0 }).width, 1);
  assert.equal(logic.normalizeMiner({ name: "missing id" }), null);
  assert.equal(logic.normalizeMiner(null), null);

  // Two missing-width miners must consume one cell each.
  let plan = logic.updateRack(logic.defaultPlan(), "rack1", { capacity: 4 }).plan;
  plan = logic.addMiner(plan, "rack1", { itemId: "x1", power: 1000 }).plan;
  plan = logic.addMiner(plan, "rack1", { itemId: "x2", power: 1000 }).plan;
  assert.equal(logic.computeRackStats(plan.racks[0]).cellsUsed, 2);
});

test("addMiner reports invalid rack and invalid miner clearly", () => {
  const plan = logic.defaultPlan();
  const badRack = logic.addMiner(plan, "nope", miner("a", 0.01, 0, 1));
  assert.equal(badRack.ok, false);
  assert.match(badRack.error, /not found/i);

  const badMiner = logic.addMiner(plan, "rack1", { name: "no id" });
  assert.equal(badMiner.ok, false);
  assert.match(badMiner.error, /Invalid miner/i);

  // Original plan is not mutated by addMiner.
  assert.equal(plan.racks[0].miners.length, 0);
});

test("rack capacity updates validate 4..24 and cannot drop below used cells", () => {
  let plan = logic.defaultPlan();
  plan = logic.addMiner(plan, "rack1", miner("a", 0.01, 0, 2)).plan;
  plan = logic.addMiner(plan, "rack1", miner("b", 0.01, 0, 2)).plan;
  plan = logic.addMiner(plan, "rack1", miner("c", 0.01, 0, 1)).plan;
  assert.equal(logic.computeRackStats(plan.racks[0]).cellsUsed, 5);

  assert.equal(logic.updateRack(plan, "rack1", { capacity: 3 }).ok, false);
  assert.equal(logic.updateRack(plan, "rack1", { capacity: 25 }).ok, false);
  assert.equal(logic.updateRack(plan, "rack1", { capacity: 4.5 }).ok, false);
  assert.equal(logic.updateRack(plan, "rack1", { capacity: 4 }).ok, false); // below 5 used
  assert.equal(logic.updateRack(plan, "rack1", { capacity: 5 }).ok, true);

  // Normalization clamps out-of-range values from stored/imported data.
  assert.equal(logic.normalizeRack({ capacity: 2 }, 0).capacity, 4);
  assert.equal(logic.normalizeRack({ capacity: 100 }, 0).capacity, 24);
  assert.equal(logic.normalizeRack({}, 0).capacity, 12);
});

test("rename, preset, and bonus updates work and preserve editable bonus", () => {
  let plan = logic.defaultPlan();
  plan = logic.updateRack(plan, "rack1", { name: "Main Rack" }).plan;
  assert.equal(plan.racks[0].name, "Main Rack");
  assert.equal(logic.updateRack(plan, "rack1", { name: "   " }).ok, false);

  const preset = logic.updateRack(plan, "rack1", { presetId: "premium" });
  assert.equal(preset.ok, true);
  assert.equal(preset.plan.racks[0].bonusPercent, 10);
  assert.equal(preset.plan.racks[0].presetId, "premium");

  const custom = logic.updateRack(preset.plan, "rack1", { bonusPercent: 7.5 });
  assert.equal(custom.ok, true);
  assert.equal(custom.plan.racks[0].bonusPercent, 7.5);
  assert.equal(custom.plan.racks[0].presetId, "custom");
  assert.equal(logic.updateRack(custom.plan, "rack1", { bonusPercent: -1 }).ok, false);
  assert.equal(logic.updateRack(custom.plan, "rack1", { presetId: "unknown" }).ok, false);
});

test("remove and move between racks respects capacity", () => {
  let plan = logic.updateRack(logic.defaultPlan(), "rack1", { capacity: 4 }).plan;
  plan = logic.addRack(plan, { name: "Rack Two", capacity: 4 }).plan;
  const rack1 = plan.racks[0].id;
  const rack2 = plan.racks[1].id;
  assert.notEqual(rack1, rack2);

  let added = logic.addMiner(plan, rack1, miner("a", 0.01, 0, 2));
  assert.equal(added.ok, true);
  plan = added.plan;
  const uid = added.miner.uid;
  assert.ok(uid);

  // Fill rack2 with a 2-cell and a 1-cell miner, then moving a 2-cell miner from rack1 fails.
  plan = logic.addMiner(plan, rack2, miner("b", 0.02, 0, 2)).plan;
  plan = logic.addMiner(plan, rack2, miner("d", 0.02, 0, 1)).plan;
  const blocked = logic.moveMiner(plan, rack1, uid, rack2);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Cannot move/);
  assert.equal(logic.moveMiner(plan, rack1, uid, rack1).ok, false);
  assert.equal(logic.moveMiner(plan, rack1, "missing", rack2).ok, false);

  // Free up the 1-cell miner on rack2: 2 free cells, moving the 2-cell miner fits.
  const minerD = logic.findRack(plan, rack2).miners.find((m) => m.itemId === "d");
  plan = logic.removeMiner(plan, rack2, minerD.uid).plan;
  const moved = logic.moveMiner(plan, rack1, uid, rack2);
  assert.equal(moved.ok, true, moved.error);
  plan = moved.plan;
  assert.equal(logic.findRack(plan, rack1).miners.length, 0);
  assert.equal(logic.findRack(plan, rack2).miners.length, 2);
  assert.ok(logic.findRack(plan, rack2).miners.some((m) => m.itemId === "a"));

  // Remove both miners and clear.
  assert.equal(logic.removeMiner(plan, rack2, "nope").ok, false);
  const removed = logic.removeMiner(plan, rack2, moved.miner.uid);
  assert.equal(removed.ok, true);
  assert.equal(logic.computeRoomStats(removed.plan).minerCount, 1);
  const minerB = logic.findRack(removed.plan, rack2).miners[0];
  const empty = logic.removeMiner(removed.plan, rack2, minerB.uid);
  assert.equal(empty.ok, true);
  assert.equal(logic.computeRoomStats(empty.plan).minerCount, 0);

  let filled = logic.addMiner(empty.plan, rack2, miner("c", 0.01, 0, 1)).plan;
  const cleared = logic.clearRack(filled, rack2);
  assert.equal(cleared.ok, true);
  assert.equal(logic.findRack(cleared.plan, rack2).miners.length, 0);
  assert.equal(logic.clearRack(cleared.plan, "missing").ok, false);
});

test("add, duplicate, and remove racks with id/name uniqueness and invariants", () => {
  let plan = logic.defaultPlan();
  for (let i = 1; i < logic.MAX_RACKS; i += 1) {
    const res = logic.addRack(plan, {});
    assert.equal(res.ok, true, res.error);
    plan = res.plan;
  }
  assert.equal(plan.racks.length, logic.MAX_RACKS);
  assert.equal(logic.addRack(plan, {}).ok, false);

  let small = logic.updateRack(logic.defaultPlan(), "rack1", { capacity: 4 }).plan;
  small = logic.addRack(small, { name: "Alpha", capacity: 4, bonusPercent: 3 }).plan;
  small = logic.addMiner(small, small.racks[0].id, miner("a", 0.01, 5, 2)).plan;
  small = logic.addMiner(small, small.racks[0].id, miner("b", 0.01, 5, 1)).plan;
  const dup = logic.duplicateRack(small, small.racks[0].id);
  assert.equal(dup.ok, true, dup.error);
  const copy = dup.plan.racks[dup.plan.racks.length - 1];
  assert.equal(copy.capacity, 4);
  assert.equal(copy.miners.length, 2);
  assert.deepEqual(copy.miners.map((m) => m.itemId), ["a", "b"]);
  assert.notEqual(copy.id, small.racks[0].id);
  assert.equal(new Set(copy.miners.map((m) => m.uid)).size, 2);
  // Original plan untouched.
  assert.equal(small.racks.length, 2);

  let one = logic.removeRack(dup.plan, copy.id);
  assert.equal(one.ok, true);
  one = logic.removeRack(one.plan, one.plan.racks[0].id);
  assert.equal(one.ok, true);
  assert.equal(one.plan.racks.length, 1);
  const lastRack = logic.removeRack(one.plan, one.plan.racks[0].id);
  assert.equal(lastRack.ok, false);
  assert.match(lastRack.error, /at least one rack/i);
  assert.equal(logic.removeRack(one.plan, "missing").ok, false);
});

test("effective power math combines miner bonus sum and rack bonus per rack", () => {
  let plan = logic.defaultPlan();
  plan = logic.updateRack(plan, "rack1", { capacity: 12, bonusPercent: 10 }).plan;
  plan = logic.addRack(plan, { name: "Rack 2", capacity: 8, bonusPercent: 0 }).plan;
  const rack1 = plan.racks[0].id;
  const rack2 = plan.racks[1].id;

  plan = logic.addMiner(plan, rack1, miner("a", 0.01, 10, 1)).plan;
  plan = logic.addMiner(plan, rack1, miner("b", 0.02, 5, 2)).plan;
  plan = logic.addMiner(plan, rack2, miner("c", 0.04, 20, 1)).plan;

  const r1 = logic.computeRackStats(logic.findRack(plan, rack1));
  // 0.03 * (1 + 15/100) * (1 + 10/100) = 0.03 * 1.15 * 1.10
  close(r1.rawPowerPh, 0.03);
  close(r1.minerBonusSumPercent, 15);
  close(r1.rackBonusPercent, 10);
  close(r1.effectivePowerPh, 0.03 * 1.15 * 1.1);
  assert.equal(r1.cellsUsed, 3);
  assert.equal(r1.capacity, 12);
  assert.equal(r1.cellsFree, 9);
  close(r1.effectivePowerPerCell, r1.effectivePowerPh / 3);
  close(r1.rawPowerPerCell, 0.03 / 3);

  const r2 = logic.computeRackStats(logic.findRack(plan, rack2));
  close(r2.rawPowerPh, 0.04);
  close(r2.effectivePowerPh, 0.04 * 1.2 * 1.0);

  const room = logic.computeRoomStats(plan);
  assert.equal(room.rackCount, 2);
  assert.equal(room.minerCount, 3);
  assert.equal(room.cellsUsed, 4);
  assert.equal(room.capacity, 20);
  assert.equal(room.cellsFree, 16);
  close(room.rawPowerPh, 0.07);
  close(room.effectivePowerPh, r1.effectivePowerPh + r2.effectivePowerPh);
  close(room.effectivePowerPh, 0.03 * 1.15 * 1.1 + 0.04 * 1.2);
  close(room.minerBonusSumPercent, 35);
  close(room.rackBonusSumPercent, 10);
  close(room.averageRackBonusPercent, 5);
  close(room.effectivePowerPerCell, room.effectivePowerPh / 4);
  assert.equal(room.rltPerPh, null);

  const budgeted = logic.setBudget(plan, 100);
  assert.equal(budgeted.ok, true);
  const withBudget = logic.computeRoomStats(budgeted.plan);
  close(withBudget.rltPerPh, 100 / room.effectivePowerPh);
  assert.equal(withBudget.budgetRlt, 100);

  assert.equal(logic.setBudget(plan, -5).ok, false);
  assert.equal(logic.setBudget(plan, "abc").ok, false);
  const clearedBudget = logic.setBudget(budgeted.plan, "");
  assert.equal(clearedBudget.ok, true);
  assert.equal(logic.computeRoomStats(clearedBudget.plan).budgetRlt, null);
  assert.equal(logic.computeRoomStats(clearedBudget.plan).rltPerPh, null);
});

test("power falls back between raw power and PH fields", () => {
  const fromPower = logic.normalizeMiner({ itemId: "p1", power: 500000, bonusPercent: 0 });
  close(fromPower.powerPh, 0.5);
  const fromPh = logic.normalizeMiner({ itemId: "p2", powerPh: 0.25, bonusPercent: 0 });
  close(fromPh.power, 250000);
  const none = logic.normalizeMiner({ itemId: "p3" });
  assert.equal(none.powerPh, 0);
  assert.equal(none.power, 0);
  assert.equal(logic.computeRackStats({ id: "r", miners: [none] }).effectivePowerPh, 0);
});

test("serialization round-trips plans and rejects invalid input", () => {
  let plan = logic.defaultPlan();
  plan = logic.updateRack(plan, "rack1", { name: "Room A", capacity: 8, bonusPercent: 10 }).plan;
  plan = logic.addMiner(plan, "rack1", miner("a", 0.01, 5, 1)).plan;
  plan = logic.setBudget(plan, 42).plan;
  plan = logic.snapshotBaseline(plan, 1700000000000);

  const text = logic.serializePlan(plan);
  assert.equal(typeof text, "string");
  const parsed = JSON.parse(text);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.racks[0].name, "Room A");
  assert.equal(parsed.baseline.savedAt, 1700000000000);

  const restored = logic.deserializePlan(text);
  assert.equal(restored.ok, true, restored.error);
  assert.deepEqual(restored.plan, logic.normalizePlan(plan));
  assert.equal(restored.plan.racks[0].miners[0].uid, "m1");
  assert.equal(restored.plan.budgetRlt, 42);

  const badCases = [
    ["", /Paste plan JSON/i],
    ["not json", /Invalid JSON/i],
    ["[]", /must be an object/i],
    ["null", /must be an object/i],
    [JSON.stringify({}), /racks array/i],
    [JSON.stringify({ racks: [] }), /at least one rack/i],
    [JSON.stringify({ version: 99, racks: [{ name: "A" }] }), /Unsupported plan version/i],
    [JSON.stringify({ racks: [{ name: "A", capacity: 2 }] }), /capacity must be an integer between 4 and 24/i],
    [JSON.stringify({ racks: [{ name: "A", capacity: 4, miners: [{ itemId: "x", width: 3 }] }] }), /width must be 1 or 2/i],
    [JSON.stringify({ racks: [{ name: "A", capacity: 4, miners: [{ name: "no id" }] }] }), /missing itemId/i],
    [
      JSON.stringify({
        racks: [{ name: "A", capacity: 4, miners: [{ itemId: "a", width: 2 }, { itemId: "b", width: 2 }, { itemId: "c", width: 1 }] }],
      }),
      /uses 5 cells but capacity is 4/i,
    ],
    [JSON.stringify({ racks: [{ name: "A" }], budgetRlt: -1 }), /Budget must be a non-negative/i],
  ];
  for (const [input, pattern] of badCases) {
    const result = logic.deserializePlan(input);
    assert.equal(result.ok, false, `expected rejection for ${input}`);
    assert.match(result.error, pattern);
  }

  assert.equal(logic.deserializePlan(null).ok, false);
  assert.equal(logic.deserializePlan(123).ok, false);
});

test("normalizePlan sanitizes garbled data and guarantees valid invariants", () => {
  const fromGarbage = logic.normalizePlan("garbage");
  assert.equal(fromGarbage.racks.length, 1);
  assert.equal(fromGarbage.racks[0].capacity, 12);

  const normalized = logic.normalizePlan({
    racks: [
      {
        name: "  Bad rack  ",
        capacity: 999,
        bonusPercent: -4,
        presetId: "nope",
        miners: [
          { itemId: "a", name: "A", width: 9, powerPh: 0.01 },
          { itemId: "b", name: "B", width: 2, powerPh: 0.02, uid: "m1" },
          { itemId: "c", name: "C", width: 1, powerPh: 0.03, uid: "m1" },
          { name: "invalid" },
        ],
      },
      { id: "dup", name: "One" },
      { id: "dup", name: "Two" },
    ],
    selectedRackId: "missing",
    budgetRlt: -10,
    baseline: { savedAt: 123, racks: [{ name: "Base", capacity: 4, miners: [] }] },
  });
  assert.equal(normalized.racks.length, 3);
  assert.equal(normalized.racks[0].name, "Bad rack");
  assert.equal(normalized.racks[0].capacity, 24);
  assert.equal(normalized.racks[0].bonusPercent, 0);
  assert.equal(normalized.racks[0].presetId, "custom");
  assert.equal(normalized.racks[0].miners.length, 3);
  assert.equal(normalized.racks[0].miners[0].width, 2);
  const uids = normalized.racks[0].miners.map((m) => m.uid);
  assert.equal(new Set(uids).size, 3);
  assert.notEqual(normalized.racks[1].id, normalized.racks[2].id);
  assert.equal(normalized.selectedRackId, normalized.racks[0].id);
  assert.equal(normalized.budgetRlt, null);
  assert.equal(normalized.baseline.savedAt, 123);
  assert.equal(normalized.baseline.racks.length, 1);
});

test("baseline snapshot comparison reports deltas and clears cleanly", () => {
  let plan = logic.defaultPlan();
  plan = logic.updateRack(plan, "rack1", { capacity: 12 }).plan;
  plan = logic.addMiner(plan, "rack1", miner("a", 0.01, 10, 1)).plan;
  assert.equal(logic.compareToBaseline(plan), null);
  plan = logic.snapshotBaseline(plan, 1000);
  assert.ok(plan.baseline);
  const same = logic.compareToBaseline(plan);
  assert.equal(same.delta.effectivePowerPh, 0);
  assert.equal(same.delta.cellsUsed, 0);
  assert.equal(same.savedAt, 1000);

  plan = logic.updateRack(plan, "rack1", { bonusPercent: 100 }).plan;
  plan = logic.addMiner(plan, "rack1", miner("b", 0.02, 0, 2)).plan;
  const diff = logic.compareToBaseline(plan);
  close(diff.baseline.effectivePowerPh, 0.01 * 1.1);
  close(diff.current.effectivePowerPh, 0.03 * 1.1 * 2);
  close(diff.delta.effectivePowerPh, diff.current.effectivePowerPh - diff.baseline.effectivePowerPh);
  assert.equal(diff.delta.cellsUsed, 2);
  assert.equal(diff.delta.minerCount, 1);
  assert.equal(diff.delta.capacity, 0);

  const cleared = logic.clearBaseline(plan);
  assert.equal(cleared.baseline, null);
  assert.equal(logic.compareToBaseline(cleared), null);
});

test("catalog miner filtering searches by name, rarity and level with a default-width fallback", () => {
  const items = [
    { itemType: "miner", itemId: "1", name: "Scarabey", rarity: "Common", level: 0, powerPh: 0.008, bonusPercent: 1 },
    { itemType: "miner", itemId: "2", name: "Scarabey", rarity: "Common", level: 2, powerPh: 0.02, bonusPercent: 3, width: 2 },
    { itemType: "miner", itemId: "3", name: "Rack", rarity: "Rare", level: 0 },
    { itemType: "rack", itemId: "4", name: "Scarabey Rack", rarity: "Epic", level: 1 },
    null,
  ];
  assert.equal(logic.catalogMinerItems(items).length, 3);
  assert.deepEqual(
    logic.filterMiners(items, "scarabey").map((item) => item.itemId),
    ["1", "2"]
  );
  assert.deepEqual(
    logic.filterMiners(items, "scarabey level 2").map((item) => item.itemId),
    ["2"]
  );
  assert.deepEqual(
    logic.filterMiners(items, "rare").map((item) => item.itemId),
    ["3"]
  );
  assert.equal(logic.filterMiners(items, "nomatch").length, 0);
  assert.equal(logic.filterMiners(items, "", 1).length, 1);
  assert.equal(logic.filterMiners("bad", "x").length, 0);
  const converted = logic.itemToMiner(items[0]);
  assert.equal(converted.width, 1);
  assert.equal(converted.powerPh, 0.008);
  assert.equal(logic.itemToMiner(items[1]).width, 2);
});
