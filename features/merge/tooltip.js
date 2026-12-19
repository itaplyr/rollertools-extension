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
    if (el.closest && el.closest(".rt-feature-popup-overlay, .rt-merge-tip")) return null;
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
      if (cur.closest && cur.closest("#rollertools-page, .rt-feature-popup-overlay")) return null;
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
      unit = "Eh/s";
    } else if (ph >= 1) {
      value = ph;
      unit = "Ph/s";
    } else if (ph >= 0.001) {
      value = ph * 1000;
      unit = "Th/s";
    } else {
      value = ph * 1e6;
      unit = "Gh/s";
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

  function buildTooltip(item, group) {
    const ladder = logic.computeMergeLadder(group.levels, {
      recipe: mergeState.recipe,
      discountPercent: mergeState.discountPercent,
    });
    if (!ladder || !ladder.rows || !ladder.rows.length) return null;

    const tip = document.createElement("div");
    tip.className = "rt-merge-tip";
    tip.setAttribute("role", "tooltip");

    const head = document.createElement("div");
    head.className = "rt-merge-tip__head";
    const title = document.createElement("strong");
    title.textContent = item.name || group.name || "Miner";
    const metaBits = [];
    const cells = item.width !== undefined && item.width !== null ? Number(item.width) : group.levels[0] && group.levels[0].cells;
    if (Number.isFinite(cells) && cells > 0) metaBits.push(`${Math.trunc(cells)} cell${Math.trunc(cells) === 1 ? "" : "s"}`);
    if (item.level !== undefined && item.level !== null) {
      const rarity = item.rarity || logic.rarityForLevel(Number(item.level)) || "";
      metaBits.push(`Lv ${item.level}${rarity ? ` · ${rarity}` : ""}`);
    }
    const meta = document.createElement("span");
    meta.className = "rt-merge-tip__meta";
    meta.textContent = metaBits.join(" · ");
    head.append(title, meta);

    const table = document.createElement("table");
    table.className = "rt-merge-tip__table";
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of [
      "Lvl",
      "Parts",
      "Cost of all pieces",
      "Merge fee",
      "Parts + fee",
      "Power",
      "Bonus",
      "Final cost",
      "Power ratio",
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
    for (const row of ladder.rows) {
      const tr = document.createElement("tr");
      if ((currentId && row.itemId === currentId) || (currentLevel !== null && row.level === currentLevel)) {
        tr.className = "is-current";
      }
      if (row.recommended) tr.classList.add("is-best");
      const rarity = row.rarity || logic.rarityForLevel(row.level) || "";
      const roman = ROMAN_BY_RARITY[rarity] || String(row.level + 1);
      const partsText = row.recipe ? `x${row.recipe.parts} ${row.recipe.partRarity}` : "—";
      const powerRatio =
        !row.isBase && row.powerPh !== null && row.powerPh > 0
          ? formatCost(row.cumulativeCost / (row.powerPh / 1000))
          : "—";
      const cells = [];

      const lvlTd = document.createElement("td");
      lvlTd.textContent = roman;
      lvlTd.title = rarity;
      if (row.rarityColor) lvlTd.style.color = row.rarityColor;
      cells.push(lvlTd);

      const partsTd = document.createElement("td");
      if (row.recipe) {
        const partIcon = partImageForRarity(row.recipe.partRarity);
        if (partIcon) {
          const img = document.createElement("img");
          img.className = "rt-merge-tip__part-icon";
          img.src = partIcon;
          img.alt = "";
          img.width = 18;
          img.height = 18;
          partsTd.appendChild(img);
        }
        const text = document.createElement("span");
        text.textContent = partsText;
        partsTd.appendChild(text);
      } else {
        partsTd.textContent = "—";
      }
      cells.push(partsTd);

      const values = [
        row.isBase ? "—" : formatCost(row.partCost),
        row.isBase ? "—" : formatCost(row.mergeFee),
        row.isBase ? "—" : formatCost(row.totalCost),
        formatPowerUnit(row.powerPh),
        formatPercent(row.bonusPercent),
        row.isBase ? "—" : formatCost(row.cumulativeCost),
        powerRatio,
      ];
      for (const value of values) {
        const td = document.createElement("td");
        td.textContent = value;
        cells.push(td);
      }
      for (const td of cells) tr.appendChild(td);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    const foot = document.createElement("div");
    foot.className = "rt-merge-tip__foot";
    foot.textContent =
      `Merge costs are editable estimates (Merge tab, ${Number(mergeState.discountPercent) || 0}% fee discount)` +
      (ladder.recommendedRarity ? ` · Best value: ${ladder.recommendedRarity}` : "") +
      " · Power ratio = final cost per Eh/s";

    tip.append(head, table, foot);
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
