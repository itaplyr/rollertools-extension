# Rollertools feature module contract

Extension modules are classic scripts (no build step, no external libs) loaded
in manifest order. Shared low-level modules live in `lib/`; built-in hub tabs
live in `page/tabs/`; optional feature modules live in `features/<id>/`.

## Hub tab API

`lib/tabs.js` exposes `globalThis.RollertoolsTabs`:

```js
RollertoolsTabs.registerTab({
  id: "merge",          // unique, also used as data-rt-tab / panel id
  label: "Merge",       // text of the tab button
  order: 20,            // sort order after the built-in tabs
  create(panelEl, ctx) {
    // Build UI inside panelEl (a <div class="rt-panel"> inside the tab section).
    // Called once, lazily, on first activation.
    return {
      onActivate() {},
      onDeactivate() {},
      onStorageChange(changes) {},
      onCatalogChange() {},
      onMarketChange(event) {},
      unmount() {},
    };
  },
});
```

`page/app.js` appends the tab button and `<section class="rt-tab-panel">`
dynamically, so feature modules never edit `page/rollertools.html`.

## `ctx` (hub context passed to `create`)

- `root` — `#rollertools-page` element
- `state` — shared hub state (`apiBase`, `linkToken`, `marketSettings`, etc.)
- `api` — `RollertoolsApi` (`api(path, {method, body, auth})`, storage helpers, `openTab`)
- `core` — `RollertoolsCore` pure helpers (`computeRatios`, `formatRatio`, `formatRlt`,
  `formatPowerPh`, `formatPowerText`, `parsePriceText`, `normalizeMinerRow`, ...)
- `catalog` — `RollertoolsCatalog` (`loaded` state, `getItem(itemType,itemId)`,
  `getById`, `getByImageName`, `listItems(itemType?)`, `resolveIdentity({itemType,itemId,imageUrl})`, `subscribe`)
- `market` — `RollertoolsMarket` (`getBestAsk(itemType,itemId)` → `{priceRlt, priceMicro,...}`,
  `subscribe`, `bookCount`, `getBook`)
- `session` — `RollertoolsSession` (`fetchPublicProfile(code)`, `fetchMyProfile()`)
- `contentApi` — `RollertoolsContent` sidebar/page bridge
- `ui` — `RollertoolsUI` (`h`, `$`, `setText`, `setStatus`, `safeHttpUrl`, `timeAgo`, `cooldownSeconds`)
- `h`, `$`, `setText`, `setStatus` — convenience shortcuts bound to the hub root
- `openTab(url)`, `refreshAccount()`, `isUnmounted()`
- `onStorageChange(fn)`, `onCatalogChange(fn)`, `onMarketChange(fn)`, `onUnmount(fn)` — register listeners; return unsubscribe
- `refreshCatalogStatus()`, `refreshMarketStatus()`

## Catalog item shape (from `/api/v1/catalog`)

```json
{
  "itemType": "miner",
  "itemId": "5e2ee460041b386e78b97c28",
  "name": "Scarabey",
  "power": 8000,
  "powerPh": 0.008,
  "bonusPercent": 1,
  "width": 1,
  "level": 0,
  "rarity": "Common",
  "rarityColor": "#ffffff",
  "imageUrl": "https://static.rollercoin.com/...",
  "marketplaceUrl": "https://rollercoin.com/marketplace/buy/miner/<id>",
  "kind": "basic",
  "isCanBeSoldOnMp": true,
  "isInSet": false,
  "setTitle": { "en": "" }
}
```

Catalog includes miner level variants (level 0..5) with the same name; item types
include `miner`, `mutation_component`, `rack`, `utility`, `battery`, etc.
Live best asks come from the local RollerCoin WebSocket feed and stay in memory.

## UI conventions

Use existing hub classes so new tabs match RollerCoin/Rollertools styling:
`rt-panel`, `rt-panel__head`, `rt-panel__sub`, `rt-field`, `rt-form__actions`,
`rt-btn`, `rt-btn--cyan`, `rt-btn--ghost`, `rt-notice`, `rt-inline-status`,
`rt-status-grid`, `rt-status-card`, `rt-note`, `rt-pill`, `rt-badge`.
Feature CSS files are injected via manifest; scope selectors under
`#rollertools-page` (or a feature-specific root class inside it).

## File ownership rules for parallel feature work

Each feature subagent edits only its own `features/<id>/` folder and its own
`extension/tests/<id>.test.mjs`. Do **not** edit `manifest.json`,
`page/rollertools.html`, `page/app.js`, `page/tabs/*`, `lib/*`, `content.js`,
`content.css`, `page/rollertools.css`, other features, or docs during feature
implementation. Put pure/testable logic in `logic.js` (CommonJS-compatible export
when `module.exports` exists) and DOM/UI wiring in `index.js`.

Data/API caveat: the extension only has the cached catalog (base stats + level
variants), local live order books, public profile fetch, and our API. Features
that need game data not available offline (merge recipes/fees, league emission
tables, event tiers, room limits) should provide editable inputs/persisted
defaults and clearly label them as estimates; never fake live data.


## Inline page integrations (0.9.0)

`features/page-buttons/` (logic + index + style) mounts page features directly
(no buttons or popups), controlled by `interfaceSettings`:
- game/home page: hides RollerCoin's FREE RLT sprite/taskwall elements and mounts
  the interactive room planner (`features/room/`) inline under the game room;
- `/game/league`: mounts the league rewards/promotion panel as a right-side rail;
- `/storage*`: scans visible inventory cards (`features/inventory/scan.js`) and
  renders the inventory summary stats strip at the top of the inventory panel
  (above the tabs).

Mounted features reuse registered tabs through
`RollertoolsTabs.getTab(featureId).create(panel, ctx)` inside a container with
id `rollertools-page` so hub/feature CSS applies.
`features/merge/tooltip.js` handles the 1-second hover merge tooltip using
cheapest-N live part listings via `market.getBook(...).levels` and
`logic.cheapestPartsCost(levels, quantity)`.
