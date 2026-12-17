/*
 * Rollertools background worker (MV3 service worker on Chrome, event page on
 * Firefox). Classic script, no build step.
 *
 * Responsibilities:
 *  - proxy requests to our own API (base URL from storage) so content scripts
 *    are not limited by the RollerCoin page's CORS rules;
 *  - store the extension link token (never logged, never sent anywhere except
 *    our API as a Bearer token);
 *  - send the periodic heartbeat with chrome.alarms / browser.alarms.
 */
if (typeof RoliToolsCore === "undefined" && typeof importScripts === "function") {
  importScripts("lib/core.js");
}

(function () {
  "use strict";

  const core = globalThis.RoliToolsCore;
  const isBrowserApi = typeof globalThis.browser !== "undefined" && globalThis.browser && globalThis.browser.runtime;
  const ext = isBrowserApi ? globalThis.browser : globalThis.chrome;
  const ALARM_NAME = "rt-heartbeat";
  const ALLOWED_PATH = /^\/(?:api\/|health(?:\?|$))/;
  let heartbeatInFlight = null;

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

  function alarmGet(name) {
    if (!ext.alarms) return Promise.resolve(null);
    if (isBrowserApi) return ext.alarms.get(name);
    return new Promise((resolve) => {
      try {
        ext.alarms.get(name, (alarm) => resolve(alarm || null));
      } catch (_error) {
        resolve(null);
      }
    });
  }

  function alarmCreate(name, info) {
    if (!ext.alarms) return Promise.resolve();
    try {
      const result = ext.alarms.create(name, info);
      if (result && typeof result.then === "function") return result.catch(() => {});
    } catch (_error) {
      /* ignore */
    }
    return Promise.resolve();
  }

  function alarmClear(name) {
    if (!ext.alarms) return Promise.resolve();
    if (isBrowserApi) return ext.alarms.clear(name).catch(() => {});
    return new Promise((resolve) => {
      try {
        ext.alarms.clear(name, () => resolve());
      } catch (_error) {
        resolve();
      }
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

  /* ------------------------------ Heartbeat ----------------------------- */

  async function getLinkToken() {
    try {
      const stored = await storageGet("linkToken");
      return typeof stored.linkToken === "string" && stored.linkToken ? stored.linkToken : "";
    } catch (_error) {
      return "";
    }
  }

  async function ensureHeartbeatAlarm() {
    const token = await getLinkToken();
    if (!token) {
      await alarmClear(ALARM_NAME);
      return;
    }
    const existing = await alarmGet(ALARM_NAME);
    if (!existing) {
      await alarmCreate(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 1 });
    }
  }

  function performHeartbeat(reason) {
    if (heartbeatInFlight) return heartbeatInFlight;
    heartbeatInFlight = (async () => {
      let stored = {};
      try {
        stored = await storageGet(["apiBase", "linkToken"]);
      } catch (_error) {
        stored = {};
      }
      const base = core.normalizeApiBase(stored.apiBase);
      const token = typeof stored.linkToken === "string" ? stored.linkToken : "";
      const sentAt = Date.now();
      if (!token) {
        await storageSet({
          heartbeat: { lastSentAt: sentAt, lastAttemptAt: sentAt, ok: false, skipped: true, error: "Not linked", reason: reason || "alarm" },
        }).catch(() => {});
        return { ok: false, skipped: true, error: "Not linked" };
      }
      let status = 0;
      let ok = false;
      let error = null;
      let data = null;
      let version = "";
      try {
        version = ext.runtime.getManifest().version || "";
      } catch (_error) {
        version = "";
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await fetch(`${base}/api/extension/heartbeat`, {
          method: "POST",
          credentials: "omit",
          cache: "no-store",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ client: "rolitools-extension", version, at: new Date(sentAt).toISOString() }),
          signal: controller.signal,
        });
        status = res.status;
        try {
          const text = await res.text();
          data = text ? JSON.parse(text) : null;
        } catch (_error) {
          data = null;
        }
        ok = res.ok && (!data || data.ok !== false);
        if (!ok) {
          const reasonText = data && (typeof data.error === "string" ? data.error : data.error && data.error.message);
          error = reasonText || `HTTP ${res.status}`;
        }
      } catch (fetchError) {
        error =
          fetchError && fetchError.name === "AbortError"
            ? "Heartbeat timed out"
            : `Heartbeat failed: ${String((fetchError && fetchError.message) || fetchError)}`;
      } finally {
        clearTimeout(timer);
      }
      const record = {
        lastSentAt: sentAt,
        lastAttemptAt: sentAt,
        ok,
        status,
        error,
        reason: reason || "alarm",
      };
      await storageSet({ heartbeat: record }).catch(() => {});
      return { ok, status, error, data };
    })();
    heartbeatInFlight.finally(() => {
      heartbeatInFlight = null;
    });
    return heartbeatInFlight;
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
      case "RT_HEARTBEAT_NOW":
        work = performHeartbeat("manual");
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

  if (ext.storage && ext.storage.onChanged) {
    ext.storage.onChanged.addListener((changes, areaName) => {
      if (areaName && areaName !== "local") return;
      const changed = changes || {};
      if (changed.apiBase) {
        ensureHeartbeatAlarm().catch(() => {});
      }
      if (changed.linkToken) {
        const token = changed.linkToken.newValue;
        ensureHeartbeatAlarm()
          .then(() => {
            if (typeof token === "string" && token) return performHeartbeat("linked");
            return null;
          })
          .catch(() => {});
      }
    });
  }

  if (ext.alarms && ext.alarms.onAlarm) {
    ext.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === ALARM_NAME) performHeartbeat("alarm").catch(() => {});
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
      await ensureHeartbeatAlarm().catch(() => {});
    })();
  });

  ext.runtime.onStartup.addListener(() => {
    ensureHeartbeatAlarm()
      .then(() => getLinkToken())
      .then((token) => {
        if (token) return performHeartbeat("startup");
        return null;
      })
      .catch(() => {});
  });

  // The service worker may be woken by an alarm without onStartup firing;
  // make sure defaults/alarm state exist whenever this script evaluates.
  (async () => {
    try {
      const stored = await storageGet("apiBase");
      if (!stored.apiBase) await storageSet({ apiBase: core.DEFAULT_API_BASE });
    } catch (_error) {
      /* ignore */
    }
    await ensureHeartbeatAlarm().catch(() => {});
  })();
})();
