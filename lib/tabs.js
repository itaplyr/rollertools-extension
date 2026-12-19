/*
 * Rollertools hub tab registry.
 *
 * Feature modules register a tab definition:
 *   globalThis.RollertoolsTabs.registerTab({
 *     id: "merge",                 // unique id, also used as data-rt-tab
 *     label: "Merge",              // tab button label
 *     order: 20,                   // sort order after built-in tabs
 *     create(panelEl, ctx) { ... } // builds UI on first activation; returns
 *                                  // optional { onActivate, onDeactivate,
 *                                  //   onStorageChange(changes), unmount() }
 *   });
 *
 * `panelEl` is the <section class="rt-tab-panel" data-rt-panel="<id>">.
 * The hub app appends the tab button + panel dynamically, so feature modules
 * never need to edit page/rollertools.html.
 */
(function () {
  "use strict";

  const tabs = new Map();
  const order = [];

  function registerTab(definition) {
    if (!definition || typeof definition !== "object" || !definition.id) {
      throw new Error("RollertoolsTabs.registerTab requires an id");
    }
    const id = String(definition.id);
    if (tabs.has(id)) {
      console.warn(`[Rollertools] tab "${id}" already registered; replacing`);
    } else {
      order.push(id);
    }
    const tab = {
      id,
      label: String(definition.label || id),
      order: Number.isFinite(Number(definition.order)) ? Number(definition.order) : 100,
      create: typeof definition.create === "function" ? definition.create : () => ({}),
    };
    tabs.set(id, tab);
    return tab;
  }

  function listTabs() {
    return order
      .map((id) => tabs.get(id))
      .filter(Boolean)
      .slice()
      .sort((a, b) => a.order - b.order);
  }

  function getTab(id) {
    return tabs.get(String(id)) || null;
  }

  globalThis.RollertoolsTabs = { registerTab, listTabs, getTab };
})();
