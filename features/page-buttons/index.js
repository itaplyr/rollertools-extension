/*
 * Rollertools feature: page section buttons + feature popups.
 *
 * - Game page (/game): hides RollerCoin's "FREE RLT" button and places a
 *   "Room Calculator" button in its slot (opens the Room planner popup).
 * - Storage/inventory pages (/storage...): adds an "Inventory Stats" button
 *   near the inventory tabs (opens the Inventory summary popup).
 * - League page (/game/league): adds a "League Info" button near the league
 *   cards (opens the League calculator popup).
 *
 * Each button can be toggled in Hub -> Interface. Popups reuse the existing
 * feature tab definitions through RollertoolsTabs.getTab and the hub CSS.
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
  if (!ui || !api || !tabs || !logic) return;

  const BUTTON_META = {
    room: {
      label: "ROOM CALCULATOR",
      title: "Open the room planner popup",
      feature: "room",
      setting: "roomCalculatorButton",
      popupTitle: "Room calculator",
      toolbarClass: "rt-section-toolbar--game",
    },
    inventory: {
      label: "INVENTORY STATS",
      title: "Open the inventory summary and alerts popup",
      feature: "inventory",
      setting: "inventoryStatsButton",
      popupTitle: "Inventory summary",
      toolbarClass: "rt-section-toolbar--storage",
    },
    league: {
      label: "LEAGUE INFO",
      title: "Open the league rewards and promotion calculator popup",
      feature: "league",
      setting: "leagueInfoButton",
      popupTitle: "League rewards & promotion",
      toolbarClass: "rt-section-toolbar--league",
    },
  };

  let started = false;
  let settings = logic.normalizeInterfaceSettings(null);
  let syncTimer = null;
  let routeTimer = null;
  let observer = null;
  let lastHref = "";
  let mainTimer = null;
  let lastFallbackScan = 0;
  let popup = null;
  const cleanups = [];

  /* ------------------------------ helpers ------------------------------- */

  function contentRoot() {
    return document.querySelector(".content") || document.body;
  }

  function hubActive() {
    return Boolean(document.querySelector(".content[data-rollertools-active]")) || logic.isHubRoute(location.pathname, location.hash);
  }

  function currentRouteKind() {
    const pathKind = logic.routeKind(location.pathname, location.hash);
    if (pathKind === "hub") return "hub";
    if (document.querySelector(".inventory-tab-panel, .inventory-page-container, .storage-container")) return "storage";
    if (document.querySelector(".leagues-wrapper, .leagues-carousel-wrapper")) return "league";
    if (document.querySelector(".main-game, .main-game-container")) return "game";
    return pathKind;
  }

  function normalizeText(el) {
    return String((el && el.textContent) || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function timing() {
    return { pathname: location.pathname, hash: location.hash };
  }

  /* ------------------------------ buttons ------------------------------- */

  function createButton(kind) {
    const meta = BUTTON_META[kind];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `rt-section-btn rt-section-btn--${kind}`;
    btn.setAttribute("data-rt-section-btn", kind);
    btn.setAttribute("title", meta.title);
    btn.textContent = meta.label;
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openPopup(kind);
    });
    return btn;
  }

  function findButton(kind) {
    const btn = document.querySelector(`[data-rt-section-btn="${kind}"]`);
    return btn && btn.isConnected ? btn : null;
  }

  function removeButton(kind) {
    for (const el of document.querySelectorAll(`[data-rt-section-btn="${kind}"]`)) el.remove();
  }

  function removeToolbar(kind) {
    const cls = BUTTON_META[kind].toolbarClass;
    for (const el of document.querySelectorAll(`.${cls}`)) el.remove();
  }

  function createToolbar(kind) {
    const bar = document.createElement("div");
    bar.className = `rt-section-toolbar ${BUTTON_META[kind].toolbarClass}`;
    return bar;
  }

  function placeToolbar(kind, anchor, position, container) {
    const existing = findButton(kind);
    let toolbar = document.querySelector(`.${BUTTON_META[kind].toolbarClass}`);
    if (toolbar && existing && toolbar.contains(existing)) {
      // Already placed; move only if anchor relationship changed.
      if (anchor && position === "before" && toolbar.nextSibling === anchor) return;
      if (anchor && position === "after" && toolbar.previousSibling === anchor) return;
    }
    removeButton(kind);
    removeToolbar(kind);
    toolbar = createToolbar(kind);
    toolbar.appendChild(createButton(kind));
    if (anchor && anchor.parentNode) {
      if (position === "prepend") anchor.insertBefore(toolbar, anchor.firstChild);
      else if (position === "before") anchor.parentNode.insertBefore(toolbar, anchor);
      else anchor.parentNode.insertBefore(toolbar, anchor.nextSibling);
    } else {
      const target = container || contentRoot();
      if (target) target.insertBefore(toolbar, target.firstChild);
    }
    return toolbar;
  }

  function clearFreeRltHiding() {
    for (const el of document.querySelectorAll(".rt-hidden-free-rlt")) {
      el.classList.remove("rt-hidden-free-rlt");
    }
  }

  /* --------------------------- anchor finders --------------------------- */

  function elementTextForMatch(el) {
    if (!el) return "";
    const alt = el.tagName === "IMG" ? String(el.getAttribute("alt") || "") : "";
    const raw = typeof el.innerText === "string" && el.innerText.trim() ? el.innerText : el.textContent || "";
    return `${raw} ${alt}`.replace(/\s+/g, " ").trim().toUpperCase();
  }

  function findFreeRltElement() {
    const content = contentRoot();
    const scopes = [];
    if (content && content !== document.body) scopes.push(content);
    if (document.body) scopes.push(document.body);
    for (const scope of scopes) {
      const isFreeRltText = (value) => value === "FREE RLT" || (value.includes("FREE RLT") && value.length <= 32);
      const collect = (selector, keepAncestors) => {
        const out = [];
        for (const el of scope.querySelectorAll(selector)) {
          if (el.closest("[data-rt-section-btn], .rt-section-toolbar, .rt-feature-popup-overlay, #rollertools-page")) continue;
          const text = elementTextForMatch(el);
          if (!text) continue;
          // Match visible "FREE RLT" even if extra icon/alt text is present.
          if (!isFreeRltText(text)) continue;
          if (!keepAncestors) {
            let hasSameChild = false;
            for (const child of el.children) {
              if (isFreeRltText(elementTextForMatch(child))) {
                hasSameChild = true;
                break;
              }
            }
            if (hasSameChild) continue;
          }
          out.push(el);
        }
        return out;
      };
      // Prefer the actual clickable control (even if its text is in a child span)
      // so our button becomes its sibling and hiding it hides the whole control.
      let candidates = collect("button, a, [role='button']", true);
      if (!candidates.length) candidates = collect("div, span, p, img", false);
      if (!candidates.length) continue;
      candidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const aa = Math.max(1, ra.width) * Math.max(1, ra.height);
        const ab = Math.max(1, rb.width) * Math.max(1, rb.height);
        return aa - ab;
      });
      return candidates[0];
    }
    return null;
  }

  function findGameFallbackAnchor() {
    const q = (selector) => document.querySelector(selector);
    const main = q(".main-game");
    if (main && main.parentElement) return { anchor: main, position: "before" };
    const roomBlock = q(".right-block.room-block");
    if (roomBlock) return { anchor: roomBlock, position: "prepend" };
    const inner = q(".main-game-container");
    if (inner) return { anchor: inner, position: "prepend" };
    return null;
  }

  function minimalTextElements(scope, regexes) {
    const matches = [];
    for (const el of scope.querySelectorAll("*")) {
      if (el.closest("[data-rt-section-btn], .rt-section-toolbar, .rt-feature-popup-overlay")) continue;
      if (el.children.length > 3) continue;
      const text = normalizeText(el);
      if (!text || text.length > 60) continue;
      if (!regexes.some((re) => re.test(text))) continue;
      // Skip ancestors that contain another matching child.
      let hasMatchingChild = false;
      for (const child of el.children) {
        const childText = normalizeText(child);
        if (childText && childText.length <= 60 && regexes.some((re) => re.test(childText))) {
          hasMatchingChild = true;
          break;
        }
      }
      if (!hasMatchingChild) matches.push(el);
    }
    return matches;
  }

  function commonRowForText(scope, regexes, minMatches = 2) {
    const matches = minimalTextElements(scope, regexes);
    if (!matches.length) return null;
    let node = matches[0].parentElement;
    while (node && node !== scope && node !== document.body) {
      const inside = matches.filter((el) => node.contains(el));
      if (inside.length >= minMatches) {
        const distinct = new Set(
          inside.map((el) => {
            const text = normalizeText(el);
            const re = regexes.find((r) => r.test(text));
            return re ? String(re) : text;
          })
        );
        if (distinct.size >= minMatches) return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  function findStorageAnchor() {
    const scope = contentRoot();
    if (!scope) return null;
    // Prefer RollerCoin's stable storage classes when present (search the
    // whole document too in case .content is not the main content wrapper).
    const q = (selector) => scope.querySelector(selector) || document.querySelector(selector);
    const tabPanel = q(".inventory-tab-panel");
    if (tabPanel && tabPanel.parentElement) return { anchor: tabPanel, position: "after" };
    const inventoryPage = q(".inventory-page-container");
    if (inventoryPage) return { anchor: inventoryPage, position: "prepend" };
    const storageContainer = q(".storage-container");
    if (storageContainer) return { anchor: storageContainer, position: "prepend" };
    const regexes = [/^Parts\b/i, /^Miners\b/i, /^Racks\b/i, /^Other\b/i];
    const row = commonRowForText(scope, regexes, 2);
    if (row) return { anchor: row, position: "after" };
    // Fallback: place near the Storage/Inventory heading or at the top of content.
    const headings = minimalTextElements(scope, [/^Storage$/i, /^Inventory$/i]);
    if (headings.length) {

      let node = headings[0];
      for (let depth = 0; depth < 4 && node.parentElement && node.parentElement !== scope; depth += 1) {
        node = node.parentElement;
      }
      return { anchor: node, position: "after" };
    }
    return null;
  }

  function findLeagueAnchor() {
    const scope = contentRoot();
    if (!scope) return null;
    // Prefer RollerCoin's stable league classes when present.
    const wrapper = scope.querySelector(".leagues-wrapper") || document.querySelector(".leagues-wrapper");
    if (wrapper) {
      const carousel = wrapper.querySelector(".leagues-carousel-wrapper");
      if (carousel && carousel.parentElement) return { anchor: carousel, position: "before" };
      return { anchor: wrapper, position: "prepend" };
    }
    // Prefer the league cards row: the deepest container that holds at least
    // two "Power goal" labels (one per league card).
    const goalEls = minimalTextElements(scope, [/Power goal/i]);
    if (goalEls.length >= 2) {
      let node = goalEls[0].parentElement;
      while (node && node !== scope && node !== document.body) {
        const inside = goalEls.filter((el) => node.contains(el));
        if (inside.length >= 2) {
          let insertNode = node;
          // Step out of swiper/carousel track wrappers so the toolbar isn't
          // inserted inside a flex/absolute slide track.
          while (insertNode.parentElement && insertNode.parentElement !== scope) {
            const parent = insertNode.parentElement;
            const cls = String(parent.className || "") + " " + String(insertNode.className || "");
            if (/swiper|carousel|slider|track|slick/i.test(cls)) insertNode = parent;
            else break;
          }
          return { anchor: insertNode, position: "before" };
        }
        node = node.parentElement;
      }
    }
    const welcome = minimalTextElements(scope, [/WELCOME TO THE LEAGUES/i]);
    if (welcome.length) {
      let node = welcome[0];
      for (let depth = 0; depth < 4 && node.parentElement && node.parentElement !== scope; depth += 1) {
        node = node.parentElement;
      }
      return { anchor: node, position: "after" };
    }
    return null;
  }

  /* ------------------------------ injection ----------------------------- */

  function syncRoomButton(enabled) {
    if (!enabled || currentRouteKind() !== "game" || hubActive() || !document.body) {
      clearFreeRltHiding();
      removeButton("room");
      removeToolbar("room");
      return;
    }
    // Fast path: button is already in place next to a hidden FREE RLT element.
    const existing = findButton("room");
    const hiddenFree = document.querySelector(".content .rt-hidden-free-rlt");
    if (existing && hiddenFree && hiddenFree.parentNode === existing.parentNode) return;
    if (existing && existing.closest(".rt-section-toolbar--game")) {
      // Keep fallback visible until a FREE RLT button appears (then replace).
      if (Date.now() - lastFallbackScan < 2000) return;
      lastFallbackScan = Date.now();
      const targetNow = findFreeRltElement();
      if (!targetNow) return;
    }

    const target = findFreeRltElement();
    if (target) {
      // Remove fallback if the real FREE RLT button rendered later.
      removeToolbar("room");
      let btn = findButton("room");
      // Clean old hidden markers before hiding this target.
      for (const el of document.querySelectorAll(".rt-hidden-free-rlt")) {
        if (el !== target) el.classList.remove("rt-hidden-free-rlt");
      }
      target.classList.add("rt-hidden-free-rlt");
      if (!btn) btn = createButton("room");
      if (target.parentNode && (btn.parentNode !== target.parentNode || btn.nextElementSibling !== target)) {
        target.parentNode.insertBefore(btn, target);
      }
      return;
    }

    // No FREE RLT element found (e.g. markup changed): place a fallback button
    // above the game room area so the Room Calculator is always reachable.
    clearFreeRltHiding();
    if (existing && !existing.closest(".rt-section-toolbar--game")) removeButton("room");
    lastFallbackScan = Date.now();
    const fallback = findGameFallbackAnchor();
    if (fallback) placeToolbar("room", fallback.anchor, fallback.position);
    else placeToolbar("room", null, "before", contentRoot());
  }

  function syncStorageButton(enabled) {
    if (!enabled || currentRouteKind() !== "storage" || hubActive() || !document.body) {
      removeButton("inventory");
      removeToolbar("inventory");
      return;
    }
    const existing = findButton("inventory");
    if (existing && existing.isConnected) {
      const toolbar = existing.closest(".rt-section-toolbar--storage");
      if (toolbar && toolbar.isConnected) return;
    }
    const anchor = findStorageAnchor();
    if (anchor) {
      placeToolbar("inventory", anchor.anchor, anchor.position);
      return;
    }
    // Storage content may still be loading; keep a fallback toolbar at the top.
    if (!existing) placeToolbar("inventory", null, "before", contentRoot());
  }

  function syncLeagueButton(enabled) {
    if (!enabled || currentRouteKind() !== "league" || hubActive() || !document.body) {
      removeButton("league");
      removeToolbar("league");
      return;
    }
    const existing = findButton("league");
    if (existing && existing.isConnected) {
      const toolbar = existing.closest(".rt-section-toolbar--league");
      if (toolbar && toolbar.isConnected) return;
    }
    const anchor = findLeagueAnchor();
    if (anchor) {
      placeToolbar("league", anchor.anchor, anchor.position);
      return;
    }
    if (!existing) placeToolbar("league", null, "before", contentRoot());
  }

  function sync() {
    if (!started) return;
    if (hubActive()) {
      clearFreeRltHiding();
      removeButton("room");
      removeToolbar("room");
      removeButton("inventory");
      removeToolbar("inventory");
      removeButton("league");
      removeToolbar("league");
      closePopup();
      return;
    }
    const route = currentRouteKind();
    if (route !== "game") {
      clearFreeRltHiding();
      removeButton("room");
      removeToolbar("room");
    }
    if (route !== "storage") {
      removeButton("inventory");
      removeToolbar("inventory");
    }
    if (route !== "league") {
      removeButton("league");
      removeToolbar("league");
    }
    syncRoomButton(settings.roomCalculatorButton && route === "game");
    syncStorageButton(settings.inventoryStatsButton && route === "storage");
    syncLeagueButton(settings.leagueInfoButton && route === "league");

    // If the open popup's feature was disabled, close it.
    if (popup && popup.setting && settings[popup.setting] === false) closePopup();
  }

  function scheduleSync(delay = 90) {
    if (!started) return;
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      try {
        sync();
      } catch (error) {
        console.warn("[Rollertools] page-buttons sync failed:", error);
      }
    }, delay);
  }

  /* ------------------------------- popups ------------------------------- */

  function buildPopupCtx(host, panel, stateRef) {
    const storageListeners = new Set();
    const catalogListeners = new Set();
    const marketListeners = new Set();
    const ctx = {
      root: host,
      state: {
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
      },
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

  function closePopup() {
    if (!popup) return;
    const current = popup;
    popup = null;
    current.unmounted = true;
    try {
      current.controller?.onDeactivate?.();
    } catch (_error) {
      /* ignore */
    }
    try {
      current.controller?.unmount?.();
    } catch (_error) {
      /* ignore */
    }
    for (const fn of current.cleanups.splice(0)) {
      try {
        if (typeof fn === "function") fn();
      } catch (_error) {
        /* ignore */
      }
    }
    for (const unsub of current.unsubs.splice(0)) {
      try {
        if (typeof unsub === "function") unsub();
      } catch (_error) {
        /* ignore */
      }
    }
    try {
      current.overlay.remove();
    } catch (_error) {
      /* ignore */
    }
    try {
      document.removeEventListener("keydown", current.onKeydown, true);
    } catch (_error) {
      /* ignore */
    }
  }

  function openPopup(kind) {
    const meta = BUTTON_META[kind];
    if (!meta) return;
    const tab = tabs.getTab(meta.feature);
    if (!tab || typeof tab.create !== "function") {
      console.warn(`[Rollertools] popup feature "${meta.feature}" is not registered`);
      return;
    }
    closePopup();

    const overlay = document.createElement("div");
    overlay.className = "rt-feature-popup-overlay";
    overlay.id = "rt-feature-popup-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", meta.popupTitle);

    const shell = document.createElement("div");
    shell.className = "rt-feature-popup-shell";

    const bar = document.createElement("div");
    bar.className = "rt-feature-popup-bar";
    const title = document.createElement("span");
    title.className = "rt-feature-popup-title";
    title.textContent = meta.popupTitle;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "rt-feature-popup-close";
    closeBtn.setAttribute("aria-label", "Close popup");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (event) => {
      event.preventDefault();
      closePopup();
    });
    bar.append(title, closeBtn);

    // Reuse the hub's #rollertools-page scope so hub CSS variables, .rt-panel
    // and all feature styles apply inside the popup.
    const host = document.createElement("div");
    host.id = "rollertools-page";
    host.className = "rt-feature-popup-host";

    const panel = document.createElement("div");
    panel.className = "rt-panel rt-feature-popup-panel";
    host.appendChild(panel);
    shell.append(bar, host);
    overlay.appendChild(shell);

    const stateRef = { unmounted: false, cleanups: [] };
    const built = buildPopupCtx(host, panel, stateRef);
    let controller = null;
    try {
      controller = tab.create(panel, built.ctx) || {};
    } catch (error) {
      console.error(`[Rollertools] popup "${kind}" failed to mount:`, error);
      panel.replaceChildren(
        ui.h("h2", { text: meta.popupTitle }),
        ui.h("p", { class: "rt-inline-status is-error", text: `Could not open ${meta.popupTitle}: ${String((error && error.message) || error)}` })
      );
      controller = {};
    }

    const current = {
      kind,
      overlay,
      controller,
      setting: meta.setting,
      unmounted: false,
      cleanups: stateRef.cleanups,
      unsubs: [],
      storageListeners: built.storageListeners,
      catalogListeners: built.catalogListeners,
      marketListeners: built.marketListeners,
      onKeydown: null,
    };
    popup = current;

    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) closePopup();
    });
    current.onKeydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePopup();
      }
    };
    document.addEventListener("keydown", current.onKeydown, true);

    try {
      const unsubStorage = api.onStorageChanged?.((changes) => {
        if (current.unmounted) return;
        try {
          controller?.onStorageChange?.(changes);
        } catch (error) {
          console.error("[Rollertools] popup storage handler failed:", error);
        }
        for (const fn of built.storageListeners) {
          try {
            fn(changes);
          } catch (_error) {
            /* ignore */
          }
        }
      });
      if (typeof unsubStorage === "function") current.unsubs.push(unsubStorage);
    } catch (_error) {
      /* ignore */
    }
    try {
      const unsubCatalog = catalog?.subscribe?.(() => {
        if (current.unmounted) return;
        try {
          controller?.onCatalogChange?.();
        } catch (_error) {
          /* ignore */
        }
        for (const fn of built.catalogListeners) {
          try {
            fn();
          } catch (_error) {
            /* ignore */
          }
        }
      });
      if (typeof unsubCatalog === "function") current.unsubs.push(unsubCatalog);
    } catch (_error) {
      /* ignore */
    }
    try {
      const unsubMarket = market?.subscribe?.((event) => {
        if (current.unmounted) return;
        try {
          controller?.onMarketChange?.(event);
        } catch (_error) {
          /* ignore */
        }
        for (const fn of built.marketListeners) {
          try {
            fn(event);
          } catch (_error) {
            /* ignore */
          }
        }
      });
      if (typeof unsubMarket === "function") current.unsubs.push(unsubMarket);
    } catch (_error) {
      /* ignore */
    }

    document.body.appendChild(overlay);
    try {
      controller?.onActivate?.();
    } catch (error) {
      console.error(`[Rollertools] popup "${kind}" activate failed:`, error);
    }
  }

  /* ------------------------------- lifecycle ---------------------------- */

  async function loadSettings() {
    try {
      const stored = await api.storageGet(["interfaceSettings"]);
      settings = logic.normalizeInterfaceSettings(stored && stored.interfaceSettings);
    } catch (_error) {
      settings = logic.normalizeInterfaceSettings(null);
    }
    if (!started) return;
    sync();
  }

  function handleStorageChange(changes) {
    if (!changes || !changes.interfaceSettings) return;
    settings = logic.normalizeInterfaceSettings(changes.interfaceSettings.newValue);
    sync();
  }

  function handleRouteChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    closePopup();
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
      observer = new MutationObserver(() => scheduleSync(120));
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
