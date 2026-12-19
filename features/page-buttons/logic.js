/*
 * Rollertools feature: injected RollerCoin section buttons (game/storage/league
 * pages) and their popup triggers. Pure decision helpers only (no DOM/network),
 * Node-testable and attached to globalThis.RollertoolsFeatureLogic.pageButtons.
 */
(function (root) {
  "use strict";

  const INTERFACE_DEFAULTS = Object.freeze({
    rewardPowerFormatting: true,
    roomCalculatorButton: true,
    inventoryStatsButton: true,
    leagueInfoButton: true,
    mergeTooltip: true,
  });

  const POPUPS = Object.freeze({
    room: Object.freeze({ id: "room", title: "Room calculator", setting: "roomCalculatorButton" }),
    inventory: Object.freeze({
      id: "inventory",
      title: "Inventory summary",
      setting: "inventoryStatsButton",
    }),
    league: Object.freeze({
      id: "league",
      title: "League rewards & promotion",
      setting: "leagueInfoButton",
    }),
  });

  function normalizeInterfaceSettings(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const out = {};
    for (const [key, fallback] of Object.entries(INTERFACE_DEFAULTS)) {
      out[key] = typeof src[key] === "boolean" ? src[key] : fallback;
    }
    return out;
  }

  function normalizePath(pathname) {
    const path = String(pathname || "/").split(/[?#]/)[0];
    return path.replace(/\/+$/, "") || "/";
  }

  function isHubRoute(pathname, hash) {
    const path = normalizePath(pathname);
    const h = String(hash || "").toLowerCase();
    return path === "/game" && (h === "#rollertools" || h === "#rolitools");
  }

  /** Normalized page section for the injected buttons. */
  function routeKind(pathname, hash) {
    if (isHubRoute(pathname, hash)) return "hub";
    const path = normalizePath(pathname);
    if (/^\/game$/i.test(path)) return "game";
    if (/^\/game\/league$/i.test(path)) return "league";
    if (/^\/storage(?:\/|$)/i.test(path)) return "storage";
    return "other";
  }

  function isPopupEnabledFor(kind, settings) {
    const meta = POPUPS[kind];
    if (!meta) return false;
    const normalized = normalizeInterfaceSettings(settings);
    return normalized[meta.setting] === true;
  }

  function shouldShowButton(kind, settings, { pathname, hash } = {}) {
    if (!isPopupEnabledFor(kind, settings)) return false;
    const route = routeKind(pathname, hash);
    if (kind === "room") return route === "game";
    if (kind === "inventory") return route === "storage";
    if (kind === "league") return route === "league";
    return false;
  }

  function shouldShowMergeTooltip(settings, { pathname, hash } = {}) {
    const normalized = normalizeInterfaceSettings(settings);
    if (!normalized.mergeTooltip) return false;
    return routeKind(pathname, hash) !== "hub";
  }

  const api = {
    INTERFACE_DEFAULTS,
    POPUPS,
    normalizeInterfaceSettings,
    normalizePath,
    isHubRoute,
    routeKind,
    isPopupEnabledFor,
    shouldShowButton,
    shouldShowMergeTooltip,
  };

  if (root) {
    root.RollertoolsFeatureLogic = root.RollertoolsFeatureLogic || {};
    root.RollertoolsFeatureLogic.pageButtons = api;
  }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
