import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const inv = require("../features/inventory/logic.js");

const ITEMS = [
  {
    itemType: "miner",
    itemId: "a",
    name: "Scarabey",
    level: 0,
    rarity: "Common",
    powerPh: 0.008,
    bonusPercent: 1,
    quantity: 2,
  },
  {
    itemType: "miner",
    itemId: "b",
    name: "Scarabey",
    level: 0,
    rarity: "Common",
    powerPh: 0.008,
    bonusPercent: 1,
    quantity: 1,
  },
  {
    itemType: "miner",
    itemId: "c",
    name: "Crystal",
    level: 1,
    rarity: "Rare",
    powerPh: 0.02,
    bonusPercent: 5,
    quantity: 1,
  },
];

test("computeInventorySummary totals, average bonus, power and rarity distribution", () => {
  const summary = inv.computeInventorySummary(ITEMS);
  assert.equal(summary.totalCount, 4);
  assert.equal(summary.uniqueMiners, 3);
  assert.equal(summary.totalPowerPh, 0.044);
  assert.equal(summary.totalBonusPercent, 8);
  assert.equal(summary.averageBonusPercent, 2);
  assert.equal(summary.duplicateGroupCount, 1);
  assert.equal(summary.duplicateGroups[0].name, "Scarabey");
  assert.equal(summary.duplicateGroups[0].level, 0);
  assert.equal(summary.duplicateGroups[0].quantity, 3);
  assert.equal(summary.mergeableItemCount, 3);
  assert.deepEqual(summary.duplicateGroups[0].itemKeys, ["miner:a", "miner:b"]);
  assert.equal(summary.rows[0].isDuplicate, true);
  assert.equal(summary.rows[0].duplicateCount, 3);
  assert.equal(summary.rows[2].isDuplicate, false);
  assert.equal(summary.rows[0].totalPowerPh, 0.016);
  assert.equal(summary.rarityDistribution.Common.count, 2);
  assert.equal(summary.rarityDistribution.Common.quantity, 3);
  assert.equal(summary.rarityDistribution.Common.powerPh, 0.024);
  assert.equal(summary.rarityDistribution.Rare.powerPh, 0.02);
  assert.ok(Math.abs(summary.rarityDistribution.Rare.powerShare - 0.02 / 0.044) < 1e-12);
});

test("computeInventorySummary valuation uses live asks only and reports partial coverage", () => {
  const asks = new Map([
    ["miner:a", { priceRlt: 1.5 }],
    ["miner:b", 2],
  ]);
  const summary = inv.computeInventorySummary(ITEMS, { askByKey: asks });
  assert.equal(summary.pricedItems, 2);
  assert.equal(summary.unpricedItems, 1);
  assert.equal(summary.pricedQuantity, 3);
  assert.equal(summary.unpricedQuantity, 1);
  assert.equal(summary.estimatedValueRlt, 5);
  assert.equal(summary.pricing.complete, false);
  assert.equal(summary.rows[0].priced, true);
  assert.equal(summary.rows[2].priced, false);
  assert.equal(summary.rows[2].priceRlt, null);
  assert.equal(summary.rows[0].rltPerPh, 1.5 / 0.008);

  const withFn = inv.computeInventorySummary(ITEMS, {
    getAsk(itemType, itemId) {
      return itemId === "c" ? { priceRlt: 3 } : null;
    },
  });
  assert.equal(withFn.pricedItems, 1);
  assert.equal(withFn.unpricedItems, 2);
  assert.equal(withFn.estimatedValueRlt, 3);

  const none = inv.computeInventorySummary(ITEMS, { getAsk: () => null });
  assert.equal(none.pricedItems, 0);
  assert.equal(none.unpricedItems, 3);
  assert.equal(none.estimatedValueRlt, null);
  assert.equal(none.pricing.complete, false);

  const empty = inv.computeInventorySummary([]);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.estimatedValueRlt, null);
  assert.equal(empty.averageBonusPercent, 0);
});

test("findDuplicates groups same name+level only and skips single copies", () => {
  const groups = inv.findDuplicates([
    { itemType: "miner", itemId: "a", name: "Scarabey", level: 0, quantity: 1 },
    { itemType: "miner", itemId: "b", name: "scarabey", level: 0, quantity: 2 },
    { itemType: "miner", itemId: "c", name: "Scarabey", level: 1, quantity: 3 },
    { itemType: "miner", itemId: "d", name: "Solo", level: 0, quantity: 1 },
  ]);
  assert.equal(groups.length, 2);
  const levelOne = groups.find((g) => g.level === 1);
  const levelZero = groups.find((g) => g.level === 0);
  assert.equal(levelOne.name.toLowerCase(), "scarabey");
  assert.equal(levelOne.name, "Scarabey");
  assert.equal(levelOne.quantity, 3);
  assert.equal(levelZero.name.toLowerCase(), "scarabey");
  assert.equal(levelZero.quantity, 3);
});

test("normalization merges manual items and scanned cards", () => {
  const manual = inv.normalizeManualItems([
    { itemType: "Miner", itemId: "x", quantity: 2 },
    { item_type: "miner", item_id: "x", qty: 3 },
    { itemType: "miner", itemId: "y", quantity: 0 },
    { itemType: "", itemId: "bad", quantity: 4 },
    null,
  ]);
  assert.deepEqual(manual, [
    { itemType: "miner", itemId: "x", quantity: 5 },
    { itemType: "miner", itemId: "y", quantity: 1 },
  ]);

  const added = inv.upsertManualItem(manual, { itemType: "miner", itemId: "x", quantity: 1 });
  assert.equal(added[0].quantity, 6);
  const replaced = inv.upsertManualItem(manual, { itemType: "miner", itemId: "x", quantity: 4 }, { replace: true });
  assert.equal(replaced[0].quantity, 4);
  const removed = inv.removeManualItem(manual, "miner", "x");
  assert.deepEqual(removed, [{ itemType: "miner", itemId: "y", quantity: 1 }]);

  const merged = inv.mergeInventoryEntries(
    [
      { itemType: "miner", itemId: "x" },
      { itemType: "miner", itemId: "y" },
      { itemType: "miner", itemId: "x" },
      { itemType: "", itemId: "" },
    ],
    [
      { itemType: "miner", itemId: "x", quantity: 2 },
      { itemType: "miner", itemId: "z", quantity: 1 },
    ]
  );
  assert.deepEqual(merged, [
    { itemType: "miner", itemId: "x", quantity: 4, scannedQuantity: 2, manualQuantity: 2 },
    { itemType: "miner", itemId: "y", quantity: 1, scannedQuantity: 1, manualQuantity: 0 },
    { itemType: "miner", itemId: "z", quantity: 1, scannedQuantity: 0, manualQuantity: 1 },
  ]);

  assert.deepEqual(inv.parseItemKey("miner:abc"), { itemType: "miner", itemId: "abc" });
  assert.equal(inv.parseItemKey("miner"), null);
  assert.equal(inv.normalizeTimestamp("2026-12-19T12:00:00Z"), Date.parse("2026-12-19T12:00:00Z"));
  assert.equal(inv.normalizeTimestamp("not a date"), null);
});

test("price alert triggers once, then stays triggered without spamming", () => {
  const watch = { id: "w1", itemType: "miner", itemId: "a", targetRlt: 2, triggeredAt: null };

  const above = inv.evaluatePriceAlert(watch, 2.5, 1000);
  assert.equal(above.status, "watching");
  assert.equal(above.newlyTriggered, false);
  assert.equal(above.triggered, false);

  const hit = inv.evaluatePriceAlert(watch, 2, 1000);
  assert.equal(hit.status, "triggered");
  assert.equal(hit.triggered, true);
  assert.equal(hit.newlyTriggered, true);
  assert.equal(hit.triggeredAt, 1000);

  const missing = inv.evaluatePriceAlert(watch, null, 1000);
  assert.equal(missing.status, "no-price");
  assert.equal(missing.newlyTriggered, false);

  const triggered = { ...watch, triggeredAt: 1000, triggeredPrice: 1.5 };
  const again = inv.evaluatePriceAlert(triggered, 1.0, 5000);
  assert.equal(again.status, "triggered");
  assert.equal(again.triggered, true);
  assert.equal(again.newlyTriggered, false);
  assert.equal(again.triggeredAt, 1000);
});

test("evaluatePriceAlerts persists trigger state and does not re-fire", () => {
  const list = [
    { id: "w1", itemType: "miner", itemId: "a", targetRlt: 2 },
    { id: "w2", itemType: "miner", itemId: "b", targetRlt: 3 },
  ];
  const prices = { "miner:a": { priceRlt: 1.5 }, "miner:b": 4 };
  const first = inv.evaluatePriceAlerts(list, (type, id) => prices[`${type}:${id}`], 12345);
  assert.equal(first.triggered.length, 1);
  assert.equal(first.triggered[0].watch.itemId, "a");
  assert.equal(first.watchlist[0].triggeredAt, 12345);
  assert.equal(first.watchlist[0].triggeredPrice, 1.5);
  assert.equal(first.watchlist[1].triggeredAt, null);

  const second = inv.evaluatePriceAlerts(first.watchlist, (type, id) => prices[`${type}:${id}`], 99999);
  assert.equal(second.triggered.length, 0);
  assert.equal(second.watchlist[0].triggeredAt, 12345);
});

test("evaluateReminders reports upcoming, due, overdue and notification state", () => {
  const now = 1_700_000_000_000;
  const reminders = [
    { id: "up", label: "Progression event claim", dueAt: now + 60_000 },
    { id: "exact", label: "Booster expires", dueAt: now },
    { id: "late", label: "Daily reward", dueAt: now - 5_000 },
    { id: "done", label: "Already told", dueAt: now - 10_000, notifiedAt: now - 9_000 },
    { id: "bad", label: "", dueAt: now },
  ];
  const evaluated = inv.evaluateReminders(reminders, now);
  assert.equal(evaluated.length, 4);
  const byId = Object.fromEntries(evaluated.map((r) => [r.id, r]));

  assert.equal(byId.up.status, "upcoming");
  assert.equal(byId.up.isDue, false);
  assert.equal(byId.up.isOverdue, false);
  assert.equal(byId.up.shouldNotify, false);
  assert.equal(byId.up.remainingMs, 60_000);

  assert.equal(byId.exact.status, "due");
  assert.equal(byId.exact.isDue, true);
  assert.equal(byId.exact.isOverdue, false);
  assert.equal(byId.exact.shouldNotify, true);

  assert.equal(byId.late.status, "overdue");
  assert.equal(byId.late.isDue, true);
  assert.equal(byId.late.isOverdue, true);
  assert.equal(byId.late.remainingMs, -5_000);
  assert.equal(byId.late.shouldNotify, true);

  assert.equal(byId.done.notified, true);
  assert.equal(byId.done.shouldNotify, false);

  const afterNotify = inv.evaluateReminders(
    [{ id: "late", label: "Daily reward", dueAt: now - 5_000, notifiedAt: now }],
    now + 1000
  );
  assert.equal(afterNotify[0].shouldNotify, false);
  assert.equal(afterNotify[0].status, "overdue");
});

test("normalizeAlertsState restores and sanitizes persisted watchlist/reminders", () => {
  const state = inv.normalizeAlertsState({
    notificationsEnabled: true,
    watchlist: [
      { itemType: "miner", itemId: "a", targetRlt: "1.25", triggeredAt: 5000, triggeredPrice: "1.1" },
      { itemType: "miner", itemId: "a", targetRlt: 9 },
      { itemType: "miner", itemId: "b", targetRlt: -1 },
      { itemType: "miner", itemId: "c", targetRlt: 2 },
    ],
    reminders: [
      { id: "r1", label: " Claim ", dueAt: 100000, notifiedAt: 99000 },
      { id: "r1", label: "Duplicate id", dueAt: 200000 },
      { label: "Missing due" },
    ],
  });
  assert.equal(state.notificationsEnabled, true);
  assert.equal(state.watchlist.length, 2);
  assert.deepEqual(state.watchlist[0], {
    id: "watch-miner-a",
    itemType: "miner",
    itemId: "a",
    targetRlt: 1.25,
    triggeredAt: 5000,
    triggeredPrice: 1.1,
  });
  assert.equal(state.watchlist[1].itemId, "c");
  assert.equal(state.watchlist[1].targetRlt, 2);
  assert.equal(state.reminders.length, 1);
  assert.deepEqual(state.reminders[0], {
    id: "r1",
    label: "Claim",
    dueAt: 100000,
    notifiedAt: 99000,
  });

  const empty = inv.normalizeAlertsState(null);
  assert.deepEqual(empty, { notificationsEnabled: false, watchlist: [], reminders: [] });
  assert.equal(inv.formatDuration(0), "0s");
  assert.equal(inv.formatDuration(65_000), "1m 5s");
  assert.equal(inv.formatDuration(3 * 3600_000 + 25 * 60_000), "3h 25m");
  assert.equal(inv.formatDuration(2 * 86400_000 + 4 * 3600_000), "2d 4h");
});
