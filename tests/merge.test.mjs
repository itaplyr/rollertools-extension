import test from "node:test";
import assert from "node:assert/strict";
import merge from "../features/merge/logic.js";

const close = (actual, expected, eps = 1e-9) => {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected}`);
};

const SAMPLE_CATALOG = [
  { itemType: "miner", itemId: "s0", name: "Scarabey", level: 0, rarity: "Common", power: 8000, bonusPercent: 1, width: 1 },
  { itemType: "miner", itemId: "s2", name: "Scarabey", level: 2, rarity: "Rare", power: 40000, powerPh: 0.04, bonusPercent: 4, width: 1 },
  { itemType: "miner", itemId: "s1", name: "Scarabey", level: 1, rarity: "Uncommon", power: 16000, bonusPercent: 2, width: 1 },
  { itemType: "miner", itemId: "b0", name: "Beetle", level: 0, power: null, bonusPercent: null, width: null },
  { itemType: "rack", itemId: "r0", name: "Rack", level: 0, rarity: "Common", power: 1 },
  { itemType: "mutation_component", itemId: "mc-common", name: "Common Mutation", rarity: "Common" },
  { itemType: "mutation_component", itemId: "mc-uncommon", name: "Uncommon Mutation", rarity: "Uncommon" },
  { itemType: "mutation_component", itemId: "mc-rare", name: "Rare Mutation", rarity: "Rare" },
];

test("groupMiners groups miner variants by name and sorts levels", () => {
  const groups = merge.groupMiners(SAMPLE_CATALOG);
  assert.deepEqual(
    groups.map((g) => g.name),
    ["Beetle", "Scarabey"]
  );
  const scarabey = groups.find((g) => g.name === "Scarabey");
  assert.deepEqual(
    scarabey.levels.map((v) => v.level),
    [0, 1, 2]
  );
  assert.deepEqual(
    scarabey.levels.map((v) => v.rarity),
    ["Common", "Uncommon", "Rare"]
  );
  close(scarabey.levels[0].powerPh, 0.008);
  close(scarabey.levels[1].powerPh, 0.016);
  assert.equal(scarabey.levels[0].cells, 1);
  assert.equal(scarabey.minLevel, 0);
  assert.equal(scarabey.maxLevel, 2);
});

test("groupMiners tolerates empty/invalid catalogs and missing stats", () => {
  assert.deepEqual(merge.groupMiners([]), []);
  assert.deepEqual(merge.groupMiners(null), []);
  assert.deepEqual(merge.groupMiners([null, "x", { itemType: "miner" }, { itemType: "miner", name: "  " }]), []);
  const beetle = merge.groupMiners(SAMPLE_CATALOG).find((g) => g.name === "Beetle");
  assert.equal(beetle.levels.length, 1);
  assert.equal(beetle.levels[0].power, null);
  assert.equal(beetle.levels[0].powerPh, null);
  assert.equal(beetle.levels[0].bonusPercent, null);
  assert.equal(beetle.levels[0].cells, null);
  assert.equal(beetle.levels[0].rarity, "Common");
});

test("default recipe matrix is a fresh editable copy keyed by merge rarity", () => {
  const recipe = merge.defaultRecipeMatrix();
  assert.deepEqual(Object.keys(recipe), ["Uncommon", "Rare", "Epic", "Legendary", "Unreal"]);
  assert.equal(recipe.Uncommon.partRarity, "Common");
  assert.ok(recipe.Uncommon.parts > 0);
  recipe.Uncommon.parts = 99;
  assert.equal(merge.defaultRecipeMatrix().Uncommon.parts, 2);
});

test("normalizeRecipe fills defaults, accepts partial/case-insensitive keys and clamps negatives", () => {
  const recipe = merge.normalizeRecipe({
    rare: { parts: 7, partPriceRlt: -3, mergeFeeRlt: "oops" },
    Uncommon: { partRarity: "nonsense", parts: "4", partPriceRlt: "0.5", mergeFeeRlt: "0.2" },
  });
  assert.equal(recipe.Rare.parts, 7);
  assert.equal(recipe.Rare.partPriceRlt, 0);
  assert.equal(recipe.Rare.mergeFeeRlt, merge.DEFAULT_RECIPE.Rare.mergeFeeRlt);
  assert.equal(recipe.Rare.partRarity, "Uncommon");
  assert.equal(recipe.Uncommon.parts, 4);
  assert.equal(recipe.Uncommon.partRarity, "Common");
  assert.equal(recipe.Uncommon.partPriceRlt, 0.5);
  assert.equal(recipe.Epic.parts, merge.DEFAULT_RECIPE.Epic.parts);
});

test("normalizeDiscount clamps to 0..100 and falls back to 0", () => {
  assert.equal(merge.normalizeDiscount(25), 25);
  assert.equal(merge.normalizeDiscount("50"), 50);
  assert.equal(merge.normalizeDiscount(-10), 0);
  assert.equal(merge.normalizeDiscount(150), 100);
  assert.equal(merge.normalizeDiscount("abc"), 0);
  assert.equal(merge.normalizeDiscount(null), 0);
});

test("normalizeState restores partial persisted state and ignores garbage", () => {
  const restored = merge.normalizeState({
    selectedMiner: " Scarabey ",
    discountPercent: "10",
    recipe: { Epic: { parts: 9 } },
  });
  assert.equal(restored.selectedMiner, "Scarabey");
  assert.equal(restored.discountPercent, 10);
  assert.equal(restored.recipe.Epic.parts, 9);
  assert.equal(restored.recipe.Epic.partPriceRlt, merge.DEFAULT_RECIPE.Epic.partPriceRlt);
  assert.equal(restored.recipe.Rare.parts, merge.DEFAULT_RECIPE.Rare.parts);

  const garbage = merge.normalizeState("nope");
  assert.equal(garbage.selectedMiner, "");
  assert.equal(garbage.discountPercent, 0);
  assert.deepEqual(garbage.recipe, merge.defaultRecipeMatrix());

  const defaults = merge.defaultState();
  defaults.recipe.Uncommon.parts = 123;
  assert.equal(merge.defaultState().recipe.Uncommon.parts, 2);
});

test("computeMergeLadder computes parts, discounted fee, totals, cumulative cost and ratios", () => {
  const scarabey = merge.groupMiners(SAMPLE_CATALOG).find((g) => g.name === "Scarabey");
  const recipe = merge.defaultRecipeMatrix();
  recipe.Uncommon = { partRarity: "Common", parts: 2, partPriceRlt: 0.1, mergeFeeRlt: 0.05 };
  recipe.Rare = { partRarity: "Uncommon", parts: 4, partPriceRlt: 0.25, mergeFeeRlt: 0.2 };
  const ladder = merge.computeMergeLadder(scarabey.levels, { recipe, discountPercent: 50 });

  assert.equal(ladder.rows.length, 3);
  assert.equal(ladder.discountPercent, 50);
  const [base, l1, l2] = ladder.rows;

  assert.equal(base.isBase, true);
  assert.equal(base.totalCost, 0);
  assert.equal(base.cumulativeCost, 0);
  assert.equal(base.costPerExtraPh, null);
  assert.equal(base.effectiveRltPerPh, null);
  assert.equal(base.rltPerPhAtLevel, 0);

  close(l1.partCost, 0.2);
  close(l1.mergeFeeGross, 0.05);
  close(l1.mergeFee, 0.025);
  close(l1.totalCost, 0.225);
  close(l1.cumulativeCost, 0.225);
  close(l1.powerGain, 8000);
  close(l1.powerGainPh, 0.008);
  close(l1.costPerExtraPh, 28.125);
  close(l1.effectiveRltPerPh, 28.125);
  close(l1.rltPerPhAtLevel, 0.225 / 0.016);

  close(l2.partCost, 1);
  close(l2.mergeFee, 0.1);
  close(l2.totalCost, 1.1);
  close(l2.cumulativeCost, 1.325);
  close(l2.powerGain, 24000);
  close(l2.powerGainPh, 0.024);
  close(l2.costPerExtraPh, 1.1 / 0.024);
  close(l2.effectiveRltPerPh, 1.325 / 0.032);
  close(l2.rltPerPhAtLevel, 1.325 / 0.04);

  assert.equal(ladder.recommendedLevel, 1);
  assert.equal(ladder.recommendedRarity, "Uncommon");
  assert.equal(l1.recommended, true);
  assert.equal(l2.recommended, false);
});

test("forge discount applies to merge fee only and is clamped", () => {
  const variants = [
    { level: 0, power: 1e6, powerPh: 1, bonusPercent: 1, width: 1, rarity: "Common" },
    { level: 1, power: 2e6, powerPh: 2, bonusPercent: 2, width: 1, rarity: "Uncommon" },
  ];
  const recipe = {
    Uncommon: { partRarity: "Common", parts: 10, partPriceRlt: 2, mergeFeeRlt: 4 },
  };
  const full = merge.computeMergeLadder(variants, { recipe, discountPercent: 0 });
  close(full.rows[1].partCost, 20);
  close(full.rows[1].mergeFee, 4);
  close(full.rows[1].totalCost, 24);

  const free = merge.computeMergeLadder(variants, { recipe, discountPercent: 250 });
  assert.equal(free.discountPercent, 100);
  close(free.rows[1].partCost, 20);
  close(free.rows[1].mergeFee, 0);
  close(free.rows[1].totalCost, 20);

  const negative = merge.computeMergeLadder(variants, { recipe, discountPercent: -50 });
  assert.equal(negative.discountPercent, 0);
  close(negative.rows[1].mergeFee, 4);
});

test("ladder edge cases: empty variants, missing power/bonus, non-zero starting level", () => {
  const empty = merge.computeMergeLadder([], {});
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.recommendedLevel, null);
  assert.equal(empty.recommendedRow, null);

  const missingStats = merge.computeMergeLadder(
    [
      { level: 0, power: null, powerPh: null, bonusPercent: null, width: null, rarity: "Common" },
      { level: 1, power: null, powerPh: null, bonusPercent: null, width: null, rarity: "Uncommon" },
    ],
    { recipe: { Uncommon: { parts: 2, partPriceRlt: 1, mergeFeeRlt: 0.5 } } }
  );
  assert.equal(missingStats.rows.length, 2);
  close(missingStats.rows[1].totalCost, 2.5);
  close(missingStats.rows[1].cumulativeCost, 2.5);
  assert.equal(missingStats.rows[1].powerGain, null);
  assert.equal(missingStats.rows[1].costPerExtraPh, null);
  assert.equal(missingStats.rows[1].effectiveRltPerPh, null);
  assert.equal(missingStats.rows[1].rltPerPhAtLevel, null);
  assert.equal(missingStats.recommendedLevel, null);

  // A catalog that only has level 2+ starts at the lowest present level as base.
  const fromRare = merge.computeMergeLadder(
    [
      { level: 3, power: 4e6, powerPh: 4, bonusPercent: 4, rarity: "Epic" },
      { level: 2, power: 2e6, powerPh: 2, bonusPercent: 3, rarity: "Rare" },
    ],
    { recipe: { Epic: { parts: 1, partPriceRlt: 10, mergeFeeRlt: 0 } } }
  );
  assert.equal(fromRare.rows[0].level, 2);
  assert.equal(fromRare.rows[0].isBase, true);
  assert.equal(fromRare.rows[1].level, 3);
  close(fromRare.rows[1].powerGainPh, 2);
  close(fromRare.rows[1].totalCost, 10);
  close(fromRare.rows[1].costPerExtraPh, 5);
  close(fromRare.rows[1].effectiveRltPerPh, 5);
  assert.equal(fromRare.recommendedLevel, 3);
});

test("first variant is base even when it is level 0 with zero power", () => {
  const ladder = merge.computeMergeLadder(
    [
      { level: 0, power: 0, powerPh: 0, rarity: "Common" },
      { level: 1, power: 1e6, powerPh: 1, rarity: "Uncommon" },
    ],
    { recipe: { Uncommon: { parts: 1, partPriceRlt: 3, mergeFeeRlt: 1 } } }
  );
  assert.equal(ladder.rows[0].rltPerPhAtLevel, null);
  close(ladder.rows[1].costPerExtraPh, 4);
  close(ladder.rows[1].effectiveRltPerPh, 4);
  assert.equal(ladder.recommendedLevel, 1);
});

test("findPartComponent matches mutation components by rarity, ignoring other item types", () => {
  const common = merge.findPartComponent(SAMPLE_CATALOG, "common");
  assert.equal(common.itemId, "mc-common");
  assert.equal(common.name, "Common Mutation");
  assert.equal(merge.findPartComponent(SAMPLE_CATALOG, "Epic"), null);
  assert.equal(merge.findPartComponent([], "Common"), null);
  assert.equal(merge.findPartComponents(SAMPLE_CATALOG).length, 3);
});

test("formatting helpers handle nulls and values", () => {
  assert.equal(merge.formatRlt(null), "—");
  assert.equal(merge.formatRlt(1.23456), "1.2346 RLT");
  assert.equal(merge.formatRltPerPh(null), "—");
  assert.equal(merge.formatRltPerPh(28.125), "28.125 RLT/PH");
  assert.equal(merge.formatPowerPh(0.008), "0.008 PH");
  assert.equal(merge.formatPowerPh(150), "150.0 PH");
  assert.equal(merge.formatPercent(4.5), "4.5%");
  assert.equal(merge.formatPercent(null), "—");
});

test('cheapestPartsCost sums the cheapest listing quantities across levels', () => {
  const logic = merge;
  const levels = [
    { price: 3_000_000, qty: 5 },
    { price: 1_000_000, qty: 2 },
    { price: 2_000_000, qty: 10 },
    { price: 500_000, qty: 0 },
  ];
  const cost = logic.cheapestPartsCost(levels, 4);
  assert.equal(cost.complete, true);
  assert.equal(cost.need, 4);
  assert.equal(cost.filled, 4);
  assert.equal(cost.missing, 0);
  assert.equal(cost.costRlt, 2 * 1 + 2 * 2); // 2 @ 1 RLT + 2 @ 2 RLT = 6 RLT
  assert.equal(cost.usedLevels, 2);
  const partial = logic.cheapestPartsCost(levels, 18);
  assert.equal(partial.complete, false);
  assert.equal(partial.filled, 17);
  assert.equal(partial.missing, 1);
  assert.equal(partial.costRlt, 2 * 1 + 10 * 2 + 5 * 3);
  const short = logic.cheapestPartsCost([{ price: 1_000_000, qty: 3 }], 5);
  assert.equal(short.complete, false);
  assert.equal(short.filled, 3);
  assert.equal(short.missing, 2);
  assert.equal(short.costRlt, 3);
  assert.equal(logic.cheapestPartsCost([], 5).ok, false);
  assert.equal(logic.cheapestPartsCost(levels, 0).ok, false);
});
