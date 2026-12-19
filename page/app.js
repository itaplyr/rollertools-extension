/*
 * Rollertools hub shell (runs in the content-script context on
 * rollercoin.com/game#rollertools). Mounts the hub inside #rollertools-page,
 * owns shared state/lifecycle, wires the built-in tab controllers
 * (page/tabs/*.js) and mounts dynamic feature tabs registered via
 * RollertoolsTabs (features/<name>/index.js).
 */
(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  if (!core) return;
  const api = globalThis.RollertoolsApi;
  const catalog = globalThis.RollertoolsCatalog;
  const market = globalThis.RollertoolsMarket;
  const session = globalThis.RollertoolsSession;
  const ui = globalThis.RollertoolsUI;
  const tabsRegistry = globalThis.RollertoolsTabs;

  const MARKET_SETTINGS_DEFAULTS = Object.freeze({
    livePriceUpdates: true,
    ratioBadges: true,
    serverSort: true,
    liveItemUpdates: true,
  });
  const INTERFACE_SETTINGS_DEFAULTS = Object.freeze({
    rewardPowerFormatting: true,
    roomCalculatorButton: true,
    inventoryStatsButton: true,
    leagueInfoButton: true,
    mergeTooltip: true,
  });

  function createState() {
    return {
      apiBase: core.DEFAULT_API_BASE,
      linkToken: "",
      linkProfile: {},
      linkStatus: {},
      pendingRestore: null,
      lastRestore: null,
      verifying: false,
      oauthNonce: null,
      hintsApplied: false,
      marketSettings: { ...MARKET_SETTINGS_DEFAULTS },
      interfaceSettings: { ...INTERFACE_SETTINGS_DEFAULTS },
    };
  }

  function mount(rootEl) {
    if (!rootEl) return null;
    const pageState = createState();
    let root = rootEl;
    let unmounted = false;
    let contentApi = globalThis.RollertoolsContent || null;
    let activeTab = null;
    const cleanups = [];
    let ageTimer = null;
    let cooldownTimer = null;

    const storageListeners = new Set();
    const catalogListeners = new Set();
    const marketListeners = new Set();

    const ctx = {
      root,
      state: pageState,
      api,
      core,
      catalog,
      market,
      session,
      contentApi,
      ui,
      h: ui.h,
      $: (id) => ui.$(root, id),
      setText: ui.setText,
      setStatus: ui.setStatus,
      safeHttpUrl: ui.safeHttpUrl,
      timeAgo: ui.timeAgo,
      openTab: (url) => api.openTab(url),
      isUnmounted: () => unmounted,
      refreshAccount: () => account?.fetchMe?.(),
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
        if (typeof fn === "function") cleanups.push(fn);
        return fn;
      },
      refreshCatalogStatus: () => settings?.renderCatalogStatus?.(),
      refreshMarketStatus: () => settings?.renderMarketStatus?.(),
    };

    const builtins = globalThis.RollertoolsBuiltinTabs || {};
    const account = typeof builtins.account === "function" ? builtins.account(ctx) : null;
    const sidebar = typeof builtins.sidebar === "function" ? builtins.sidebar(ctx) : null;
    const settings = typeof builtins.settings === "function" ? builtins.settings(ctx) : null;

    const featureTabs = new Map();

    function buildFeatureTabs() {
      if (!tabsRegistry || typeof tabsRegistry.listTabs !== "function") return;
      const nav = root.querySelector(".rt-tabs");
      if (!nav) return;
      const footnote = root.querySelector(".rt-footnote");
      for (const def of tabsRegistry.listTabs()) {
        if (!def || !def.id || root.querySelector(`[data-rt-tab="${def.id}"]`)) continue;
        const button = ui.h("button", {
          type: "button",
          class: "rt-tab",
          role: "tab",
          id: `rt-tab-${def.id}`,
          "aria-selected": "false",
          "aria-controls": `rt-panel-${def.id}`,
          tabindex: "-1",
          "data-rt-tab": def.id,
          text: def.label,
        });
        const section = ui.h("section", {
          class: "rt-tab-panel",
          id: `rt-panel-${def.id}`,
          "data-rt-panel": def.id,
          role: "tabpanel",
          "aria-labelledby": `rt-tab-${def.id}`,
        });
        section.hidden = true;
        const panel = ui.h("div", { class: "rt-panel" });
        section.appendChild(panel);
        nav.appendChild(button);
        if (footnote) root.insertBefore(section, footnote);
        else root.appendChild(section);
        featureTabs.set(def.id, { def, button, section, panel, controller: null, ctx });
      }
    }

    function ensureFeatureTab(name) {
      const entry = featureTabs.get(name);
      if (!entry || entry.controller) return entry;
      let controller = null;
      try {
        controller = entry.def.create(entry.panel, entry.ctx);
      } catch (error) {
        console.error(`[Rollertools] feature tab "${name}" failed to mount:`, error);
        controller = null;
      }
      entry.controller = controller && typeof controller === "object" ? controller : {};
      return entry;
    }

    function activateTab(name) {
      const buttons = Array.from(root.querySelectorAll(".rt-tab"));
      const known = buttons.some((button) => button.getAttribute("data-rt-tab") === name);
      if (!known) return;

      if (activeTab && activeTab !== name) {
        const prevFeature = featureTabs.get(activeTab);
        try {
          prevFeature?.controller?.onDeactivate?.();
        } catch (_error) {
          /* ignore */
        }
      }

      for (const button of buttons) {
        const active = button.getAttribute("data-rt-tab") === name;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-selected", active ? "true" : "false");
        button.tabIndex = active ? 0 : -1;
      }
      for (const panel of root.querySelectorAll(".rt-tab-panel")) {
        panel.hidden = panel.getAttribute("data-rt-panel") !== name;
      }

      activeTab = name;
      if (name === "sidebar") sidebar?.onActivate?.();
      settings?.onTabActivated?.(name);
      const feature = ensureFeatureTab(name);
      if (feature) {
        try {
          feature.controller?.onActivate?.();
        } catch (error) {
          console.error(`[Rollertools] feature tab "${name}" activate failed:`, error);
        }
      }
    }

    function handleTabKeydown(event) {
      const buttons = Array.from(root.querySelectorAll(".rt-tab"));
      if (!buttons.length) return;
      const current = buttons.indexOf(event.target);
      if (current === -1) return;
      let next = current;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (current + 1) % buttons.length;
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (current - 1 + buttons.length) % buttons.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      else return;
      event.preventDefault();
      const button = buttons[next];
      activateTab(button.getAttribute("data-rt-tab"));
      button.focus();
    }

    function bindShellEvents() {
      const nav = root.querySelector(".rt-tabs");
      if (!nav) return;
      nav.addEventListener("click", (event) => {
        const button = event.target.closest?.(".rt-tab");
        if (!button || !root.contains(button)) return;
        activateTab(button.getAttribute("data-rt-tab"));
      });
      nav.addEventListener("keydown", handleTabKeydown);
    }

    function onStorageChanged(changes) {
      if (unmounted) return;
      account?.onStorageChange?.(changes);
      settings?.onStorageChange?.(changes);
      for (const entry of featureTabs.values()) {
        try {
          entry.controller?.onStorageChange?.(changes);
        } catch (error) {
          console.error("[Rollertools] feature storage handler failed:", error);
        }
      }
      for (const fn of storageListeners) {
        try {
          fn(changes);
        } catch (_error) {
          /* ignore listener errors */
        }
      }
    }

    function onCatalogChanged() {
      settings?.renderCatalogStatus?.();
      for (const fn of catalogListeners) {
        try {
          fn();
        } catch (_error) {
          /* ignore */
        }
      }
      for (const entry of featureTabs.values()) {
        try {
          entry.controller?.onCatalogChange?.();
        } catch (_error) {
          /* ignore */
        }
      }
    }

    function onMarketChanged(event) {
      settings?.renderMarketStatus?.();
      for (const fn of marketListeners) {
        try {
          fn(event);
        } catch (_error) {
          /* ignore */
        }
      }
      for (const entry of featureTabs.values()) {
        try {
          entry.controller?.onMarketChange?.(event);
        } catch (_error) {
          /* ignore */
        }
      }
    }

    async function loadStoredState() {
      let stored = {};
      try {
        stored = await api.storageGet([
          "apiBase",
          "marketSettings",
          "interfaceSettings",
          "linkToken",
          "linkProfile",
          "linkStatus",
          "rtPendingRestore",
          "rtLastRestore",
        ]);
      } catch (_error) {
        stored = {};
      }
      if (unmounted) return;
      pageState.linkToken = typeof stored.linkToken === "string" ? stored.linkToken : "";
      pageState.linkProfile = stored.linkProfile && typeof stored.linkProfile === "object" ? stored.linkProfile : {};
      pageState.linkStatus = stored.linkStatus && typeof stored.linkStatus === "object" ? stored.linkStatus : {};
      pageState.pendingRestore = stored.rtPendingRestore || null;
      pageState.lastRestore = stored.rtLastRestore || null;
      settings?.applyStored?.(stored);
      account?.render?.();
      sidebar?.render?.();
      if (pageState.linkToken) account?.fetchMe?.();
    }

    // ---- mount sequence ----
    buildFeatureTabs();
    bindShellEvents();
    account?.bind?.();
    sidebar?.bind?.();
    settings?.bind?.();
    account?.render?.();
    settings?.render?.();
    sidebar?.render?.();

    if (catalog) {
      const unsub = catalog.subscribe(onCatalogChanged);
      if (typeof unsub === "function") cleanups.push(unsub);
      catalog.load().catch(() => {});
    }
    if (market) {
      const unsub = market.subscribe(onMarketChanged);
      if (typeof unsub === "function") cleanups.push(unsub);
    }
    if (api && typeof api.onStorageChanged === "function") {
      cleanups.push(api.onStorageChanged(onStorageChanged));
    }

    // Keep relative times ("34s ago") fresh on the Settings tab.
    ageTimer = setInterval(() => {
      if (unmounted) return;
      const settingsPanel = root.querySelector('[data-rt-panel="settings"]');
      if (settingsPanel && !settingsPanel.hidden) {
        settings?.renderCatalogStatus?.();
        settings?.renderMarketStatus?.();
      }
    }, 15000);

    // Button cooldown countdowns (API test 10s, catalog refresh 60s).
    cooldownTimer = setInterval(() => {
      if (unmounted) return;
      settings?.tick?.();
    }, 500);

    loadStoredState().then(() => {
      if (unmounted || !root) return;
      sidebar?.render?.();
    });

    return function unmount() {
      unmounted = true;
      pageState.oauthNonce = null;
      if (ageTimer) {
        clearInterval(ageTimer);
        ageTimer = null;
      }
      if (cooldownTimer) {
        clearInterval(cooldownTimer);
        cooldownTimer = null;
      }
      account?.unmount?.();
      sidebar?.unmount?.();
      settings?.unmount?.();
      for (const entry of featureTabs.values()) {
        try {
          entry.controller?.unmount?.();
        } catch (error) {
          console.error(`[Rollertools] feature tab "${entry.def.id}" unmount failed:`, error);
        }
      }
      featureTabs.clear();
      for (const fn of cleanups.splice(0)) {
        try {
          if (typeof fn === "function") fn();
        } catch (_error) {
          /* ignore */
        }
      }
      root = null;
    };
  }

  globalThis.RollertoolsPage = { mount };
})();
