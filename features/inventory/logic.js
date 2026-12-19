/*
 * Rollertools feature: inventory — pure logic helpers (Node-testable, no DOM/network).
 * Exported as CommonJS when available for tests; attached to
 * globalThis.RollertoolsFeatureLogic.inventory in the browser.
 *
 * Everything here is deterministic and side-effect free. DOM scanning, storage
 * and timers live in index.js.
 */
(function (root) {
  "use strict";

  const STORAGE_MANUAL_KEY = "inventorySummary";
  const STORAGE_ALERTS_KEY = "inventoryAlerts";

  /* ------------------------------ Helpers ------------------------------- */

  function toFiniteNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function trimString(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function itemKey(itemType, itemId) {
    return `${itemType}:${itemId}`;
  }

  function parseItemKey(key) {
    if (typeof key !== "string") return null;
    const idx = key.indexOf(":");
    if (idx <= 0 || idx === key.length - 1) return null;
    const itemType = key.slice(0, idx).trim().toLowerCase();
    const itemId = key.slice(idx + 1).trim();
    if (!itemType || !itemId) return null;
    return { itemType, itemId };
  }

  /** Accept camelCase or snake_case identity fields from catalog / DOM. */
  function normalizeIdentity(raw) {
    if (!raw || typeof raw !== "object") return null;
    const itemType = trimString(raw.itemType !== undefined ? raw.itemType : raw.item_type !== undefined ? raw.item_type : raw.type).toLowerCase();
    const itemId = trimString(raw.itemId !== undefined ? raw.itemId : raw.item_id !== undefined ? raw.item_id : raw.id);
    if (!itemType || !itemId) return null;
    return { itemType, itemId };
  }

  function normalizeQuantity(value, fallback = 1) {
    const n = toFiniteNumber(value);
    if (n === null) return fallback;
    return Math.min(1e9, Math.max(1, Math.floor(n)));
  }

  function nonNegativeQuantity(value) {
    const n = toFiniteNumber(value);
    if (n === null) return 0;
    return Math.min(1e9, Math.max(0, Math.floor(n)));
  }

  /** Parse a numeric timestamp or an ISO/date string; returns ms or null. */
  function normalizeTimestamp(value) {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
    if (typeof value === "string") {
      const text = value.trim();
      if (!text) return null;
      if (/^\d+$/.test(text)) {
        const n = Number(text);
        return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
      }
      const parsed = Date.parse(text);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
    return null;
  }

  /* --------------------------- Manual items ----------------------------- */

  function normalizeManualItem(raw) {
    const identity = normalizeIdentity(raw);
    if (!identity) return null;
    const quantity = normalizeQuantity(
      raw.quantity !== undefined ? raw.quantity : raw.qty !== undefined ? raw.qty : raw.count !== undefined ? raw.count : 1
    );
    return { itemType: identity.itemType, itemId: identity.itemId, quantity };
  }

  /** Normalize + merge duplicate manual entries by summing quantities. */
  function normalizeManualItems(list) {
    const source = Array.isArray(list)
      ? list
      : list && typeof list === "object" && Array.isArray(list.manualItems)
        ? list.manualItems
        : [];
    const merged = new Map();
    for (const raw of source) {
      const entry = normalizeManualItem(raw);
      if (!entry) continue;
      const key = itemKey(entry.itemType, entry.itemId);
      const existing = merged.get(key);
      if (existing) existing.quantity = Math.min(1e9, existing.quantity + entry.quantity);
      else merged.set(key, entry);
    }
    return Array.from(merged.values());
  }

  function upsertManualItem(items, rawEntry, options = {}) {
    const entry = normalizeManualItem(rawEntry);
    const list = normalizeManualItems(items);
    if (!entry) return list;
    const replace = options && options.replace === true;
    const key = itemKey(entry.itemType, entry.itemId);
    const index = list.findIndex((item) => itemKey(item.itemType, item.itemId) === key);
    if (index >= 0) {
      if (replace) list[index] = entry;
      else list[index] = { ...list[index], quantity: Math.min(1e9, list[index].quantity + entry.quantity) };
    } else {
      list.push(entry);
    }
    return list;
  }

  function removeManualItem(items, itemType, itemId) {
    const key = itemKey(String(itemType || "").toLowerCase(), String(itemId || ""));
    return normalizeManualItems(items).filter((item) => itemKey(item.itemType, item.itemId) !== key);
  }

  /**
   * Merge scanned page cards (one entry per card, or explicit quantity) with
   * persisted manual catalog items. Quantities for the same item add together.
   */
  function mergeInventoryEntries(scannedItems, manualItems) {
    const combined = new Map();
    const ensure = (identity) => {
      const key = itemKey(identity.itemType, identity.itemId);
      let entry = combined.get(key);
      if (!entry) {
        entry = {
          itemType: identity.itemType,
          itemId: identity.itemId,
          quantity: 0,
          scannedQuantity: 0,
          manualQuantity: 0,
        };
        combined.set(key, entry);
      }
      return entry;
    };

    for (const raw of Array.isArray(scannedItems) ? scannedItems : []) {
      const identity = normalizeIdentity(raw);
      if (!identity) continue;
      const qty = normalizeQuantity(raw.quantity !== undefined ? raw.quantity : raw.qty !== undefined ? raw.qty : 1);
      const entry = ensure(identity);
      entry.scannedQuantity = Math.min(1e9, entry.scannedQuantity + qty);
    }
    for (const manual of normalizeManualItems(manualItems)) {
      const entry = ensure(manual);
      entry.manualQuantity = Math.min(1e9, entry.manualQuantity + manual.quantity);
    }
    for (const entry of combined.values()) entry.quantity = Math.min(1e9, entry.scannedQuantity + entry.manualQuantity);
    return Array.from(combined.values());
  }

  /* ------------------------- Inventory summary -------------------------- */

  function extractPriceRlt(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    }
    if (typeof value === "object") {
      const direct = toFiniteNumber(value.priceRlt !== undefined ? value.priceRlt : value.price);
      if (direct !== null && direct >= 0) return direct;
      const micro = toFiniteNumber(value.priceMicro);
      if (micro !== null && micro >= 0) return micro / 1000000;
    }
    return null;
  }

  function round(value, digits = 6) {
    const n = toFiniteNumber(value);
    if (n === null) return null;
    const factor = 10 ** digits;
    return Math.round((n + Number.EPSILON) * factor) / factor;
  }

  function duplicateGroupKey(name, level) {
    return `${String(name || "").trim().toLowerCase()}\u0000${Number(level) || 0}`;
  }

  /** Groups with the same name and level and total quantity >= 2 are mergeable. */
  function findDuplicates(items) {
    const groups = new Map();
    for (const raw of Array.isArray(items) ? items : []) {
      if (!raw || typeof raw !== "object") continue;
      const name = trimString(raw.name) || trimString(raw.itemId) || trimString(raw.item_id);
      if (!name) continue;
      const levelNum = toFiniteNumber(raw.level);
      const level = levelNum === null ? 0 : Math.trunc(levelNum);
      const quantity = normalizeQuantity(
        raw.quantity !== undefined ? raw.quantity : raw.qty !== undefined ? raw.qty : 1
      );
      const groupKey = duplicateGroupKey(name, level);
      let group = groups.get(groupKey);
      if (!group) {
        group = { name, level, quantity: 0, itemKeys: [] };
        groups.set(groupKey, group);
      }
      group.quantity += quantity;
      const identity = normalizeIdentity(raw);
      if (identity) {
        const key = itemKey(identity.itemType, identity.itemId);
        if (!group.itemKeys.includes(key)) group.itemKeys.push(key);
      }
    }
    return Array.from(groups.values())
      .filter((group) => group.quantity >= 2)
      .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name) || a.level - b.level);
  }

  function lookupAsk(itemType, itemId, getAsk, askMap) {
    if (typeof getAsk === "function") {
      try {
        const value = extractPriceRlt(getAsk(itemType, itemId));
        if (value !== null) return value;
      } catch (_error) {
        /* ignore resolver errors */
      }
    }
    if (askMap) {
      const key = itemKey(itemType, itemId);
      try {
        if (typeof askMap === "function") return extractPriceRlt(askMap(itemType, itemId));
        if (typeof askMap.get === "function") {
          const value = askMap.get(key);
          if (value !== undefined) return extractPriceRlt(value);
          const byType = askMap.get(itemId);
          if (byType !== undefined) return extractPriceRlt(byType);
        } else if (Object.prototype.hasOwnProperty.call(askMap, key)) {
          return extractPriceRlt(askMap[key]);
        }
      } catch (_error) {
        return null;
      }
    }
    return null;
  }

  /**
   * Compute the inventory summary from normalized/raw item entries.
   *
   * options.getAsk(itemType, itemId) -> number | { priceRlt, priceMicro } | null
   * options.askByKey / options.prices -> map/object/function of live asks
   * Items may also carry an explicit priceRlt/ask (used by tests / callers).
   *
   * Valuation is partial and never fabricated: unpriced items stay unpriced
   * and are counted separately.
   */
  function computeInventorySummary(items, options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    const getAsk = typeof opts.getAsk === "function" ? opts.getAsk : typeof opts.getBestAsk === "function" ? opts.getBestAsk : null;
    const askMap = opts.askByKey || opts.prices || opts.asks || null;
    const rows = [];

    for (const raw of Array.isArray(items) ? items : []) {
      if (!raw || typeof raw !== "object") continue;
      const identity = normalizeIdentity(raw);
      if (!identity) continue;

      const quantity = normalizeQuantity(
        raw.quantity !== undefined ? raw.quantity : raw.qty !== undefined ? raw.qty : 1
      );
      const name = trimString(raw.name) || identity.itemId;
      const levelNum = toFiniteNumber(raw.level);
      const level = levelNum === null ? 0 : Math.trunc(levelNum);
      const rarity = trimString(raw.rarity) || "Unknown";

      const power = toFiniteNumber(raw.power);
      let powerPh = toFiniteNumber(raw.powerPh);
      if (powerPh === null && power !== null) powerPh = power / 1000000;
      if (powerPh !== null && powerPh < 0) powerPh = null;
      const safePower = power !== null && power >= 0 ? power : null;

      let bonusPercent = toFiniteNumber(raw.bonusPercent !== undefined ? raw.bonusPercent : raw.bonus);
      if (bonusPercent !== null && bonusPercent < 0) bonusPercent = null;

      let priceRlt = lookupAsk(identity.itemType, identity.itemId, getAsk, askMap);
      if (priceRlt === null) {
        priceRlt = extractPriceRlt(raw.priceRlt !== undefined ? raw.priceRlt : raw.ask);
      }

      const totalPowerPh = powerPh !== null ? powerPh * quantity : null;
      const totalBonusPercent = bonusPercent !== null ? bonusPercent * quantity : null;
      const rltPerPh =
        priceRlt !== null && powerPh !== null && powerPh > 0 ? priceRlt / powerPh : null;
      const rltPerPercent =
        priceRlt !== null && bonusPercent !== null && bonusPercent > 0 ? priceRlt / bonusPercent : null;

      rows.push({
        key: itemKey(identity.itemType, identity.itemId),
        itemType: identity.itemType,
        itemId: identity.itemId,
        name,
        level,
        rarity,
        quantity,
        power: safePower,
        powerPh,
        bonusPercent,
        priceRlt,
        priced: priceRlt !== null,
        totalPowerPh,
        totalBonusPercent,
        rltPerPh,
        rltPerPercent,
        scannedQuantity: nonNegativeQuantity(raw.scannedQuantity),
        manualQuantity: nonNegativeQuantity(raw.manualQuantity),
        duplicateCount: 0,
        isDuplicate: false,
      });
    }

    // Duplicate / mergeable groups (same name + level, total quantity >= 2).
    const duplicateGroups = findDuplicates(rows);
    const duplicateCounts = new Map();
    for (const group of duplicateGroups) {
      duplicateCounts.set(duplicateGroupKey(group.name, group.level), group.quantity);
    }
    for (const row of rows) {
      const count = duplicateCounts.get(duplicateGroupKey(row.name, row.level)) || 0;
      row.duplicateCount = count;
      row.isDuplicate = count >= 2;
    }

    let totalCount = 0;
    let totalPowerPh = 0;
    let totalBonusPercent = 0;
    let estimatedValueRlt = 0;
    let pricedItems = 0;
    let unpricedItems = 0;
    let pricedQuantity = 0;
    let unpricedQuantity = 0;

    const rarityMap = new Map();
    for (const row of rows) {
      totalCount += row.quantity;
      if (row.totalPowerPh !== null) totalPowerPh += row.totalPowerPh;
      if (row.totalBonusPercent !== null) totalBonusPercent += row.totalBonusPercent;
      if (row.priceRlt !== null) {
        pricedItems += 1;
        pricedQuantity += row.quantity;
        estimatedValueRlt += row.priceRlt * row.quantity;
      } else {
        unpricedItems += 1;
        unpricedQuantity += row.quantity;
      }
      let rarityEntry = rarityMap.get(row.rarity);
      if (!rarityEntry) {
        rarityEntry = { rarity: row.rarity, count: 0, quantity: 0, powerPh: 0 };
        rarityMap.set(row.rarity, rarityEntry);
      }
      rarityEntry.count += 1;
      rarityEntry.quantity += row.quantity;
      if (row.totalPowerPh !== null) rarityEntry.powerPh += row.totalPowerPh;
    }

    const rarityDistribution = {};
    for (const [rarity, entry] of rarityMap) {
      rarityDistribution[rarity] = {
        count: entry.count,
        quantity: entry.quantity,
        powerPh: entry.powerPh,
        powerShare: totalPowerPh > 0 ? entry.powerPh / totalPowerPh : 0,
      };
    }

    const averageBonusPercent = totalCount > 0 ? totalBonusPercent / totalCount : 0;
    const uniqueCount = rows.length;

    return {
      rows,
      totalCount,
      uniqueMiners: uniqueCount,
      uniqueItems: uniqueCount,
      totalPowerPh,
      totalBonusPercent,
      averageBonusPercent,
      duplicateGroups,
      duplicateGroupCount: duplicateGroups.length,
      mergeableItemCount: duplicateGroups.reduce((sum, group) => sum + group.quantity, 0),
      estimatedValueRlt: pricedItems > 0 ? round(estimatedValueRlt, 6) : null,
      pricedItems,
      unpricedItems,
      pricedQuantity,
      unpricedQuantity,
      pricing: {
        totalItems: uniqueCount,
        pricedItems,
        unpricedItems,
        pricedQuantity,
        unpricedQuantity,
        complete: uniqueCount > 0 && unpricedItems === 0,
      },
      rarityDistribution,
    };
  }

  /* --------------------------- Alerts state ----------------------------- */

  function normalizeWatchItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    const identity = normalizeIdentity(raw);
    if (!identity) return null;
    const targetRlt = toFiniteNumber(
      raw.targetRlt !== undefined ? raw.targetRlt : raw.target !== undefined ? raw.target : raw.targetPrice
    );
    if (targetRlt === null || targetRlt <= 0) return null;
    const triggeredAt = normalizeTimestamp(raw.triggeredAt);
    let triggeredPrice = toFiniteNumber(raw.triggeredPrice);
    if (triggeredPrice !== null && triggeredPrice < 0) triggeredPrice = null;
    const id = trimString(raw.id) || `watch-${identity.itemType}-${identity.itemId}`;
    return {
      id,
      itemType: identity.itemType,
      itemId: identity.itemId,
      targetRlt,
      triggeredAt: triggeredAt,
      triggeredPrice: triggeredAt !== null && triggeredPrice !== null ? triggeredPrice : null,
    };
  }

  function normalizeWatchlist(list) {
    const merged = new Map();
    for (const raw of Array.isArray(list) ? list : []) {
      const entry = normalizeWatchItem(raw);
      if (!entry) continue;
      const key = itemKey(entry.itemType, entry.itemId);
      if (merged.has(key)) {
        // Keep a triggered entry over an unarmed duplicate from storage.
        const existing = merged.get(key);
        if (entry.triggeredAt && !existing.triggeredAt) merged.set(key, entry);
      } else {
        merged.set(key, entry);
      }
    }
    return Array.from(merged.values());
  }

  function normalizeReminder(raw) {
    if (!raw || typeof raw !== "object") return null;
    const label = trimString(raw.label !== undefined ? raw.label : raw.title !== undefined ? raw.title : raw.text);
    if (!label) return null;
    const dueAt = normalizeTimestamp(raw.dueAt !== undefined ? raw.dueAt : raw.due !== undefined ? raw.due : raw.at);
    if (dueAt === null) return null;
    const notifiedAt = normalizeTimestamp(raw.notifiedAt);
    const safeLabel = label.slice(0, 200);
    const id =
      trimString(raw.id) ||
      `rem-${dueAt}-${safeLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "reminder"}`;
    return { id, label: safeLabel, dueAt, notifiedAt };
  }

  function normalizeReminders(list) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const entry = normalizeReminder(raw);
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
    return out;
  }

  function normalizeAlertsState(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      notificationsEnabled: src.notificationsEnabled === true,
      watchlist: normalizeWatchlist(src.watchlist),
      reminders: normalizeReminders(src.reminders),
    };
  }

  /* --------------------------- Price alerts ----------------------------- */

  /**
   * Evaluate a single watch item against the current live ask price.
   * A triggered alert stays triggered (persisted triggeredAt) until re-armed,
   * so it never re-notifies continuously while the price remains low.
   */
  function evaluatePriceAlert(watch, askPriceRlt, now = Date.now()) {
    const item = watch && typeof watch === "object" ? watch : {};
    const targetRlt = toFiniteNumber(
      item.targetRlt !== undefined ? item.targetRlt : item.target !== undefined ? item.target : item.targetPrice
    );
    const priceRlt = toFiniteNumber(askPriceRlt);
    const triggeredAt = normalizeTimestamp(item.triggeredAt);
    const base = {
      targetRlt,
      priceRlt: priceRlt !== null && priceRlt >= 0 ? priceRlt : null,
      triggeredAt,
    };
    if (priceRlt === null || priceRlt < 0) {
      return {
        ...base,
        status: triggeredAt ? "triggered" : "no-price",
        triggered: Boolean(triggeredAt),
        newlyTriggered: false,
      };
    }
    if (targetRlt === null || targetRlt <= 0) {
      return { ...base, status: "invalid", triggered: Boolean(triggeredAt), newlyTriggered: false };
    }
    if (triggeredAt) {
      return { ...base, status: "triggered", triggered: true, newlyTriggered: false };
    }
    if (priceRlt <= targetRlt) {
      const nowMs = toFiniteNumber(now) === null ? Date.now() : Math.trunc(Number(now));
      return {
        ...base,
        triggeredAt: nowMs,
        status: "triggered",
        triggered: true,
        newlyTriggered: true,
      };
    }
    return { ...base, status: "watching", triggered: false, newlyTriggered: false };
  }

  /**
   * Batch-evaluate a watchlist. `getAsk(itemType, itemId)` returns a price,
   * an ask object, or null. Returns the updated watchlist (with triggeredAt /
   * triggeredPrice persisted for newly fired alerts) and the fired alerts.
   */
  function evaluatePriceAlerts(watchlist, getAsk, now = Date.now()) {
    const normalized = normalizeWatchlist(watchlist);
    const updated = [];
    const triggered = [];
    for (const watch of normalized) {
      let rawAsk = null;
      if (typeof getAsk === "function") {
        try {
          rawAsk = getAsk(watch.itemType, watch.itemId);
        } catch (_error) {
          rawAsk = null;
        }
      }
      const priceRlt = extractPriceRlt(rawAsk);
      const result = evaluatePriceAlert(watch, priceRlt, now);
      if (result.newlyTriggered) {
        const next = {
          ...watch,
          triggeredAt: result.triggeredAt,
          triggeredPrice: priceRlt,
        };
        updated.push(next);
        triggered.push({ watch: next, priceRlt, targetRlt: next.targetRlt, triggeredAt: result.triggeredAt });
      } else {
        updated.push(watch);
      }
    }
    return { watchlist: updated, triggered };
  }

  /* ----------------------------- Reminders ------------------------------ */

  /**
   * Evaluate reminders against `now`. Status is upcoming / due (exactly at
   * dueAt) / overdue; `isDue` is true for both due and overdue. Only reminders
   * that are due and have no persisted notifiedAt get shouldNotify=true.
   */
  function evaluateReminders(reminders, now = Date.now()) {
    const nowMs = toFiniteNumber(now) === null ? Date.now() : Math.trunc(Number(now));
    return normalizeReminders(reminders).map((reminder) => {
      const remainingMs = reminder.dueAt - nowMs;
      const isDue = remainingMs <= 0;
      const status = remainingMs > 0 ? "upcoming" : remainingMs === 0 ? "due" : "overdue";
      return {
        ...reminder,
        remainingMs,
        status,
        isDue,
        isOverdue: remainingMs < 0,
        notified: Boolean(reminder.notifiedAt),
        shouldNotify: isDue && !reminder.notifiedAt,
      };
    });
  }

  function formatDuration(ms) {
    const n = toFiniteNumber(ms);
    if (n === null) return "—";
    const totalSeconds = Math.floor(Math.abs(n) / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  }

  const api = {
    STORAGE_MANUAL_KEY,
    STORAGE_ALERTS_KEY,
    toFiniteNumber,
    itemKey,
    parseItemKey,
    normalizeIdentity,
    normalizeQuantity,
    normalizeTimestamp,
    normalizeManualItem,
    normalizeManualItems,
    upsertManualItem,
    removeManualItem,
    mergeInventoryEntries,
    extractPriceRlt,
    findDuplicates,
    computeInventorySummary,
    normalizeWatchItem,
    normalizeWatchlist,
    normalizeReminder,
    normalizeReminders,
    normalizeAlertsState,
    evaluatePriceAlert,
    evaluatePriceAlerts,
    evaluateReminders,
    formatDuration,
  };

  root.RollertoolsFeatureLogic = root.RollertoolsFeatureLogic || {};
  root.RollertoolsFeatureLogic.inventory = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
