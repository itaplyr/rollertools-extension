/*
 * Rollertools feature: room — pure logic helpers (Node-testable, no DOM/network).
 * Exported as CommonJS when available for tests; attached to
 * globalThis.RollertoolsFeatureLogic.room in the browser.
 *
 * Model / assumptions (all editable in the UI, persisted locally):
 *   - A plan is a list of racks. Each rack has id, name, bonusPercent,
 *     capacity (cells, 4..24, default 12), presetId and a list of miners.
 *   - Each miner consumes `width` cells (1 or 2; default 1 when missing).
 *   - Miner power is stored as raw GH power (`power`) and PH (`powerPh`).
 *   - Estimated effective power:
 *       rackEffectivePH = rawPH * (1 + sumMinerBonusPercent / 100)
 *                                * (1 + rackBonusPercent / 100)
 *       roomEffectivePH = sum of rackEffectivePH
 *     "Sum of miner bonus %" is the plain arithmetic sum of the bonus
 *     percentages of miners placed in that rack. Rack bonus presets are
 *     assumed editable defaults, not live game data.
 *   - Optional RLT budget gives RLT/PH = budgetRlt / roomEffectivePH.
 */
(function (root) {
  "use strict";

  const VERSION = 1;
  const DEFAULT_RACK_CAPACITY = 12;
  const MIN_RACK_CAPACITY = 4;
  const MAX_RACK_CAPACITY = 24;
  const MAX_RACKS = 12;
  const DEFAULT_WIDTH = 1;
  const MAX_WIDTH = 2;
  const MINER_SEARCH_LIMIT = 30;

  const RACK_PRESETS = Object.freeze([
    Object.freeze({ id: "custom", label: "Custom (editable bonus)", bonusPercent: null }),
    Object.freeze({ id: "starter", label: "Starter — 0% (assumed preset)", bonusPercent: 0 }),
    Object.freeze({ id: "standard", label: "Standard — 5% (assumed preset)", bonusPercent: 5 }),
    Object.freeze({ id: "premium", label: "Premium — 10% (assumed preset)", bonusPercent: 10 }),
    Object.freeze({ id: "elite", label: "Elite — 15% (assumed preset)", bonusPercent: 15 }),
  ]);

  /* ------------------------------ helpers ------------------------------ */

  function isObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function toNonNegNumber(value, fallback) {
    if (value === null || value === undefined || value === "") return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function minerWidth(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 2 ? MAX_WIDTH : DEFAULT_WIDTH;
  }

  function getPreset(presetId) {
    return RACK_PRESETS.find((preset) => preset.id === presetId) || null;
  }

  function resolvePresetId(presetId) {
    return getPreset(presetId) ? presetId : "custom";
  }

  function nextUid(prefix, existingUids) {
    const used = new Set(Array.from(existingUids || []));
    let i = 1;
    while (used.has(`${prefix}${i}`)) i += 1;
    return `${prefix}${i}`;
  }

  /* --------------------------- normalization --------------------------- */

  function normalizeMiner(raw) {
    if (!isObject(raw)) return null;
    const itemId = raw.itemId !== undefined ? raw.itemId : raw.item_id;
    if (typeof itemId !== "string" || !itemId.trim()) return null;

    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "Miner";
    let power = toNonNegNumber(raw.power, null);
    let powerPh = toNonNegNumber(raw.powerPh, null);
    if (powerPh === null && power !== null) powerPh = power / 1000000;
    if (power === null && powerPh !== null) power = powerPh * 1000000;
    if (power === null) power = 0;
    if (powerPh === null) powerPh = 0;

    const levelRaw = raw.level;
    let level = null;
    if (levelRaw !== null && levelRaw !== undefined && levelRaw !== "") {
      const n = Number(levelRaw);
      if (Number.isFinite(n)) level = Math.max(0, Math.trunc(n));
    }

    return {
      uid: typeof raw.uid === "string" && raw.uid.trim() ? raw.uid.trim() : "",
      itemId: itemId.trim(),
      name,
      power,
      powerPh,
      bonusPercent: toNonNegNumber(raw.bonusPercent, 0),
      width: minerWidth(raw.width),
      level,
      rarity: typeof raw.rarity === "string" ? raw.rarity : "",
      rarityColor: typeof raw.rarityColor === "string" ? raw.rarityColor : "",
      imageUrl: typeof raw.imageUrl === "string" ? raw.imageUrl : "",
    };
  }

  function itemToMiner(item, uid) {
    if (!isObject(item)) return null;
    const converted = normalizeMiner({ ...item, uid: uid !== undefined ? uid : item.uid });
    return converted;
  }

  function normalizeRack(raw, index) {
    const source = isObject(raw) ? raw : {};
    const fallbackNumber = Number.isFinite(Number(index)) ? Number(index) + 1 : 1;
    const capacityRaw = source.capacity;
    let capacity = DEFAULT_RACK_CAPACITY;
    if (capacityRaw !== null && capacityRaw !== undefined && capacityRaw !== "") {
      const n = Number(capacityRaw);
      if (Number.isFinite(n)) capacity = clamp(Math.round(n), MIN_RACK_CAPACITY, MAX_RACK_CAPACITY);
    }

    const presetId = source.presetId !== undefined ? resolvePresetId(source.presetId) : "custom";
    const preset = getPreset(presetId);
    let bonusPercent = toNonNegNumber(source.bonusPercent, null);
    if (bonusPercent === null) {
      bonusPercent = preset && preset.bonusPercent !== null ? preset.bonusPercent : 0;
    }

    const sourceMiners = Array.isArray(source.miners) ? source.miners : [];
    const usedUids = new Set();
    const miners = [];
    for (const rawMiner of sourceMiners) {
      const miner = normalizeMiner(rawMiner);
      if (!miner) continue;
      if (!miner.uid || usedUids.has(miner.uid)) miner.uid = nextUid("m", usedUids);
      usedUids.add(miner.uid);
      miners.push(miner);
    }

    return {
      id: typeof source.id === "string" && source.id.trim() ? source.id.trim() : `rack${fallbackNumber}`,
      name: typeof source.name === "string" && source.name.trim() ? source.name.trim() : `Rack ${fallbackNumber}`,
      bonusPercent,
      capacity,
      presetId,
      miners,
    };
  }

  function normalizeRackList(rawRacks) {
    if (!Array.isArray(rawRacks)) return [];
    const racks = [];
    const usedIds = new Set();
    for (let i = 0; i < rawRacks.length; i += 1) {
      const rack = normalizeRack(rawRacks[i], i);
      if (usedIds.has(rack.id)) rack.id = nextUid("rack", usedIds);
      usedIds.add(rack.id);
      racks.push(rack);
    }
    return racks;
  }

  function defaultRacks() {
    return [normalizeRack({ id: "rack1", name: "Rack 1", capacity: DEFAULT_RACK_CAPACITY }, 0)];
  }

  function normalizeBaseline(raw) {
    if (!isObject(raw) || !Array.isArray(raw.racks) || raw.racks.length === 0) return null;
    const racks = normalizeRackList(raw.racks);
    if (!racks.length) return null;
    const savedAt = Number(raw.savedAt);
    return {
      savedAt: Number.isFinite(savedAt) && savedAt > 0 ? savedAt : 0,
      racks,
    };
  }

  function defaultPlan() {
    const racks = defaultRacks();
    return {
      version: VERSION,
      racks,
      selectedRackId: racks[0].id,
      budgetRlt: null,
      baseline: null,
    };
  }

  function normalizePlan(raw) {
    if (!isObject(raw)) return defaultPlan();
    let racks = normalizeRackList(raw.racks);
    if (!racks.length) racks = defaultRacks();
    else racks = racks.slice(0, MAX_RACKS);
    const rackIds = new Set(racks.map((rack) => rack.id));
    const selectedRackId =
      typeof raw.selectedRackId === "string" && rackIds.has(raw.selectedRackId) ? raw.selectedRackId : racks[0].id;
    const budget = toNonNegNumber(raw.budgetRlt, null);
    return {
      version: VERSION,
      racks,
      selectedRackId,
      budgetRlt: budget,
      baseline: normalizeBaseline(raw.baseline),
    };
  }

  /* ----------------------------- validation ---------------------------- */

  function validatePlan(raw) {
    const errors = [];
    const warnings = [];
    if (!isObject(raw)) {
      return { valid: false, errors: ["Plan must be a JSON object."], warnings };
    }
    if (!Array.isArray(raw.racks)) {
      return { valid: false, errors: ["Plan must include a racks array."], warnings };
    }
    if (raw.racks.length === 0) errors.push("Plan must contain at least one rack.");
    if (raw.racks.length > MAX_RACKS) errors.push(`Plan cannot contain more than ${MAX_RACKS} racks.`);

    const rackIds = new Set();
    raw.racks.forEach((rack, rackIndex) => {
      const label = `Rack ${rackIndex + 1}`;
      if (!isObject(rack)) {
        errors.push(`${label} must be an object.`);
        return;
      }
      if (rack.id !== undefined) {
        if (typeof rack.id !== "string" || !rack.id.trim()) errors.push(`${label} has an invalid id.`);
        else if (rackIds.has(rack.id)) errors.push(`Duplicate rack id "${rack.id}".`);
        else rackIds.add(rack.id);
      }
      if (rack.name !== undefined && (typeof rack.name !== "string" || !rack.name.trim())) {
        errors.push(`${label} name must be a non-empty string.`);
      }

      let capacity = DEFAULT_RACK_CAPACITY;
      if (rack.capacity !== undefined && rack.capacity !== null && rack.capacity !== "") {
        const n = Number(rack.capacity);
        if (!Number.isInteger(n) || n < MIN_RACK_CAPACITY || n > MAX_RACK_CAPACITY) {
          errors.push(`${label} capacity must be an integer between ${MIN_RACK_CAPACITY} and ${MAX_RACK_CAPACITY}.`);
        } else {
          capacity = n;
        }
      }
      if (rack.bonusPercent !== undefined && rack.bonusPercent !== null && rack.bonusPercent !== "") {
        const n = Number(rack.bonusPercent);
        if (!Number.isFinite(n) || n < 0) errors.push(`${label} bonus must be a non-negative number.`);
      }
      if (rack.presetId !== undefined && !getPreset(rack.presetId)) {
        warnings.push(`${label} has unknown preset "${rack.presetId}"; treated as custom.`);
      }
      if (rack.miners !== undefined && !Array.isArray(rack.miners)) {
        errors.push(`${label} miners must be an array.`);
        return;
      }

      const miners = Array.isArray(rack.miners) ? rack.miners : [];
      const minerUids = new Set();
      let usedCells = 0;
      miners.forEach((miner, minerIndex) => {
        const minerLabel = `${label} miner ${minerIndex + 1}`;
        if (!isObject(miner)) {
          errors.push(`${minerLabel} must be an object.`);
          return;
        }
        if (typeof miner.itemId !== "string" || !miner.itemId.trim()) {
          errors.push(`${minerLabel} is missing itemId.`);
        }
        if (miner.uid !== undefined) {
          if (typeof miner.uid !== "string" || !miner.uid.trim()) {
            errors.push(`${minerLabel} has an invalid uid.`);
          } else if (minerUids.has(miner.uid)) {
            errors.push(`${minerLabel} duplicates uid "${miner.uid}".`);
          } else {
            minerUids.add(miner.uid);
          }
        }
        if (miner.width !== undefined && miner.width !== null && miner.width !== "") {
          const width = Number(miner.width);
          if (width !== 1 && width !== 2) {
            errors.push(`${minerLabel} width must be 1 or 2 cells.`);
          } else {
            usedCells += width;
          }
        } else {
          usedCells += DEFAULT_WIDTH;
        }
        if (miner.power !== undefined && miner.power !== null && miner.power !== "") {
          const power = Number(miner.power);
          if (!Number.isFinite(power) || power < 0) errors.push(`${minerLabel} power must be a non-negative number.`);
        }
        if (miner.bonusPercent !== undefined && miner.bonusPercent !== null && miner.bonusPercent !== "") {
          const bonus = Number(miner.bonusPercent);
          if (!Number.isFinite(bonus) || bonus < 0) errors.push(`${minerLabel} bonus must be a non-negative number.`);
        }
      });
      if (usedCells > capacity) {
        errors.push(`${label} uses ${usedCells} cells but capacity is ${capacity}.`);
      }
    });

    if (raw.budgetRlt !== undefined && raw.budgetRlt !== null && raw.budgetRlt !== "") {
      const budget = Number(raw.budgetRlt);
      if (!Number.isFinite(budget) || budget < 0) errors.push("Budget must be a non-negative number.");
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  /* ------------------------------- stats ------------------------------- */

  function computeRackStats(rawRack) {
    const rack = normalizeRack(rawRack, 0);
    let cellsUsed = 0;
    let rawPowerPh = 0;
    let minerBonusSumPercent = 0;
    for (const miner of rack.miners) {
      cellsUsed += miner.width;
      rawPowerPh += miner.powerPh;
      minerBonusSumPercent += miner.bonusPercent;
    }
    const capacity = rack.capacity;
    const rackBonusPercent = rack.bonusPercent;
    const effectivePowerPh =
      rawPowerPh * (1 + minerBonusSumPercent / 100) * (1 + rackBonusPercent / 100);
    const effectivePowerPerCell = cellsUsed > 0 ? effectivePowerPh / cellsUsed : 0;
    const rawPowerPerCell = cellsUsed > 0 ? rawPowerPh / cellsUsed : 0;
    return {
      rackId: rack.id,
      name: rack.name,
      minerCount: rack.miners.length,
      cellsUsed,
      capacity,
      cellsFree: capacity - cellsUsed,
      overCapacity: cellsUsed > capacity,
      rawPowerPh,
      minerBonusSumPercent,
      rackBonusPercent,
      effectivePowerPh,
      rawPowerPerCell,
      effectivePowerPerCell,
      powerPerCell: effectivePowerPerCell,
    };
  }

  function computeRoomStats(plan) {
    const source = isObject(plan) ? plan : {};
    const rawRacks = Array.isArray(source.racks) ? source.racks : [];
    const racks = rawRacks.map((rack) => computeRackStats(rack));
    let minerCount = 0;
    let cellsUsed = 0;
    let capacity = 0;
    let rawPowerPh = 0;
    let effectivePowerPh = 0;
    let minerBonusSumPercent = 0;
    let rackBonusSumPercent = 0;
    let effectivePowerPerCellSum = 0;
    let racksWithMiners = 0;
    for (const rack of racks) {
      minerCount += rack.minerCount;
      cellsUsed += rack.cellsUsed;
      capacity += rack.capacity;
      rawPowerPh += rack.rawPowerPh;
      effectivePowerPh += rack.effectivePowerPh;
      minerBonusSumPercent += rack.minerBonusSumPercent;
      rackBonusSumPercent += rack.rackBonusPercent;
      effectivePowerPerCellSum += rack.effectivePowerPerCell;
    }
    const budgetRlt = toNonNegNumber(source.budgetRlt, null);
    const rltPerPh = budgetRlt !== null && effectivePowerPh > 0 ? budgetRlt / effectivePowerPh : null;
    return {
      rackCount: racks.length,
      minerCount,
      cellsUsed,
      capacity,
      cellsFree: capacity - cellsUsed,
      overCapacity: racks.some((rack) => rack.overCapacity),
      rawPowerPh,
      effectivePowerPh,
      minerBonusSumPercent,
      rackBonusSumPercent,
      averageRackBonusPercent: racks.length ? rackBonusSumPercent / racks.length : 0,
      effectivePowerPerCell: cellsUsed > 0 ? effectivePowerPh / cellsUsed : 0,
      rawPowerPerCell: cellsUsed > 0 ? rawPowerPh / cellsUsed : 0,
      powerPerCell: cellsUsed > 0 ? effectivePowerPh / cellsUsed : 0,
      budgetRlt,
      rltPerPh,
      racks,
    };
  }

  /* --------------------------- plan mutations -------------------------- */

  function rackUsedCells(rack) {
    if (!isObject(rack) || !Array.isArray(rack.miners)) return 0;
    return rack.miners.reduce((sum, miner) => sum + minerWidth(isObject(miner) ? miner.width : undefined), 0);
  }

  function canPlaceMiner(rawRack, minerLike) {
    const miner = normalizeMiner(minerLike);
    if (!miner) return { ok: false, error: "Invalid miner item." };
    const rack = normalizeRack(rawRack, 0);
    const used = rackUsedCells(rack);
    const free = rack.capacity - used;
    if (used + miner.width > rack.capacity) {
      return {
        ok: false,
        error: `${miner.name} needs ${miner.width} cell(s), but ${rack.name} has ${Math.max(0, free)} free of ${rack.capacity} (${used} used).`,
        miner,
        rack,
        used,
        free,
      };
    }
    return { ok: true, miner, rack, used, free: free - miner.width };
  }

  function findRack(plan, rackId) {
    if (!isObject(plan) || !Array.isArray(plan.racks)) return null;
    return plan.racks.find((rack) => rack.id === rackId) || null;
  }

  function addMiner(plan, rackId, minerLike) {
    const next = normalizePlan(plan);
    let rack;
    if (rackId === undefined || rackId === null || rackId === "") {
      rack = findRack(next, next.selectedRackId) || next.racks[0];
    } else {
      rack = findRack(next, rackId);
    }
    if (!rack) return { ok: false, error: "Selected rack was not found." };

    const check = canPlaceMiner(rack, minerLike);
    if (!check.ok) return { ok: false, error: check.error };
    const miner = check.miner;
    if (!miner.uid || rack.miners.some((existing) => existing.uid === miner.uid)) {
      miner.uid = nextUid("m", rack.miners.map((existing) => existing.uid));
    }
    rack.miners.push(miner);
    next.selectedRackId = rack.id;
    return { ok: true, plan: next, rackId: rack.id, miner };
  }

  function removeMiner(plan, rackId, minerUid) {
    const next = normalizePlan(plan);
    const rack = findRack(next, rackId);
    if (!rack) return { ok: false, error: "Rack not found." };
    const index = rack.miners.findIndex((miner) => miner.uid === minerUid);
    if (index === -1) return { ok: false, error: "Miner not found in that rack." };
    const [removed] = rack.miners.splice(index, 1);
    return { ok: true, plan: next, removed };
  }

  function moveMiner(plan, fromRackId, minerUid, toRackId) {
    const next = normalizePlan(plan);
    const fromRack = findRack(next, fromRackId);
    if (!fromRack) return { ok: false, error: "Source rack not found." };
    const toRack = findRack(next, toRackId);
    if (!toRack) return { ok: false, error: "Destination rack not found." };
    if (fromRack.id === toRack.id) return { ok: false, error: "Miner is already in that rack." };
    const index = fromRack.miners.findIndex((miner) => miner.uid === minerUid);
    if (index === -1) return { ok: false, error: "Miner not found in the source rack." };
    const miner = fromRack.miners[index];
    const used = rackUsedCells(toRack);
    if (used + miner.width > toRack.capacity) {
      return {
        ok: false,
        error: `Cannot move ${miner.name}: ${toRack.name} has ${Math.max(0, toRack.capacity - used)} free of ${toRack.capacity} (needs ${miner.width} cell(s)).`,
      };
    }
    fromRack.miners.splice(index, 1);
    if (toRack.miners.some((existing) => existing.uid === miner.uid)) {
      miner.uid = nextUid("m", toRack.miners.map((existing) => existing.uid));
    }
    toRack.miners.push(miner);
    return { ok: true, plan: next, rackId: toRack.id, miner };
  }

  function clearRack(plan, rackId) {
    const next = normalizePlan(plan);
    const rack = findRack(next, rackId);
    if (!rack) return { ok: false, error: "Rack not found." };
    rack.miners = [];
    return { ok: true, plan: next };
  }

  function addRack(plan, options) {
    const next = normalizePlan(plan);
    const opts = isObject(options) ? options : {};
    if (next.racks.length >= MAX_RACKS) {
      return { ok: false, error: `A plan can hold at most ${MAX_RACKS} racks.` };
    }
    const existingIds = new Set(next.racks.map((rack) => rack.id));
    let id = typeof opts.id === "string" && opts.id.trim() ? opts.id.trim() : "";
    if (!id || existingIds.has(id)) id = nextUid("rack", existingIds);

    let capacity = DEFAULT_RACK_CAPACITY;
    if (opts.capacity !== undefined && opts.capacity !== null && opts.capacity !== "") {
      const n = Number(opts.capacity);
      if (!Number.isInteger(n) || n < MIN_RACK_CAPACITY || n > MAX_RACK_CAPACITY) {
        return { ok: false, error: `Capacity must be an integer between ${MIN_RACK_CAPACITY} and ${MAX_RACK_CAPACITY}.` };
      }
      capacity = n;
    }
    let bonusPercent = 0;
    if (opts.bonusPercent !== undefined && opts.bonusPercent !== null && opts.bonusPercent !== "") {
      const n = Number(opts.bonusPercent);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: "Rack bonus must be a non-negative number." };
      bonusPercent = n;
    }
    const presetId = opts.presetId !== undefined ? resolvePresetId(opts.presetId) : "custom";
    if (opts.presetId !== undefined && !getPreset(opts.presetId)) {
      return { ok: false, error: "Unknown rack preset." };
    }
    const preset = getPreset(presetId);
    if (opts.bonusPercent === undefined && preset && preset.bonusPercent !== null) {
      bonusPercent = preset.bonusPercent;
    }
    const defaultNumber = next.racks.length + 1;
    let name = typeof opts.name === "string" && opts.name.trim() ? opts.name.trim() : `Rack ${defaultNumber}`;
    const existingNames = new Set(next.racks.map((rack) => rack.name.toLowerCase()));
    if (!opts.name && existingNames.has(name.toLowerCase())) {
      let suffix = defaultNumber;
      while (existingNames.has(`rack ${suffix}`)) suffix += 1;
      name = `Rack ${suffix}`;
    }
    const rack = normalizeRack({ id, name, capacity, bonusPercent, presetId, miners: [] }, next.racks.length);
    rack.id = id;
    next.racks.push(rack);
    next.selectedRackId = rack.id;
    return { ok: true, plan: next, rack };
  }

  function removeRack(plan, rackId) {
    const next = normalizePlan(plan);
    const index = next.racks.findIndex((rack) => rack.id === rackId);
    if (index === -1) return { ok: false, error: "Rack not found." };
    if (next.racks.length <= 1) return { ok: false, error: "A plan must keep at least one rack." };
    next.racks.splice(index, 1);
    if (!findRack(next, next.selectedRackId)) next.selectedRackId = next.racks[0].id;
    return { ok: true, plan: next };
  }

  function updateRack(plan, rackId, patch) {
    const next = normalizePlan(plan);
    const rack = findRack(next, rackId);
    if (!rack) return { ok: false, error: "Rack not found." };
    const changes = isObject(patch) ? patch : {};

    if (changes.name !== undefined) {
      if (typeof changes.name !== "string" || !changes.name.trim()) {
        return { ok: false, error: "Rack name cannot be empty." };
      }
      rack.name = changes.name.trim();
    }

    if (changes.capacity !== undefined) {
      const n = Number(changes.capacity);
      if (!Number.isInteger(n) || n < MIN_RACK_CAPACITY || n > MAX_RACK_CAPACITY) {
        return { ok: false, error: `Capacity must be an integer between ${MIN_RACK_CAPACITY} and ${MAX_RACK_CAPACITY}.` };
      }
      const used = rackUsedCells(rack);
      if (n < used) {
        return { ok: false, error: `Capacity cannot be lower than the ${used} cell(s) already used.` };
      }
      rack.capacity = n;
    }

    let presetIdProvided = false;
    if (changes.presetId !== undefined) {
      const preset = getPreset(changes.presetId);
      if (!preset) return { ok: false, error: "Unknown rack preset." };
      rack.presetId = preset.id;
      presetIdProvided = true;
      if (changes.bonusPercent === undefined && preset.bonusPercent !== null) {
        rack.bonusPercent = preset.bonusPercent;
      }
    }

    if (changes.bonusPercent !== undefined) {
      const n = Number(changes.bonusPercent);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: "Rack bonus must be a non-negative number." };
      rack.bonusPercent = n;
      if (!presetIdProvided) rack.presetId = "custom";
    }

    return { ok: true, plan: next, rack };
  }

  function duplicateRack(plan, rackId) {
    const next = normalizePlan(plan);
    const source = findRack(next, rackId);
    if (!source) return { ok: false, error: "Rack not found." };
    if (next.racks.length >= MAX_RACKS) {
      return { ok: false, error: `A plan can hold at most ${MAX_RACKS} racks.` };
    }
    const existingIds = new Set(next.racks.map((rack) => rack.id));
    const id = nextUid("rack", existingIds);
    const usedUids = new Set();
    const miners = source.miners.map((miner) => {
      const uid = nextUid("m", usedUids);
      usedUids.add(uid);
      return { ...miner, uid };
    });
    const copied = normalizeRack(
      {
        id,
        name: `${source.name} copy`,
        bonusPercent: source.bonusPercent,
        capacity: source.capacity,
        presetId: source.presetId,
        miners,
      },
      next.racks.length
    );
    copied.id = id;
    next.racks.push(copied);
    next.selectedRackId = copied.id;
    return { ok: true, plan: next, rack: copied };
  }

  function setSelectedRack(plan, rackId) {
    const next = normalizePlan(plan);
    const rack = findRack(next, rackId);
    if (!rack) return { ok: false, error: "Rack not found." };
    next.selectedRackId = rack.id;
    return { ok: true, plan: next };
  }

  function setBudget(plan, value) {
    const next = normalizePlan(plan);
    if (value === null || value === undefined || value === "") {
      next.budgetRlt = null;
      return { ok: true, plan: next };
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: "Budget must be a non-negative number." };
    }
    next.budgetRlt = n;
    return { ok: true, plan: next };
  }

  function snapshotBaseline(plan, now) {
    const next = normalizePlan(plan);
    const savedAt = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    next.baseline = {
      savedAt,
      racks: normalizeRackList(JSON.parse(JSON.stringify(next.racks))),
    };
    return next;
  }

  function clearBaseline(plan) {
    const next = normalizePlan(plan);
    next.baseline = null;
    return next;
  }

  function compareToBaseline(plan) {
    const normalized = normalizePlan(plan);
    if (!normalized.baseline) return null;
    const current = computeRoomStats(normalized);
    const baseline = computeRoomStats({ racks: normalized.baseline.racks });
    const delta = {
      effectivePowerPh: current.effectivePowerPh - baseline.effectivePowerPh,
      rawPowerPh: current.rawPowerPh - baseline.rawPowerPh,
      cellsUsed: current.cellsUsed - baseline.cellsUsed,
      capacity: current.capacity - baseline.capacity,
      minerCount: current.minerCount - baseline.minerCount,
      effectivePowerPerCell: current.effectivePowerPerCell - baseline.effectivePowerPerCell,
      minerBonusSumPercent: current.minerBonusSumPercent - baseline.minerBonusSumPercent,
    };
    return {
      savedAt: normalized.baseline.savedAt,
      baseline,
      current,
      delta,
    };
  }

  /* --------------------------- serialization --------------------------- */

  function serializePlan(plan) {
    return JSON.stringify(normalizePlan(plan), null, 2);
  }

  function deserializePlan(text) {
    if (typeof text !== "string" || !text.trim()) {
      return { ok: false, error: "Paste plan JSON first." };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { ok: false, error: `Invalid JSON: ${error && error.message ? error.message : String(error)}` };
    }
    if (!isObject(parsed)) {
      return { ok: false, error: "Plan JSON must be an object." };
    }
    if (parsed.version !== undefined && Number(parsed.version) !== VERSION) {
      return { ok: false, error: `Unsupported plan version: ${String(parsed.version)}.` };
    }
    if (!Array.isArray(parsed.racks)) {
      return { ok: false, error: "Plan JSON must include a racks array." };
    }
    const check = validatePlan(parsed);
    if (!check.valid) {
      return { ok: false, error: `Invalid plan: ${check.errors[0]}`, errors: check.errors };
    }
    return { ok: true, plan: normalizePlan(parsed), warnings: check.warnings };
  }

  /* --------------------------- catalog search -------------------------- */

  function catalogMinerItems(items) {
    if (!Array.isArray(items)) return [];
    return items.filter((item) => {
      if (!isObject(item)) return false;
      const type = item.itemType || item.item_type;
      return type === "miner";
    });
  }

  function filterMiners(items, query, limit) {
    const list = catalogMinerItems(items);
    const rawQuery = typeof query === "string" ? query.trim().toLowerCase() : "";
    const tokens = rawQuery.split(/\s+/).filter(Boolean);
    const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : MINER_SEARCH_LIMIT;
    const matched = [];
    for (const item of list) {
      const name = typeof item.name === "string" ? item.name : "";
      const rarity = typeof item.rarity === "string" ? item.rarity : "";
      const level = Number.isFinite(Number(item.level)) && item.level !== null && item.level !== "" ? Number(item.level) : 0;
      const haystack = `${name} ${rarity} lv${level} level ${level} ${item.itemId || ""}`.toLowerCase();
      if (tokens.every((token) => haystack.includes(token))) matched.push(item);
      if (matched.length >= max) break;
    }
    return matched;
  }

  const api = {
    VERSION,
    DEFAULT_RACK_CAPACITY,
    MIN_RACK_CAPACITY,
    MAX_RACK_CAPACITY,
    MAX_RACKS,
    DEFAULT_WIDTH,
    MAX_WIDTH,
    MINER_SEARCH_LIMIT,
    RACK_PRESETS,
    getPreset,
    minerWidth,
    normalizeMiner,
    itemToMiner,
    normalizeRack,
    normalizeBaseline,
    defaultPlan,
    normalizePlan,
    validatePlan,
    computeRackStats,
    computeRoomStats,
    rackUsedCells,
    canPlaceMiner,
    findRack,
    addMiner,
    removeMiner,
    moveMiner,
    clearRack,
    addRack,
    removeRack,
    updateRack,
    duplicateRack,
    setSelectedRack,
    setBudget,
    snapshotBaseline,
    clearBaseline,
    compareToBaseline,
    serializePlan,
    deserializePlan,
    catalogMinerItems,
    filterMiners,
  };

  root.RollertoolsFeatureLogic = root.RollertoolsFeatureLogic || {};
  root.RollertoolsFeatureLogic.room = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
