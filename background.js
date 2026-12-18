/*
 * Rollertools background worker (MV3 service worker on Chrome, event page on
 * Firefox). Classic script, no build step.
 *
 * Responsibilities:
 *  - proxy requests to our own API (base URL from storage) so content scripts
 *    are not limited by the RollerCoin page's CORS rules;
 *  - store the extension link token (never logged, never sent anywhere except
 *    our API as a Bearer token);
 *  - seed the default API base on install/startup.
 */
if (typeof RollertoolsCore === "undefined" && typeof importScripts === "function") {
  importScripts("lib/core.js");
}

(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  const isBrowserApi = typeof globalThis.browser !== "undefined" && globalThis.browser && globalThis.browser.runtime;
  const ext = isBrowserApi ? globalThis.browser : globalThis.chrome;
  const ALLOWED_PATH = /^\/(?:api\/|health(?:\?|$))/;
  const ACTION_URL = "https://rollercoin.com/game#rollertools";
  const ACTION_TAB_PATTERNS = ["https://rollercoin.com/*", "https://www.rollercoin.com/*"];

  /* ------------------------- Cross-browser wrappers --------------------- */

  function storageGet(keys) {
    if (isBrowserApi) return ext.storage.local.get(keys);
    return new Promise((resolve, reject) => {
      ext.storage.local.get(keys, (value) => {
        const err = ext.runtime.lastError;
        if (err) reject(new Error(err.message || String(err)));
        else resolve(value || {});
      });
    });
  }

  function storageSet(values) {
    if (isBrowserApi) return ext.storage.local.set(values);
    return new Promise((resolve, reject) => {
      ext.storage.local.set(values, () => {
        const err = ext.runtime.lastError;
        if (err) reject(new Error(err.message || String(err)));
        else resolve();
      });
    });
  }

  function createTab(url) {
    if (isBrowserApi) return ext.tabs.create({ url, active: true });
    return new Promise((resolve, reject) => {
      ext.tabs.create({ url, active: true }, (tab) => {
        const err = ext.runtime.lastError;
        if (err) reject(new Error(err.message || String(err)));
        else resolve(tab);
      });
    });
  }

  function queryTabs(query) {
    if (!ext.tabs || typeof ext.tabs.query !== "function") return Promise.resolve([]);
    if (isBrowserApi) return ext.tabs.query(query).catch(() => []);
    return new Promise((resolve) => {
      try {
        ext.tabs.query(query, (tabs) => {
          void ext.runtime.lastError;
          resolve(Array.isArray(tabs) ? tabs : []);
        });
      } catch (_error) {
        resolve([]);
      }
    });
  }

  function updateTab(tabId, props) {
    if (isBrowserApi) return ext.tabs.update(tabId, props).catch(() => null);
    return new Promise((resolve) => {
      try {
        ext.tabs.update(tabId, props, (tab) => {
          void ext.runtime.lastError;
          resolve(tab || null);
        });
      } catch (_error) {
        resolve(null);
      }
    });
  }

  function focusWindow(windowId) {
    if (windowId === undefined || !ext.windows || typeof ext.windows.update !== "function") return Promise.resolve();
    if (isBrowserApi) return ext.windows.update(windowId, { focused: true }).catch(() => {});
    return new Promise((resolve) => {
      try {
        ext.windows.update(windowId, { focused: true }, () => {
          void ext.runtime.lastError;
          resolve();
        });
      } catch (_error) {
        resolve();
      }
    });
  }

  function isRollertoolsTabUrl(url) {
    if (typeof url !== "string") return false;
    try {
      const parsed = new URL(url);
      return (
        (parsed.hostname === "rollercoin.com" || parsed.hostname === "www.rollercoin.com") &&
        /^\/game\/?$/.test(parsed.pathname) &&
        parsed.hash.toLowerCase() === "#rollertools"
      );
    } catch (_error) {
      return false;
    }
  }

  async function openRollertoolsPage() {
    const tabs = await queryTabs({ url: ACTION_TAB_PATTERNS });
    const tab = tabs.find((candidate) => candidate && candidate.active) || tabs[0];
    if (tab && tab.id !== undefined) {
      const props = { active: true };
      if (!isRollertoolsTabUrl(tab.url)) props.url = ACTION_URL;
      const updated = await updateTab(tab.id, props);
      if (tab.windowId !== undefined) await focusWindow(tab.windowId);
      if (updated || props.url === undefined) return;
    }
    await createTab(ACTION_URL).catch(() => {});
  }

  function permissionContains(origins) {
    if (!ext.permissions || typeof ext.permissions.contains !== "function") return Promise.resolve(false);
    if (isBrowserApi) return ext.permissions.contains({ origins }).catch(() => false);
    return new Promise((resolve) => {
      try {
        ext.permissions.contains({ origins }, (result) => {
          void ext.runtime.lastError;
          resolve(Boolean(result));
        });
      } catch (_error) {
        resolve(false);
      }
    });
  }

  /* ------------------------------ API proxy ----------------------------- */

  async function handleApi(message) {
    const path = typeof message.path === "string" ? message.path : "";
    if (!path.startsWith("/") || path.startsWith("//") || !ALLOWED_PATH.test(path)) {
      return { ok: false, status: 0, data: null, error: "Unsupported API path" };
    }
    let stored = {};
    try {
      stored = await storageGet(["apiBase", "linkToken"]);
    } catch (_error) {
      stored = {};
    }
    const base = core.normalizeApiBase(stored.apiBase);
    const method = String(message.method || "GET").toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      return { ok: false, status: 0, data: null, error: "Unsupported method" };
    }
    const headers = { Accept: "application/json" };
    let body;
    if (message.body !== undefined && method !== "GET" && method !== "HEAD") {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(message.body);
    }
    const linkToken = typeof stored.linkToken === "string" ? stored.linkToken : "";
    if (message.auth) {
      if (!linkToken) return { ok: false, status: 401, data: null, error: "Not linked yet" };
      headers.Authorization = `Bearer ${linkToken}`;
    } else if (linkToken) {
      // Attach the extension link token on public API calls too when linked,
      // so the server can apply per-account rate limits (never a RollerCoin token).
      headers.Authorization = `Bearer ${linkToken}`;
    }
    const timeoutMs = Math.min(Math.max(Number(message.timeoutMs) || 15000, 1000), 90000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body,
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      let data = null;
      try {
        const text = await res.text();
        data = text ? JSON.parse(text) : null;
      } catch (_error) {
        data = null;
      }
      const ok = res.ok && (!data || data.ok !== false);
      let error = null;
      if (!ok) {
        const serverError = data && (typeof data.error === "string" ? data.error : data.error && data.error.message);
        error = serverError || `Request failed (HTTP ${res.status})`;
      }
      return { ok, status: res.status, data, error };
    } catch (fetchError) {
      const aborted = fetchError && fetchError.name === "AbortError";
      return {
        ok: false,
        status: 0,
        data: null,
        error: aborted
          ? "Request timed out"
          : `Could not reach API at ${base} (${String((fetchError && fetchError.message) || fetchError)})`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function handleOpenTab(message) {
    const url = typeof message.url === "string" ? message.url : "";
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: "Only http(s) URLs can be opened" };
    try {
      await createTab(url);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  async function handleCheckPermission(message) {
    const origin = typeof message.origin === "string" ? message.origin : "";
    if (!/^https?:\/\/[^/]+\/\*$/.test(origin)) return { ok: true, granted: false };
    const granted = await permissionContains([origin]);
    return { ok: true, granted: Boolean(granted) };
  }

  /* ------------------------------- Wiring ------------------------------- */

  ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object" || typeof message.type !== "string" || !message.type.startsWith("RT_")) {
      return false;
    }
    let work;
    switch (message.type) {
      case "RT_API":
        work = handleApi(message);
        break;
      case "RT_OPEN_TAB":
        work = handleOpenTab(message);
        break;
      case "RT_CHECK_PERMISSION":
        work = handleCheckPermission(message);
        break;
      default:
        return false;
    }
    Promise.resolve(work)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  });

  if (ext.action && ext.action.onClicked) {
    ext.action.onClicked.addListener(() => {
      openRollertoolsPage().catch(() => {});
    });
  }

  ext.runtime.onInstalled.addListener(() => {
    (async () => {
      try {
        const stored = await storageGet("apiBase");
        if (!stored.apiBase) await storageSet({ apiBase: core.DEFAULT_API_BASE });
      } catch (_error) {
        /* ignore */
      }
    })();
  });

  // The service worker may be woken without onInstalled firing;
  // make sure the default API base exists whenever this script evaluates.
  (async () => {
    try {
      const stored = await storageGet("apiBase");
      if (!stored.apiBase) await storageSet({ apiBase: core.DEFAULT_API_BASE });
    } catch (_error) {
      /* ignore */
    }
  })();
})();
