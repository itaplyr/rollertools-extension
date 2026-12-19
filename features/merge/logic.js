/*
 * Rollertools feature: merge — pure logic helpers (Node-testable, no DOM/network).
 * Exported as CommonJS when available for tests; attached to
 * globalThis.RollertoolsFeatureLogic.merge in the browser.
 *
 * RollerCoin merge recipes and fees are NOT part of the cached catalog. Every
 * cost here is computed from user-editable assumptions (see DEFAULT_RECIPE);
 * nothing in this module pretends to be live game data.
 */
(function (root) {
  "use strict";

  const RARITIES = Object.freeze(["Common", "Uncommon", "Rare", "Epic", "Legendary", "Unreal"]);
  const MERGE_RARITIES = Object.freeze(RARITIES.slice(1));
  const STORAGE_KEY = "mergeCalculator";

  /*
   * Editable placeholder recipe assumptions. Values are guesses provided so
   * the calculator is usable out of the box; users should adjust them to
   * match the recipes/fees they actually see in-game.
   *   parts        — how many mutation-component parts the merge consumes
   *   partRarity   — which rarity of mutation component the parts are
   *   partPriceRlt — price per part in RLT
   *   mergeFeeRlt  — merge fee in RLT before any forge discount
   */
  const DEFAULT_RECIPE = Object.freeze({
    Uncommon: Object.freeze({ partRarity: "Common", parts: 2, partPriceRlt: 0.1, mergeFeeRlt: 0.05 }),
    Rare: Object.freeze({ partRarity: "Uncommon", parts: 3, partPriceRlt: 0.35, mergeFeeRlt: 0.15 }),
    Epic: Object.freeze({ partRarity: "Rare", parts: 4, partPriceRlt: 1, mergeFeeRlt: 0.5 }),
    Legendary: Object.freeze({ partRarity: "Epic", parts: 6, partPriceRlt: 3.5, mergeFeeRlt: 1.5 }),
    Unreal: Object.freeze({ partRarity: "Legendary", parts: 8, partPriceRlt: 12, mergeFeeRlt: 5 }),
  });

  function toFiniteNumber(value, fallback = null) {
    if (value === null || value === undefined || value === "") return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function rarityForLevel(level) {
    const n = toFiniteNumber(level);
    if (n === null || n < 0 || n >= RARITIES.length || !Number.isInteger(n)) return null;
    return RARITIES[n];
  }

  function levelForRarity(rarity) {
    if (typeof rarity !== "string") return null;
    const needle = rarity.trim().toLowerCase();
    const index = RARITIES.findIndex((name) => name.toLowerCase() === needle);
    return index === -1 ? null : index;
  }

  function canonicalRarity(rarity, fallback = null) {
    const index = levelForRarity(rarity);
    return index === null ? fallback : RARITIES[index];
  }

  function defaultRecipeMatrix() {
    const out = {};
    for (const rarity of MERGE_RARITIES) out[rarity] = { ...DEFAULT_RECIPE[rarity] };
    return out;
  }

  /* ------------------------------ Catalog ------------------------------- */

  function normalizeMinerVariant(item) {
    if (!item || typeof item !== "object") return null;
    const level = toFiniteNumber(item.level, 0);
    const power = toFiniteNumber(item.power);
    const powerPh =
      toFiniteNumber(item.powerPh) !== null ? toFiniteNumber(item.powerPh) : power !== null ? power / 1e6 : null;
    const rarity = canonicalRarity(item.rarity, rarityForLevel(level) || "Common");
    return {
      level: Math.max(0, Math.trunc(level)),
      rarity,
      rarityColor: typeof item.rarityColor === "string" ? item.rarityColor : null,
      power,
      powerPh,
      bonusPercent: toFiniteNumber(item.bonusPercent),
      cells: toFiniteNumber(item.width),
      itemId: item.itemId || null,
      imageUrl: item.imageUrl || null,
    };
  }

  /**
   * Group cached catalog `miner` items by name. Each level variant (level
   * 0..5 sharing a name) becomes one entry in `levels`, sorted ascending.
   */
  function groupMiners(items) {
    const list = Array.isArray(items) ? items : [];
    const groups = new Map();
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      if (item.itemType !== "miner") continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name) continue;
      const variant = normalizeMinerVariant(item);
      if (!variant) continue;
      let group = groups.get(name);
      if (!group) {
        group = { name, byLevel: new Map() };
        groups.set(name, group);
      }
      // Keep the first valid entry per level; ignore duplicate rows.
      if (!group.byLevel.has(variant.level)) group.byLevel.set(variant.level, variant);
    }
    return Array.from(groups.values())
      .map((group) => {
        const levels = Array.from(group.byLevel.values()).sort((a, b) => a.level - b.level);
        return {
          name: group.name,
          levels,
          minLevel: levels.length ? levels[0].level : null,
          maxLevel: levels.length ? levels[levels.length - 1].level : null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Mutation-component catalog entries, optionally filtered by rarity. */
  function findPartComponents(items, rarity) {
    const list = Array.isArray(items) ? items : [];
    const wanted = rarity ? canonicalRarity(rarity) : null;
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || item.itemType !== "mutation_component") continue;
      const itemRarity = canonicalRarity(item.rarity, null);
      if (wanted && itemRarity !== wanted) continue;
      out.push({
        itemId: item.itemId || null,
        name: typeof item.name === "string" && item.name ? item.name : item.itemId || "Mutation component",
        rarity: itemRarity || (typeof item.rarity === "string" ? item.rarity : null),
        imageUrl: item.imageUrl || null,
      });
    }
    return out;
  }

  function findPartComponent(items, rarity) {
    return findPartComponents(items, rarity)[0] || null;
  }

  /**
   * Sum the cheapest `quantity` listings from a mutation-component order book.
   * `levels` is the decoded RollerCoin book ([{price (micro-RLT), qty}, ...]).
   * Sorts defensively and walks levels from cheapest upward until the requested
   * quantity is filled. Returns { ok, complete, need, filled, missing,
   * costRlt, costMicro, averageRlt, usedLevels }.
   */
  function cheapestPartsCost(levels, quantity) {
    const need = Math.ceil(Number(quantity));
    if (!Number.isFinite(need) || need <= 0) {
      return { ok: false, complete: false, need: 0, filled: 0, missing: 0, costRlt: null, costMicro: null, averageRlt: null, usedLevels: 0 };
    }
    const sorted = (Array.isArray(levels) ? levels : [])
      .map((level) => ({
        price: Number(level && (level.price !== undefined ? level.price : level.priceMicro)),
        qty: Math.floor(Number(level && level.qty)),
      }))
      .filter((l) => Number.isFinite(l.price) && l.price >= 0 && Number.isFinite(l.qty) && l.qty > 0)
      .sort((a, b) => a.price - b.price);
    let remaining = need;
    let filled = 0;
    let costMicro = 0;
    let usedLevels = 0;
    for (const level of sorted) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, level.qty);
      costMicro += level.price * take;
      filled += take;
      remaining -= take;
      usedLevels += 1;
    }
    const complete = remaining <= 0;
    const costRlt = filled > 0 ? costMicro / 1000000 : null;
    return {
      ok: filled > 0,
      complete,
      need,
      filled,
      missing: Math.max(0, remaining),
      costRlt,
      costMicro: filled > 0 ? costMicro : null,
      averageRlt: filled > 0 ? costMicro / (filled * 1000000) : null,
      usedLevels,
    };
  }

  /* ------------------------------ Recipe -------------------------------- */

  function normalizeRecipeRow(row, rarity) {
    const canonical = canonicalRarity(rarity, rarity) || rarity;
    const fallback = DEFAULT_RECIPE[canonical] || {
      partRarity: RARITIES[Math.max(0, (levelForRarity(canonical) || 1) - 1)],
      parts: 0,
      partPriceRlt: 0,
      mergeFeeRlt: 0,
    };
    const input = row && typeof row === "object" ? row : {};
    const partRarity = canonicalRarity(input.partRarity, fallback.partRarity);
    const parts = toFiniteNumber(input.parts, fallback.parts);
    const partPriceRlt = toFiniteNumber(input.partPriceRlt, fallback.partPriceRlt);
    const mergeFeeRlt = toFiniteNumber(input.mergeFeeRlt, fallback.mergeFeeRlt);
    return {
      partRarity,
      parts: parts === null ? fallback.parts : Math.max(0, parts),
      partPriceRlt: partPriceRlt === null ? fallback.partPriceRlt : Math.max(0, partPriceRlt),
      mergeFeeRlt: mergeFeeRlt === null ? fallback.mergeFeeRlt : Math.max(0, mergeFeeRlt),
    };
  }

  /** Merge a possibly partial saved recipe matrix with defaults. */
  function normalizeRecipe(saved) {
    const source = saved && typeof saved === "object" ? saved : {};
    // Accept legacy/case-insensitive keys (e.g. "rare" or "Rare").
    const byLower = new Map();
    for (const [key, value] of Object.entries(source)) {
      const canonical = canonicalRarity(key, null);
      if (canonical) byLower.set(canonical.toLowerCase(), value);
    }
    const out = {};
    for (const rarity of MERGE_RARITIES) {
      out[rarity] = normalizeRecipeRow(byLower.get(rarity.toLowerCase()), rarity);
    }
    return out;
  }

  function normalizeDiscount(value) {
    const n = toFiniteNumber(value, 0);
    return clamp(n === null ? 0 : n, 0, 100);
  }

  function normalizeState(raw) {
    const input = raw && typeof raw === "object" ? raw : {};
    return {
      selectedMiner: typeof input.selectedMiner === "string" ? input.selectedMiner.trim() : "",
      recipe: normalizeRecipe(input.recipe),
      discountPercent: normalizeDiscount(input.discountPercent),
    };
  }

  function defaultState() {
    return normalizeState({ selectedMiner: "", recipe: defaultRecipeMatrix(), discountPercent: 0 });
  }

  function getRecipeRow(recipe, rarity) {
    const canonical = canonicalRarity(rarity, null);
    if (!canonical) return null;
    if (recipe && typeof recipe === "object") {
      if (recipe[canonical]) return normalizeRecipeRow(recipe[canonical], canonical);
      for (const [key, value] of Object.entries(recipe)) {
        if (canonicalRarity(key, null) === canonical) return normalizeRecipeRow(value, canonical);
      }
    }
    return normalizeRecipeRow(null, canonical);
  }

  /* --------------------------- Merge ladder ----------------------------- */

  function normalizeLadderVariant(variant) {
    if (!variant || typeof variant !== "object") return null;
    const normalized = normalizeMinerVariant({ ...variant, itemType: "miner", name: "x" });
    if (!normalized) return null;
    // Accept `width` or `cells` from already-normalized ladder rows.
    if (normalized.cells === null) normalized.cells = toFiniteNumber(variant.cells);
    return normalized;
  }

  /**
   * Compute the merge ladder for one miner's level variants.
   *
   * The first (lowest) variant is the base: it has no merge cost and is the
   * reference for cumulative costs and extra-power ratios. Each later variant
   * uses the recipe row matching its target rarity. Whenever a power/cost
   * denominator is unusable the corresponding ratio is null.
   */
  function computeMergeLadder(variants, options = {}) {
    const recipe = normalizeRecipe(options.recipe);
    const discountPercent = normalizeDiscount(options.discountPercent);
    const discountFactor = 1 - discountPercent / 100;
    const partCostFor = typeof options.partCostFor === "function" ? options.partCostFor : null;

    let list = Array.isArray(variants) ? variants : [];
    if (!Array.isArray(variants) && variants && Array.isArray(variants.levels)) list = variants.levels;
    const normalized = list
      .map(normalizeLadderVariant)
      .filter(Boolean)
      .sort((a, b) => a.level - b.level);

    const rows = [];
    let cumulativeCost = 0;
    let basePower = null;
    let basePowerPh = null;
    let prevPower = null;
    let prevPowerPh = null;
    let prevBonus = null;

    for (let i = 0; i < normalized.length; i++) {
      const variant = normalized[i];
      const rarity = variant.rarity || rarityForLevel(variant.level) || "Common";
      const isBase = i === 0;

      if (isBase) {
        basePower = variant.power;
        basePowerPh = variant.powerPh;
        const row = {
          ...variant,
          rarity,
          isBase: true,
          recipe: null,
          partCost: 0,
          mergeFee: 0,
          mergeFeeGross: 0,
          totalCost: 0,
          cumulativeCost: 0,
          powerGain: null,
          powerGainPh: null,
          bonusGain: null,
          costPerExtraPh: null,
          effectiveRltPerPh: null,
          rltPerPhAtLevel: variant.powerPh !== null && variant.powerPh > 0 ? 0 : null,
          recommended: false,
        };
        rows.push(row);
        prevPower = variant.power;
        prevPowerPh = variant.powerPh;
        prevBonus = variant.bonusPercent;
        continue;
      }

      const recipeRow = getRecipeRow(recipe, rarity);
      const parts = recipeRow ? recipeRow.parts : 0;
      const partPriceRlt = recipeRow ? recipeRow.partPriceRlt : 0;
      const mergeFeeGross = recipeRow ? recipeRow.mergeFeeRlt : 0;

      let partCost = parts * partPriceRlt;
      let partCostLive = false;
      let partCostMeta = null;
      if (partCostFor) {
        try {
          const supplied = partCostFor({
            rarity,
            partRarity: recipeRow ? recipeRow.partRarity : null,
            parts,
            recipeRow,
            variant,
          });
          if (supplied && typeof supplied === "object") {
            const costNumber = Number(supplied.costRlt);
            if (Number.isFinite(costNumber) && costNumber >= 0) {
              partCost = costNumber;
              partCostLive = true;
            }
            partCostMeta = supplied;
          } else if (supplied !== null && supplied !== undefined && Number.isFinite(Number(supplied)) && Number(supplied) >= 0) {
            partCost = Number(supplied);
            partCostLive = true;
          }
        } catch (_error) {
          /* fall back to manual part price */
        }
      }
      const mergeFee = mergeFeeGross * discountFactor;
      const totalCost = partCost + mergeFee;
      cumulativeCost += totalCost;

      const powerGain = variant.power !== null && prevPower !== null ? variant.power - prevPower : null;
      const powerGainPh =
        variant.powerPh !== null && prevPowerPh !== null ? variant.powerPh - prevPowerPh : null;
      const bonusGain = variant.bonusPercent !== null && prevBonus !== null ? variant.bonusPercent - prevBonus : null;

      const costPerExtraPh =
        powerGainPh !== null && powerGainPh > 0 ? totalCost / powerGainPh : null;
      const extraFromBasePh =
        variant.powerPh !== null && basePowerPh !== null ? variant.powerPh - basePowerPh : null;
      const effectiveRltPerPh =
        extraFromBasePh !== null && extraFromBasePh > 0 ? cumulativeCost / extraFromBasePh : null;
      const rltPerPhAtLevel =
        variant.powerPh !== null && variant.powerPh > 0 ? cumulativeCost / variant.powerPh : null;

      const row = {
        ...variant,
        rarity,
        isBase: false,
        recipe: recipeRow
          ? { partRarity: recipeRow.partRarity, parts, partPriceRlt, mergeFeeRlt: mergeFeeGross }
          : null,
        partCost,
        partCostLive,
        partCostMeta,
        mergeFee,
        mergeFeeGross,
        totalCost,
        cumulativeCost,
        powerGain,
        powerGainPh,
        bonusGain,
        costPerExtraPh,
        effectiveRltPerPh,
        rltPerPhAtLevel,
        recommended: false,
      };
      rows.push(row);
      prevPower = variant.power;
      prevPowerPh = variant.powerPh;
      prevBonus = variant.bonusPercent;
    }

    // Best value: lowest incremental cost per extra PH (tie -> lower level).
    let bestRow = null;
    for (const row of rows) {
      if (row.isBase || row.costPerExtraPh === null || !Number.isFinite(row.costPerExtraPh)) continue;
      if (!bestRow || row.costPerExtraPh < bestRow.costPerExtraPh) bestRow = row;
    }
    if (bestRow) bestRow.recommended = true;

    return {
      rows,
      recipe,
      discountPercent,
      base: rows[0] || null,
      recommendedLevel: bestRow ? bestRow.level : null,
      recommendedRarity: bestRow ? bestRow.rarity : null,
      recommendedRow: bestRow,
    };
  }

  /* ----------------------------- Formatting ----------------------------- */

  function formatNumber(value, maxDigits = 4) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    return n.toLocaleString("en-US", { maximumFractionDigits: Math.max(0, maxDigits) });
  }

  function formatRlt(value, maxDigits = 4) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    return `${formatNumber(n, maxDigits)} RLT`;
  }

  function formatPowerPh(value) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    if (n === 0) return "0 PH";
    if (n >= 100) return `${n.toFixed(1)} PH`;
    return `${formatNumber(Number(n.toPrecision(4)), 6)} PH`;
  }

  function formatRltPerPh(value) {
    const n = toFiniteNumber(value);
    if (n === null || n < 0) return "—";
    return `${formatNumber(Number(n.toPrecision(5)), 6)} RLT/PH`;
  }

  function formatPercent(value) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    return `${formatNumber(Number(n.toPrecision(5)), 4)}%`;
  }

  const api = {
    RARITIES,
    MERGE_RARITIES,
    STORAGE_KEY,
    DEFAULT_RECIPE,
    toFiniteNumber,
    rarityForLevel,
    levelForRarity,
    canonicalRarity,
    defaultRecipeMatrix,
    normalizeMinerVariant,
    groupMiners,
    findPartComponents,
    findPartComponent,
    cheapestPartsCost,
    normalizeRecipeRow,
    normalizeRecipe,
    normalizeDiscount,
    normalizeState,
    defaultState,
    getRecipeRow,
    computeMergeLadder,
    formatNumber,
    formatRlt,
    formatPowerPh,
    formatRltPerPh,
    formatPercent,
  };

  if (root) {
    root.RollertoolsFeatureLogic = root.RollertoolsFeatureLogic || {};
    root.RollertoolsFeatureLogic.merge = api;
  }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
