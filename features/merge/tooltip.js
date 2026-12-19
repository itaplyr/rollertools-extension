/*
 * Rollertools feature: merge info hover tooltip.
 *
 * When the pointer rests on a miner image / marketplace card / miner link for
 * one second, show a lightweight merge ladder table next to the pointer using
 * the cached catalog and the saved Merge tab recipe/discount (editable
 * estimates). Controlled by Interface -> "Merge info hover tooltip".
 */
(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  const ui = globalThis.RollertoolsUI;
  const api = globalThis.RollertoolsApi;
  const catalog = globalThis.RollertoolsCatalog || null;
  const market = globalThis.RollertoolsMarket || null;
  const logic = globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.merge;
  function getPageLogic() {
    return (globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.pageButtons) || null;
  }
  if (!core || !ui || !api || !catalog || !logic) return;

  const HOVER_DELAY_MS = 1000;
  const INTERFACE_DEFAULTS = Object.freeze({
    rewardPowerFormatting: true,
    roomCalculatorButton: true,
    inventoryStatsButton: true,
    leagueInfoButton: true,
    mergeTooltip: true,
  });

  let started = false;
  let enabled = true;
  let mergeState = logic.defaultState();
  let tooltipEl = null;
  let hoverTimer = null;
  let hoverKey = null;
  let hoverIdentity = null;
  let pointer = { x: 0, y: 0 };
  let groupsCache = null;
  let groupsCacheKey = "";
  let mergetipFrame = null;

  function normalizeInterfaceSettings(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const out = {};
    for (const [key, fallback] of Object.entries(INTERFACE_DEFAULTS)) {
      out[key] = typeof src[key] === "boolean" ? src[key] : fallback;
    }
    return out;
  }

  function tooltipEnabledFromSettings(raw) {
    const settings = normalizeInterfaceSettings(raw);
    const pageLogic = getPageLogic();
    if (pageLogic && typeof pageLogic.shouldShowMergeTooltip === "function") {
      return pageLogic.shouldShowMergeTooltip(settings, {
        pathname: location.pathname,
        hash: location.hash,
      });
    }
    return settings.mergeTooltip;
  }

  function hubActive() {
    const pageLogic = getPageLogic();
    if (pageLogic && typeof pageLogic.isHubRoute === "function") {
      return pageLogic.isHubRoute(location.pathname, location.hash);
    }
    return Boolean(document.querySelector(".content[data-rollertools-active]"));
  }

  function cancelHover() {
    if (hoverTimer) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    hoverKey = null;
    hoverIdentity = null;
    hideTooltip();
  }

  function hideTooltip() {
    if (tooltipEl) {
      tooltipEl.remove();
      tooltipEl = null;
    }
  }

  /* ------------------------------ identity ------------------------------ */

  function imageBasename(url) {
    if (!url) return null;
    try {
      if (typeof core.imageBasename === "function") return core.imageBasename(String(url));
    } catch (_error) {
      /* fall through */
    }
    const base = String(url).split("?")[0].split("#")[0].split("/").pop() || "";
    return base.replace(/\.[a-z0-9]+$/i, "").toLowerCase() || null;
  }

  function minerItemById(itemId) {
    if (!itemId) return null;
    try {
      if (typeof catalog.getItem === "function") {
        const hit = catalog.getItem("miner", itemId);
        if (hit && (hit.itemType === "miner" || !hit.itemType)) return hit;
      }
      if (typeof catalog.getById === "function") {
        const hit = catalog.getById(itemId, "miner");
        if (hit && (hit.itemType === "miner" || !hit.itemType)) return hit;
      }
    } catch (_error) {
      /* ignore */
    }
    return null;
  }

  function minerItemFromImageUrl(url) {
    const name = imageBasename(url);
    if (!name) return null;
    try {
      if (typeof catalog.getByImageName === "function") {
        const hit = catalog.getByImageName(name);
        if (hit && hit.itemType === "miner") return hit;
      }
      if (typeof catalog.listItems === "function") {
        const wanted = name.toLowerCase();
        const hit = catalog.listItems("miner").find((item) => imageBasename(item.imageUrl) === wanted);
        if (hit) return hit;
      }
      if (typeof catalog.resolveIdentity === "function") {
        const resolved = catalog.resolveIdentity({ imageUrl: url });
        if (resolved && resolved.item && resolved.item.itemType === "miner") return resolved.item;
      }
    } catch (_error) {
      /* ignore */
    }
    return null;
  }

  function parseMinerHref(href) {
    if (!href) return null;
    let itemId = null;
    try {
      const ref = core.parseMarketplaceItemRef ? core.parseMarketplaceItemRef(href) : null;
      if (ref && ref.itemType === "miner" && ref.itemId) itemId = ref.itemId;
    } catch (_error) {
      /* ignore */
    }
    if (!itemId) {
      const m = /\/marketplace\/buy\/miner\/([^/?#]+)/i.exec(String(href));
      if (m) itemId = decodeURIComponent(m[1]);
    }
    return itemId ? minerItemById(itemId) : null;
  }

  function resolveFromElement(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.closest && el.closest(".rt-inline-inventory-stats, .rt-merge-tip")) return null;
    if (el.closest && el.closest("#rollertools-page")) return null;

    if (el.tagName === "IMG") {
      const item = minerItemFromImageUrl(el.currentSrc || el.src || el.getAttribute("data-src"));
      if (item) return item;
    }

    const attrHost = el.closest && el.closest("[data-item-id], [data-itemid]");
    if (attrHost) {
      const type = (
        attrHost.getAttribute("data-item-type") ||
        attrHost.getAttribute("data-itemtype") ||
        attrHost.getAttribute("data-type") ||
        "miner"
      ).toLowerCase();
      if (type === "miner" || type === "") {
        const id = attrHost.getAttribute("data-item-id") || attrHost.getAttribute("data-itemid");
        const item = minerItemById(id);
        if (item) return item;
      }
    }

    const link = el.closest && el.closest('a[href*="/marketplace/buy/miner/"]');
    if (link) {
      const item = parseMinerHref(link.getAttribute("href"));
      if (item) return item;
    }

    // Marketplace cards / miner cards: hover on child text or wrapper. Keep
    // the search limited to nearby card-like containers to avoid resolving
    // unrelated images in huge page sections.
    let cur = el;
    for (let depth = 0; cur && cur !== document.body && depth < 5; depth += 1, cur = cur.parentElement) {
      if (cur.closest && cur.closest("#rollertools-page, .rt-inline-inventory-stats")) return null;
      if (cur.tagName === "A" && cur.getAttribute("href")) {
        const linked = parseMinerHref(cur.getAttribute("href"));
        if (linked) return linked;
      }
      const classText = String(cur.className || "");
      const cardLike =
        cur.matches &&
        (cur.matches("a.marketplace-buy-item-card, .marketplace-buy-item-card, [class*='miner'], [class*='item-card'], [class*='inventory-item'], [class*='storage-item']") ||
          /card|item|miner|marketplace|inventory|storage|collection|slot|cell/i.test(classText));
      if (!cardLike) continue;
      if ((cur.textContent || "").length > 400) continue;
      const img = cur.querySelector && cur.querySelector("img");
      if (img) {
        const item = minerItemFromImageUrl(img.currentSrc || img.src || img.getAttribute("data-src"));
        if (item) return item;
      }
      const linkInside = cur.querySelector && cur.querySelector('a[href*="/marketplace/buy/miner/"]');
      if (linkInside) {
        const item = parseMinerHref(linkInside.getAttribute("href"));
        if (item) return item;
      }
    }
    return null;
  }

  /* ------------------------------- catalog ------------------------------ */

  function catalogCacheKey() {
    try {
      const s = catalog.getState ? catalog.getState() : null;
      if (!s) return "";
      return `${s.version || ""}|${s.updatedAt || ""}|${s.count || 0}|${s.fetchedAt || 0}|${s.loaded ? 1 : 0}`;
    } catch (_error) {
      return "";
    }
  }

  function getMinerGroups() {
    const key = catalogCacheKey();
    if (groupsCache && groupsCacheKey === key) return groupsCache;
    let items = [];
    try {
      items = catalog.listItems ? catalog.listItems("miner") : [];
    } catch (_error) {
      items = [];
    }
    groupsCache = logic.groupMiners(items);
    groupsCacheKey = key;
    return groupsCache;
  }

  function groupForItem(item) {
    if (!item) return null;
    const groups = getMinerGroups();
    const wantedName = String(item.name || "").trim().toLowerCase();
    for (const group of groups) {
      if (wantedName && group.name.toLowerCase() === wantedName) return group;
      if (group.levels.some((level) => level.itemId && level.itemId === item.itemId)) return group;
    }
    return null;
  }

  /* ------------------------------ rendering ----------------------------- */

  function formatCost(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    if (Number(value) === 0) return "—";
    return logic.formatRlt(value);
  }

  function formatPerPh(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    if (typeof logic.formatRltPerPh === "function") return logic.formatRltPerPh(value);
    return core.formatRatio ? core.formatRatio(value, "ph") : `${value}`;
  }

  function formatPercent(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    if (typeof logic.formatPercent === "function") return logic.formatPercent(value);
    return `${Number(value.toFixed(4))}%`;
  }

  const ROMAN_BY_RARITY = Object.freeze({
    Common: "I",
    Uncommon: "II",
    Rare: "III",
    Epic: "IV",
    Legendary: "V",
    Unreal: "VI",
  });

  function formatPowerUnit(powerPh) {
    const ph = Number(powerPh);
    if (!Number.isFinite(ph) || ph < 0) return "—";
    let value;
    let unit;
    if (ph >= 1000) {
      value = ph / 1000;
      unit = "EH/s";
    } else if (ph >= 1) {
      value = ph;
      unit = "PH/s";
    } else if (ph >= 0.001) {
      value = ph * 1000;
      unit = "TH/s";
    } else {
      value = ph * 1e6;
      unit = "GH/s";
    }
    return `${String(Number(value.toPrecision(3)))} ${unit}`;
  }

  function partImageForRarity(rarity) {
    try {
      if (!catalog.listItems || !logic.findPartComponent) return null;
      const parts = catalog.listItems("mutation_component");
      const component = logic.findPartComponent(parts, rarity);
      return component && component.imageUrl ? component.imageUrl : null;
    } catch (_error) {
      return null;
    }
  }

  const ROW_COLOR_BY_RARITY = Object.freeze({
    Common: "common",
    Uncommon: "uncommon",
    Rare: "rare",
    Epic: "epic",
    Legendary: "legendary",
    Unreal: "unreal",
  });

  function fmtRltCost(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    const n = Number(value);
    if (n === 0) return "0 RLT";
    return typeof logic.formatRlt === "function" ? logic.formatRlt(n) : `${n} RLT`;
  }

  function fmtPowerRatio(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    const n = Number(value);
    let text;
    if (n === 0) text = "0";
    else if (Math.abs(n) >= 1) text = n.toFixed(2);
    else text = String(Number(n.toPrecision(2)));
    return `${text} RLT`;
  }

  function parseRltNumber(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    const n = Number(value);
    if (n === 0) return "0";
    return String(Number(n.toPrecision(4)));
  }

  function buildCostBox(value) {
    const box = document.createElement("span");
    box.className = "rt-merge-tip__cost-box";
    const amount = document.createElement("span");
    amount.textContent = parseRltNumber(value);
    const unit = document.createElement("small");
    unit.textContent = "RLT";
    box.append(amount, unit);
    return box;
  }

  function livePartCostResolver() {
    let partItems = [];
    try {
      partItems = catalog.listItems ? catalog.listItems("mutation_component") : [];
    } catch (_error) {
      partItems = [];
    }
    if (!market || typeof market.getBook !== "function" || typeof logic.cheapestPartsCost !== "function") {
      return null;
    }
    return ({ partRarity, parts }) => {
      if (!partRarity || !parts) return null;
      const component = logic.findPartComponent(partItems, partRarity);
      if (!component || !component.itemId) return null;
      const book = market.getBook("mutation_component", component.itemId, "RLT");
      if (!book || !Array.isArray(book.levels)) return null;
      const cost = logic.cheapestPartsCost(book.levels, parts);
      if (!cost || !cost.complete) return null;
      return { costRlt: cost.costRlt, filled: cost.filled, need: cost.need, component };
    };
  }

  function buildTooltip(item, group) {
    const ladder = logic.computeMergeLadder(group.levels, {
      recipe: mergeState.recipe,
      discountPercent: mergeState.discountPercent,
      partCostFor: livePartCostResolver(),
    });
    if (!ladder || !ladder.rows || !ladder.rows.length) return null;

    const rows = ladder.rows.filter((row) => !row.isBase);
    const displayRows = rows.length ? rows : ladder.rows;

    const tip = document.createElement("div");
    tip.className = "rt-merge-tip";
    tip.setAttribute("role", "tooltip");

    const banner = document.createElement("div");
    banner.className = "rt-merge-tip__banner";
    banner.textContent =
      "Recommended ratios: Power <10 per Eh and Crypto <0.45$ per Ph. Always prioritize the minimum.";
    tip.appendChild(banner);

    const wrap = document.createElement("div");
    wrap.className = "rt-merge-tip__table-wrap";
    const table = document.createElement("table");
    table.className = "rt-merge-tip__table";

    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of [
      "LVL",
      "PARTS",
      "COST OF ALL PIECES",
      "MERGE FEE",
      "PARTS + FEE",
      "POWER",
      "BONUS",
      "FINAL COST",
      "POWER RATIO",
    ]) {
      const th = document.createElement("th");
      th.textContent = label;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    const currentLevel = item.level !== undefined && item.level !== null ? Number(item.level) : null;
    const currentId = item.itemId || null;

    for (const row of displayRows) {
      const tr = document.createElement("tr");
      const rarity = row.rarity || logic.rarityForLevel(row.level) || "Common";
      tr.className = `rt-merge-tip__row rt-merge-tip__row--${ROW_COLOR_BY_RARITY[rarity] || "common"}`;
      if ((currentId && row.itemId === currentId) || (currentLevel !== null && row.level === currentLevel)) {
        tr.classList.add("is-current");
      }
      if (row.recommended) tr.classList.add("is-best");
      const roman = ROMAN_BY_RARITY[rarity] || String(row.level + 1);

      // LVL
      const lvlTd = document.createElement("td");
      lvlTd.className = "rt-merge-tip__cell-lvl";
      const lvlBadge = document.createElement("span");
      lvlBadge.className = "rt-merge-tip__lvl-badge";
      lvlBadge.textContent = roman;
      lvlBadge.title = rarity;
      lvlTd.appendChild(lvlBadge);

      // PARTS (icon + x count)
      const partsTd = document.createElement("td");
      partsTd.className = "rt-merge-tip__cell-parts";
      if (row.recipe) {
        const stack = document.createElement("span");
        stack.className = "rt-merge-tip__parts-stack";
        const count = document.createElement("span");
        count.className = "rt-merge-tip__parts-count";
        count.textContent = `x${row.recipe.parts}`;
        stack.appendChild(count);
        const partIcon = partImageForRarity(row.recipe.partRarity);
        if (partIcon) {
          const img = document.createElement("img");
          img.className = "rt-merge-tip__part-icon";
          img.src = partIcon;
          img.alt = `${row.recipe.partRarity} part`;
          img.width = 34;
          img.height = 34;
          stack.appendChild(img);
        } else {
          const label = document.createElement("span");
          label.className = "rt-merge-tip__part-fallback";
          label.textContent = row.recipe.partRarity;
          stack.appendChild(label);
        }
        partsTd.appendChild(stack);
      } else {
        partsTd.textContent = "—";
      }

      const costPiecesTd = document.createElement("td");
      costPiecesTd.className = "rt-merge-tip__cell-box";
      costPiecesTd.appendChild(buildCostBox(row.isBase ? 0 : row.partCost));

      const feeTd = document.createElement("td");
      feeTd.className = "rt-merge-tip__cell-strong";
      feeTd.textContent = row.isBase ? "—" : fmtRltCost(row.mergeFee);

      const partsFeeTd = document.createElement("td");
      partsFeeTd.className = "rt-merge-tip__cell-strong";
      partsFeeTd.textContent = row.isBase ? "—" : fmtRltCost(row.totalCost);

      const powerTd = document.createElement("td");
      powerTd.className = "rt-merge-tip__cell-strong";
      powerTd.textContent = formatPowerUnit(row.powerPh);

      const bonusTd = document.createElement("td");
      bonusTd.className = "rt-merge-tip__cell-strong";
      bonusTd.textContent = formatPercent(row.bonusPercent);

      const finalTd = document.createElement("td");
      finalTd.className = "rt-merge-tip__cell-strong";
      finalTd.textContent = row.isBase ? "—" : fmtRltCost(row.cumulativeCost);

      const ratioTd = document.createElement("td");
      ratioTd.className = "rt-merge-tip__cell-ratio";
      const ratioValue =
        !row.isBase && row.powerPh !== null && row.powerPh > 0
          ? row.cumulativeCost / (row.powerPh / 1000)
          : null;
      ratioTd.textContent = fmtPowerRatio(ratioValue);

      tr.append(
        lvlTd,
        partsTd,
        costPiecesTd,
        feeTd,
        partsFeeTd,
        powerTd,
        bonusTd,
        finalTd,
        ratioTd
      );
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    tip.appendChild(wrap);
    return tip;
  }

  function positionTooltip() {
    if (!tooltipEl) return;
    const pad = 12;
    const gap = 18;
    const rect = tooltipEl.getBoundingClientRect();
    let left = pointer.x + gap;
    let top = pointer.y + gap;
    if (left + rect.width > window.innerWidth - pad) left = pointer.x - rect.width - gap;
    if (left < pad) left = pad;
    if (top + rect.height > window.innerHeight - pad) top = pointer.y - rect.height - gap;
    if (top < pad) top = pad;
    tooltipEl.style.left = `${Math.round(left)}px`;
    tooltipEl.style.top = `${Math.round(top)}px`;
  }

  function showTooltipFor(item) {
    if (!enabled || hubActive() || !item) return;
    const group = groupForItem(item);
    if (!group) return;
    const tip = buildTooltip(item, group);
    if (!tip) return;
    hideTooltip();
    tooltipEl = tip;
    document.body.appendChild(tip);
    positionTooltip();
  }

  /* ------------------------------- events ------------------------------- */

  function onPointerMove(event) {
    pointer = { x: event.clientX, y: event.clientY };
    if (tooltipEl) positionTooltip();
  }

  function onMouseOver(event) {
    if (!enabled || hubActive()) {
      cancelHover();
      return;
    }
    const item = resolveFromElement(event.target);
    if (!item) {
      if (hoverKey !== null || tooltipEl) cancelHover();
      return;
    }
    const key = `${item.itemType}:${item.itemId}`;
    pointer = { x: event.clientX, y: event.clientY };
    if (key === hoverKey) {
      // Still on the same miner (possibly a child element): keep the pending
      // timer / visible tooltip.
      if (hoverIdentity && hoverIdentity.itemId !== item.itemId) hoverIdentity = item;
      return;
    }
    hoverKey = key;
    hoverIdentity = item;
    if (hoverTimer) clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      if (!enabled || hoverKey !== key) return;
      showTooltipFor(hoverIdentity || item);
    }, HOVER_DELAY_MS);
    hideTooltip();
  }

  function onMouseLeaveWindow() {
    cancelHover();
  }

  function onScroll() {
    if (tooltipEl) hideTooltip();
  }

  async function loadStored() {
    try {
      const stored = await api.storageGet(["interfaceSettings", "mergeCalculator"]);
      enabled = tooltipEnabledFromSettings(stored && stored.interfaceSettings);
      mergeState = logic.normalizeState(stored && stored.mergeCalculator);
    } catch (_error) {
      enabled = true;
      mergeState = logic.defaultState();
    }
    if (!enabled) cancelHover();
  }

  function handleStorageChange(changes) {
    if (changes && changes.interfaceSettings) {
      enabled = tooltipEnabledFromSettings(changes.interfaceSettings.newValue);
      if (!enabled) cancelHover();
    }
    if (changes && changes.mergeCalculator) {
      mergeState = logic.normalizeState(changes.mergeCalculator.newValue);
      // Re-render the currently hovered tooltip with updated recipe costs.
      if (tooltipEl && hoverIdentity) showTooltipFor(hoverIdentity);
    }
  }

  function start() {
    if (started || typeof document === "undefined") return;
    started = true;
    loadStored();
    try {
      const unsub = api.onStorageChanged?.(handleStorageChange);
      if (typeof unsub === "function") {
        window.addEventListener("pagehide", () => unsub(), { once: true });
      }
    } catch (_error) {
      /* ignore */
    }
    try {
      catalog.subscribe?.(() => {
        groupsCache = null;
        groupsCacheKey = "";
      });
    } catch (_error) {
      /* ignore */
    }
    document.addEventListener("mousemove", onPointerMove, true);
    document.addEventListener("mouseover", onMouseOver, true);
    document.documentElement.addEventListener("mouseleave", onMouseLeaveWindow, true);
    window.addEventListener("blur", onMouseLeaveWindow);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") cancelHover();
    });
    window.addEventListener("hashchange", cancelHover);
    window.addEventListener("popstate", cancelHover);
    try {
      catalog.load?.()?.catch?.(() => {});
    } catch (_error) {
      /* ignore */
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
