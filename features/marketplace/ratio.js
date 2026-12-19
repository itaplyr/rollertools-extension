/*
 * Rollertools marketplace ROI enhancements (slot-aware + bonus-adjusted
 * ratios, native rarity/cell filters).
 *
 * Classic script, loaded after features/marketplace/index.js.
 *
 * Math assumptions:
 *   - Effective power = powerPh * (1 + bonusPercent / 100). A missing/invalid
 *     bonus is treated as 0%. Missing/invalid power yields no ratio.
 *   - Slot-aware ratio uses cells from catalog `width` (fallback `cells` /
 *     `cellCount`, then 1 cell): RLT/PH per cell = price / (powerPh / cells).
 *   - Lower is better for every ratio.
 *
 * Pure helpers are CommonJS-exportable for Node tests; DOM wiring is attached
 * to globalThis.RollertoolsMarketplaceRoi in the browser.
 */
(function (root, factory) {
  "use strict";
  const api = factory(root);
  if (root) root.RollertoolsMarketplaceRoi = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  const RARITIES = Object.freeze(["Common", "Uncommon", "Rare", "Epic", "Legendary", "Unreal"]);
  const CELL_OPTIONS = Object.freeze([1, 2]);
  const MICRO_PER_RLT = 1000000;
  const STORAGE_KEY_FILTERS = "marketplaceFilters";

  /* ------------------------------ Pure helpers --------------------------- */

  function toFinite(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Bonus-adjusted power: powerPh * (1 + bonusPercent / 100).
   * Missing/invalid bonus counts as 0%. Returns null when power is unusable.
   */
  function effectivePower(powerPh, bonusPercent) {
    const ph = toFinite(powerPh);
    if (ph === null || ph < 0) return null;
    const bonus = toFinite(bonusPercent);
    const pct = bonus === null ? 0 : bonus;
    return ph * (1 + pct / 100);
  }

  function cellCount(meta) {
    const src = meta && typeof meta === "object" ? meta : {};
    for (const key of ["cells", "width", "cellCount", "slotCount"]) {
      const n = toFinite(src[key]);
      if (n !== null && n > 0) return Math.max(1, Math.trunc(n));
    }
    return 1;
  }

  function normalizeRarity(value) {
    if (typeof value !== "string") return null;
    const lower = value.trim().toLowerCase();
    for (const rarity of RARITIES) {
      if (rarity.toLowerCase() === lower) return rarity;
    }
    return null;
  }

  /**
   * Compute the marketplace ROI metrics. Accepts either priceRlt or price
   * (and optionally priceMicro); powerPh or raw power (H/s); bonusPercent;
   * cells/width for slot count.
   */
  function computeRoiMetrics(input) {
    const src = input && typeof input === "object" ? input : {};

    let price = toFinite(src.priceRlt);
    if (price === null) price = toFinite(src.price);
    if (price === null) {
      const micro = toFinite(src.priceMicro);
      if (micro !== null) price = micro / MICRO_PER_RLT;
    }

    let powerPh = toFinite(src.powerPh);
    if (powerPh === null) {
      const power = toFinite(src.power);
      if (power !== null) powerPh = power / 1000000;
    }

    const bonus = toFinite(src.bonusPercent);
    const effectivePowerPh = effectivePower(powerPh, bonus);
    const cells = cellCount(src);
    const validPrice = price !== null && price >= 0;
    const validPower = powerPh !== null && powerPh > 0;

    const rltPerPh = validPrice && validPower ? price / powerPh : null;
    const rltPerEffectivePh =
      validPrice && effectivePowerPh !== null && effectivePowerPh > 0 ? price / effectivePowerPh : null;
    // Slot-aware: a 2-cell miner competes against two 1-cell miners, so its
    // effective per-cell power is powerPh / cells.
    const rltPerPhPerCell =
      validPrice && validPower ? price / (powerPh / cells) : null;

    return {
      priceRlt: price,
      powerPh,
      bonusPercent: bonus,
      effectivePowerPh,
      cells,
      rltPerPh,
      rltPerEffectivePh,
      rltPerPhPerCell,
    };
  }

  function formatMetric(value) {
    const n = toFinite(value);
    if (n === null || n < 0) return "—";
    if (n === 0) return "0";
    if (n >= 1000) return n.toFixed(0);
    if (n >= 100) return n.toFixed(1);
    return String(Number(n.toPrecision(5)));
  }

  /**
   * Validate/normalize persisted or UI filter state.
   * Shape: { rarities: string[], cells: 1 | 2 | null } (null = all cells).
   */
  function normalizeFilters(raw) {
    const src = raw && typeof raw === "object" ? raw : {};

    let rawRarities = src.rarities !== undefined ? src.rarities : src.rarity;
    if (typeof rawRarities === "string") rawRarities = rawRarities.split(/[\s,]+/);
    if (!Array.isArray(rawRarities)) rawRarities = rawRarities ? [rawRarities] : [];
    const selected = new Set();
    for (const value of rawRarities) {
      const rarity = normalizeRarity(value);
      if (rarity) selected.add(rarity);
    }
    const rarities = RARITIES.filter((rarity) => selected.has(rarity));

    const rawCells = src.cells !== undefined ? src.cells : src.cell;
    let cells = null;
    if (rawCells !== null && rawCells !== undefined && rawCells !== "" && rawCells !== "all") {
      const n = Number(rawCells);
      if (n === 1 || n === 2) cells = n;
    }
    return { rarities, cells };
  }

  function isFilterActive(filters) {
    const f = normalizeFilters(filters);
    return f.rarities.length > 0 || f.cells !== null;
  }

  /**
   * Match one card/catalog meta against normalized filters. Items without
   * resolved metadata are kept visible so an unavailable catalog never hides
   * the whole page.
   */
  function matchesFilters(meta, filters) {
    const f = normalizeFilters(filters);
    if (f.rarities.length === 0 && f.cells === null) return true;
    if (!meta || typeof meta !== "object") return true;

    if (f.rarities.length > 0) {
      const rarity = normalizeRarity(meta.rarity);
      if (!rarity || !f.rarities.includes(rarity)) return false;
    }
    if (f.cells !== null && cellCount(meta) !== f.cells) return false;
    return true;
  }

  /** Filter a list by metadata (item.meta || item). Preserves order. */
  function filterItems(items, filters, getMeta) {
    const list = Array.isArray(items) ? items : [];
    const f = normalizeFilters(filters);
    if (f.rarities.length === 0 && f.cells === null) return list.slice();
    const accessor =
      typeof getMeta === "function"
        ? getMeta
        : (item) => (item && typeof item === "object" && "meta" in item ? item.meta : item);
    return list.filter((item) => matchesFilters(accessor(item), f));
  }

  /**
   * Stable sort helper. `key` is a property name or accessor; null/NaN values
   * always sort last regardless of direction. Default ascending (lower is
   * better for marketplace ratios).
   */
  function sortItems(items, key, direction) {
    const list = Array.isArray(items) ? items : [];
    const desc = direction === "desc" || direction === -1;
    const accessor =
      typeof key === "function" ? key : (item) => (item && typeof item === "object" ? item[key] : null);
    const decorated = list.map((item, index) => ({
      item,
      index,
      value: accessor(item, index),
    }));
    const isNull = (value) =>
      value === null || value === undefined || (typeof value === "number" && !Number.isFinite(value));
    decorated.sort((a, b) => {
      const aNull = isNull(a.value);
      const bNull = isNull(b.value);
      if (aNull && bNull) return a.index - b.index;
      if (aNull) return 1;
      if (bNull) return -1;
      let cmp;
      if (typeof a.value === "number" && typeof b.value === "number") cmp = a.value - b.value;
      else if (typeof a.value === "string" && typeof b.value === "string") cmp = a.value.localeCompare(b.value);
      else cmp = a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
      if (cmp === 0) return a.index - b.index;
      return desc ? -cmp : cmp;
    });
    return decorated.map((entry) => entry.item);
  }

  /* ------------------------------- DOM state ----------------------------- */

  const DEFAULT_MARKET_SETTINGS = Object.freeze({ ratioBadges: true, livePriceUpdates: true });
  const STATE = {
    started: false,
    filters: normalizeFilters(null),
    marketSettings: { ...DEFAULT_MARKET_SETTINGS },
    filtersLiveSeen: false,
    settingsLiveSeen: false,
    panel: null,
    countEl: null,
    resetBtn: null,
    selectEl: null,
    subscriptions: [],
    lastCountText: "",
  };

  function getMarketplace() {
    return root && root.RollertoolsMarketplace ? root.RollertoolsMarketplace : null;
  }

  function getCore() {
    return root && root.RollertoolsCore ? root.RollertoolsCore : null;
  }

  function isRollertoolsActive() {
    if (typeof location !== "undefined" && String(location.hash || "").toLowerCase() === "#rollertools") return true;
    return Boolean(typeof document !== "undefined" && document.querySelector(".content[data-rollertools-active]"));
  }

  function isMarketplaceListPath() {
    if (typeof location === "undefined") return false;
    const path = String(location.pathname || "").replace(/\/+$/, "") || "/";
    return /^\/marketplace(\/buy)?$/i.test(path);
  }

  function syncSettingsFromMarketplace() {
    const mp = getMarketplace();
    if (!mp || typeof mp.getSettings !== "function") return;
    try {
      const current = mp.getSettings() || {};
      STATE.marketSettings = {
        ratioBadges: current.ratioBadges !== false,
        livePriceUpdates: current.livePriceUpdates !== false,
      };
    } catch (_error) {
      /* keep last known settings */
    }
  }

  /* ---------------------------- Badge enhancement ------------------------ */

  function removeExtra(box) {
    if (!box) return;
    for (const extra of box.querySelectorAll(":scope > .rt-roi-extra")) extra.remove();
    if (!box.querySelector(".rt-roi-extra")) delete box.dataset.rtRoiEnhanced;
  }

  function clearCard(card) {
    if (!card) return;
    for (const extra of card.querySelectorAll(".rt-roi-extra")) extra.remove();
    for (const box of card.querySelectorAll(".rt-ratio-badges")) delete box.dataset.rtRoiEnhanced;
  }

  function removeAllExtras() {
    if (typeof document === "undefined") return;
    for (const extra of document.querySelectorAll(".rt-roi-extra")) extra.remove();
    for (const box of document.querySelectorAll(".rt-ratio-badges")) delete box.dataset.rtRoiEnhanced;
  }

  function buildExtraLine(metrics) {
    const line = document.createElement("div");
    line.className = "rt-roi-extra";
    const bonus = metrics.bonusPercent === null ? 0 : metrics.bonusPercent;
    line.title =
      `Bonus-adjusted power: ${formatMetric(metrics.powerPh)} PH × (1 + ${bonus}%/100) = ` +
      `${formatMetric(metrics.effectivePowerPh)} PH\n` +
      `Adj = price / bonus-adjusted PH (lower is better)\n` +
      `PH/cell = price / (PH / ${metrics.cells} cell${metrics.cells === 1 ? "" : "s"}) (slot-aware, lower is better)`;

    const adj = document.createElement("span");
    adj.className = "rt-roi-extra__metric rt-roi-extra__adj";
    adj.textContent = `Adj: ${formatMetric(metrics.rltPerEffectivePh)} RLT/ePH`;
    adj.title =
      `Bonus-adjusted ratio = price (RLT) / effective PH, where effective PH = ` +
      `powerPh × (1 + bonus%/100) = ${formatMetric(metrics.effectivePowerPh)} PH. Lower is better.`;

    const sep = document.createElement("span");
    sep.className = "rt-roi-extra__sep";
    sep.textContent = "·";
    sep.setAttribute("aria-hidden", "true");

    const cell = document.createElement("span");
    cell.className = "rt-roi-extra__metric rt-roi-extra__cell";
    cell.textContent = `${formatMetric(metrics.rltPerPhPerCell)} RLT/PH/cell`;
    cell.title =
      `Slot-aware ratio = price (RLT) / (powerPh / max(cells, 1)); ` +
      `cells = ${metrics.cells} from catalog width. Lower is better.`;

    line.append(adj, sep, cell);
    return line;
  }

  /**
   * Hook called by features/marketplace/index.js after it builds a ratio box.
   * Adds a compact bonus-adjusted + slot-aware line inside the existing badge
   * box, leaving the base RLT/PH and RLT/% badges untouched.
   */
  function enhanceBox(card, box, opts) {
    if (!box || typeof document === "undefined") return;
    if (!STATE.marketSettings.ratioBadges) {
      removeExtra(box);
      return;
    }
    const data = opts && typeof opts === "object" ? opts : {};
    const meta = data.meta;
    const priceRlt = data.priceRlt;
    if (!meta || priceRlt === null || priceRlt === undefined) {
      removeExtra(box);
      return;
    }

    const metrics = computeRoiMetrics({
      priceRlt,
      powerPh: meta.powerPh,
      power: meta.power,
      bonusPercent: meta.bonusPercent,
      cells: meta.width !== undefined && meta.width !== null ? meta.width : meta.cells,
    });

    if (metrics.rltPerEffectivePh === null && metrics.rltPerPhPerCell === null) {
      removeExtra(box);
      return;
    }

    const signature = [
      metrics.priceRlt,
      metrics.powerPh,
      metrics.bonusPercent,
      metrics.effectivePowerPh,
      metrics.cells,
      metrics.rltPerEffectivePh,
      metrics.rltPerPhPerCell,
    ].join("|");

    let extra = box.querySelector(":scope > .rt-roi-extra");
    if (extra && extra.dataset.rtRoiSig === signature) {
      box.dataset.rtRoiEnhanced = "1";
      return;
    }
    const next = buildExtraLine(metrics);
    next.dataset.rtRoiSig = signature;
    if (extra) extra.replaceWith(next);
    else box.appendChild(next);
    box.dataset.rtRoiEnhanced = "1";
  }

  /* ---------------------------- Filter controls -------------------------- */

  function persistFilters() {
    const api = root && root.RollertoolsApi;
    if (!api || typeof api.storageSet !== "function") return;
    try {
      const result = api.storageSet({ [STORAGE_KEY_FILTERS]: STATE.filters });
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch (_error) {
      /* storage may be unavailable */
    }
  }

  function setFilters(raw, options) {
    const opts = options && typeof options === "object" ? options : {};
    STATE.filters = normalizeFilters(raw);
    if (opts.persist !== false) {
      STATE.filtersLiveSeen = true;
      persistFilters();
    }
    syncPanel();
    applyFiltersToCards();
    return STATE.filters;
  }

  function toggleRarity(rarity) {
    const canonical = normalizeRarity(rarity);
    if (!canonical) return;
    const current = STATE.filters.rarities.slice();
    const index = current.indexOf(canonical);
    if (index >= 0) current.splice(index, 1);
    else current.push(canonical);
    setFilters({ rarities: current, cells: STATE.filters.cells });
  }

  function setCellsFilter(value) {
    let cells = null;
    if (value !== null && value !== undefined && value !== "" && value !== "all") {
      const n = Number(value);
      if (n === 1 || n === 2) cells = n;
    }
    setFilters({ rarities: STATE.filters.rarities, cells });
  }

  function resetFilters() {
    setFilters({ rarities: [], cells: null });
  }

  function buildPanel() {
    const panel = document.createElement("div");
    panel.id = "rt-market-filters";
    panel.className = "rt-market-filters";
    panel.setAttribute("data-rt-injected", "1");
    panel.setAttribute("role", "group");
    panel.setAttribute("aria-label", "Marketplace rarity and cell filters");

    const title = document.createElement("span");
    title.className = "rt-market-filters__title";
    title.textContent = "Filters";
    panel.appendChild(title);

    const rarityGroup = document.createElement("div");
    rarityGroup.className = "rt-market-filters__group";
    rarityGroup.setAttribute("role", "group");
    rarityGroup.setAttribute("aria-label", "Rarity filter");
    const rarityLabel = document.createElement("span");
    rarityLabel.className = "rt-market-filters__label";
    rarityLabel.textContent = "Rarity";
    rarityGroup.appendChild(rarityLabel);

    for (const rarity of RARITIES) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "rt-filter-chip";
      button.setAttribute("data-rt-rarity", rarity);
      button.setAttribute("aria-pressed", "false");
      button.textContent = rarity;
      button.title = `Toggle ${rarity} miners`;
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleRarity(rarity);
      });
      rarityGroup.appendChild(button);
    }
    panel.appendChild(rarityGroup);

    const cellGroup = document.createElement("div");
    cellGroup.className = "rt-market-filters__group";
    cellGroup.setAttribute("role", "group");
    cellGroup.setAttribute("aria-label", "Cell filter");
    const cellLabel = document.createElement("span");
    cellLabel.className = "rt-market-filters__label";
    cellLabel.textContent = "Cells";
    cellGroup.appendChild(cellLabel);

    const select = document.createElement("select");
    select.className = "rt-market-filters__select";
    select.setAttribute("aria-label", "Filter by cell count");
    select.title = "Filter miners by cell width (catalog metadata)";
    for (const [value, label] of [
      ["all", "All"],
      ["1", "1 cell"],
      ["2", "2 cells"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.addEventListener("change", (event) => {
      event.stopPropagation();
      setCellsFilter(event.target.value);
    });
    select.addEventListener("click", (event) => event.stopPropagation());
    cellGroup.appendChild(select);
    panel.appendChild(cellGroup);

    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "rt-filter-reset";
    reset.textContent = "Reset";
    reset.title = "Clear rarity and cell filters";
    reset.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      resetFilters();
    });
    panel.appendChild(reset);

    const count = document.createElement("span");
    count.className = "rt-market-filters__count";
    count.setAttribute("aria-live", "polite");
    panel.appendChild(count);

    STATE.panel = panel;
    STATE.selectEl = select;
    STATE.resetBtn = reset;
    STATE.countEl = count;
    STATE.lastCountText = "";
    return panel;
  }

  function findPanelAnchor() {
    if (typeof document === "undefined") return null;
    const sortPanel = document.querySelector(".search-and-sort-panel");
    if (sortPanel && sortPanel.parentElement) return { parent: sortPanel.parentElement, after: sortPanel };
    const sortWrapper = document.querySelector(".search-and-sort-wrapper");
    if (sortWrapper && sortWrapper.parentElement) return { parent: sortWrapper.parentElement, after: sortWrapper };
    const sortSelect = document.querySelector(".marketplace-select-item:not(.short)");
    if (sortSelect) {
      const after = sortSelect.parentElement || sortSelect;
      if (after.parentElement) return { parent: after.parentElement, after };
    }
    const list = document.querySelector(".marketplace-buy-items-list");
    if (list && list.parentElement) return { parent: list.parentElement, before: list };
    const card = document.querySelector(".marketplace-buy-item-card");
    if (card && card.parentElement) return { parent: card.parentElement, before: card };
    return null;
  }

  function ensurePanel() {
    if (typeof document === "undefined") return;
    if (!isMarketplaceListPath() || isRollertoolsActive()) {
      if (STATE.panel && STATE.panel.parentElement) STATE.panel.remove();
      return;
    }
    const anchor = findPanelAnchor();
    if (!anchor) {
      // Native sort/grid selectors are missing: degrade gracefully and do not
      // leave an orphan panel behind.
      if (STATE.panel && STATE.panel.parentElement) STATE.panel.remove();
      return;
    }
    if (!STATE.panel) buildPanel();
    const panel = STATE.panel;
    if (anchor.after) {
      if (!(panel.parentElement === anchor.parent && panel.previousElementSibling === anchor.after)) {
        anchor.parent.insertBefore(panel, anchor.after.nextSibling);
      }
    } else if (anchor.before) {
      if (!(panel.parentElement === anchor.parent && panel.nextElementSibling === anchor.before)) {
        anchor.parent.insertBefore(panel, anchor.before);
      }
    }
  }

  function setTextIfChanged(el, text) {
    if (!el) return;
    if (el.textContent !== text) el.textContent = text;
  }

  function syncPanel() {
    const panel = STATE.panel;
    if (!panel) return;
    for (const button of panel.querySelectorAll("[data-rt-rarity]")) {
      const rarity = button.getAttribute("data-rt-rarity");
      const active = STATE.filters.rarities.includes(rarity);
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
    if (STATE.selectEl) {
      const value = STATE.filters.cells === null ? "all" : String(STATE.filters.cells);
      if (STATE.selectEl.value !== value) STATE.selectEl.value = value;
    }
    if (STATE.resetBtn) STATE.resetBtn.disabled = !isFilterActive(STATE.filters);
    panel.classList.toggle("is-active", isFilterActive(STATE.filters));
  }

  function collectFilterCards() {
    if (typeof document === "undefined") return [];
    const found = new Set();
    for (const card of document.querySelectorAll("a.marketplace-buy-item-card, .marketplace-buy-item-card")) {
      if (card.closest("#rollertools-page, #rt-market-filters")) continue;
      found.add(card);
    }
    for (const anchor of document.querySelectorAll('a[href*="/marketplace/buy/"]')) {
      if (found.has(anchor) || anchor.closest("#rollertools-page, #rt-market-filters")) continue;
      if (anchor.querySelector(".item-price, .item-price-wrapper")) found.add(anchor);
    }
    return Array.from(found);
  }

  function resolveCardMeta(card) {
    const mp = getMarketplace();
    if (!mp) return null;
    try {
      if (typeof mp.getCardMeta === "function") {
        const meta = mp.getCardMeta(card);
        if (meta) return meta;
      }
      if (typeof mp.extractIdentity === "function" && typeof mp.resolveMeta === "function") {
        return mp.resolveMeta(mp.extractIdentity(card));
      }
    } catch (_error) {
      /* metadata lookup must never break filtering */
    }
    return null;
  }

  function applyFiltersToCards() {
    if (typeof document === "undefined") return { total: 0, visible: 0 };
    const cards = collectFilterCards();
    const active = isFilterActive(STATE.filters);
    let hidden = 0;
    for (const card of cards) {
      let filteredOut = false;
      if (active) {
        const meta = resolveCardMeta(card);
        // matchesFilters keeps cards with unresolved metadata visible.
        filteredOut = !matchesFilters(meta, STATE.filters);
      }
      card.classList.toggle("rt-filtered-out", filteredOut);
      if (filteredOut) hidden += 1;
    }
    const total = cards.length;
    const visible = total - hidden;
    const countText = active ? `${visible} of ${total} shown` : total ? `${total} items` : "";
    if (STATE.countEl && countText !== STATE.lastCountText) {
      STATE.lastCountText = countText;
      setTextIfChanged(STATE.countEl, countText);
    }
    return { total, visible };
  }

  function clearFilterClasses() {
    if (typeof document === "undefined") return;
    for (const card of document.querySelectorAll(".rt-filtered-out")) card.classList.remove("rt-filtered-out");
    STATE.lastCountText = "";
  }

  /* ------------------------------- Lifecycle ----------------------------- */

  function onRefresh(payload) {
    if (!STATE.started) return;
    const data = payload && typeof payload === "object" ? payload : {};
    syncSettingsFromMarketplace();
    if (!STATE.marketSettings.ratioBadges) removeAllExtras();

    if (data.rollertoolsActive || !isMarketplaceListPath() || isRollertoolsActive()) {
      if (STATE.panel && STATE.panel.parentElement) STATE.panel.remove();
      clearFilterClasses();
      return;
    }
    ensurePanel();
    syncPanel();
    applyFiltersToCards();
  }

  async function loadStoredState() {
    const api = root && root.RollertoolsApi;
    if (!api || typeof api.storageGet !== "function") return;
    let stored = {};
    try {
      stored = await api.storageGet(["marketplaceFilters", "marketSettings"]);
    } catch (_error) {
      return;
    }
    if (!stored || typeof stored !== "object") return;
    let changed = false;
    if (!STATE.filtersLiveSeen && Object.prototype.hasOwnProperty.call(stored, "marketplaceFilters")) {
      STATE.filters = normalizeFilters(stored.marketplaceFilters);
      changed = true;
    }
    if (!STATE.settingsLiveSeen && stored.marketSettings && typeof stored.marketSettings === "object") {
      STATE.marketSettings = {
        ratioBadges: stored.marketSettings.ratioBadges !== false,
        livePriceUpdates: stored.marketSettings.livePriceUpdates !== false,
      };
      if (!STATE.marketSettings.ratioBadges) removeAllExtras();
    }
    if (changed) {
      syncPanel();
      applyFiltersToCards();
    }
  }

  function onStorageChanged(changes) {
    if (!changes || typeof changes !== "object") return;
    let refreshBadges = false;
    if (Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY_FILTERS)) {
      STATE.filtersLiveSeen = true;
      STATE.filters = normalizeFilters(changes[STORAGE_KEY_FILTERS].newValue);
      syncPanel();
      applyFiltersToCards();
    }
    if (changes.marketSettings) {
      STATE.settingsLiveSeen = true;
      const next = changes.marketSettings.newValue;
      const prev = STATE.marketSettings;
      STATE.marketSettings = {
        ratioBadges: next && typeof next === "object" && typeof next.ratioBadges === "boolean" ? next.ratioBadges : true,
        livePriceUpdates:
          next && typeof next === "object" && typeof next.livePriceUpdates === "boolean"
            ? next.livePriceUpdates
            : true,
      };
      if (!STATE.marketSettings.ratioBadges) removeAllExtras();
      if (
        STATE.marketSettings.ratioBadges !== prev.ratioBadges ||
        STATE.marketSettings.livePriceUpdates !== prev.livePriceUpdates
      ) {
        refreshBadges = true;
      }
    }
    if (refreshBadges) {
      const mp = getMarketplace();
      if (mp && typeof mp.refresh === "function") {
        try {
          mp.refresh();
        } catch (_error) {
          /* ignore */
        }
      }
    }
  }

  function start() {
    if (STATE.started) return;
    if (typeof document === "undefined") return;
    STATE.started = true;
    syncSettingsFromMarketplace();
    const api = root && root.RollertoolsApi;
    if (api && typeof api.onStorageChanged === "function") {
      try {
        const unsubscribe = api.onStorageChanged(onStorageChanged);
        if (typeof unsubscribe === "function") STATE.subscriptions.push(unsubscribe);
      } catch (_error) {
        /* ignore */
      }
    }
    loadStoredState().catch(() => {});
    const mp = getMarketplace();
    if (mp && typeof mp.refresh === "function") {
      try {
        mp.refresh();
      } catch (_error) {
        /* ignore */
      }
    }
  }

  const api = {
    // Pure helpers (Node-testable)
    RARITIES,
    CELL_OPTIONS,
    STORAGE_KEY_FILTERS,
    effectivePower,
    cellCount,
    normalizeRarity,
    computeRoiMetrics,
    formatMetric,
    normalizeFilters,
    isFilterActive,
    matchesFilters,
    filterItems,
    sortItems,
    // DOM integration
    start,
    ensurePanel,
    syncPanel,
    enhanceBox,
    clearCard,
    onRefresh,
    applyFiltersToCards,
    setFilters,
    resetFilters,
    getFilters: () => normalizeFilters(STATE.filters),
    getState: () => ({
      started: STATE.started,
      filters: normalizeFilters(STATE.filters),
      marketSettings: { ...STATE.marketSettings },
    }),
  };

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
      start();
    }
  }

  return api;
});
