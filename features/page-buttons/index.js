/*
 * Rollertools inline page integrations (no buttons / popups):
 *   - Game/home page: hides RollerCoin's FREE RLT sprite/taskwall elements and
 *     embeds the interactive room planner inline under the normal room.
 *   - League page (/game/league): renders league promotion/reward stats in a
 *     panel on the right side of the page.
 *   - Storage/inventory page (/storage...): renders inventory summary stats at
 *     the top of the inventory panel (above the tabs).
 *
 * Controlled by Interface settings (roomCalculatorButton, inventoryStatsButton,
 * leagueInfoButton) and mounted through the registered feature modules.
 */
(function () {
  "use strict";

  const ui = globalThis.RollertoolsUI;
  const api = globalThis.RollertoolsApi;
  const core = globalThis.RollertoolsCore;
  const catalog = globalThis.RollertoolsCatalog || null;
  const market = globalThis.RollertoolsMarket || null;
  const session = globalThis.RollertoolsSession || null;
  const tabs = globalThis.RollertoolsTabs;
  const logic =
    (globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.pageButtons) || null;
  if (!ui || !api || !core || !tabs || !logic) return;

  const FREE_RTL_SELECTORS =
    ".desk-free-rlt-sprite-wrapper, .mobile-free-rlt-sprite-wrapper";
  const OWN_UI_SELECTOR =
    "#rollertools-page, .rt-inline-inventory-stats, .rt-inline-league-rail, .rt-inline-game-room, .rt-merge-tip";

  let started = false;
  let settings = logic.normalizeInterfaceSettings(null);
  let syncTimer = null;
  let routeTimer = null;
  let mainTimer = null;
  let observer = null;
  let lastHref = "";
  let leagueEmbed = null;
  let gameRoomEmbed = null;
  let inventoryStats = null;
  let inventoryTimer = null;
  let inventoryRefreshInFlight = false;
  let inventoryRefreshPending = null;
  const cleanups = [];

  /* ------------------------------ helpers ------------------------------- */

  function contentRoot() {
    const nodes = Array.from(document.querySelectorAll(".content"));
    const visible = nodes.find(
      (el) => el.getClientRects().length > 0 && !el.hasAttribute("data-rollertools-active")
    );
    return visible || nodes[0] || document.body;
  }

  function hubActive() {
    return (
      Boolean(document.querySelector(".content[data-rollertools-active]")) ||
      logic.isHubRoute(location.pathname, location.hash)
    );
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch (_error) {
      return true;
    }
  }

  function detectPageKind() {
    if (hubActive()) return "hub";
    const pathKind = logic.routeKind(location.pathname, location.hash);
    if (pathKind === "hub") return "hub";
    if (
      document.querySelector(
        ".inventory-tab-panel, .inventory-page-container, .storage-container"
      )
    ) {
      return "storage";
    }
    if (document.querySelector(".leagues-wrapper, .leagues-carousel-wrapper")) return "league";
    if (
      document.querySelector(
        ".main-game, .room-menu-container, .main-game-container"
      )
    ) {
      return "game";
    }
    return pathKind;
  }

  function isStoragePage() {
    return detectPageKind() === "storage";
  }

  function isLeaguePage() {
    return detectPageKind() === "league";
  }

  function isGamePage() {
    return detectPageKind() === "game";
  }

  function isOwnElement(el) {
    return Boolean(el && typeof el.closest === "function" && el.closest(OWN_UI_SELECTOR));
  }

  function isOwnMutation(mutation) {
    const target = mutation.target;
    if (target && target.nodeType === 1 && isOwnElement(target)) return true;
    if (target && target.nodeType !== 1 && target.parentElement && isOwnElement(target.parentElement)) {
      return true;
    }
    const added = mutation.addedNodes || [];
    if (added.length > 0) {
      let allOwn = true;
      for (const node of added) {
        if (node.nodeType === 1) {
          if (!isOwnElement(node)) {
            allOwn = false;
            break;
          }
        } else {
          const parent = node.parentElement;
          if (!parent || !isOwnElement(parent)) {
            allOwn = false;
            break;
          }
        }
      }
      if (allOwn) return true;
    }
    return false;
  }

  /* --------------------------- feature ctx ------------------------------- */

  function createFeatureContext(host, stateRef) {
    const storageListeners = new Set();
    const catalogListeners = new Set();
    const marketListeners = new Set();
    const defaultState = {
      apiBase: core && typeof core.normalizeApiBase === "function" ? core.normalizeApiBase(null) : "",
      linkToken: "",
      linkProfile: {},
      linkStatus: {},
      marketSettings: {
        livePriceUpdates: true,
        ratioBadges: true,
        serverSort: true,
        liveItemUpdates: true,
      },
      interfaceSettings: settings,
    };
    const ctx = {
      root: host,
      state: defaultState,
      api,
      core,
      catalog,
      market,
      session,
      contentApi: globalThis.RollertoolsContent || null,
      ui,
      h: ui.h,
      $: (id) => ui.$(host, id),
      setText: ui.setText,
      setStatus: ui.setStatus,
      safeHttpUrl: ui.safeHttpUrl,
      timeAgo: ui.timeAgo,
      openTab: (url) => api.openTab(url),
      isUnmounted: () => stateRef.unmounted,
      refreshCatalogStatus() {},
      refreshMarketStatus() {},
      onStorageChange(fn) {
        if (typeof fn === "function") storageListeners.add(fn);
        return () => storageListeners.delete(fn);
      },
      onCatalogChange(fn) {
        if (typeof fn === "function") catalogListeners.add(fn);
        return () => catalogListeners.delete(fn);
      },
      onMarketChange(fn) {
        if (typeof fn === "function") marketListeners.add(fn);
        return () => marketListeners.delete(fn);
      },
      onUnmount(fn) {
        if (typeof fn === "function") stateRef.cleanups.push(fn);
        return fn;
      },
    };
    return { ctx, storageListeners, catalogListeners, marketListeners };
  }

  function createMountState() {
    return { unmounted: false, cleanups: [], unsubs: [] };
  }

  function mountFeature(featureId, host, panel, stateRef) {
    const tab = tabs.getTab(featureId);
    if (!tab || typeof tab.create !== "function") return null;
    const built = createFeatureContext(host, stateRef);
    let controller = null;
    try {
      controller = tab.create(panel, built.ctx) || {};
    } catch (error) {
      console.error(`[Rollertools] feature "${featureId}" failed to mount:`, error);
      controller = {};
    }
    return {
      controller,
      storageListeners: built.storageListeners,
      catalogListeners: built.catalogListeners,
      marketListeners: built.marketListeners,
    };
  }

  function destroyFeature(state, controller) {
    if (!state) return;
    state.unmounted = true;
    try {
      controller?.onDeactivate?.();
    } catch (_error) {
      /* ignore */
    }
    try {
      controller?.unmount?.();
    } catch (_error) {
      /* ignore */
    }
    for (const fn of state.cleanups.splice(0)) {
      try {
        if (typeof fn === "function") fn();
      } catch (_error) {
        /* ignore */
      }
    }
    for (const unsub of state.unsubs.splice(0)) {
      try {
        if (typeof unsub === "function") unsub();
      } catch (_error) {
        /* ignore */
      }
    }
  }

  function createEmbed({ featureId, rootEl, panelEl }) {
    const state = createMountState();
    const mounted = mountFeature(featureId, rootEl, panelEl, state);
    if (!mounted) return null;
    const embed = {
      featureId,
      rootEl,
      panelEl,
      state,
      controller: mounted.controller,
      storageListeners: mounted.storageListeners,
      catalogListeners: mounted.catalogListeners,
      marketListeners: mounted.marketListeners,
    };
    try {
      mounted.controller?.onActivate?.();
    } catch (error) {
      console.error(`[Rollertools] inline ${featureId} activate failed:`, error);
    }
    return embed;
  }

  function destroyEmbed(embed, hostEl) {
    if (!embed) return;
    destroyFeature(embed.state, embed.controller);
    try {
      (hostEl || embed.rootEl).remove();
    } catch (_error) {
      /* ignore */
    }
  }

  function dispatchStorage(embed, changes) {
    if (!embed) return;
    try {
      embed.controller?.onStorageChange?.(changes);
    } catch (error) {
      console.error("[Rollertools] storage handler failed:", error);
    }
    for (const fn of embed.storageListeners) {
      try {
        fn(changes);
      } catch (_error) {
        /* ignore */
      }
    }
  }

  function dispatchCatalog(embed) {
    if (!embed) return;
    try {
      embed.controller?.onCatalogChange?.();
    } catch (_error) {
      /* ignore */
    }
    for (const fn of embed.catalogListeners) {
      try {
        fn();
      } catch (_error) {
        /* ignore */
      }
    }
  }

  function dispatchMarket(embed, event) {
    if (!embed) return;
    try {
      embed.controller?.onMarketChange?.(event);
    } catch (_error) {
      /* ignore */
    }
    for (const fn of embed.marketListeners) {
      try {
        fn(event);
      } catch (_error) {
        /* ignore */
      }
    }
  }

  /* ---------------------------- FREE RLT hide ---------------------------- */

  function findFreeRltElements() {
    const found = new Set();
    for (const el of document.querySelectorAll(FREE_RTL_SELECTORS)) {
      if (!isOwnElement(el)) found.add(el);
    }
    for (const el of document.querySelectorAll(
      ".settings-custom-btn, a.settings-custom-btn, button.settings-custom-btn"
    )) {
      if (isOwnElement(el)) continue;
      const href = el.getAttribute("href") || "";
      const text = (el.textContent || "").trim();
      const img = el.querySelector("img");
      const src = img ? img.getAttribute("src") || "" : "";
      const alt = img ? img.getAttribute("alt") || "" : "";
      const haystack = `${src} ${alt} ${text}`;
      if (/free[\s_-]*rlt/i.test(haystack) || (/taskwall/i.test(href) && /free[\s_-]*rlt/i.test(haystack))) {
        found.add(el);
      }
    }
    for (const img of document.querySelectorAll(
      'img[src*="free-rlt" i], img[alt*="FREE RLT" i], img[src*="free_rlt" i]'
    )) {
      if (isOwnElement(img)) continue;
      const wrapper =
        img.closest(
          ".settings-custom-btn, .desk-free-rlt-sprite-wrapper, .mobile-free-rlt-sprite-wrapper, a, button"
        ) || img.parentElement;
      if (wrapper && !isOwnElement(wrapper)) found.add(wrapper);
    }
    return Array.from(found).filter((el) => el && el.isConnected);
  }

  function hideFreeRlt() {
    const elements = findFreeRltElements();
    for (const el of elements) el.classList.add("rt-hidden-free-rlt");
    return elements;
  }

  function clearFreeRltHiding() {
    for (const el of document.querySelectorAll(".rt-hidden-free-rlt")) {
      el.classList.remove("rt-hidden-free-rlt");
    }
  }

  /* ---------------------------- game room ------------------------------- */

  function removeGameRoom() {
    if (!gameRoomEmbed) return;
    const current = gameRoomEmbed;
    gameRoomEmbed = null;
    destroyEmbed(current, current.host);
  }

  function findGameRoomAnchor() {
    const mainGame = document.querySelector(".main-game");
    if (mainGame && mainGame.parentNode) {
      return { anchor: mainGame, parent: mainGame.parentNode, after: true };
    }
    const roomMenu = document.querySelector(".room-menu-container");
    if (roomMenu && roomMenu.parentNode) {
      return { anchor: roomMenu, parent: roomMenu.parentNode, after: true };
    }
    const container = document.querySelector(".main-game-row .main-game-container");
    if (container) return { anchor: null, parent: container, after: false };
    return null;
  }

  function ensureGameRoom(enabled) {
    if (!enabled || hubActive() || !isGamePage()) {
      clearFreeRltHiding();
      removeGameRoom();
      return;
    }
    // Replace RollerCoin's FREE RLT button(s): hide them and mount the
    // interactive room planner directly on the page.
    hideFreeRlt();
    const anchorInfo = findGameRoomAnchor();
    if (!anchorInfo) return;

    if (gameRoomEmbed && gameRoomEmbed.host.isConnected) {
      const { anchor, parent, after } = anchorInfo;
      if (after && anchor && anchor.parentNode === parent) {
        if (anchor.nextElementSibling !== gameRoomEmbed.host) {
          parent.insertBefore(gameRoomEmbed.host, anchor.nextSibling);
        }
      } else if (parent && !parent.contains(gameRoomEmbed.host)) {
        parent.insertBefore(gameRoomEmbed.host, parent.firstChild);
      }
      return;
    }
    removeGameRoom();

    const host = document.createElement("section");
    host.className = "rt-inline-game-room";
    host.setAttribute("data-rt-inline", "room");
    const root = document.createElement("div");
    root.id = "rollertools-page";
    root.className = "rt-inline-page rt-inline-game-room-page";
    const panel = document.createElement("div");
    panel.className = "rt-panel rt-inline-game-room-panel";
    root.appendChild(panel);
    host.appendChild(root);

    const embed = createEmbed({ featureId: "room", rootEl: root, panelEl: panel });
    if (!embed) return;
    embed.host = host;
    gameRoomEmbed = embed;

    const { anchor, parent, after } = anchorInfo;
    if (after && anchor && anchor.parentNode === parent) {
      parent.insertBefore(host, anchor.nextSibling);
    } else if (parent && after) {
      parent.appendChild(host);
    } else {
      parent.insertBefore(host, parent.firstChild);
    }
  }

  /* --------------------------- inline league ----------------------------- */

  function removeLeagueEmbed() {
    if (!leagueEmbed) return;
    const current = leagueEmbed;
    leagueEmbed = null;
    destroyEmbed(current, current.aside);
  }

  function ensureLeagueEmbed(enabled) {
    if (!enabled || hubActive() || !isLeaguePage()) {
      removeLeagueEmbed();
      return;
    }
    if (leagueEmbed && leagueEmbed.aside.isConnected) return;
    removeLeagueEmbed();
    const aside = document.createElement("aside");
    aside.className = "rt-inline-league-rail";
    aside.setAttribute("data-rt-inline", "league");
    const host = document.createElement("div");
    host.id = "rollertools-page";
    host.className = "rt-inline-page rt-inline-league-page";
    const panel = document.createElement("div");
    panel.className = "rt-panel rt-inline-league-panel";
    host.appendChild(panel);
    aside.appendChild(host);
    document.body.appendChild(aside);

    const embed = createEmbed({ featureId: "league", rootEl: host, panelEl: panel });
    if (!embed) {
      aside.remove();
      return;
    }
    embed.aside = aside;
    leagueEmbed = embed;
  }

  /* -------------------------- inventory stats ---------------------------- */

  const STAT_DEFS = [
    ["owned", "Owned items"],
    ["power", "Raw power"],
    ["bonus", "Total bonus"],
    ["value", "Estimated value"],
    ["duplicates", "Duplicates / mergeable"],
  ];

  function getCatalogMeta(itemType, itemId) {
    if (!catalog) return null;
    try {
      const hit =
        (typeof catalog.getItem === "function" && catalog.getItem(itemType, itemId)) ||
        (typeof catalog.getById === "function" && catalog.getById(itemId, itemType));
      if (hit) return hit;
    } catch (_error) {
      /* ignore */
    }
    return null;
  }

  function formatPower(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "—";
    if (typeof core.formatPowerPh === "function") return core.formatPowerPh(n);
    return n === 0 ? "0 PH" : `${Number(n.toPrecision(4))} PH`;
  }

  function formatRlt(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "—";
    if (typeof core.formatRlt === "function") return core.formatRlt(n);
    return `${Number(n.toPrecision(5))} RLT`;
  }

  function formatPercent(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "0%";
    return `${Number(n.toFixed(2))}%`;
  }

  function setTextIfChanged(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function clearInventoryStats() {
    if (inventoryTimer) {
      clearTimeout(inventoryTimer);
      inventoryTimer = null;
    }
    inventoryStats = null;
    for (const el of document.querySelectorAll(".rt-inline-inventory-stats")) el.remove();
  }

  function findInventoryAnchor() {
    const panels = Array.from(document.querySelectorAll(".inventory-tab-panel"));
    return panels.find(isVisible) || panels[0] || null;
  }

  function createStatCard(def) {
    const card = document.createElement("div");
    card.className = "rt-inline-stat-card";
    const label = document.createElement("span");
    label.className = "rt-inline-stat-label";
    label.textContent = def[1];
    const value = document.createElement("strong");
    value.className = "rt-inline-stat-value";
    value.textContent = "—";
    const note = document.createElement("span");
    note.className = "rt-inline-stat-note";
    card.append(label, value, note);
    return { card, value, note };
  }

  function ensureInventoryStats(enabled) {
    if (!enabled || hubActive() || !isStoragePage()) {
      clearInventoryStats();
      return;
    }
    const anchor = findInventoryAnchor();
    if (!anchor && !document.querySelector(".inventory-page-container, .storage-container")) {
      clearInventoryStats();
      return;
    }
    if (inventoryStats && inventoryStats.host.isConnected) {
      // Keep the stats at the very top of the inventory panel (above tabs).
      if (anchor && anchor.parentNode && inventoryStats.host.nextElementSibling !== anchor) {
        anchor.parentNode.insertBefore(inventoryStats.host, anchor);
      }
      return;
    }
    clearInventoryStats();

    const hostEl = document.createElement("section");
    hostEl.className = "rt-inline-inventory-stats";
    hostEl.setAttribute("data-rt-inline", "inventory");
    const card = document.createElement("div");
    card.className = "rt-inline-inv-card";
    const head = document.createElement("div");
    head.className = "rt-inline-inv-head";
    const title = document.createElement("span");
    title.className = "rt-inline-inv-title";
    title.textContent = "Inventory stats";
    const note = document.createElement("span");
    note.className = "rt-inline-inv-note";
    note.textContent = "Scanning page…";
    head.append(title, note);
    const grid = document.createElement("div");
    grid.className = "rt-inline-inv-grid";
    const cards = {};
    for (const def of STAT_DEFS) {
      const refs = createStatCard(def);
      cards[def[0]] = refs;
      grid.appendChild(refs.card);
    }
    card.append(head, grid);
    hostEl.appendChild(card);

    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(hostEl, anchor);
    } else {
      const container =
        document.querySelector(".inventory-page-container, .storage-container") || contentRoot();
      if (!container) return;
      container.insertBefore(hostEl, container.firstChild);
    }
    inventoryStats = {
      host: hostEl,
      cards,
      noteEl: note,
      loading: false,
      scanned: null,
      manual: [],
      manualLoaded: false,
      pendingRescan: false,
    };
    scheduleInventoryStatsRefresh(0, { rescan: true });
  }

  async function refreshInventoryStats({ rescan = false } = {}) {
    if (!inventoryStats || !inventoryStats.host.isConnected) return;
    if (inventoryRefreshInFlight) {
      inventoryRefreshPending = {
        rescan: Boolean(rescan || (inventoryRefreshPending && inventoryRefreshPending.rescan)),
      };
      return;
    }
    inventoryRefreshInFlight = true;
    try {
      const scan = globalThis.RollertoolsInventoryScan;
      const invLogic =
        globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.inventory;
      if (!inventoryStats || !inventoryStats.host.isConnected) return;
      if (rescan || !inventoryStats.scanned) {
        inventoryStats.scanned =
          scan && typeof scan.collectInventoryItems === "function"
            ? scan.collectInventoryItems()
            : [];
      }
      if (!inventoryStats.manualLoaded) {
        let stored = {};
        try {
          stored = (await api.storageGet(["inventorySummary"])) || {};
        } catch (_error) {
          stored = {};
        }
        inventoryStats.manual = invLogic
          ? invLogic.normalizeManualItems(stored.inventorySummary)
          : [];
        inventoryStats.manualLoaded = true;
      }
      const scanned = inventoryStats.scanned || [];
      const manual = inventoryStats.manual || [];
      const merged = invLogic ? invLogic.mergeInventoryEntries(scanned, manual) : [];
      const items = merged.map((entry) => {
        const meta = getCatalogMeta(entry.itemType, entry.itemId) || {};
        return {
          itemType: entry.itemType,
          itemId: entry.itemId,
          quantity: entry.quantity,
          scannedQuantity: entry.scannedQuantity,
          manualQuantity: entry.manualQuantity,
          name: meta.name || entry.itemId,
          level: meta.level !== undefined && meta.level !== null ? meta.level : 0,
          rarity: meta.rarity || "Unknown",
          rarityColor: meta.rarityColor || null,
          power: meta.power !== undefined && meta.power !== null ? meta.power : null,
          powerPh: meta.powerPh !== undefined && meta.powerPh !== null ? meta.powerPh : null,
          bonusPercent:
            meta.bonusPercent !== undefined && meta.bonusPercent !== null ? meta.bonusPercent : null,
          imageUrl: meta.imageUrl || null,
        };
      });
      const summary = invLogic
        ? invLogic.computeInventorySummary(items, {
            getAsk: (itemType, itemId) => {
              try {
                const ask =
                  market && typeof market.getBestAsk === "function"
                    ? market.getBestAsk(itemType, itemId)
                    : null;
                return ask && Number.isFinite(Number(ask.priceRlt)) ? Number(ask.priceRlt) : null;
              } catch (_error) {
                return null;
              }
            },
          })
        : null;
      if (!inventoryStats || !inventoryStats.host.isConnected || !summary) return;
      const cards = inventoryStats.cards;
      const valueText =
        summary.estimatedValueRlt !== null && summary.pricedItems > 0
          ? formatRlt(summary.estimatedValueRlt)
          : "—";
      setTextIfChanged(cards.owned.value, String(summary.totalCount));
      setTextIfChanged(
        cards.owned.note,
        `${summary.uniqueMiners} unique item${summary.uniqueMiners === 1 ? "" : "s"}`
      );
      setTextIfChanged(cards.power.value, formatPower(summary.totalPowerPh));
      setTextIfChanged(cards.power.note, `${summary.totalCount} qty scanned`);
      setTextIfChanged(cards.bonus.value, formatPercent(summary.totalBonusPercent));
      setTextIfChanged(cards.bonus.note, `avg ${formatPercent(summary.averageBonusPercent)} per item`);
      setTextIfChanged(cards.value.value, valueText);
      setTextIfChanged(
        cards.value.note,
        `priced ${summary.pricedItems}/${summary.uniqueMiners} · ${summary.unpricedItems} unpriced`
      );
      setTextIfChanged(
        cards.duplicates.value,
        `${summary.duplicateGroupCount} group${summary.duplicateGroupCount === 1 ? "" : "s"}`
      );
      setTextIfChanged(
        cards.duplicates.note,
        `${summary.mergeableItemCount} mergeable · ${items.length} resolved cards`
      );
      setTextIfChanged(
        inventoryStats.noteEl,
        items.length
          ? `Scanned ${items.length} inventory card${items.length === 1 ? "" : "s"} · live asks when available`
          : "No catalog-resolved inventory cards visible on this tab yet"
      );
    } catch (error) {
      console.warn("[Rollertools] inventory inline stats failed:", error);
    } finally {
      inventoryRefreshInFlight = false;
      if (inventoryRefreshPending) {
        const pending = inventoryRefreshPending;
        inventoryRefreshPending = null;
        scheduleInventoryStatsRefresh(120, pending);
      }
    }
  }

  function scheduleInventoryStatsRefresh(delay = 250, options = {}) {
    if (!inventoryStats) return;
    const rescan = Boolean(options && options.rescan);
    if (rescan) inventoryStats.pendingRescan = true;
    if (inventoryTimer) {
      if (!rescan) return;
      clearTimeout(inventoryTimer);
      inventoryTimer = null;
    }
    inventoryTimer = setTimeout(() => {
      inventoryTimer = null;
      const doRescan = Boolean(inventoryStats && inventoryStats.pendingRescan);
      if (inventoryStats) inventoryStats.pendingRescan = false;
      refreshInventoryStats({ rescan: doRescan }).catch(() => {});
    }, delay);
  }

  /* ------------------------------- sync ---------------------------------- */

  function sync() {
    if (!started) return;
    if (hubActive()) {
      clearFreeRltHiding();
      removeGameRoom();
      removeLeagueEmbed();
      clearInventoryStats();
      return;
    }
    const route = detectPageKind();
    ensureGameRoom(Boolean(settings.roomCalculatorButton) && (route === "game" || isGamePage()));
    ensureLeagueEmbed(Boolean(settings.leagueInfoButton) && (route === "league" || isLeaguePage()));
    ensureInventoryStats(
      Boolean(settings.inventoryStatsButton) && (route === "storage" || isStoragePage())
    );
  }

  function scheduleSync(delay = 100) {
    if (!started || syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      try {
        sync();
      } catch (error) {
        console.warn("[Rollertools] page integration sync failed:", error);
      }
    }, delay);
  }

  async function loadSettings() {
    try {
      const stored = await api.storageGet(["interfaceSettings"]);
      settings = logic.normalizeInterfaceSettings(stored && stored.interfaceSettings);
    } catch (_error) {
      settings = logic.normalizeInterfaceSettings(null);
    }
    if (started) sync();
  }

  function handleStorageChange(changes) {
    if (changes && changes.interfaceSettings) {
      settings = logic.normalizeInterfaceSettings(changes.interfaceSettings.newValue);
      sync();
    }
    if (changes && changes.inventorySummary) {
      if (inventoryStats) inventoryStats.manualLoaded = false;
      scheduleInventoryStatsRefresh(120, { rescan: false });
    }
    if (gameRoomEmbed) dispatchStorage(gameRoomEmbed, changes);
    if (leagueEmbed) dispatchStorage(leagueEmbed, changes);
  }

  function handleRouteChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    scheduleSync(40);
  }

  function start() {
    if (started || typeof document === "undefined") return;
    started = true;
    lastHref = location.href;
    loadSettings();
    try {
      const unsub = api.onStorageChanged?.(handleStorageChange);
      if (typeof unsub === "function") cleanups.push(unsub);
    } catch (_error) {
      /* ignore */
    }
    try {
      const unsub = catalog?.subscribe?.(() => {
        scheduleSync(80);
        scheduleInventoryStatsRefresh(220, { rescan: false });
        if (gameRoomEmbed) dispatchCatalog(gameRoomEmbed);
        if (leagueEmbed) dispatchCatalog(leagueEmbed);
      });
      if (typeof unsub === "function") cleanups.push(unsub);
    } catch (_error) {
      /* ignore */
    }
    try {
      const unsub = market?.subscribe?.((event) => {
        scheduleInventoryStatsRefresh(500, { rescan: false });
        if (gameRoomEmbed) dispatchMarket(gameRoomEmbed, event);
        if (leagueEmbed) dispatchMarket(leagueEmbed, event);
      });
      if (typeof unsub === "function") cleanups.push(unsub);
    } catch (_error) {
      /* ignore */
    }
    window.addEventListener("popstate", handleRouteChange);
    window.addEventListener("hashchange", handleRouteChange);
    if (window.navigation && typeof window.navigation.addEventListener === "function") {
      try {
        window.navigation.addEventListener("currententrychange", handleRouteChange);
      } catch (_error) {
        /* ignore */
      }
    }
    routeTimer = setInterval(handleRouteChange, 500);
    mainTimer = setInterval(() => scheduleSync(0), 1500);
    if (document.body) {
      observer = new MutationObserver((mutations) => {
        let relevant = false;
        for (const mutation of mutations) {
          if (!isOwnMutation(mutation)) {
            relevant = true;
            break;
          }
        }
        if (!relevant) return;
        scheduleSync(140);
        if (inventoryStats) scheduleInventoryStatsRefresh(320, { rescan: true });
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") scheduleSync(60);
    });
    sync();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
