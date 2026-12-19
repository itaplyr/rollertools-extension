/*
 * Rollertools RollerCoin page features (content-script context):
 *   1. Marketplace card live price indicator + RLT/PH & RLT/% ratio badges.
 *   2. Inventory / owned miner cards: RLT/PH & RLT/% badges from the local
 *      live best ask + cached catalog metadata.
 *   3. Server-driven "Best RLT/PH" and "Best RLT/%" sorting injected into the
 *      native RollerCoin marketplace sort select (renders normal RollerCoin
 *      item cards from /api/v1/miners/best and restores the native grid when
 *      switched back).
 *   4. Optional live new-item injection on the marketplace list grid.
 *
 * Feature toggles live in storage.local.marketSettings:
 *   { livePriceUpdates: true, ratioBadges: true, serverSort: true, liveItemUpdates: true }
 *
 * Ratios always use cached catalog metadata (power/bonus) when available,
 * never page text. Lower RLT/PH and RLT/% are better.
 */
(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  const catalog = globalThis.RollertoolsCatalog;
  const market = globalThis.RollertoolsMarket;
  const api = globalThis.RollertoolsApi;

  const MARKET_CARD_SELECTOR = "a.marketplace-buy-item-card, .marketplace-buy-item-card";
  const WRAP_ID = "rt-server-sort-wrap";
  const GRID_ID = "rt-best-grid";
  const PAGE_SIZE = 24;
  const REFRESH_DEBOUNCE_MS = 140;
  const OWN_UI_SELECTOR = "#rollertools-page, #rt-best-grid, #rt-server-sort-wrap";
  const DEFAULT_MARKET_SETTINGS = Object.freeze({
    livePriceUpdates: true,
    ratioBadges: true,
    serverSort: true,
    liveItemUpdates: true,
  });
  const DEFAULT_INTERFACE_SETTINGS = Object.freeze({
    rewardPowerFormatting: true,
    roomCalculatorButton: true,
    inventoryStatsButton: true,
    leagueInfoButton: true,
    mergeTooltip: true,
  });
  const RT_SORT_LABELS = Object.freeze({ ph: "Best RLT/PH", percent: "Best RLT/%" });
  const LIVE_ITEMS_BATCH_MS = 180;
  const LIVE_ITEMS_MAX_BATCH = 3;

  const sortState = {
    active: false,
    sort: "ph",
    offset: 0,
    total: 0,
    limit: PAGE_SIZE,
    loading: false,
    error: null,
    miners: [],
    seq: 0,
    nativeLabel: null,
  };

  let marketSettings = { ...DEFAULT_MARKET_SETTINGS };
  let interfaceSettings = { ...DEFAULT_INTERFACE_SETTINGS };
  let settingsLiveUpdateSeen = false;
  let interfaceSettingsLiveUpdateSeen = false;

  let started = false;
  let refreshTimer = null;
  let menuInjectTimer = null;
  let observer = null;
  let wrapEl = null;
  let gridEl = null;
  let pagerEl = null;
  let gridRenderKey = "";
  let statusEl = null;
  let prevBtn = null;
  let nextBtn = null;
  const subscriptions = [];
  const builtCardInfo = new WeakMap();

  let liveItemsUnsubscribe = null;
  let liveBatchTimer = null;
  const pendingLiveChanges = new Map();
  const injectedCardsByKey = new Map();
  const displacedNativeCards = [];

  /* ------------------------------ Helpers ------------------------------- */

  function isRollertoolsActive() {
    return (
      location.hash.toLowerCase() === "#rollertools" ||
      Boolean(document.querySelector(".content[data-rollertools-active]"))
    );
  }

  function normalizePath() {
    return location.pathname.replace(/\/+$/, "") || "/";
  }

  function isMarketplaceListPath() {
    return /^\/marketplace(\/buy)?$/i.test(normalizePath());
  }

  function isMarketplacePath() {
    return /^\/marketplace(\/|$)/i.test(location.pathname);
  }

  function isInventoryPath() {
    return /inventory/i.test(location.pathname) || /inventory/i.test(location.hash);
  }

  function normalizeMarketSettings(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const out = {};
    for (const key of Object.keys(DEFAULT_MARKET_SETTINGS)) {
      out[key] = typeof src[key] === "boolean" ? src[key] : DEFAULT_MARKET_SETTINGS[key];
    }
    return out;
  }

  function normalizeInterfaceSettings(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const out = {};
    for (const key of Object.keys(DEFAULT_INTERFACE_SETTINGS)) {
      out[key] = typeof src[key] === "boolean" ? src[key] : DEFAULT_INTERFACE_SETTINGS[key];
    }
    return out;
  }

  function scheduleRefresh(delay = REFRESH_DEBOUNCE_MS) {
    if (!started) return;
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      try {
        refresh();
      } catch (error) {
        console.warn("[Rollertools] market refresh failed:", error);
      }
    }, delay);
  }

  /* ----------------------------- Identity ------------------------------- */

  function identityFromAttributes(el) {
    if (!el || !el.getAttribute) return null;
    const itemId = el.getAttribute("data-item-id") || el.getAttribute("data-itemid") || el.getAttribute("data-id");
    const itemType = el.getAttribute("data-item-type") || el.getAttribute("data-itemtype") || el.getAttribute("data-type");
    if (itemId && itemType && /^[a-z_]+$/i.test(itemType)) return { itemType, itemId };
    return null;
  }

  function extractIdentity(card) {
    const direct = identityFromAttributes(card);
    if (direct) return direct;
    for (const el of card.querySelectorAll("[data-item-id], [data-itemid]")) {
      const found = identityFromAttributes(el);
      if (found) return found;
    }
    // Links: the card itself or a descendant.
    const linkCandidates = [];
    if (card.getAttribute) {
      if (card.getAttribute("href")) linkCandidates.push(card.getAttribute("href"));
      if (card.getAttribute("data-href")) linkCandidates.push(card.getAttribute("data-href"));
    }
    for (const a of card.querySelectorAll("a[href], [data-href]")) {
      linkCandidates.push(a.getAttribute("href") || a.getAttribute("data-href"));
    }
    for (const href of linkCandidates) {
      const ref = core.parseMarketplaceItemRef(href);
      if (ref) return ref;
    }
    // Image filename -> catalog entry.
    const img = card.matches && card.matches("img") ? card : card.querySelector("img[src], img[data-src]");
    if (img) {
      const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
      const name = core.imageBasename(src);
      if (name) {
        const item = catalog.getByImageName(name);
        if (item) return { itemType: item.itemType, itemId: item.itemId };
      }
    }
    return null;
  }

  function resolveMeta(identity) {
    if (!identity) return null;
    return (
      catalog.getItem(identity.itemType, identity.itemId) ||
      catalog.getById(identity.itemId, identity.itemType) ||
      null
    );
  }

  function mergeMeta(base, override) {
    if (!override) return base || null;
    const out = base ? { ...base } : {};
    for (const [key, value] of Object.entries(override)) {
      if (value !== null && value !== undefined && value !== "") out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  /* --------------------------- ROI feature hook ------------------------- */

  function callRoiHook(name, ...args) {
    const roi = globalThis.RollertoolsMarketplaceRoi;
    if (!roi || typeof roi[name] !== "function") return;
    try {
      roi[name](...args);
    } catch (error) {
      console.warn(`[Rollertools] marketplace ROI hook "${name}" failed:`, error);
    }
  }

  /* --------------------------- Badge rendering -------------------------- */

  function buildRatioBox({ priceRlt, ratios, meta, live, source, variant }) {
    const box = document.createElement("div");
    box.className = `rt-ratio-badges rt-ratio-badges--${variant || "market"}`;

    if (variant === "inventory") {
      const priceLine = document.createElement("div");
      priceLine.className = "rt-ratio-price";
      priceLine.textContent = `${live ? "Live ask" : "Price"}: ${core.formatRlt(priceRlt)}`;
      box.appendChild(priceLine);
    }

    if (ratios.rltPerPh !== null) {
      const ph = document.createElement("span");
      ph.className = `rt-ratio rt-ratio--ph${ratios.rltPerPh > 3 ? " is-high" : ""}`;
      ph.textContent = core.formatRatio(ratios.rltPerPh, "ph");
      ph.title = "RLT per PH = price (RLT) / mining power (PH). Lower is better.";
      box.appendChild(ph);
    }
    if (ratios.rltPerPercent !== null) {
      const pct = document.createElement("span");
      pct.className = `rt-ratio rt-ratio--pct${ratios.rltPerPercent > 5 ? " is-high" : ""}`;
      pct.textContent = core.formatRatio(ratios.rltPerPercent, "percent");
      pct.title = "RLT per 1% bonus = price (RLT) / bonus %. Lower is better.";
      box.appendChild(pct);
    }

    const sourceLabel =
      source === "live" ? "live local RollerCoin feed" : source === "displayed" ? "card price" : "cached price";
    box.title =
      `${meta.name || meta.itemId}\n` +
      `Power: ${core.formatPowerPh(meta.powerPh)} | Bonus: ${meta.bonusPercent !== null && meta.bonusPercent !== undefined ? `${meta.bonusPercent}%` : "—"}` +
      `${meta.width ? ` | Cells: ${meta.width}` : ""}\n` +
      `Price: ${core.formatRlt(priceRlt)} (${sourceLabel})`;
    return box;
  }

  function removeRatioBoxes(card, keepHost) {
    for (const box of card.querySelectorAll(".rt-ratio-badges")) {
      if (keepHost && box.parentElement === keepHost) continue;
      box.remove();
    }
  }

  function applyRatioBox(card, host, opts) {
    const { meta, priceRlt, ratios, live, source, variant, signature } = opts;
    removeRatioBoxes(card, host);
    const hasRatio = ratios && (ratios.rltPerPh !== null || ratios.rltPerPercent !== null);
    const canShow = Boolean(meta) && priceRlt !== null && priceRlt !== undefined && hasRatio;
    if (!canShow) {
      const old = host.querySelector(":scope > .rt-ratio-badges");
      if (old) old.remove();
      card.removeAttribute("data-rt-sig");
      callRoiHook("clearCard", card);
      return;
    }
    let box = host.querySelector(":scope > .rt-ratio-badges");
    if (box && card.getAttribute("data-rt-sig") === signature && box.dataset.variant === (variant || "market")) {
      callRoiHook("enhanceBox", card, box, opts);
      return;
    }
    const next = buildRatioBox({ priceRlt, ratios, meta, live, source, variant });
    next.dataset.variant = variant || "market";
    if (box) box.replaceWith(next);
    else host.appendChild(next);
    card.setAttribute("data-rt-sig", signature);
    callRoiHook("enhanceBox", card, next, opts);
  }

  /* -------------------------- RollerCoin cards -------------------------- */

  function hexToRgbString(value) {
    if (typeof value !== "string") return null;
    const raw = value.trim();
    const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw);
    if (!match) return null;
    let hex = match[1];
    if (hex.length === 3) {
      hex = hex
        .split("")
        .map((char) => char + char)
        .join("");
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return `rgb(${r}, ${g}, ${b})`;
  }

  function formatRewardModalPowers() {
    const blocks = document.querySelectorAll(".reward-modal-power");
    for (const block of blocks) {
      for (const p of block.querySelectorAll("p")) {
        if (!interfaceSettings.rewardPowerFormatting) {
          if (p.dataset && p.dataset.rtPowerOriginal !== undefined) {
            p.textContent = p.dataset.rtPowerOriginal;
            delete p.dataset.rtPowerOriginal;
          }
          continue;
        }
        const current = p.textContent || "";
        if (!/\/\s*s\b/i.test(current)) continue;
        let source = current;
        if (p.dataset && p.dataset.rtPowerOriginal !== undefined) {
          const original = p.dataset.rtPowerOriginal;
          const previousFormatted = core.formatPowerText(original);
          if (current === original || current === previousFormatted) source = original;
          else delete p.dataset.rtPowerOriginal;
        }
        const formatted = core.formatPowerText(source);
        if (!formatted) continue;
        if (formatted !== current.trim()) {
          if (p.dataset && p.dataset.rtPowerOriginal === undefined) p.dataset.rtPowerOriginal = current;
          p.textContent = formatted;
        }
      }
    }
  }

  function formatRollerCoinPower(powerPh) {
    const ph = core.toFiniteNumber(powerPh);
    if (ph === null || ph < 0) return null;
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
    return `${value.toFixed(3)}  ${unit}`;
  }

  function formatBonusPercent(value) {
    const n = core.toFiniteNumber(value);
    if (n === null) return null;
    return `${String(Number(n.toFixed(4)))}%`;
  }

  function resolvePriceRlt(data) {
    const price = core.toFiniteNumber(data && data.price);
    if (price !== null) return price;
    const micro = core.toFiniteNumber(data && data.priceMicro);
    if (micro !== null) return micro / core.MICRO_PER_RLT;
    return null;
  }

  /**
   * Build a normal RollerCoin marketplace item card. Used for server-sorted
   * "Best RLT/PH" / "Best RLT/%" results and live new-item injections.
   */
  function buildRollerCoinCard(raw) {
    const data = raw && typeof raw === "object" ? raw : {};
    const itemType = data.itemType || (data.meta && data.meta.itemType) || "miner";
    const itemId = data.itemId || (data.meta && data.meta.itemId) || "";
    if (!itemType || !itemId) return null;

    const catalogMeta = resolveMeta({ itemType, itemId });
    const power = core.toFiniteNumber(data.power);
    const powerPhRaw = core.toFiniteNumber(data.powerPh);
    const powerPh = powerPhRaw !== null ? powerPhRaw : power !== null ? power / 1e6 : null;
    const override = {
      itemType,
      itemId,
      name: data.name || null,
      power,
      powerPh,
      bonusPercent: core.toFiniteNumber(data.bonusPercent),
      width: core.toFiniteNumber(data.width),
      level: core.toFiniteNumber(data.level),
      rarity: data.rarity || null,
      rarityColor: data.rarityColor || null,
      imageUrl: data.imageUrl || null,
      marketplaceUrl: data.marketplaceUrl || null,
    };
    const meta = mergeMeta(catalogMeta, override) || { itemType, itemId };

    const itemName = meta.name || data.name || itemId || "Unknown";
    const rarityName = meta.rarity || "";
    const imageUrl = meta.imageUrl || "";
    const widthNum = core.toFiniteNumber(meta.width);
    const size = widthNum !== null && widthNum > 0 ? String(Math.trunc(widthNum)) : "1";
    const levelNum = core.toFiniteNumber(meta.level);
    const priceRlt = resolvePriceRlt(data);
    const rawCount = Number(data.totalCount !== undefined && data.totalCount !== null ? data.totalCount : meta.totalCount);
    const totalCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 1;

    const card = document.createElement("a");
    card.className = "marketplace-buy-item-card";
    card.setAttribute(
      "href",
      `/marketplace/buy/${encodeURIComponent(itemType)}/${encodeURIComponent(itemId)}`
    );

    const infoWrapper = document.createElement("div");
    infoWrapper.className = "item-info-wrapper";

    const imgWrapper = document.createElement("div");
    imgWrapper.className = "item-img-wrapper";
    if (imageUrl) {
      const img = document.createElement("img");
      img.setAttribute("width", "126");
      img.setAttribute("height", "100");
      img.setAttribute("src", imageUrl);
      img.setAttribute("alt", "product");
      imgWrapper.appendChild(img);
    }
    const badges = document.createElement("div");
    badges.className = `item-img-badges miner size-${size}`;
    if (levelNum !== null) {
      const level = Math.trunc(levelNum);
      const icon = document.createElement("img");
      icon.setAttribute("src", `/static/img/storage/rarity_icons/level_${level + 1}.png?v=1.0.0`);
      icon.setAttribute("alt", String(level));
      badges.appendChild(icon);
    }
    imgWrapper.appendChild(badges);

    const textWrapper = document.createElement("div");
    textWrapper.className = "item-text-wrapper";

    const title = document.createElement("p");
    title.className = "item-title";
    if (rarityName) {
      const raritySpan = document.createElement("span");
      const rgb = hexToRgbString(meta.rarityColor);
      if (rgb) raritySpan.setAttribute("style", `color: ${rgb};`);
      raritySpan.textContent = `${rarityName} `;
      title.appendChild(raritySpan);
      title.appendChild(document.createTextNode(itemName));
    } else {
      title.textContent = itemName;
    }
    textWrapper.appendChild(title);

    const powerText = formatRollerCoinPower(meta.powerPh);
    const bonusText = formatBonusPercent(meta.bonusPercent);
    if (powerText || bonusText) {
      const addition = document.createElement("p");
      addition.className = "item-addition";
      if (powerText) {
        const powerSpan = document.createElement("span");
        powerSpan.className = "item-addition-power";
        powerSpan.textContent = powerText;
        addition.appendChild(powerSpan);
      }
      if (powerText && bonusText) addition.appendChild(document.createTextNode(" | "));
      if (bonusText) {
        const bonusSpan = document.createElement("span");
        bonusSpan.className = "item-addition-bonus";
        bonusSpan.textContent = bonusText;
        addition.appendChild(bonusSpan);
      }
      textWrapper.appendChild(addition);
    }

    const qty = document.createElement("p");
    qty.className = "item-quantity";
    qty.appendChild(document.createTextNode("Quantity: "));
    const qtyAmount = document.createElement("span");
    qtyAmount.className = "item-quantity-amount";
    qtyAmount.textContent = String(totalCount);
    qty.appendChild(qtyAmount);
    textWrapper.appendChild(qty);

    infoWrapper.append(imgWrapper, textWrapper);

    const priceWrapper = document.createElement("div");
    priceWrapper.className = "item-price-wrapper";
    const priceLabel = document.createElement("p");
    priceLabel.className = "item-price-label";
    priceLabel.textContent = "From";
    const priceEl = document.createElement("p");
    priceEl.className = "item-price";
    priceEl.textContent = core.formatRlt(priceRlt);
    priceWrapper.append(priceLabel, priceEl);

    card.append(infoWrapper, priceWrapper);
    builtCardInfo.set(card, { meta, priceRlt });
    return card;
  }

  /* -------------------------- Marketplace cards ------------------------- */

  function queryMarketCards() {
    const found = new Set();
    for (const card of document.querySelectorAll(MARKET_CARD_SELECTOR)) {
      if (card.closest(OWN_UI_SELECTOR)) continue;
      found.add(card);
    }
    for (const anchor of document.querySelectorAll('a[href*="/marketplace/buy/"]')) {
      if (found.has(anchor) || anchor.closest(OWN_UI_SELECTOR)) continue;
      if (anchor.querySelector(".item-price, .item-price-wrapper")) found.add(anchor);
    }
    return Array.from(found);
  }

  function processMarketCard(card) {
    if (!card) return;
    const identity = extractIdentity(card);
    if (!identity) return;
    const info = builtCardInfo.get(card) || null;
    const meta = mergeMeta(resolveMeta(identity), info && info.meta);
    const priceEl =
      card.querySelector(".item-price") ||
      card.querySelector(".item-price-wrapper .item-price") ||
      card.querySelector('[class*="item-price"]:not(.item-price-wrapper)');
    const priceWrapper = card.querySelector(".item-price-wrapper") || (priceEl && priceEl.parentElement) || card;
    let displayedPrice = priceEl ? core.parsePriceText(priceEl.textContent) : null;
    if (displayedPrice === null && info && info.priceRlt !== null && info.priceRlt !== undefined) {
      displayedPrice = info.priceRlt;
    }

    const ask = marketSettings.livePriceUpdates ? market.getBestAsk(identity.itemType, identity.itemId) : null;
    const livePrice = ask ? ask.priceRlt : null;
    const priceRlt = livePrice !== null ? livePrice : displayedPrice;

    // Live indicator / live best-ask line (we never overwrite RollerCoin's price element).
    let liveEl = priceWrapper.querySelector(":scope > .rt-live-price");
    if (marketSettings.livePriceUpdates && ask) {
      let label = "● Live";
      if (displayedPrice === null || Math.abs(displayedPrice - livePrice) / Math.max(livePrice, 1e-9) > 0.005) {
        label = `● Live: ${core.formatRlt(livePrice)}`;
      }
      if (!liveEl) {
        liveEl = document.createElement("p");
        liveEl.className = "rt-live-price";
        const anchorEl = priceWrapper.querySelector(":scope > .rt-ratio-badges");
        priceWrapper.insertBefore(liveEl, anchorEl || null);
      }
      if (liveEl.textContent !== label) liveEl.textContent = label;
      liveEl.title = "Best ask from the local RollerCoin live feed in this tab.";
      liveEl.hidden = false;
      card.setAttribute("data-rt-live", "1");
    } else {
      if (liveEl) liveEl.remove();
      card.removeAttribute("data-rt-live");
    }

    if (!marketSettings.ratioBadges) {
      removeRatioBoxes(card);
      card.removeAttribute("data-rt-sig");
      return;
    }

    if (!meta || priceRlt === null) {
      removeRatioBoxes(card);
      card.removeAttribute("data-rt-sig");
      return;
    }
    const ratios = core.computeRatios({ price: priceRlt, powerPh: meta.powerPh, bonusPercent: meta.bonusPercent });
    const source = livePrice !== null ? "live" : "displayed";
    const signature = [
      "market",
      identity.itemType,
      identity.itemId,
      priceRlt,
      source,
      meta.powerPh,
      meta.bonusPercent,
      meta.width,
      meta.level,
    ].join("|");
    applyRatioBox(card, priceWrapper, {
      meta,
      priceRlt,
      ratios,
      live: livePrice !== null,
      source,
      variant: "market",
      signature,
    });
  }

  /* ---------------------------- Inventory cards ------------------------- */

  function pickCardFromImage(img, root) {
    let node = img.parentElement;
    let best = node;
    for (let depth = 0; node && depth < 7; depth++) {
      if (node === root || node === document.body || node.matches(".content, main, #rollertools-page")) break;
      const images = node.querySelectorAll("img").length;
      const children = node.children.length;
      if (images > 2 || children > 16) break;
      best = node;
      node = node.parentElement;
    }
    return best;
  }

  function inventoryRoots() {
    const roots = [];
    if (isInventoryPath()) roots.push(document.body);
    if (document.body) {
      let guard = 0;
      for (const el of document.querySelectorAll('[class*="inventory" i], [id*="inventory" i]')) {
        if (el.closest(OWN_UI_SELECTOR)) continue;
        if (el.querySelectorAll("*").length > 5000) continue;
        roots.push(el);
        if (++guard >= 12) break;
      }
    }
    return roots;
  }

  function collectInventoryCards() {
    const roots = inventoryRoots();
    const cards = new Map(); // card -> identity
    if (roots.length === 0) return cards;
    for (const root of roots) {
      // Attribute-driven cards.
      let attrCount = 0;
      for (const el of root.querySelectorAll("[data-item-id][data-item-type], [data-item-type][data-itemid]")) {
        if (++attrCount > 600) break;
        if (el.closest(OWN_UI_SELECTOR)) continue;
        const identity = identityFromAttributes(el);
        if (!identity) continue;
        const meta = resolveMeta(identity);
        if (!meta || meta.itemType !== "miner") continue;
        if (el.querySelector(".item-price-wrapper, a.marketplace-buy-item-card")) continue;
        if (el.querySelectorAll("*").length > 400) continue;
        cards.set(el, identity);
      }
      // Image-driven cards (miner artwork resolved through the cached catalog).
      let imgCount = 0;
      for (const img of root.querySelectorAll("img[src], img[data-src]")) {
        if (++imgCount > 1500) break;
        if (img.closest(OWN_UI_SELECTOR)) continue;
        const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
        const name = core.imageBasename(src);
        if (!name) continue;
        const item = catalog.getByImageName(name);
        if (!item || item.itemType !== "miner") continue;
        const card = pickCardFromImage(img, root);
        if (!card || card.closest(OWN_UI_SELECTOR)) continue;
        if (card.querySelector(":scope > .item-price-wrapper, :scope > a.marketplace-buy-item-card")) continue;
        if (card.querySelectorAll("img").length > 2) continue;
        // Skip cards already covered by an attribute-driven entry or a parent/child duplicate.
        let duplicate = false;
        for (const existing of cards.keys()) {
          if (existing === card || existing.contains(card) || card.contains(existing)) {
            duplicate = true;
            break;
          }
        }
        if (!duplicate) cards.set(card, { itemType: item.itemType, itemId: item.itemId });
      }
    }
    return cards;
  }

  function removeInventoryRatioBoxes() {
    for (const box of document.querySelectorAll(".rt-ratio-badges--inventory")) {
      const parent = box.parentElement;
      if (parent) parent.removeAttribute("data-rt-sig");
      box.remove();
    }
  }

  function processInventoryCards() {
    if (!marketSettings.ratioBadges || !marketSettings.livePriceUpdates) {
      removeInventoryRatioBoxes();
      return;
    }
    const cards = collectInventoryCards();
    if (cards.size === 0) return;
    for (const [card, identity] of cards) {
      const meta = resolveMeta(identity);
      if (!meta) continue;
      const ask = market.getBestAsk(identity.itemType, identity.itemId);
      const host = card;
      if (!ask) {
        removeRatioBoxes(card);
        card.removeAttribute("data-rt-sig");
        continue;
      }
      const ratios = core.computeRatios({ price: ask.priceRlt, powerPh: meta.powerPh, bonusPercent: meta.bonusPercent });
      const signature = [
        "inventory",
        identity.itemType,
        identity.itemId,
        ask.priceRlt,
        meta.powerPh,
        meta.bonusPercent,
        meta.width,
        meta.level,
      ].join("|");
      applyRatioBox(card, host, {
        meta,
        priceRlt: ask.priceRlt,
        ratios,
        live: true,
        source: "live",
        variant: "inventory",
        signature,
      });
    }
  }

  /* -------------------- Native marketplace sort options ------------------ */

  function findSortSelectContainer() {
    const panel = document.querySelector(".search-and-sort-panel");
    if (panel) {
      const direct = panel.querySelector(".search-and-sort-wrapper > .d-flex .marketplace-select-item:not(.short)");
      if (direct) return direct;
    }
    return (
      document.querySelector(".search-and-sort-panel .marketplace-select-item:not(.short)") ||
      document.querySelector(".marketplace-select-item:not(.short)") ||
      null
    );
  }

  function findSortValueEl() {
    const container = findSortSelectContainer();
    if (!container) return null;
    return (
      container.querySelector(".marketplace-select-filter__single-value") ||
      container.querySelector('[class*="select-filter__singleValue"]') ||
      container.querySelector('[class*="singleValue"]') ||
      null
    );
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    try {
      const style = globalThis.getComputedStyle ? globalThis.getComputedStyle(el) : null;
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    } catch (_error) {
      /* ignore */
    }
    return true;
  }

  function findSortListboxIn(scope) {
    if (!scope) return null;
    return (
      scope.querySelector('[role="listbox"]') ||
      scope.querySelector('[class*="select-filter__menu-list"]') ||
      scope.querySelector('[class*="__menu-list"]') ||
      scope.querySelector('[class*="select-filter__menu"]') ||
      scope.querySelector('[class*="__menu"]') ||
      null
    );
  }

  function findOpenSortListbox() {
    const container = findSortSelectContainer();
    if (!container) return null;
    const inside = findSortListboxIn(container);
    if (inside && isElementVisible(inside)) return inside;
    // Fallback for menu portals rendered outside the select container.
    for (const candidate of document.querySelectorAll(
      '[role="listbox"], [class*="select-filter__menu-list"], [class*="__menu-list"]'
    )) {
      if (candidate.closest(".marketplace-select-item.short")) continue;
      const owner = candidate.closest(".marketplace-select-item");
      if (owner && owner !== container) continue;
      if (!isElementVisible(candidate)) continue;
      return candidate;
    }
    return null;
  }

  function injectSortOptionsInto(listbox) {
    if (!marketSettings.serverSort || !listbox) return;
    const hasPh = listbox.querySelector('.rt-native-sort-option[data-rt-sort="ph"]');
    const hasPercent = listbox.querySelector('.rt-native-sort-option[data-rt-sort="percent"]');
    if (hasPh && hasPercent) return;
    for (const stale of listbox.querySelectorAll(".rt-native-sort-option")) stale.remove();

    const sampleOpt = listbox.querySelector(
      '[role="option"]:not(.rt-native-sort-option), [class*="select-filter__option"]:not(.rt-native-sort-option), [class*="__option"]:not(.rt-native-sort-option)'
    );
    const baseClass = sampleOpt
      ? sampleOpt.className
          .split(/\s+/)
          .filter((name) => name && name !== "rt-native-sort-option" && !name.includes("--is-selected"))
          .join(" ")
      : "marketplace-select-filter__option";

    for (const sort of ["ph", "percent"]) {
      const option = document.createElement("div");
      option.className = `${baseClass} rt-native-sort-option`.trim();
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      option.setAttribute("data-rt-sort", sort);
      option.setAttribute("data-rt-injected", "1");

      const label = document.createElement("span");
      label.className = "rt-native-sort-option__label";
      label.textContent = RT_SORT_LABELS[sort];
      const tag = document.createElement("span");
      tag.className = "rt-native-sort-option__tag";
      tag.textContent = "Rollertools";
      option.append(label, tag);
      listbox.appendChild(option);
    }
  }

  function removeInjectedSortOptions() {
    for (const el of document.querySelectorAll(".rt-native-sort-option")) el.remove();
  }

  function ensureNativeSortOptions() {
    if (!started) return;
    if (!marketSettings.serverSort || !isMarketplaceListPath() || isRollertoolsActive()) {
      removeInjectedSortOptions();
      return;
    }
    const listbox = findOpenSortListbox();
    if (!listbox) return;
    injectSortOptionsInto(listbox);
    applyNativeSortLabel();
  }

  function scheduleMenuInject(delay = 20) {
    if (!started) return;
    if (menuInjectTimer) return;
    menuInjectTimer = setTimeout(() => {
      menuInjectTimer = null;
      try {
        ensureNativeSortOptions();
      } catch (error) {
        console.warn("[Rollertools] sort menu injection failed:", error);
      }
    }, delay);
  }

  function setSingleValueText(el, text) {
    if (!el) return;
    if (el.childNodes.length === 1 && el.firstChild.nodeType === 3) {
      if (el.firstChild.nodeValue !== text) el.firstChild.nodeValue = text;
      return;
    }
    if (el.children.length === 0) {
      if (el.textContent !== text) el.textContent = text;
      return;
    }
    if (el.textContent !== text) el.textContent = text;
  }

  function captureNativeOriginalLabel() {
    const el = findSortValueEl();
    if (!el) return;
    const text = (el.textContent || "").trim();
    if (!text || text === RT_SORT_LABELS.ph || text === RT_SORT_LABELS.percent) return;
    sortState.nativeLabel = text;
  }

  function applyNativeSortLabel() {
    if (!sortState.active || !marketSettings.serverSort) return;
    const el = findSortValueEl();
    if (!el) return;
    if (sortState.nativeLabel === null) captureNativeOriginalLabel();
    const label = RT_SORT_LABELS[sortState.sort] || RT_SORT_LABELS.ph;
    setSingleValueText(el, label);
  }

  function restoreNativeSortLabel() {
    const el = findSortValueEl();
    const label = sortState.nativeLabel;
    sortState.nativeLabel = null;
    if (!el || !label) return;
    setSingleValueText(el, label);
  }

  function closeNativeSortMenu() {
    const container = findSortSelectContainer();
    const input =
      (container && container.querySelector('input[id$="-input"], input[role="combobox"], input')) ||
      document.getElementById("react-select-2-input");
    if (!input) return;
    try {
      if (typeof input.focus === "function") input.focus({ preventScroll: true });
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(event);
    } catch (_error) {
      /* ignore */
    }
    try {
      if (typeof input.blur === "function") input.blur();
    } catch (_error) {
      /* ignore */
    }
  }

  function onDocumentMouseDown(event) {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    const rtOption = target.closest(".rt-native-sort-option");
    if (!rtOption) return;
    // Keep focus in the react-select input so its menu does not unmount before click.
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
  }

  function onDocumentClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    const rtOption = target.closest(".rt-native-sort-option");
    if (rtOption) {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
      const sort = rtOption.getAttribute("data-rt-sort");
      closeNativeSortMenu();
      if (marketSettings.serverSort && (sort === "ph" || sort === "percent")) activateServerSort(sort);
      return;
    }
    if (!sortState.active || !marketSettings.serverSort) return;
    const nativeOption = target.closest('[role="option"], [class*="select-filter__option"], [class*="__option"]');
    if (!nativeOption || nativeOption.closest(".rt-native-sort-option")) return;
    if (nativeOption.closest(".marketplace-select-item.short")) return;
    if (!nativeOption.closest('.search-and-sort-panel, .marketplace-select-item, [role="listbox"]')) return;
    deactivateServerSort();
  }

  function onDocumentKeydown(event) {
    if (!sortState.active || !marketSettings.serverSort) return;
    if (event.key !== "Enter") return;
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    if (target.closest(".rt-native-sort-option")) return;
    const container = findSortSelectContainer();
    if (!container || !container.contains(target)) return;
    if (!findOpenSortListbox()) return;
    deactivateServerSort();
  }

  /* --------------------------- Server sorting --------------------------- */

  function createPager() {
    const pager = document.createElement("div");
    pager.className = "rt-server-pager";
    pager.setAttribute("data-rt-injected", "1");

    const status = document.createElement("span");
    status.className = "rt-server-pager__status";
    status.setAttribute("aria-live", "polite");

    const prev = document.createElement("button");
    prev.type = "button";
    prev.className = "rt-sort-btn";
    prev.textContent = "‹ Prev";
    prev.addEventListener("click", () => {
      if (!sortState.active || sortState.loading || !marketSettings.serverSort) return;
      sortState.offset = Math.max(0, sortState.offset - sortState.limit);
      fetchBestMiners();
    });

    const next = document.createElement("button");
    next.type = "button";
    next.className = "rt-sort-btn";
    next.textContent = "Next ›";
    next.addEventListener("click", () => {
      if (!sortState.active || sortState.loading || !marketSettings.serverSort) return;
      if (sortState.offset + sortState.limit >= sortState.total) return;
      sortState.offset += sortState.limit;
      fetchBestMiners();
    });

    pager.append(status, prev, next);
    pagerEl = pager;
    statusEl = status;
    prevBtn = prev;
    nextBtn = next;
    return pager;
  }

  function findMarketContentAnchor() {
    const candidates = [
      document.querySelector(".content .main-container"),
      document.querySelector(".content"),
      document.querySelector("main"),
    ].filter(Boolean);
    return candidates[0] || document.body;
  }

  function findNativeGridHost(cards) {
    if (!cards.length) return null;
    const first = cards[0];
    let host = first.parentElement;
    if (!host) return null;
    // If the first card is wrapped in its own cell, climb until the host
    // contains most of the cards (but never into the page shell).
    let guard = 0;
    while (
      host.parentElement &&
      guard++ < 5 &&
      !host.matches(".content, main, body, #rollertools-page") &&
      cards.filter((c) => host.contains(c)).length < Math.max(1, Math.floor(cards.length * 0.8))
    ) {
      host = host.parentElement;
    }
    if (host.matches(".content, main, body") || host.querySelectorAll("*").length > 4000) return first.parentElement;
    return host;
  }

  function ensureWrap(host) {
    if (!wrapEl) {
      wrapEl = document.createElement("div");
      wrapEl.id = WRAP_ID;
      wrapEl.className = "rt-server-sort-wrap";
      wrapEl.setAttribute("data-rt-injected", "1");
      pagerEl = createPager();
      gridEl = document.createElement("div");
      gridEl.id = GRID_ID;
      gridEl.className = "rt-best-grid";
      wrapEl.append(pagerEl, gridEl);
    }
    if (!wrapEl.isConnected) {
      if (host && host.parentElement) host.parentElement.insertBefore(wrapEl, host);
      else findMarketContentAnchor().prepend(wrapEl);
    } else if (host && wrapEl.nextElementSibling !== host && host.parentElement) {
      // Keep our grid directly before the native grid it replaces.
      if (wrapEl.parentElement !== host.parentElement || wrapEl.nextElementSibling !== host) {
        host.parentElement.insertBefore(wrapEl, host);
      }
    }
    return wrapEl;
  }

  function hideNativeCards(cards) {
    for (const card of cards) {
      if (!card.classList.contains("rt-native-sorted-hide")) card.classList.add("rt-native-sorted-hide");
    }
  }

  function unhideNativeCards() {
    for (const el of document.querySelectorAll(".rt-native-sorted-hide")) el.classList.remove("rt-native-sorted-hide");
  }

  function removeWrap() {
    if (wrapEl) wrapEl.remove();
    if (gridEl) gridEl.remove();
    wrapEl = null;
    gridEl = null;
    pagerEl = null;
    statusEl = null;
    prevBtn = null;
    nextBtn = null;
    gridRenderKey = "";
  }

  function renderSortUi() {
    if (!statusEl && !prevBtn && !nextBtn) return;
    const active = sortState.active;
    let text = "";
    if (active) {
      const mode = sortState.sort === "percent" ? "Best RLT/%" : "Best RLT/PH";
      if (sortState.loading) text = `${mode} · Loading best miners…`;
      else if (sortState.error) text = `${mode} · Error: ${sortState.error}`;
      else if (sortState.miners.length === 0) text = `${mode} · No miners with a live ask match yet.`;
      else {
        const from = sortState.offset + 1;
        const to = sortState.offset + sortState.miners.length;
        const totalText = sortState.total ? ` of ${sortState.total}` : "";
        text = `${mode} · ${from}–${to}${totalText} miners · lower is better`;
      }
    }
    if (statusEl && statusEl.textContent !== text) statusEl.textContent = text;
    if (statusEl) statusEl.classList.toggle("is-error", Boolean(active && sortState.error));
    if (prevBtn) prevBtn.disabled = sortState.loading || sortState.offset <= 0;
    if (nextBtn) nextBtn.disabled = sortState.loading || sortState.offset + sortState.limit >= sortState.total;
  }

  function gridSignature() {
    if (!sortState.active) return "inactive";
    return [
      sortState.sort,
      sortState.offset,
      sortState.total,
      sortState.loading ? "1" : "0",
      sortState.error || "",
      sortState.miners
        .map((m) => `${m.itemType}:${m.itemId}:${m.price}:${m.ratio}:${m.rltPerPh}:${m.rltPerPercent}`)
        .join(","),
    ].join("|");
  }

  function renderBestGrid() {
    if (!gridEl) return;
    const key = gridSignature();
    if (key === gridRenderKey) return;
    gridRenderKey = key;
    gridEl.textContent = "";
    if (!sortState.active) return;
    if (sortState.loading && sortState.miners.length === 0) {
      const loading = document.createElement("p");
      loading.className = "rt-best-state";
      loading.textContent = "Loading the best miners from the Rollergods API…";
      gridEl.appendChild(loading);
      return;
    }
    if (sortState.error) {
      const box = document.createElement("div");
      box.className = "rt-best-state rt-best-state--error";
      const msg = document.createElement("p");
      msg.textContent = `Could not load best miners: ${sortState.error}`;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "rt-sort-btn";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => fetchBestMiners());
      box.append(msg, retry);
      gridEl.appendChild(box);
      return;
    }
    if (sortState.miners.length === 0) {
      const empty = document.createElement("p");
      empty.className = "rt-best-state";
      empty.textContent = "No miners with a live ask are available yet. Make sure the API collector is running.";
      gridEl.appendChild(empty);
      return;
    }
    for (const miner of sortState.miners) {
      const meta = resolveMeta({ itemType: miner.itemType, itemId: miner.itemId });
      const card = buildRollerCoinCard({
        ...miner,
        name: miner.name || (meta && meta.name) || miner.itemId,
        level: miner.level !== undefined && miner.level !== null ? miner.level : meta && meta.level,
        rarity: miner.rarity || (meta && meta.rarity),
        rarityColor: miner.rarityColor || (meta && meta.rarityColor),
        imageUrl: miner.imageUrl || (meta && meta.imageUrl),
        power: miner.power !== undefined && miner.power !== null ? miner.power : meta && meta.power,
        powerPh: miner.powerPh !== undefined && miner.powerPh !== null ? miner.powerPh : meta && meta.powerPh,
        bonusPercent:
          miner.bonusPercent !== undefined && miner.bonusPercent !== null ? miner.bonusPercent : meta && meta.bonusPercent,
        width: miner.width !== undefined && miner.width !== null ? miner.width : meta && meta.width,
      });
      if (!card) continue;
      gridEl.appendChild(card);
      processMarketCard(card);
    }
  }

  async function fetchBestMiners() {
    if (!sortState.active) return;
    const seq = ++sortState.seq;
    sortState.loading = true;
    sortState.error = null;
    renderSortUi();
    const query = core.buildQuery({
      sort: sortState.sort,
      limit: sortState.limit,
      offset: sortState.offset,
    });
    let res;
    try {
      res = await api.api(`/api/v1/miners/best${query}`, { timeoutMs: 20000 });
    } catch (error) {
      res = { ok: false, error: String((error && error.message) || error) };
    }
    if (seq !== sortState.seq || !sortState.active) return;
    sortState.loading = false;
    if (!res.ok || !res.data) {
      sortState.error = res.error || `Request failed (HTTP ${res.status || "?"})`;
      sortState.miners = [];
      sortState.total = 0;
    } else {
      const rows = Array.isArray(res.data.miners) ? res.data.miners : [];
      sortState.miners = rows.map((row) => core.normalizeMinerRow(row, sortState.sort)).filter(Boolean);
      const total = Number(res.data.total);
      sortState.total = Number.isFinite(total) ? total : sortState.offset + sortState.miners.length;
      if (sortState.miners.length === 0 && sortState.total > 0 && sortState.offset > 0) {
        // Page moved out of range (list shrank): jump back to the first page.
        sortState.offset = 0;
        return fetchBestMiners();
      }
    }
    refresh();
  }

  function activateServerSort(sort) {
    if (sort !== "ph" && sort !== "percent") return;
    if (!marketSettings.serverSort) return;
    if (!sortState.active) captureNativeOriginalLabel();
    sortState.active = true;
    sortState.sort = sort;
    sortState.offset = 0;
    sortState.miners = [];
    sortState.total = 0;
    sortState.error = null;
    applyNativeSortLabel();
    fetchBestMiners();
    refresh();
  }

  function deactivateServerSort() {
    if (!sortState.active) {
      renderSortUi();
      return;
    }
    sortState.active = false;
    sortState.seq += 1;
    sortState.loading = false;
    sortState.error = null;
    sortState.miners = [];
    sortState.total = 0;
    sortState.offset = 0;
    removeWrap();
    unhideNativeCards();
    restoreNativeSortLabel();
    renderSortUi();
    scheduleRefresh(0);
  }

  function updateSortUi(cards) {
    if (!isMarketplacePath() || isRollertoolsActive()) {
      if (sortState.active) deactivateServerSort();
      if (wrapEl) removeWrap();
      return;
    }
    if (!marketSettings.serverSort) {
      if (sortState.active) deactivateServerSort();
      if (wrapEl) removeWrap();
      removeInjectedSortOptions();
      return;
    }
    if (sortState.active) {
      const host = findNativeGridHost(cards);
      ensureWrap(host);
      hideNativeCards(cards);
      renderBestGrid();
      renderSortUi();
      applyNativeSortLabel();
    } else if (wrapEl) {
      removeWrap();
    }
    scheduleMenuInject();
  }

  /* ------------------------ Live new-item updates ----------------------- */

  function gridCardsIn(host) {
    if (!host) return [];
    return Array.from(host.querySelectorAll(MARKET_CARD_SELECTOR)).filter((card) => !card.closest(OWN_UI_SELECTOR));
  }

  function findNativeCardContainer(cards) {
    const counts = new Map();
    for (const card of cards) {
      if (card.closest(OWN_UI_SELECTOR)) continue;
      const grid = card.closest(".marketplace-buy-items-list");
      if (grid && !grid.closest(OWN_UI_SELECTOR) && !grid.closest("#rollertools-page")) {
        counts.set(grid, (counts.get(grid) || 0) + 1);
        continue;
      }
      const parent = card.parentElement;
      if (parent && !parent.matches("body, .content, main, #rollertools-page")) {
        counts.set(parent, (counts.get(parent) || 0) + 1);
      }
    }
    let best = null;
    let bestCount = 0;
    for (const [el, count] of counts) {
      if (count > bestCount) {
        best = el;
        bestCount = count;
      }
    }
    if (best) return best;
    const list = document.querySelector(".marketplace-buy-items-list");
    if (list && !list.closest(OWN_UI_SELECTOR) && !list.closest("#rollertools-page")) return list;
    return null;
  }

  function gridHasIdentity(host, itemType, itemId) {
    const key = core.itemKey(itemType, itemId);
    for (const card of gridCardsIn(host)) {
      const identity = extractIdentity(card);
      if (identity && core.itemKey(identity.itemType, identity.itemId) === key) return true;
    }
    return false;
  }

  function removeGridCard(card) {
    if (!card) return;
    if (card.hasAttribute("data-rt-live-new")) {
      const identity = extractIdentity(card);
      if (identity) {
        const key = core.itemKey(identity.itemType, identity.itemId);
        if (injectedCardsByKey.get(key) === card) injectedCardsByKey.delete(key);
      }
      builtCardInfo.delete(card);
      card.remove();
      return;
    }
    const host = card.parentElement;
    if (!host) {
      card.remove();
      return;
    }
    const identity = extractIdentity(card);
    displacedNativeCards.push({
      card,
      host,
      key: identity ? core.itemKey(identity.itemType, identity.itemId) : null,
    });
    card.remove();
  }

  function restoreDisplacedNativeCards() {
    if (displacedNativeCards.length === 0) return;
    const entries = displacedNativeCards.splice(0).reverse();
    for (const entry of entries) {
      const { card, host, key } = entry;
      if (!card || card.isConnected) continue;
      if (!host || !host.isConnected) continue;
      if (host.closest(OWN_UI_SELECTOR)) continue;
      if (key) {
        const exists = gridCardsIn(host).some((existing) => {
          const identity = extractIdentity(existing);
          return identity && core.itemKey(identity.itemType, identity.itemId) === key;
        });
        if (exists) continue;
      }
      if (sortState.active) card.classList.add("rt-native-sorted-hide");
      host.appendChild(card);
    }
  }

  function removeInjectedLiveCards() {
    for (const card of Array.from(document.querySelectorAll('[data-rt-live-new="1"]'))) {
      const identity = extractIdentity(card);
      if (identity) {
        const key = core.itemKey(identity.itemType, identity.itemId);
        if (injectedCardsByKey.get(key) === card) injectedCardsByKey.delete(key);
      }
      builtCardInfo.delete(card);
      card.remove();
    }
    injectedCardsByKey.clear();
    restoreDisplacedNativeCards();
  }

  function processLiveItemBatch(changes) {
    if (!Array.isArray(changes) || changes.length === 0) return;
    if (!marketSettings.liveItemUpdates) return;
    if (sortState.active || isRollertoolsActive() || !isMarketplaceListPath()) return;

    const cards = queryMarketCards();
    const host = findNativeCardContainer(cards);
    if (!host) return;

    for (const change of changes) {
      if (!marketSettings.liveItemUpdates) break;
      if (sortState.active || isRollertoolsActive() || !isMarketplaceListPath()) break;
      if (!host.isConnected) break;

      const { itemType, itemId } = change;
      const key = core.itemKey(itemType, itemId);
      const existingInjected = injectedCardsByKey.get(key);
      if (existingInjected) {
        if (existingInjected.isConnected) continue;
        injectedCardsByKey.delete(key);
      }
      // If the item already has a visible card, the normal refresh updates its live data.
      if (gridHasIdentity(host, itemType, itemId)) continue;

      // Must resolve in the cached catalog.
      const meta = resolveMeta({ itemType, itemId });
      if (!meta) continue;

      const bestAskMicro = core.toFiniteNumber(change.bestAsk);
      if (bestAskMicro === null) continue;
      const priceRlt = bestAskMicro / core.MICRO_PER_RLT;
      const ask = market.getBestAsk(itemType, itemId);
      const totalCount = (ask && Number(ask.totalCount)) || meta.totalCount || 1;

      const card = buildRollerCoinCard({
        itemType,
        itemId,
        name: meta.name,
        level: meta.level,
        rarity: meta.rarity,
        rarityColor: meta.rarityColor,
        imageUrl: meta.imageUrl,
        power: meta.power,
        powerPh: meta.powerPh,
        bonusPercent: meta.bonusPercent,
        width: meta.width,
        price: priceRlt,
        priceMicro: bestAskMicro,
        totalCount,
      });
      if (!card) continue;
      card.setAttribute("data-rt-live-new", "1");

      const countBefore = gridCardsIn(host).length;
      host.insertBefore(card, host.firstElementChild || null);
      injectedCardsByKey.set(key, card);

      // Keep the total number of cards the same: remove the last card from the bottom.
      if (countBefore > 0) {
        const afterCards = gridCardsIn(host);
        if (afterCards.length > countBefore) {
          for (let i = afterCards.length - 1; i >= 0; i--) {
            const candidate = afterCards[i];
            if (candidate === card) continue;
            removeGridCard(candidate);
            break;
          }
        }
      }
      processMarketCard(card);
    }
  }

  function onLiveBooksEvent(event) {
    if (!marketSettings.liveItemUpdates) return;
    if (!event || event.type !== "books" || !Array.isArray(event.changes)) return;
    for (const change of event.changes) {
      if (!change || !change.itemType || !change.itemId) continue;
      if (change.bestAsk === null || change.bestAsk === undefined) continue;
      const bestAsk = core.toFiniteNumber(change.bestAsk);
      if (bestAsk === null || bestAsk <= 0) continue;
      const key = core.itemKey(change.itemType, change.itemId);
      pendingLiveChanges.set(key, {
        itemType: change.itemType,
        itemId: change.itemId,
        currency: change.currency || "RLT",
        bestAsk,
      });
    }
    if (pendingLiveChanges.size === 0) return;
    if (liveBatchTimer) return;
    liveBatchTimer = setTimeout(() => {
      liveBatchTimer = null;
      const all = Array.from(pendingLiveChanges.values());
      pendingLiveChanges.clear();
      // Throttle bursts (e.g. reconnect floods) to the newest few changes.
      const batch = all.slice(-LIVE_ITEMS_MAX_BATCH);
      try {
        processLiveItemBatch(batch);
      } catch (error) {
        console.warn("[Rollertools] live new-item injection failed:", error);
      }
    }, LIVE_ITEMS_BATCH_MS);
  }

  function startLiveItemSubscription() {
    if (liveItemsUnsubscribe || !started) return;
    if (!market || typeof market.subscribe !== "function") return;
    liveItemsUnsubscribe = market.subscribe(onLiveBooksEvent);
  }

  function stopLiveItemSubscription() {
    if (liveItemsUnsubscribe) {
      try {
        liveItemsUnsubscribe();
      } catch (_error) {
        /* ignore */
      }
      liveItemsUnsubscribe = null;
    }
    if (liveBatchTimer) {
      clearTimeout(liveBatchTimer);
      liveBatchTimer = null;
    }
    pendingLiveChanges.clear();
  }

  /* --------------------- Settings / feature toggles --------------------- */

  function removeAllLivePrices() {
    for (const el of document.querySelectorAll(".rt-live-price")) el.remove();
    for (const el of document.querySelectorAll('[data-rt-live="1"]')) el.removeAttribute("data-rt-live");
  }

  function removeAllRatioBoxes() {
    for (const box of document.querySelectorAll(".rt-ratio-badges")) box.remove();
    for (const el of document.querySelectorAll("[data-rt-sig]")) el.removeAttribute("data-rt-sig");
  }

  function applySettingsLive() {
    if (!marketSettings.livePriceUpdates) {
      removeAllLivePrices();
      removeInventoryRatioBoxes();
    }
    if (!marketSettings.ratioBadges) removeAllRatioBoxes();
    if (!marketSettings.serverSort) {
      removeInjectedSortOptions();
      if (sortState.active) deactivateServerSort();
    }
    if (!marketSettings.liveItemUpdates) {
      stopLiveItemSubscription();
      removeInjectedLiveCards();
    } else {
      startLiveItemSubscription();
    }
    if (marketSettings.serverSort) scheduleMenuInject(0);
    else removeInjectedSortOptions();
    scheduleRefresh(0);
  }

  function onStorageChanged(changes) {
    if (!changes) return;
    let marketChanged = false;
    if (changes.marketSettings) {
      settingsLiveUpdateSeen = true;
      marketSettings = normalizeMarketSettings(changes.marketSettings.newValue);
      marketChanged = true;
    }
    if (changes.interfaceSettings) {
      interfaceSettingsLiveUpdateSeen = true;
      interfaceSettings = normalizeInterfaceSettings(changes.interfaceSettings.newValue);
      scheduleRefresh(0);
    }
    if (marketChanged) applySettingsLive();
  }

  async function loadMarketSettings() {
    try {
      const stored = await api.storageGet(["marketSettings", "interfaceSettings"]);
      if (stored && typeof stored === "object") {
        if (
          !settingsLiveUpdateSeen &&
          Object.prototype.hasOwnProperty.call(stored, "marketSettings")
        ) {
          marketSettings = normalizeMarketSettings(stored.marketSettings);
        }
        if (
          !interfaceSettingsLiveUpdateSeen &&
          Object.prototype.hasOwnProperty.call(stored, "interfaceSettings")
        ) {
          interfaceSettings = normalizeInterfaceSettings(stored.interfaceSettings);
        }
      }
    } catch (_error) {
      /* keep defaults */
    }
    if (!settingsLiveUpdateSeen || !interfaceSettingsLiveUpdateSeen) applySettingsLive();
  }

  /* ------------------------------- Main --------------------------------- */

  function refresh() {
    if (!document.body) return;
    formatRewardModalPowers();
    if (isRollertoolsActive()) {
      if (sortState.active) deactivateServerSort();
      else if (wrapEl) removeWrap();
      removeInjectedSortOptions();
      if (
        injectedCardsByKey.size > 0 ||
        displacedNativeCards.length > 0 ||
        document.querySelector('[data-rt-live-new="1"]')
      ) {
        removeInjectedLiveCards();
      }
      callRoiHook("onRefresh", { cards: [], rollertoolsActive: true });
      return;
    }
    const cards = queryMarketCards();
    // Marketplace badges (any page that shows marketplace buy cards).
    for (const card of cards) processMarketCard(card);
    // Inventory / owned miner badges.
    processInventoryCards();
    // Server-driven sorting on the marketplace browse page.
    updateSortUi(cards);
    if (sortState.active && gridEl) {
      for (const card of gridEl.querySelectorAll(".marketplace-buy-item-card")) processMarketCard(card);
    }
    if (
      (!marketSettings.liveItemUpdates || !isMarketplaceListPath()) &&
      (injectedCardsByKey.size > 0 ||
        displacedNativeCards.length > 0 ||
        document.querySelector('[data-rt-live-new="1"]'))
    ) {
      removeInjectedLiveCards();
    }
    ensureNativeSortOptions();
    callRoiHook("onRefresh", { cards, rollertoolsActive: false });
  }

  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver(() => {
      scheduleRefresh();
      scheduleMenuInject();
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function start() {
    if (started) return;
    started = true;
    subscriptions.push(catalog.subscribe(() => scheduleRefresh(60)));
    subscriptions.push(
      market.subscribe((event) => {
        if (event.type === "books") scheduleRefresh(80);
        else scheduleRefresh(120);
      })
    );
    if (api && typeof api.onStorageChanged === "function") {
      subscriptions.push(api.onStorageChanged(onStorageChanged));
    }
    document.addEventListener("mousedown", onDocumentMouseDown, true);
    document.addEventListener("click", onDocumentClick, true);
    document.addEventListener("keydown", onDocumentKeydown, true);
    catalog.load().catch(() => {});
    startObserver();
    loadMarketSettings();
    refresh();
  }

  function onRouteChange() {
    if (!started) return;
    scheduleRefresh(20);
    scheduleMenuInject(20);
  }

  globalThis.RollertoolsMarketplace = {
    start,
    refresh,
    onRouteChange,
    activateServerSort,
    deactivateServerSort,
    getSortState: () => ({ ...sortState, miners: undefined }),
    getSettings: () => ({ ...marketSettings }),
    extractIdentity,
    resolveMeta,
    getCardMeta: (card) => {
      if (!card) return null;
      const info = builtCardInfo.get(card) || null;
      const identity = extractIdentity(card);
      return mergeMeta(identity ? resolveMeta(identity) : null, info && info.meta);
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
