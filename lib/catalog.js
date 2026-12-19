/*
 * Rollertools cached item catalog (IndexedDB, served by our own API).
 *
 * The catalog is fetched from `${API_BASE}/api/v1/catalog` through the
 * background worker, cached in IndexedDB under the RollerCoin origin, and
 * indexed by `itemType:itemId`, item id and image filename. When offline the
 * cached copy is used.
 */
(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  const DB_NAME = "rollertools";
  const DB_VERSION = 1;
  const STORE = "catalog";
  const KEY = "current";
  const META_STORAGE_KEY = "catalogMeta";
  const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const ERROR_BACKOFF_MS = 2 * 60 * 1000;

  const state = {
    attempted: false,
    loaded: false,
    version: null,
    updatedAt: null,
    count: 0,
    fetchedAt: 0,
    source: "none",
    error: null,
    refreshing: false,
    index: core.buildCatalogIndex([]),
  };

  const listeners = new Set();
  let loadPromise = null;
  let refreshPromise = null;

  function getPublicState() {
    return {
      attempted: state.attempted,
      loaded: state.loaded,
      version: state.version,
      updatedAt: state.updatedAt,
      count: state.count,
      size: state.index.size,
      fetchedAt: state.fetchedAt,
      source: state.source,
      error: state.error,
      refreshing: state.refreshing,
    };
  }

  function notify() {
    const snapshot = getPublicState();
    for (const fn of listeners) {
      try {
        fn(snapshot);
      } catch (_error) {
        /* listener errors must not break the catalog */
      }
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function parseCatalogPayload(data) {
    if (!data || typeof data !== "object") return null;
    const root = data.catalog && typeof data.catalog === "object" && !Array.isArray(data.catalog) ? data.catalog : data;
    const items = Array.isArray(root.items) ? root.items : Array.isArray(data.items) ? data.items : null;
    if (!items) return null;
    return {
      version: root.version !== undefined ? root.version : data.version !== undefined ? data.version : null,
      updatedAt: root.updatedAt !== undefined ? root.updatedAt : data.updatedAt !== undefined ? data.updatedAt : null,
      count: items.length,
      items,
    };
  }

  function applyCatalog(payload, source) {
    const index = core.buildCatalogIndex(payload.items);
    state.index = index;
    state.version = payload.version === undefined ? null : payload.version;
    state.updatedAt = payload.updatedAt === undefined ? null : payload.updatedAt;
    state.count = Array.isArray(payload.items) ? payload.items.length : 0;
    state.fetchedAt = Number(payload.fetchedAt) || Date.now();
    state.source = source;
    state.loaded = true;
    state.error = null;
    notify();
  }

  /* ------------------------------ IndexedDB ----------------------------- */

  function openDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
      request.onblocked = () => reject(new Error("IndexedDB blocked"));
    });
  }

  async function idbGet(key) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readonly");
        const req = tx.objectStore(STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error("IndexedDB read failed"));
      });
    } finally {
      try {
        db.close();
      } catch (_error) {
        /* ignore */
      }
    }
  }

  async function idbSet(key, value) {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("IndexedDB write failed"));
        tx.onabort = () => reject(tx.error || new Error("IndexedDB write aborted"));
      });
    } finally {
      try {
        db.close();
      } catch (_error) {
        /* ignore */
      }
    }
  }

  async function readMeta() {
    try {
      const stored = await RollertoolsApi.storageGet(META_STORAGE_KEY);
      const meta = stored && stored[META_STORAGE_KEY];
      return meta && typeof meta === "object" ? meta : null;
    } catch (_error) {
      return null;
    }
  }

  async function writeMeta(patch) {
    try {
      await RollertoolsApi.storageSet({ [META_STORAGE_KEY]: patch });
    } catch (_error) {
      /* metadata is only an optimization */
    }
  }

  /* ------------------------------- Loading ------------------------------ */

  async function loadCache() {
    try {
      const cached = await idbGet(KEY);
      if (cached && Array.isArray(cached.items) && cached.items.length > 0) {
        applyCatalog(
          {
            version: cached.version,
            updatedAt: cached.updatedAt,
            items: cached.items,
            fetchedAt: cached.fetchedAt,
          },
          "cache"
        );
        return true;
      }
    } catch (_error) {
      /* IndexedDB may be unavailable (private mode, etc.) */
    }
    return false;
  }

  /** Load the cached catalog once and refresh it in the background if stale. */
  function load() {
    if (state.attempted) return loadPromise || Promise.resolve(getPublicState());
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      await loadCache();
      state.attempted = true;
      if (!state.loaded) state.loaded = false;
      notify();
      maybeRefresh(false).catch(() => {});
      return getPublicState();
    })();
    return loadPromise;
  }

  async function refreshCatalog({ force = true } = {}) {
    if (refreshPromise) return refreshPromise;
    state.refreshing = true;
    notify();
    refreshPromise = (async () => {
      let apiBase = "";
      try {
        apiBase = await RollertoolsApi.getApiBase();
      } catch (_error) {
        apiBase = "";
      }
      try {
        const res = await RollertoolsApi.api("/api/v1/catalog", { timeoutMs: 60000 });
        if (!res.ok || !res.data) {
          throw new Error(res.error || `Catalog request failed (HTTP ${res.status || "?"})`);
        }
        const payload = parseCatalogPayload(res.data);
        if (!payload) throw new Error("Catalog response did not contain an items list");
        const now = Date.now();
        const unchanged =
          state.loaded &&
          payload.version !== null &&
          state.version !== null &&
          String(payload.version) === String(state.version) &&
          payload.items.length === state.count;
        if (unchanged) {
          state.source = state.source === "cache" ? "cache" : "server";
          state.error = null;
          notify();
        } else {
          applyCatalog({ ...payload, fetchedAt: now }, "server");
          try {
            await idbSet(KEY, {
              version: payload.version,
              updatedAt: payload.updatedAt,
              count: payload.count,
              fetchedAt: now,
              items: payload.items,
            });
          } catch (_error) {
            /* keep the in-memory copy even if IndexedDB is unavailable */
          }
        }
        await writeMeta({
          apiBase,
          lastCheckedAt: now,
          lastAttemptAt: now,
          lastError: null,
          version: payload.version,
          count: payload.count,
        });
        return { ok: true, ...getPublicState() };
      } catch (error) {
        const message = String((error && error.message) || error || "Catalog fetch failed");
        state.error = message;
        const meta = (await readMeta()) || {};
        await writeMeta({
          ...meta,
          apiBase,
          lastAttemptAt: Date.now(),
          lastError: message,
          lastCheckedAt: meta.apiBase === apiBase ? meta.lastCheckedAt || 0 : 0,
        });
        return { ok: false, error: message, ...getPublicState() };
      } finally {
        state.refreshing = false;
        refreshPromise = null;
        notify();
      }
    })();
    return refreshPromise;
  }

  async function maybeRefresh(force) {
    if (refreshPromise) return refreshPromise;
    const meta = await readMeta();
    let apiBase = "";
    try {
      apiBase = await RollertoolsApi.getApiBase();
    } catch (_error) {
      apiBase = "";
    }
    const now = Date.now();
    if (!force && state.loaded && meta) {
      const sameBase = meta.apiBase === apiBase;
      const lastOk = Number(meta.lastCheckedAt) || 0;
      const lastAttempt = Number(meta.lastAttemptAt) || 0;
      if (sameBase && lastOk && now - lastOk < REFRESH_INTERVAL_MS) return { ok: true, skipped: true };
      if (sameBase && !lastOk && lastAttempt && now - lastAttempt < ERROR_BACKOFF_MS) {
        return { ok: false, skipped: true, error: meta.lastError || null };
      }
    }
    return refreshCatalog({ force: true });
  }

  function refresh(options) {
    return refreshCatalog(options);
  }

  /* ------------------------------- Lookups ------------------------------ */

  function getItem(itemType, itemId) {
    if (!itemType || !itemId) return null;
    return state.index.byKey.get(core.itemKey(itemType, itemId)) || null;
  }

  function getById(itemId, itemType) {
    if (!itemId) return null;
    if (itemType) {
      const found = state.index.byKey.get(core.itemKey(itemType, itemId));
      if (found) return found;
    }
    return state.index.byId.get(itemId) || null;
  }

  function getByImageName(name) {
    if (!name) return null;
    const key = String(name).toLowerCase().replace(/\.[a-z0-9]+$/i, "");
    return state.index.byImage.get(key) || null;
  }

  /** Return all cached catalog items, optionally filtered by itemType. */
  function listItems(itemType) {
    const all = Array.from(state.index.byKey.values());
    if (!itemType) return all;
    const wanted = String(itemType).toLowerCase();
    return all.filter((item) => String(item.itemType || "").toLowerCase() === wanted);
  }

  /** Resolve identity from ids or an image filename/URL. */
  function resolveIdentity({ itemType, itemId, imageUrl } = {}) {
    if (itemType && itemId) {
      const direct = getItem(itemType, itemId);
      return { itemType, itemId, item: direct };
    }
    if (itemId) {
      const item = getById(itemId, itemType);
      if (item) return { itemType: item.itemType, itemId: item.itemId, item };
    }
    if (imageUrl) {
      const item = getByImageName(core.imageBasename(imageUrl));
      if (item) return { itemType: item.itemType, itemId: item.itemId, item };
    }
    return null;
  }

  globalThis.RollertoolsCatalog = {
    load,
    refresh,
    maybeRefresh,
    subscribe,
    getState: getPublicState,
    getItem,
    getById,
    getByImageName,
    listItems,
    resolveIdentity,
    parseCatalogPayload,
  };
})();
