import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../lib/catalog.js", import.meta.url), "utf8");

function makeIndexedDB(cacheStore) {
  return {
    open() {
      const request = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore() {},
          close() {},
          transaction() {
            const tx = {};
            tx.objectStore = () => ({
              get(key) {
                const req = {};
                queueMicrotask(() => {
                  req.result = cacheStore.get(key);
                  req.onsuccess?.();
                });
                return req;
              },
              put(value, key) {
                cacheStore.set(key, value);
                queueMicrotask(() => tx.oncomplete?.());
                return {};
              },
            });
            return tx;
          },
        };
        request.result = db;
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
}

function runCatalogPage({ cacheStore, stored, apiCalls, apiBase = "https://api.example.test" }) {
  const context = {
    console,
    Date,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Promise,
    JSON,
    Error,
    Math,
    indexedDB: makeIndexedDB(cacheStore),
    RollertoolsCore: {
      buildCatalogIndex(items) {
        return { size: items.length, byKey: new Map(), byId: new Map(), byImage: new Map() };
      },
    },
    RollertoolsApi: {
      storageGet(key) {
        return Promise.resolve({ [key]: stored[key] });
      },
      storageSet(values) {
        Object.assign(stored, values);
        return Promise.resolve();
      },
      getApiBase() {
        return Promise.resolve(apiBase);
      },
      api(path) {
        apiCalls.push({ path, apiBase });
        return Promise.resolve({
          ok: true,
          status: 200,
          data: {
            version: "v1",
            updatedAt: "2026-12-18T00:00:00.000Z",
            items: [{ itemType: "miner", itemId: "m1", name: "Miner" }],
          },
        });
      },
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return context.RollertoolsCatalog;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("catalog cache skips fresh API fetches across page loads and refreshes when stale or base changes", async () => {
  const cacheStore = new Map();
  const stored = {};
  const apiCalls = [];

  // First page load: no cache and no metadata, so one fetch populates both.
  const first = runCatalogPage({ cacheStore, stored, apiCalls });
  await first.load();
  await tick();
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].path, "/api/v1/catalog");
  assert.equal(cacheStore.get("current").items.length, 1);
  assert.equal(stored.catalogMeta.apiBase, "https://api.example.test");
  assert.ok(stored.catalogMeta.lastCheckedAt > 0);

  // Reload within six hours: cache is loaded, metadata is read from the
  // storage wrapper correctly, and no catalog request is made.
  const second = runCatalogPage({ cacheStore, stored, apiCalls });
  await second.load();
  await tick();
  assert.equal(apiCalls.length, 1);
  assert.equal(second.getState().loaded, true);
  assert.equal(second.getState().source, "cache");

  // Stale cache (> 6 hours): refresh once.
  stored.catalogMeta = { ...stored.catalogMeta, lastCheckedAt: Date.now() - 7 * 60 * 60 * 1000 };
  const third = runCatalogPage({ cacheStore, stored, apiCalls });
  await third.load();
  await tick();
  assert.equal(apiCalls.length, 2);

  // Same cache/meta but different API base: refresh against the new base.
  const fourth = runCatalogPage({
    cacheStore,
    stored,
    apiCalls,
    apiBase: "https://other.example.test",
  });
  await fourth.load();
  await tick();
  assert.equal(apiCalls.length, 3);
  assert.equal(apiCalls[2].apiBase, "https://other.example.test");
  assert.equal(stored.catalogMeta.apiBase, "https://other.example.test");
});
