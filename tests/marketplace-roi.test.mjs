import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const roi = require("../features/marketplace/ratio.js");

const closeTo = (actual, expected, eps = 1e-12) => {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected}`);
};

test("effectivePower applies bonus percent and handles missing/invalid inputs", () => {
  closeTo(roi.effectivePower(10, 25), 12.5);
  closeTo(roi.effectivePower(10, 0), 10);
  closeTo(roi.effectivePower(10, null), 10);
  closeTo(roi.effectivePower(10, undefined), 10);
  closeTo(roi.effectivePower(10, ""), 10);
  closeTo(roi.effectivePower("10", "5"), 10.5);
  assert.equal(roi.effectivePower(0, 10), 0);
  assert.equal(roi.effectivePower(null, 10), null);
  assert.equal(roi.effectivePower(undefined, 10), null);
  assert.equal(roi.effectivePower(-1, 10), null);
  assert.equal(roi.effectivePower("nope", 10), null);
});

test("computeRoiMetrics computes bonus-adjusted and slot-aware ratios", () => {
  const m = roi.computeRoiMetrics({
    priceRlt: 10,
    powerPh: 2,
    bonusPercent: 25,
    width: 2,
  });
  assert.equal(m.priceRlt, 10);
  assert.equal(m.powerPh, 2);
  assert.equal(m.bonusPercent, 25);
  assert.equal(m.cells, 2);
  closeTo(m.effectivePowerPh, 2.5);
  closeTo(m.rltPerPh, 5);
  closeTo(m.rltPerEffectivePh, 4);
  closeTo(m.rltPerPhPerCell, 10); // 10 / (2 / 2)
});

test("computeRoiMetrics handles missing bonus, cells, power and price edge cases", () => {
  const noBonus = roi.computeRoiMetrics({ priceRlt: 6, powerPh: 3, width: 1 });
  assert.equal(noBonus.bonusPercent, null);
  closeTo(noBonus.effectivePowerPh, 3);
  closeTo(noBonus.rltPerEffectivePh, 2);
  closeTo(noBonus.rltPerPhPerCell, 2);

  // Missing/invalid cells fall back to 1 cell; 2-cell math scales the ratio.
  for (const cells of [undefined, null, 0, -2, ""]) {
    const m = roi.computeRoiMetrics({ priceRlt: 6, powerPh: 3, bonusPercent: 0, cells });
    assert.equal(m.cells, 1);
    closeTo(m.rltPerPhPerCell, 2);
  }
  const twoCell = roi.computeRoiMetrics({ priceRlt: 6, powerPh: 3, cells: "2" });
  assert.equal(twoCell.cells, 2);
  closeTo(twoCell.rltPerPhPerCell, 4);
  // cells win over width when both provided, width works as fallback.
  assert.equal(roi.computeRoiMetrics({ powerPh: 1, width: 2, cells: 1 }).cells, 1);
  assert.equal(roi.computeRoiMetrics({ powerPh: 1, width: 2 }).cells, 2);

  // Raw power (H/s) fallback = power / 1e6; priceMicro fallback = micro / 1e6.
  const raw = roi.computeRoiMetrics({ priceMicro: 2_500_000, power: 5_000_000, bonusPercent: 10, width: 1 });
  assert.equal(raw.priceRlt, 2.5);
  assert.equal(raw.powerPh, 5);
  closeTo(raw.effectivePowerPh, 5.5);
  closeTo(raw.rltPerEffectivePh, 2.5 / 5.5);

  // Zero/missing power => no ratios, but effectivePowerPh reflects power if present.
  const zeroPower = roi.computeRoiMetrics({ priceRlt: 5, powerPh: 0, bonusPercent: 50, width: 2 });
  assert.equal(zeroPower.effectivePowerPh, 0);
  assert.equal(zeroPower.rltPerPh, null);
  assert.equal(zeroPower.rltPerEffectivePh, null);
  assert.equal(zeroPower.rltPerPhPerCell, null);

  const missingPower = roi.computeRoiMetrics({ priceRlt: 5, bonusPercent: 10 });
  assert.equal(missingPower.powerPh, null);
  assert.equal(missingPower.effectivePowerPh, null);
  assert.equal(missingPower.rltPerEffectivePh, null);
  assert.equal(missingPower.rltPerPhPerCell, null);
  assert.equal(missingPower.cells, 1);

  // Missing/negative price => no ratios.
  for (const priceRlt of [null, undefined, "", -1, "abc"]) {
    const m = roi.computeRoiMetrics({ priceRlt, powerPh: 2, bonusPercent: 5 });
    assert.equal(m.rltPerEffectivePh, null);
    assert.equal(m.rltPerPhPerCell, null);
  }
  // Zero price is valid and yields 0 ratios.
  const free = roi.computeRoiMetrics({ priceRlt: 0, powerPh: 2, bonusPercent: 5, cells: 2 });
  assert.equal(free.rltPerEffectivePh, 0);
  assert.equal(free.rltPerPhPerCell, 0);
});

test("formatMetric renders compact values and placeholders", () => {
  assert.equal(roi.formatMetric(null), "—");
  assert.equal(roi.formatMetric(undefined), "—");
  assert.equal(roi.formatMetric(-1), "—");
  assert.equal(roi.formatMetric(0), "0");
  assert.equal(roi.formatMetric(0.021328125), "0.021328");
  assert.equal(roi.formatMetric(1234.5), "1235");
  assert.equal(roi.formatMetric(250.25), "250.3");
});

test("normalizeFilters canonicalizes rarities and cell selection", () => {
  assert.deepEqual(roi.normalizeFilters(null), { rarities: [], cells: null });
  assert.deepEqual(roi.normalizeFilters(undefined), { rarities: [], cells: null });
  assert.deepEqual(roi.normalizeFilters("bad"), { rarities: [], cells: null });
  assert.deepEqual(roi.normalizeFilters({ rarities: ["rare", "COMMON", "Rare", "mythic"] }), {
    rarities: ["Common", "Rare"],
    cells: null,
  });
  assert.deepEqual(roi.normalizeFilters({ rarities: "epic, legendary" }), {
    rarities: ["Epic", "Legendary"],
    cells: null,
  });
  assert.deepEqual(roi.normalizeFilters({ rarity: "Unreal" }), { rarities: ["Unreal"], cells: null });
  assert.equal(roi.normalizeFilters({ cells: 1 }).cells, 1);
  assert.equal(roi.normalizeFilters({ cells: "2" }).cells, 2);
  assert.equal(roi.normalizeFilters({ cells: "all" }).cells, null);
  assert.equal(roi.normalizeFilters({ cells: 3 }).cells, null);
  assert.equal(roi.normalizeFilters({ cells: 0 }).cells, null);
  assert.equal(roi.normalizeFilters({ cell: 2 }).cells, 2);
});

test("matchesFilters matches rarity and cells and keeps unknown metadata visible", () => {
  const rareTwoCell = { rarity: "Rare", width: 2 };
  const commonOneCell = { rarity: "common", width: 1 };
  const missingWidth = { rarity: "Epic" };

  assert.equal(roi.matchesFilters(null, { rarities: [], cells: null }), true);
  assert.equal(roi.matchesFilters(rareTwoCell, { rarities: [], cells: null }), true);
  assert.equal(roi.matchesFilters(null, { rarities: ["Rare"], cells: null }), true);

  assert.equal(roi.matchesFilters(rareTwoCell, { rarities: ["Rare", "Epic"], cells: null }), true);
  assert.equal(roi.matchesFilters(commonOneCell, { rarities: ["Rare"], cells: null }), false);
  assert.equal(roi.matchesFilters({ width: 1 }, { rarities: ["Rare"], cells: null }), false);

  assert.equal(roi.matchesFilters(rareTwoCell, { cells: 2 }), true);
  assert.equal(roi.matchesFilters(rareTwoCell, { cells: 1 }), false);
  // Missing width defaults to 1 cell.
  assert.equal(roi.matchesFilters(missingWidth, { cells: 1 }), true);
  assert.equal(roi.matchesFilters(missingWidth, { cells: 2 }), false);

  assert.equal(roi.matchesFilters(rareTwoCell, { rarities: ["Rare"], cells: 2 }), true);
  assert.equal(roi.matchesFilters(rareTwoCell, { rarities: ["Rare"], cells: 1 }), false);
  assert.equal(roi.isFilterActive({ rarities: [], cells: null }), false);
  assert.equal(roi.isFilterActive({ rarities: ["Common"], cells: null }), true);
  assert.equal(roi.isFilterActive({ rarities: [], cells: 1 }), true);
});

test("filterItems filters by metadata and preserves order", () => {
  const items = [
    { id: "a", meta: { rarity: "Common", width: 1 } },
    { id: "b", meta: { rarity: "Rare", width: 2 } },
    { id: "c", meta: { rarity: "Rare", width: 1 } },
    { id: "d", meta: null },
  ];
  // Unresolved metadata stays visible; inactive filters return a copy.
  assert.deepEqual(
    roi.filterItems(items, { rarities: ["Rare"], cells: null }).map((i) => i.id),
    ["b", "c", "d"]
  );
  assert.deepEqual(
    roi.filterItems(items, { rarities: ["Rare"], cells: 1 }).map((i) => i.id),
    ["c", "d"]
  );
  assert.deepEqual(
    roi.filterItems(items, { rarities: ["Common"], cells: null }).map((i) => i.id),
    ["a", "d"]
  );
  const copy = roi.filterItems(items, null);
  assert.deepEqual(copy.map((i) => i.id), ["a", "b", "c", "d"]);
  assert.notEqual(copy, items);
  assert.deepEqual(roi.filterItems(null, { cells: 1 }), []);
});

test("sortItems sorts numerically/lexically with nulls last and stable ties", () => {
  const rows = [
    { id: "a", v: 2 },
    { id: "b", v: null },
    { id: "c", v: 1 },
    { id: "d", v: 1 },
    { id: "e", v: Number.NaN },
  ];
  assert.deepEqual(
    roi.sortItems(rows, "v").map((r) => r.id),
    ["c", "d", "a", "b", "e"]
  );
  assert.deepEqual(
    roi.sortItems(rows, "v", "desc").map((r) => r.id),
    ["a", "c", "d", "b", "e"]
  );
  assert.deepEqual(
    roi.sortItems(rows, (row) => row.v).map((r) => r.id),
    ["c", "d", "a", "b", "e"]
  );
  const list = ["b", "a", "c"];
  assert.deepEqual(roi.sortItems(list, (x) => x, "desc"), ["c", "b", "a"]);
  assert.deepEqual(roi.sortItems(null, "v"), []);
});

test("filterItems + sortItems rank filtered miners by adjusted ratio", () => {
  const rows = [
    { id: "cheap-1cell", meta: { rarity: "Rare", width: 1 }, metrics: roi.computeRoiMetrics({ priceRlt: 1, powerPh: 1, bonusPercent: 0, width: 1 }) },
    { id: "cheap-2cell", meta: { rarity: "Rare", width: 2 }, metrics: roi.computeRoiMetrics({ priceRlt: 1, powerPh: 1, bonusPercent: 0, width: 2 }) },
    { id: "epic", meta: { rarity: "Epic", width: 1 }, metrics: roi.computeRoiMetrics({ priceRlt: 1, powerPh: 2, bonusPercent: 100, width: 1 }) },
  ];
  const filtered = roi.filterItems(rows, { rarities: ["Rare"], cells: null });
  assert.deepEqual(
    roi.sortItems(filtered, (row) => row.metrics.rltPerEffectivePh).map((r) => r.id),
    ["cheap-1cell", "cheap-2cell"]
  );
  assert.deepEqual(
    roi.sortItems(filtered, (row) => row.metrics.rltPerPhPerCell).map((r) => r.id),
    ["cheap-1cell", "cheap-2cell"]
  );
  assert.deepEqual(
    roi.sortItems(roi.filterItems(rows, { cells: 1 }), (row) => row.metrics.rltPerEffectivePh).map((r) => r.id),
    ["epic", "cheap-1cell"]
  );
});
