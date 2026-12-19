/*
 * Rollertools hub — Settings, Market, Interface and API status tab controllers.
 */
(function () {
  "use strict";

  function createSettingsTab(ctx) {
    const ui = globalThis.RollertoolsUI;
    const { api, core, catalog, market } = ctx;
    const pageState = ctx.state;
    const $ = (id) => ui.$(root, id);
    const setText = ui.setText;
    const setStatus = ui.setStatus;
    const timeAgo = ui.timeAgo;
    const cooldownSeconds = ui.cooldownSeconds;

    const API_TEST_COOLDOWN_MS = 10 * 1000;
    const CATALOG_REFRESH_COOLDOWN_MS = 60 * 1000;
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
    let root = ctx.root;
    let unmounted = false;
    let lastApiTestAt = 0;
    let lastCatalogRefreshAt = 0;

      /* ------------------------------ Settings ------------------------------ */

      function syncApiInput(force) {
        const input = $("rt-api-base");
        if (!input) return;
        if (force || document.activeElement !== input) input.value = pageState.apiBase;
      }

      function renderCatalogStatus() {
        const el = $("rt-catalog-status");
        if (!el || !catalog) return;
        const s = catalog.getState();
        let text;
        if (!s.loaded && !s.error) text = s.refreshing ? "Loading catalog…" : "No catalog cached yet — loading…";
        else if (s.loaded) {
          const version = s.version !== null && s.version !== undefined ? `v${s.version}` : "version unknown";
          const parts = [
            `${s.count} items`,
            version,
            s.source === "cache" ? "IndexedDB cache" : "fresh from server",
            `updated ${timeAgo(s.fetchedAt)}`,
          ];
          if (s.error) parts.push(`refresh failed: ${s.error}`);
          if (s.refreshing) parts.push("refreshing…");
          text = parts.join(" · ");
        } else {
          text = `Not available: ${s.error || "unknown error"}`;
        }
        setText(el, text);
        const btn = $("rt-catalog-refresh");
        if (btn) {
          const cooldownSec = cooldownSeconds(lastCatalogRefreshAt, CATALOG_REFRESH_COOLDOWN_MS);
          btn.disabled = Boolean(s.refreshing) || cooldownSec > 0;
          btn.textContent = s.refreshing
            ? "Refreshing…"
            : cooldownSec > 0
              ? `Refresh catalog (${cooldownSec}s)`
              : "Refresh catalog";
        }
      }

      function renderApiTestButton() {
        const btn = $("rt-api-test");
        if (!btn) return;
        const cooldownSec = cooldownSeconds(lastApiTestAt, API_TEST_COOLDOWN_MS);
        btn.disabled = cooldownSec > 0;
        btn.textContent = cooldownSec > 0 ? `Test connection (${cooldownSec}s)` : "Test connection";
      }

      function renderMarketStatus() {
        const el = $("rt-market-status");
        if (!el || !market) return;
        const s = market.getStatus();
        let text;
        switch (s.status) {
          case "connected":
            text = `Connected · ${s.bookCount} order book${s.bookCount === 1 ? "" : "s"} in memory · last update ${timeAgo(s.lastMessageAt)}`;
            break;
          case "connecting":
            text = "Connecting to the local RollerCoin live feed…";
            break;
          case "reconnecting":
            text = `${s.detail || "Reconnecting to the local RollerCoin live feed…"} · ${s.bookCount} order books cached in memory`;
            break;
          case "no-token":
            text = "Not connected: log in to RollerCoin in this browser to receive live best asks.";
            break;
          case "auth-error":
            text = `RollerCoin session refresh failed: ${s.detail || "unknown error"}`;
            break;
          case "stopped":
            text = "Live feed stopped.";
            break;
          default:
            text = `Idle · ${s.bookCount} order books in memory`;
        }
        setText(el, text);
      }

      async function testConnection({ quiet = false } = {}) {
        const statusEl = $("rt-api-status");
        const pill = $("rt-api-pill");
        if (!quiet) setStatus(statusEl, `Testing ${pageState.apiBase}…`, "info");
        setText(pill, "Checking…");
        const res = await api.api("/health", { timeoutMs: 8000 });
        if (unmounted) return false;
        if (res.ok && res.data) {
          const collector = res.data.collector;
          const collectorText = collector && typeof collector === "object" ? (collector.connected ? "collector connected" : "collector offline") : "collector status unknown";
          setText(pill, "API connected");
          if (!quiet) setStatus(statusEl, `Connected to ${pageState.apiBase} ✓ (${collectorText}).`, "ok");
          return true;
        }
        setText(pill, "API unreachable");
        if (!quiet) setStatus(statusEl, `Could not reach ${pageState.apiBase}: ${res.error || `HTTP ${res.status || "?"}`}`, "error");
        return false;
      }

      async function saveApiBase() {
        const input = $("rt-api-base");
        const statusEl = $("rt-api-status");
        const raw = input ? input.value : "";
        if (!core.isValidApiBase(raw)) {
          setStatus(statusEl, "Enter a valid http(s) URL, e.g. https://55efe773.sslip.io", "error");
          return;
        }
        const normalized = core.normalizeApiBase(raw);
        try {
          await api.setApiBase(normalized);
        } catch (error) {
          setStatus(statusEl, `Could not save the API base: ${String((error && error.message) || error)}`, "error");
          return;
        }
        pageState.apiBase = normalized;
        if (input) input.value = normalized;
        setStatus(statusEl, `Saved. Testing ${normalized} and refreshing data…`, "info");
        const connected = await testConnection({ quiet: true });
        if (unmounted) return;
        if (catalog) {
          lastCatalogRefreshAt = Date.now();
          catalog.refresh({ force: true }).catch(() => {});
          renderCatalogStatus();
        }
        if (pageState.linkToken) ctx.refreshAccount();
        if (connected) {
          setStatus(statusEl, `Saved. Connected to ${normalized} ✓.`, "ok");
        } else {
          setStatus(
            statusEl,
            `Saved API base ${normalized}, but the connection test failed. Check the URL and that the API is running.`,
            "error"
          );
        }
      }

      async function resetApiBase() {
        const input = $("rt-api-base");
        const statusEl = $("rt-api-status");
        const normalized = core.DEFAULT_API_BASE;
        try {
          await api.setApiBase(normalized);
        } catch (error) {
          setStatus(statusEl, `Could not reset the API base: ${String((error && error.message) || error)}`, "error");
          return;
        }
        pageState.apiBase = normalized;
        if (input) input.value = normalized;
        setStatus(statusEl, `Reset to ${normalized}. Testing connection…`, "info");
        const connected = await testConnection({ quiet: true });
        if (unmounted) return;
        if (catalog) {
          lastCatalogRefreshAt = Date.now();
          catalog.refresh({ force: true }).catch(() => {});
          renderCatalogStatus();
        }
        if (pageState.linkToken) ctx.refreshAccount();
        if (connected) {
          setStatus(statusEl, `API base reset to ${normalized} ✓.`, "ok");
        } else {
          setStatus(
            statusEl,
            `API base reset to ${normalized}, but the connection test failed. Check that the API is running.`,
            "error"
          );
        }
      }

      /* ------------------------------ Storage ------------------------------- */

      function normalizeMarketSettings(raw) {
        const src = raw && typeof raw === "object" ? raw : {};
        const next = {};
        for (const [key, fallback] of Object.entries(MARKET_SETTINGS_DEFAULTS)) {
          next[key] = typeof src[key] === "boolean" ? src[key] : fallback;
        }
        return next;
      }

      const MARKET_SETTING_INPUTS = [
        ["rt-market-live-price", "livePriceUpdates"],
        ["rt-market-ratio-badges", "ratioBadges"],
        ["rt-market-server-sort", "serverSort"],
        ["rt-market-live-items", "liveItemUpdates"],
      ];

      function renderMarketSettings() {
        for (const [id, key] of MARKET_SETTING_INPUTS) {
          const input = $(id);
          if (input) input.checked = Boolean(pageState.marketSettings[key]);
        }
      }

      async function updateMarketSetting(key, value) {
        if (!(key in MARKET_SETTINGS_DEFAULTS)) return;
        const previous = pageState.marketSettings;
        const next = normalizeMarketSettings({ ...previous, [key]: Boolean(value) });
        pageState.marketSettings = next;
        const statusEl = $("rt-market-settings-status");
        try {
          await api.storageSet({ marketSettings: next });
          if (unmounted) return;
          setStatus(statusEl, "Saved. Changes apply live on RollerCoin pages.", "ok");
        } catch (error) {
          if (unmounted) return;
          pageState.marketSettings = normalizeMarketSettings(previous);
          renderMarketSettings();
          setStatus(statusEl, `Could not save market settings: ${String((error && error.message) || error)}`, "error");
        }
      }

      function normalizeInterfaceSettings(raw) {
        const src = raw && typeof raw === "object" ? raw : {};
        const next = {};
        for (const [key, fallback] of Object.entries(INTERFACE_SETTINGS_DEFAULTS)) {
          next[key] = typeof src[key] === "boolean" ? src[key] : fallback;
        }
        return next;
      }

      const INTERFACE_SETTING_INPUTS = [
        ["rt-interface-reward-power", "rewardPowerFormatting"],
        ["rt-interface-room-button", "roomCalculatorButton"],
        ["rt-interface-inventory-button", "inventoryStatsButton"],
        ["rt-interface-league-button", "leagueInfoButton"],
        ["rt-interface-merge-tooltip", "mergeTooltip"],
      ];

      function renderInterfaceSettings() {
        for (const [id, key] of INTERFACE_SETTING_INPUTS) {
          const input = $(id);
          if (input) input.checked = Boolean(pageState.interfaceSettings[key]);
        }
      }

      async function updateInterfaceSetting(key, value) {
        if (!(key in INTERFACE_SETTINGS_DEFAULTS)) return;
        const previous = pageState.interfaceSettings;
        const next = normalizeInterfaceSettings({ ...previous, [key]: Boolean(value) });
        pageState.interfaceSettings = next;
        const statusEl = $("rt-interface-settings-status");
        try {
          await api.storageSet({ interfaceSettings: next });
          if (unmounted) return;
          setStatus(statusEl, "Saved. Changes apply live on RollerCoin pages.", "ok");
        } catch (error) {
          if (unmounted) return;
          pageState.interfaceSettings = normalizeInterfaceSettings(previous);
          renderInterfaceSettings();
          setStatus(statusEl, `Could not save interface settings: ${String((error && error.message) || error)}`, "error");
        }
      }

    function bind() {
      const apiForm = $("rt-api-form");
      if (apiForm) {
        apiForm.addEventListener("submit", (event) => {
          event.preventDefault();
          saveApiBase();
        });
      }
      const apiReset = $("rt-api-reset");
      if (apiReset) apiReset.addEventListener("click", () => resetApiBase());
      const apiTest = $("rt-api-test");
      if (apiTest) {
        apiTest.addEventListener("click", async () => {
          if (cooldownSeconds(lastApiTestAt, API_TEST_COOLDOWN_MS) > 0) return;
          lastApiTestAt = Date.now();
          renderApiTestButton();
          try {
            await testConnection();
          } finally {
            if (!unmounted) renderApiTestButton();
          }
        });
      }
      const openOptions = $("rt-open-options");
      if (openOptions) {
        openOptions.addEventListener("click", () => {
          try {
            api.openTab(api.runtime.getURL("options.html"));
          } catch (_error) {
            /* ignore */
          }
        });
      }
      for (const [id, key] of MARKET_SETTING_INPUTS) {
        const input = $(id);
        if (!input) continue;
        input.addEventListener("change", () => updateMarketSetting(key, input.checked));
      }
      for (const [id, key] of INTERFACE_SETTING_INPUTS) {
        const input = $(id);
        if (!input) continue;
        input.addEventListener("change", () => updateInterfaceSetting(key, input.checked));
      }
      const catalogRefresh = $("rt-catalog-refresh");
      if (catalogRefresh) {
        catalogRefresh.addEventListener("click", () => {
          if (cooldownSeconds(lastCatalogRefreshAt, CATALOG_REFRESH_COOLDOWN_MS) > 0) return;
          lastCatalogRefreshAt = Date.now();
          if (catalog) catalog.refresh({ force: true }).catch(() => {});
          renderCatalogStatus();
        });
      }
      const marketReconnect = $("rt-market-reconnect");
      if (marketReconnect) {
        marketReconnect.addEventListener("click", () => {
          if (market) market.reconnectNow();
          renderMarketStatus();
        });
      }
    }

    function renderSettings() {
      syncApiInput(false);
      renderMarketSettings();
      renderInterfaceSettings();
      renderCatalogStatus();
      renderMarketStatus();
      renderApiTestButton();
    }

    function applyStored(stored) {
      pageState.apiBase = core.normalizeApiBase(stored.apiBase);
      pageState.marketSettings = normalizeMarketSettings(stored.marketSettings);
      pageState.interfaceSettings = normalizeInterfaceSettings(stored.interfaceSettings);
      renderSettings();
    }

    function onStorageChange(changes) {
      if (changes.apiBase) {
        pageState.apiBase = core.normalizeApiBase(changes.apiBase.newValue);
        syncApiInput(false);
      }
      if (changes.marketSettings) {
        pageState.marketSettings = normalizeMarketSettings(changes.marketSettings.newValue);
        renderMarketSettings();
      }
      if (changes.interfaceSettings) {
        pageState.interfaceSettings = normalizeInterfaceSettings(changes.interfaceSettings.newValue);
        renderInterfaceSettings();
      }
    }

    function onTabActivated(name) {
      if (name === "market") renderMarketSettings();
      else if (name === "interface") renderInterfaceSettings();
      else if (name === "settings") {
        syncApiInput(false);
        renderMarketSettings();
        renderInterfaceSettings();
        renderCatalogStatus();
        renderMarketStatus();
        renderApiTestButton();
      }
    }

    function tick() {
      if (unmounted) return;
      renderApiTestButton();
      if (lastCatalogRefreshAt && Date.now() <= lastCatalogRefreshAt + CATALOG_REFRESH_COOLDOWN_MS + 1000) {
        const btn = $("rt-catalog-refresh");
        if (btn && (btn.disabled || /Refresh catalog \(/.test(btn.textContent || ""))) renderCatalogStatus();
      }
    }

    function refreshStatus() {
      if (unmounted) return;
      renderCatalogStatus();
      renderMarketStatus();
    }

    function unmount() {
      unmounted = true;
    }

    return {
      bind,
      render: renderSettings,
      applyStored,
      onStorageChange,
      onTabActivated,
      tick,
      refreshStatus,
      renderCatalogStatus,
      renderMarketStatus,
      unmount,
    };
  }

  globalThis.RollertoolsBuiltinTabs = globalThis.RollertoolsBuiltinTabs || {};
  globalThis.RollertoolsBuiltinTabs.settings = createSettingsTab;
})();
