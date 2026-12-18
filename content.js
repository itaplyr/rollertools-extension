(() => {
  "use strict";

  const TARGET_PATH = /^\/game\/?$/;
  const TARGET_HASH = "#rollertools";
  const LEGACY_PATH = /^\/game\/rolitools\/?$/;
  const LEGACY_HASH = "#rolitools";
  const ALLOWED_HOSTS = new Set(["rollercoin.com", "www.rollercoin.com"]);
  const PAGE_ID = "rollertools-page";
  const PAGE_PATH = "page/rollertools.html";
  const MENU_ICON_PATH = "icons/menu-icon.svg";
  const MENU_ITEM_ATTR = "data-rollertools-menu-item";
  const ROLLERTOOLS_KEY = "rollertools";
  const HIDDEN_MENU_CLASS = "rt-menu-hidden";
  const SIDEBAR_STORAGE_KEY = "sidebarConfig";
  const DEFAULT_HIDDEN_LABELS = new Set(["taskwall", "fortune", "leaderboard", "blog"]);
  const DEFAULT_HIDDEN_TOKENS = ["taskwall", "fortune", "leaderboard", "blog"];
  const PAGE_TITLE = "Rollertools | RollerCoin.com";
  const FALLBACK_TITLE = "RollerCoin.com";
  const ROUTE_POLL_MS = 250;

  const runtime = globalThis.browser?.runtime ?? globalThis.chrome?.runtime;
  if (!runtime) return;
  const api = globalThis.RollertoolsApi;
  if (!api) return;

  // Keep old RoliTools bookmarks working:
  //  - /game/rolitools is RollerCoin's 404 route, so replace it and reload at /game.
  //  - /game#rolitools is the same document as /game, so just rewrite the hash
  //    and let this script continue (content scripts do not rerun on hash changes).
  if (ALLOWED_HOSTS.has(location.hostname)) {
    if (LEGACY_PATH.test(location.pathname)) {
      location.replace(`/game${TARGET_HASH}`);
      return;
    }
    if (TARGET_PATH.test(location.pathname) && location.hash.toLowerCase() === LEGACY_HASH) {
      try {
        window.history.replaceState(window.history.state, "", `/game${TARGET_HASH}`);
      } catch (_error) {
        /* fall through: the normal route check below simply sees a non-target hash */
      }
    }
  }

  const pageUrl = runtime.getURL(PAGE_PATH);
  const menuIconUrl = runtime.getURL(MENU_ICON_PATH);

  let pageRoot = null;
  let contentRoot = null;
  let pageHtmlPromise = null;
  let mountToken = 0;
  let isActive = false;
  let siteTitle = "";
  let lastHref = location.href;
  let observer = null;
  let syncScheduled = false;
  let pageUnmount = null;
  const suppressedActiveItems = new Set();

  /* ---------------------------- Sidebar config --------------------------- */

  // hidden: null = built-in defaults (Taskwall, Fortune, Leaderboard, Blog hidden)
  const sidebarConfig = { order: null, hidden: null };
  let sidebarConfigLoaded = false;
  let defaultOrderKeys = null;

  function normalizeSidebarConfig(raw) {
    const config = { order: null, hidden: null };
    if (!raw || typeof raw !== "object") return config;
    if (Array.isArray(raw.order)) {
      const seen = new Set();
      config.order = [];
      for (const key of raw.order) {
        if (typeof key !== "string" || !key || seen.has(key)) continue;
        seen.add(key);
        config.order.push(key);
      }
      if (config.order.length === 0) config.order = null;
    }
    if (Array.isArray(raw.hidden)) {
      const seen = new Set();
      config.hidden = [];
      for (const key of raw.hidden) {
        if (typeof key !== "string" || !key || key === ROLLERTOOLS_KEY || seen.has(key)) continue;
        seen.add(key);
        config.hidden.push(key);
      }
    }
    return config;
  }

  function isDefaultHiddenMenuItem(item, link, key) {
    if (key === ROLLERTOOLS_KEY) return false;
    const label = getMenuItemLabel(item, link).trim().toLowerCase();
    if (DEFAULT_HIDDEN_LABELS.has(label)) return true;
    const dataId = (link.getAttribute("data-menu-id") || "").trim().toLowerCase();
    const href = (link.getAttribute("href") || "").toLowerCase();
    const keyLower = String(key || "").toLowerCase();
    if (dataId && DEFAULT_HIDDEN_TOKENS.some((token) => dataId === token || dataId.includes(token))) return true;
    if (DEFAULT_HIDDEN_TOKENS.some((token) => href.includes(token) || keyLower.includes(token))) return true;
    if (keyLower === "path:/rank" || href === "/rank" || href.endsWith("/rank")) return true;
    return false;
  }

  function isMenuItemHidden(item, link, key) {
    if (key === ROLLERTOOLS_KEY) return false;
    if (Array.isArray(sidebarConfig.hidden)) return sidebarConfig.hidden.includes(key);
    return isDefaultHiddenMenuItem(item, link, key);
  }

  function materializeDefaultHidden(wrapper) {
    const keys = [];
    if (!wrapper) return keys;
    for (const { item, link, key } of menuItemsInDom(wrapper)) {
      if (isDefaultHiddenMenuItem(item, link, key)) keys.push(key);
    }
    return keys;
  }

  async function loadSidebarConfig() {
    try {
      const stored = await api.storageGet(SIDEBAR_STORAGE_KEY);
      const next = normalizeSidebarConfig(stored && stored[SIDEBAR_STORAGE_KEY]);
      sidebarConfig.order = next.order;
      sidebarConfig.hidden = next.hidden;
    } catch (_error) {
      /* keep defaults */
    }
    sidebarConfigLoaded = true;
    applySidebarConfig();
  }

  async function persistSidebarConfig() {
    const value = {
      order: Array.isArray(sidebarConfig.order) ? sidebarConfig.order.slice() : null,
      hidden: Array.isArray(sidebarConfig.hidden) ? sidebarConfig.hidden.slice() : null,
    };
    try {
      await api.storageSet({ [SIDEBAR_STORAGE_KEY]: value });
    } catch (_error) {
      /* storage may be unavailable; the live DOM still reflects the change */
    }
  }

  /* ------------------------------ Routing -------------------------------- */

  function isTargetUrl() {
    return (
      ALLOWED_HOSTS.has(location.hostname) &&
      TARGET_PATH.test(location.pathname) &&
      location.hash.toLowerCase() === TARGET_HASH
    );
  }

  /* --------------------------- Page markup ------------------------------- */

  function loadPageHtml() {
    if (!pageHtmlPromise) {
      pageHtmlPromise = fetch(pageUrl)
        .then((response) => {
          if (!response.ok) {
            throw new Error(`Rollertools page request failed with HTTP ${response.status}`);
          }
          return response.text();
        })
        .catch((error) => {
          pageHtmlPromise = null;
          throw error;
        });
    }
    return pageHtmlPromise;
  }

  /* ---------------------------- Sidebar menu ----------------------------- */

  function getMenuWrapper() {
    const header = document.querySelector("header.main-roller-header");
    if (header) {
      const menu = header.querySelector(".roller-main-menu .main-menu-wrapper");
      if (menu) return menu;
    }
    return document.querySelector(".roller-main-menu .main-menu-wrapper");
  }

  function createMenuItem() {
    const item = document.createElement("div");
    item.className = "roller-menu-item";
    item.setAttribute(MENU_ITEM_ATTR, "");

    const link = document.createElement("a");
    link.className = "menu-item-link";
    link.href = `/game${TARGET_HASH}`;
    link.setAttribute("data-menu-id", "rollertools");
    link.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigateToRollertools();
    });

    const inner = document.createElement("span");
    inner.className = "d-flex align-items-center position-relative";

    const iconWrap = document.createElement("div");
    iconWrap.className = "menu-item-icon-wrapper";

    const icon = document.createElement("img");
    icon.className = "menu-item-icon";
    icon.src = menuIconUrl;
    icon.alt = "Rollertools";
    icon.width = 24;
    icon.height = 24;

    iconWrap.appendChild(icon);

    const label = document.createElement("span");
    label.className = "menu-item-label";
    label.textContent = "Rollertools";

    inner.append(iconWrap, label);
    link.appendChild(inner);
    item.appendChild(link);
    return item;
  }

  /**
   * Navigate to /game#rollertools without a full page reload so RollerCoin's SPA
   * router switches to /game instantly (no RollerCoin loading screen). A plain
   * anchor click triggers a document navigation because the injected menu item
   * is outside RollerCoin's React tree.
   */
  function navigateToRollertools() {
    const target = `/game${TARGET_HASH}`;
    if (location.pathname.replace(/\/+$/, "") === "/game" && location.hash.toLowerCase() === TARGET_HASH) {
      applyRoute();
      return;
    }
    try {
      window.history.pushState(window.history.state, "", target);
    } catch (_error) {
      location.assign(target);
      return;
    }
    // Let RollerCoin's router react to the history change and re-render /game.
    try {
      window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
    } catch (_error) {
      /* ignore */
    }
    try {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    } catch (_error) {
      /* ignore */
    }
    applyRoute();
  }

  function isRollertoolsItem(item) {
    return Boolean(item && item.hasAttribute && item.hasAttribute(MENU_ITEM_ATTR));
  }

  function getMenuKey(item, link) {
    if (isRollertoolsItem(item)) return ROLLERTOOLS_KEY;
    const dataId = link.getAttribute("data-menu-id");
    if (dataId) return `id:${dataId}`;
    const href = link.getAttribute("href") || "";
    try {
      const url = new URL(href, location.origin);
      const path = url.pathname.replace(/\/+$/, "") || "/";
      if (url.hash) return `path:${path}${url.hash}`;
      return `path:${path}`;
    } catch (_error) {
      return `href:${href}`;
    }
  }

  function getMenuItemLabel(item, link) {
    if (isRollertoolsItem(item)) return "Rollertools";
    const label = link.querySelector(".menu-item-label");
    const text = label && label.textContent ? label.textContent.trim() : "";
    return text || link.getAttribute("title") || link.getAttribute("aria-label") || link.getAttribute("href") || "Menu item";
  }

  function menuItemsInDom(wrapper) {
    if (!wrapper) return [];
    const out = [];
    for (const item of wrapper.querySelectorAll(".roller-menu-item")) {
      const link = item.querySelector(".menu-item-link");
      if (!link) continue;
      out.push({ item, link, key: getMenuKey(item, link) });
    }
    return out;
  }

  function getSidebarItems() {
    const wrapper = getMenuWrapper();
    const entries = menuItemsInDom(wrapper);
    return entries.map(({ item, link, key }) => {
      const icon = link.querySelector("img.menu-item-icon");
      return {
        key,
        label: getMenuItemLabel(item, link),
        href: link.getAttribute("href") || "",
        icon: icon ? icon.getAttribute("src") || "" : "",
        isRollertools: key === ROLLERTOOLS_KEY,
        hidden: isMenuItemHidden(item, link, key),
      };
    });
  }

  function restoreSuppressedMenuItems() {
    if (suppressedActiveItems.size === 0) return;
    for (const item of suppressedActiveItems) {
      if (item.isConnected) item.classList.add("active-item");
    }
    suppressedActiveItems.clear();
  }

  function ensureMenuItem() {
    const shouldBeActive = isTargetUrl();
    if (!shouldBeActive) restoreSuppressedMenuItems();

    const wrapper = getMenuWrapper();
    if (!wrapper) return;

    let item = wrapper.querySelector(`[${MENU_ITEM_ATTR}]`);
    if (!item) {
      item = createMenuItem();

      // Default placement: top of the sidebar, before Home.
      const first = wrapper.querySelector(".roller-menu-item");
      if (first && first.parentElement === wrapper) {
        wrapper.insertBefore(item, first);
      } else {
        wrapper.appendChild(item);
      }
    } else if (!hasCustomSidebarOrder()) {
      // Keep Rollertools first while no custom order is saved.
      const first = wrapper.querySelector(".roller-menu-item");
      if (first && first !== item && first.parentElement === wrapper) {
        wrapper.insertBefore(item, first);
      }
    }

    if (item.classList.contains("active-item") !== shouldBeActive) {
      item.classList.toggle("active-item", shouldBeActive);
    }

    // /game#rollertools is still the /game route for Rollercoin, so its Home item
    // would also be highlighted. Suppress that while Rollertools is active and
    // restore it when the user leaves.
    if (shouldBeActive) {
      for (const other of wrapper.querySelectorAll(".roller-menu-item.active-item")) {
        if (other.hasAttribute(MENU_ITEM_ATTR)) continue;
        suppressedActiveItems.add(other);
        other.classList.remove("active-item");
      }
    }
  }

  function hasCustomSidebarOrder() {
    return Array.isArray(sidebarConfig.order) && sidebarConfig.order.length > 0;
  }

  /**
   * Remember RollerCoin's own menu order so "Reset to defaults" can restore it.
   * Captured only while no custom order is active (when the DOM still reflects
   * the site's order), and re-captured as the menu finishes rendering.
   */
  function captureDefaultOrder(wrapper) {
    if (hasCustomSidebarOrder()) return;
    const entries = menuItemsInDom(wrapper).filter((entry) => entry.key !== ROLLERTOOLS_KEY);
    if (entries.length === 0) return;
    if (document.readyState !== "complete" && entries.length < 3) return;
    const keys = entries.map((entry) => entry.key);
    keys.unshift(ROLLERTOOLS_KEY);
    defaultOrderKeys = keys;
  }

  function reorderMenu(wrapper, desiredKeys) {
    const entries = menuItemsInDom(wrapper);
    if (entries.length === 0) return;
    const byKey = new Map();
    for (const entry of entries) {
      if (!byKey.has(entry.key)) byKey.set(entry.key, []);
      byKey.get(entry.key).push(entry.item);
    }
    const ordered = [];
    const used = new Set();
    for (const key of desiredKeys) {
      const list = byKey.get(key);
      if (!list) continue;
      for (const item of list) {
        if (used.has(item)) continue;
        used.add(item);
        ordered.push(item);
      }
    }
    for (const entry of entries) {
      if (used.has(entry.item)) continue;
      used.add(entry.item);
      ordered.push(entry.item);
    }
    const current = entries.map((entry) => entry.item);
    let same = current.length === ordered.length;
    if (same) {
      for (let i = 0; i < current.length; i++) {
        if (current[i] !== ordered[i]) {
          same = false;
          break;
        }
      }
    }
    if (same) return;
    // Keep any non-menu children (if RollerCoin adds some) in place.
    const anchor = Array.from(wrapper.children).find((child) => !child.classList.contains("roller-menu-item")) || null;
    for (const item of ordered) {
      wrapper.insertBefore(item, anchor);
    }
  }

  /**
   * Apply the saved sidebar layout to the live RollerCoin menu: hide toggled
   * items and reorder according to the saved order. Safe to call repeatedly
   * (it only touches the DOM when something differs).
   */
  function applySidebarConfig() {
    const wrapper = getMenuWrapper();
    if (!wrapper) return;
    captureDefaultOrder(wrapper);
    for (const { item, link, key } of menuItemsInDom(wrapper)) {
      const shouldHide = isMenuItemHidden(item, link, key);
      if (item.classList.contains(HIDDEN_MENU_CLASS) !== shouldHide) {
        item.classList.toggle(HIDDEN_MENU_CLASS, shouldHide);
      }
      if (item.getAttribute("data-rt-menu-key") !== key) item.setAttribute("data-rt-menu-key", key);
    }
    if (sidebarConfigLoaded && Array.isArray(sidebarConfig.order) && sidebarConfig.order.length > 0) {
      reorderMenu(wrapper, sidebarConfig.order);
    }
  }

  async function setSidebarOrder(keys) {
    const wrapper = getMenuWrapper();
    const existing = new Set(menuItemsInDom(wrapper).map((entry) => entry.key));
    const clean = [];
    const seen = new Set();
    for (const key of Array.isArray(keys) ? keys : []) {
      if (typeof key !== "string" || !key || seen.has(key) || !existing.has(key)) continue;
      seen.add(key);
      clean.push(key);
    }
    // Keep any menu entries the caller did not know about at the end.
    for (const entry of menuItemsInDom(wrapper)) {
      if (!seen.has(entry.key)) {
        seen.add(entry.key);
        clean.push(entry.key);
      }
    }
    if (clean.length === 0) return getSidebarItems();
    if (!Array.isArray(sidebarConfig.hidden)) {
      sidebarConfig.hidden = materializeDefaultHidden(wrapper);
    }
    sidebarConfig.order = clean;
    applySidebarConfig();
    await persistSidebarConfig();
    return getSidebarItems();
  }

  async function setSidebarItemHidden(key, hidden) {
    if (typeof key !== "string" || !key || key === ROLLERTOOLS_KEY) return getSidebarItems();
    const wrapper = getMenuWrapper();
    if (!Array.isArray(sidebarConfig.hidden)) {
      sidebarConfig.hidden = materializeDefaultHidden(wrapper);
    }
    const set = new Set(sidebarConfig.hidden);
    if (hidden) set.add(key);
    else set.delete(key);
    sidebarConfig.hidden = Array.from(set);
    applySidebarConfig();
    await persistSidebarConfig();
    return getSidebarItems();
  }

  async function resetSidebar() {
    const wrapper = getMenuWrapper();
    sidebarConfig.order = null;
    sidebarConfig.hidden = null;
    if (wrapper && Array.isArray(defaultOrderKeys) && defaultOrderKeys.length > 0) {
      reorderMenu(wrapper, defaultOrderKeys);
    }
    applySidebarConfig();
    await persistSidebarConfig();
    return getSidebarItems();
  }

  /* ------------------------- In-page content area ------------------------ */

  function getContentRoot() {
    const header = document.querySelector("header.main-roller-header");
    const parent = header?.parentElement;
    if (parent) {
      for (const child of parent.children) {
        if (child.classList.contains("content")) return child;
      }
    }
    return document.querySelector(".content");
  }

  function clearActiveContent() {
    document.querySelectorAll(".content[data-rollertools-active]").forEach((el) => {
      el.removeAttribute("data-rollertools-active");
    });
  }

  function wirePageControls(root) {
    for (const button of root.querySelectorAll("[data-rt-scroll]")) {
      button.addEventListener("click", () => {
        const id = button.getAttribute("data-rt-scroll");
        const target = id ? document.getElementById(id) : null;
        if (!target || !root.contains(target)) return;
        const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
      });
    }
  }

  function unmountPageModule() {
    if (typeof pageUnmount === "function") {
      try {
        pageUnmount();
      } catch (error) {
        console.error("[Rollertools] page unmount failed:", error);
      }
    }
    pageUnmount = null;
  }

  function activatePage() {
    const content = getContentRoot();
    if (!content) return;

    if (contentRoot && contentRoot !== content) {
      if (contentRoot.hasAttribute("data-rollertools-active")) {
        contentRoot.removeAttribute("data-rollertools-active");
      }
      if (pageRoot) pageRoot.remove();
      pageRoot = null;
    }
    contentRoot = content;

    if (!content.hasAttribute("data-rollertools-active")) {
      content.setAttribute("data-rollertools-active", "");
    }

    if (pageRoot && pageRoot.isConnected && pageRoot.parentElement === content) {
      return;
    }

    if (pageRoot) {
      pageRoot.remove();
      pageRoot = null;
      unmountPageModule();
    }

    const token = ++mountToken;
    loadPageHtml()
      .then((html) => {
        if (token !== mountToken || !isTargetUrl()) return;

        const targetContent = getContentRoot();
        if (!targetContent) return;

        if (contentRoot && contentRoot !== targetContent) {
          contentRoot.removeAttribute("data-rollertools-active");
        }
        contentRoot = targetContent;
        contentRoot.setAttribute("data-rollertools-active", "");

        if (pageRoot && pageRoot.isConnected) return;

        const root = document.createElement("div");
        root.id = PAGE_ID;
        root.className = "main-container container rt-page";
        root.innerHTML = html;
        wirePageControls(root);
        contentRoot.appendChild(root);
        pageRoot = root;
        const pageModule = globalThis.RollertoolsPage;
        if (pageModule && typeof pageModule.mount === "function") {
          try {
            pageUnmount = pageModule.mount(root) || null;
          } catch (error) {
            console.error("[Rollertools] page mount failed:", error);
          }
        }
        globalThis.RollertoolsMarketplace?.onRouteChange?.();
      })
      .catch((error) => {
        console.error("[Rollertools] Could not mount the page:", error);
        if (token === mountToken) {
          if (contentRoot) contentRoot.removeAttribute("data-rollertools-active");
          pageRoot = null;
        }
      });
  }

  function deactivatePage() {
    mountToken++;
    unmountPageModule();
    if (pageRoot) {
      pageRoot.remove();
      pageRoot = null;
    }
    if (contentRoot) {
      contentRoot.removeAttribute("data-rollertools-active");
      contentRoot = null;
    }
    clearActiveContent();
  }

  /* ------------------------------ Tab title ------------------------------ */

  function rememberSiteTitle() {
    if (document.title && document.title !== PAGE_TITLE) {
      siteTitle = document.title;
    }
  }

  function setPageTitle() {
    if (document.title !== PAGE_TITLE) document.title = PAGE_TITLE;
  }

  function restoreSiteTitle() {
    document.title = siteTitle || FALLBACK_TITLE;
  }

  function watchTitle() {
    if (!document.head) {
      document.addEventListener("DOMContentLoaded", watchTitle, { once: true });
      return;
    }

    const syncTitle = () => {
      if (isActive) {
        if (document.title && document.title !== PAGE_TITLE) siteTitle = document.title;
        setPageTitle();
      } else {
        rememberSiteTitle();
      }
    };

    syncTitle();
    new MutationObserver(syncTitle).observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  /* ----------------------------- Route sync ------------------------------ */

  function syncDom() {
    const target = isTargetUrl();

    if (target) {
      if (!isActive) {
        isActive = true;
        rememberSiteTitle();
      }
      setPageTitle();
    } else if (isActive) {
      isActive = false;
      restoreSiteTitle();
    }

    ensureMenuItem();
    applySidebarConfig();

    if (target) {
      activatePage();
    } else if (pageRoot || contentRoot || document.querySelector(".content[data-rollertools-active]")) {
      deactivatePage();
    }
  }

  function scheduleSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    queueMicrotask(() => {
      syncScheduled = false;
      syncDom();
    });
  }

  function applyRoute() {
    if (!document.documentElement) return;
    syncDom();
    globalThis.RollertoolsMarketplace?.onRouteChange?.();
  }

  function startObserver() {
    if (observer || !document.documentElement) return;
    observer = new MutationObserver(scheduleSync);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  /* ------------------- Local RollerCoin session helpers ------------------ */

  let restoringPending = false;

  /**
   * If a previous verification flow could not restore the original RollerCoin
   * display name (e.g. the tab was closed), retry now that a RollerCoin page
   * is open and the local session is available.
   */
  async function tryPendingRestore() {
    if (restoringPending) return;
    const session = globalThis.RollertoolsSession;
    if (!session) return;
    restoringPending = true;
    try {
      const stored = await api.storageGet("rtPendingRestore");
      const pending = stored && stored.rtPendingRestore;
      if (!pending || typeof pending.originalName !== "string" || !pending.originalName.trim()) return;
      const pair = session.readTokenPair();
      if (!pair.token && !pair.refreshToken) return;
      const result = await session.restoreFullNameWithRetry(pending.originalName, { attempts: 2, delays: [0, 1200] });
      if (result.ok) {
        await api.storageRemove("rtPendingRestore");
        await api.storageSet({
          rtLastRestore: { ok: true, at: Date.now(), originalName: pending.originalName, automatic: true },
        });
      } else {
        await api.storageSet({
          rtPendingRestore: {
            ...pending,
            attempts: (Number(pending.attempts) || 0) + 1,
            lastAttemptAt: Date.now(),
            lastError: result.error || "restore failed",
          },
        });
      }
    } catch (_error) {
      /* ignore: the Rollertools page shows a manual restore button */
    } finally {
      restoringPending = false;
    }
  }

  /* -------------------------- Public page bridge ------------------------- */

  globalThis.RollertoolsContent = {
    getSidebarItems,
    setSidebarOrder,
    setSidebarItemHidden,
    resetSidebar,
    tryPendingRestore,
    refreshSidebar: () => {
      syncDom();
      return getSidebarItems();
    },
  };

  /* ------------------------------ Startup -------------------------------- */

  loadSidebarConfig();
  loadPageHtml().catch(() => {});

  applyRoute();
  watchTitle();
  startObserver();

  window.addEventListener("popstate", applyRoute);
  window.addEventListener("hashchange", applyRoute);
  window.addEventListener("pageshow", applyRoute);

  document.addEventListener(
    "DOMContentLoaded",
    () => {
      startObserver();
      applyRoute();
      if (globalThis.RollertoolsCatalog) globalThis.RollertoolsCatalog.load().catch(() => {});
      if (globalThis.RollertoolsMarket) globalThis.RollertoolsMarket.start();
      tryPendingRestore();
    },
    { once: true }
  );

  window.addEventListener("load", applyRoute, { once: true });

  if (window.navigation && typeof window.navigation.addEventListener === "function") {
    try {
      window.navigation.addEventListener("currententrychange", applyRoute);
    } catch (_error) {
      // Fall back to the lightweight URL poll below.
    }
  }

  // Safety net for SPA route changes and router re-renders.
  setInterval(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    applyRoute();
  }, ROUTE_POLL_MS);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") applyRoute();
  });

  // React to storage changes made in other tabs / extension pages.
  api.onStorageChanged((changes) => {
    if (changes.sidebarConfig) {
      const next = normalizeSidebarConfig(changes.sidebarConfig.newValue);
      sidebarConfig.order = next.order;
      sidebarConfig.hidden = next.hidden;
      sidebarConfigLoaded = true;
      applySidebarConfig();
    }
    if (changes.apiBase) {
      globalThis.RollertoolsCatalog?.refresh?.({ force: true }).catch?.(() => {});
    }
  });
})();
