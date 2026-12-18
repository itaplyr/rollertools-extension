# Rollertools by Rollergods

A Chrome + Firefox (Manifest V3) browser extension for RollerCoin, built with plain JavaScript/HTML/CSS and **no build step, no external libraries and no analytics**.

Version 0.6.1 fixes the Discord connect popup scrolling/shifting when the mouse wheel is used over it.\n\nVersion 0.6.0 adds a RollerCoin-styled Discord connect popup for unlinked users and makes RollerCoin account verification run automatically after Discord linking.

Version 0.5.1 adds a toolbar shortcut to open `/game#rollertools`, Discord avatar display in Account, removes the old heartbeat/alarms system, and fixes the item-catalog cache so it no longer refetches on every page load.

It adds a **Rollertools** entry to RollerCoin's sidebar and embeds a Rollertools hub at `https://rollercoin.com/game#rollertools`, plus live RLT/PH & RLT/% ratio badges and server-driven "Best RLT/PH" / "Best RLT/%" sorting directly on RollerCoin's marketplace pages.

## Features

- **Rollertools hub** (`rollercoin.com/game#rollertools`) with four tabs:
  - **Account** — Discord OAuth linking (Discord avatar/username), automatic RollerCoin profile detection + username-change verification (runs automatically right after Discord linking, no extra button press), linked profile (avatar, name, league) and Disconnect.
- **Discord connect popup** — on RollerCoin pages, if no Discord account is linked yet, a RollerCoin-styled popup offers a single **Connect Discord** button; closing it hides it for that tab session. Linking Discord automatically verifies/links the logged-in RollerCoin profile.
  - **Sidebar** — list RollerCoin's own left-menu items, reorder by drag-and-drop (or ↑/↓ buttons), hide/show toggles, applies live and survives React re-renders / SPA navigation, persisted in `storage.local`, **Reset to defaults**. Defaults keep Rollertools at the top before Home and hide Taskwall, Fortune, Leaderboard and Blog.
  - **Market** — feature toggles for live price updates, RLT/PH & RLT/% ratio badges, marketplace server sorting and live new-item updates.
  - **Settings & data** — API base URL, connection test, catalog cache status/refresh, live market feed status/reconnect, privacy notes. The Best RLT/PH ranking tab has been removed; use the marketplace's native sort dropdown instead.
- **Cached item catalog** — `GET /api/v1/catalog` is fetched once through the background worker, cached in IndexedDB under the RollerCoin origin and indexed by `itemType:itemId`, item id and image filename. It is refreshed when the API base changes or after 6 hours; when offline the cached copy is used.
- **Local live market feed** — the content script reads `localStorage.token` / `localStorage.refreshToken` on rollercoin.com, refreshes the access token locally via `POST https://rollercoin.com/api/auth/refresh` when it is near expiry, and opens `wss://nws.rollercoin.com/?token=<accessToken>` with the browser's WebSocket. `marketplace_orders_update` frames are decoded locally (base64 → zlib via `DecompressionStream('deflate')`, with a pure-JS inflater fallback → uint16 count, uint64 base, delta levels, micro-RLT prices). The latest best ask per `(itemType, itemId, currency)` is kept in memory for the tab.
- **Marketplace live cards + ratio badges** — on RollerCoin marketplace cards (`a.marketplace-buy-item-card`, links `/marketplace/buy/<type>/<id>`, or `data-item-id`/`data-item-type`), Rollertools:
  - shows a live indicator / live best-ask line from the local WS feed and updates it as frames arrive;
  - reads power/bonus/level/rarity from the cached catalog (never from page text);
  - injects `RLT/PH` and `RLT/%` badges next to the price using the live best ask when available, otherwise the card's displayed price;
  - handles dynamically added cards with a `MutationObserver`.
- **Inventory / owned miner badges** — cards on inventory pages that expose `data-item-id`/`data-item-type`, a marketplace link, or a miner image resolvable through the cached catalog get a live best ask + `RLT/PH` + `RLT/%` badge; updates when the WS feed changes.
- **Server-driven marketplace sorting** — instead of an injected sort bar, Rollertools adds **Best RLT/PH** and **Best RLT/%** as options inside RollerCoin's native marketplace sort dropdown (the first `.marketplace-select-item`). Those options fetch `/api/v1/miners/best?sort=ph|percent&limit=...&offset=...` and render the server-ranked miners as normal RollerCoin-style item cards with image, name, price, both ratios and stats, while pagination controls remain for moving between pages. Selecting a normal native sort option uses RollerCoin's own marketplace sorting again. Lower is better: `RLT/PH = price / (power / 1e6)` and `RLT/% = price / bonusPercent`.
- **Interface tab** — new settings section with the **Reward modal power formatting** toggle (default on, stored in `storage.local.interfaceSettings`).
- **Reward modal power formatting** — RollerCoin reward modal power values (e.g. `10000000 Gh/s`) are rewritten to clean `Ph/s` or `Eh/s` depending on the miner's power (>= 1 Eh/s uses Eh/s, otherwise Ph/s).
- **Market settings** — the **Market** tab toggles four marketplace features, persisted in `storage.local` as `marketSettings` (missing keys fall back to defaults) and applied live:
  - **Live price updates** (default on) — live price indicator / best-ask updates on marketplace cards from the local RollerCoin WebSocket feed.
  - **RLT/PH & RLT/% ratio badges** (default on) — ratio badges on marketplace and inventory cards.
  - **Marketplace server sorting** (default on) — adds **Best RLT/PH** and **Best RLT/%** to the native marketplace sort dropdown.
  - **Live new-item updates** (default on) — dynamically prepends newly seen WS items to the top of the marketplace grid and removes the bottom card to keep the same card count. This is separate from live price updates, which only refresh prices on existing cards.
- **Account linking** — Discord OAuth start/poll, link token stored in `storage.local` (never logged or displayed), RollerCoin verification with guaranteed local name restore, `/api/extension/me` profile refresh and Discord avatar display. The old heartbeat/alarms system was removed; no periodic background heartbeat is sent.

## Privacy

Rollertools is open source, has no build step, and collects **no analytics or telemetry**.

- **RollerCoin credentials stay local.** The RollerCoin access token, refresh token and cookies are read/written only in `localStorage` / `document.cookie` on `rollercoin.com`, and are sent only to `rollercoin.com` itself (token refresh, CSRF `get-pixel`, `POST /api/profile/change-fullname`, and the local RollerCoin WebSocket `wss://nws.rollercoin.com`). They are **never** sent to the Rollergods API or any third party, never stored in extension storage, and never logged.
- **Only the extension link token** (created by Discord OAuth and stored in `storage.local` as `linkToken`) is sent to your configured API as `Authorization: Bearer <token>` on API requests (including `/api/extension/*`). Discord username/avatar URL and RollerCoin public profile fields are shown in Account; the Discord avatar image is loaded from `cdn.discordapp.com`.
- Sidebar layout, API base URL, marketplace feature toggles (`marketSettings`), link token, and cached link profile/status live in `storage.local`. The item catalog is cached in IndexedDB (`rollertools`) for up to 6 hours per API base. Live order books stay in memory for the tab.
- The only network destinations are `rollercoin.com` / `www.rollercoin.com` (plus RollerCoin's own static asset and `nws.rollercoin.com` hosts used by the page and the live socket) and the **API base URL you configure**.
- The API base URL is never hardcoded in feature code; the default is `https://55efe773.sslip.io`.

## Install

### Chrome / Chromium (121+)

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this `extension/` folder.
4. Open <https://rollercoin.com/game#rollertools> or click **Rollertools** in RollerCoin's left sidebar.

> Recent branded Google Chrome builds restrict `--load-extension` on the command line; loading unpacked from `chrome://extensions` (or using Chromium / Chrome for Testing) works.

### Firefox (121+)

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `manifest.json` in this folder.
3. Or package the folder as a `.zip` (`zip -r rollertools.zip manifest.json background.js content.js marketplace.js options.html options.js lib page icons content.css`) and load it the same way. For permanent installs, sign it through addons.mozilla.org.

Temporary add-ons are removed when the browser restarts.

### Cross-browser manifest notes

- `background` declares both `service_worker` (Chrome 121+ uses it) and `scripts` (Firefox 121+ runs it as an event page). `background.js` is a classic script; `lib/core.js` is loaded via `importScripts` on Chrome and via the `scripts` array on Firefox.
- All extension API calls use a small `globalThis.browser ?? globalThis.chrome` wrapper that handles Firefox's promise-only `browser.*` namespace and Chrome's callback/promise `chrome.*` namespace.
- `browser_specific_settings.gecko` is kept for Firefox (`strict_min_version: 121.0`).

## Configuration

### API base URL

Default: `https://55efe773.sslip.io`.

Change it in either place (both write the same `storage.local.apiBase`):

- **Rollertools page → Settings & data → API base URL**, or
- **Extension options** (`chrome://extensions` → Rollertools → Details → Extension options, or the button on the Settings tab).

Requests to the API are made by the background worker, so they are not restricted by the RollerCoin page's CORS rules. For servers that do not send CORS headers, the options page can request **optional host access** for just the configured API origin (`http://*/*` / `https://*/*` are declared as `optional_host_permissions`; nothing is granted until you click **Save & grant access**). With CORS enabled on the API (the Rollergods API sends `Access-Control-Allow-Origin: *`), the default localhost server works without granting optional access.

### API endpoints used

Assuming `API_BASE` is the configured base URL:

| Feature | Request |
| --- | --- |
| Catalog cache | `GET ${API_BASE}/api/v1/catalog` |
| Marketplace server sort (native sort dropdown) | `GET ${API_BASE}/api/v1/miners/best?sort=ph\|percent&limit=...&offset=...&currency=RLT` (the shared query builder can also pass rarity/cell/price/power/bonus filters) |
| Connection test | `GET ${API_BASE}/health` |
| Discord OAuth start | `${API_BASE}/api/extension/auth/discord/start?state=<random>` (opened in a tab) |
| Discord OAuth poll | `GET ${API_BASE}/api/extension/auth/discord/poll?state=<random>` (every 2s, up to 5 min) |
| Verification start | `POST ${API_BASE}/api/extension/verify/start` (Bearer link token) `{rollercoinUserId, profileCode, originalName?}` → `{ok, code}` |
| Verification confirm | `POST ${API_BASE}/api/extension/verify/confirm` (Bearer link token) → `{ok, restore, profile}` |
| Linked profile/status | `GET ${API_BASE}/api/extension/me` (Bearer link token) |

## RollerCoin verification flow

1. Connect Discord first (stores the link token).
2. In **Account → Connect RollerCoin account**, click the button. Rollertools automatically reads the logged-in RollerCoin profile (`GET /api/profile/user-profile-data` locally with the browser session): RollerCoin user ID, profile code (`public_profile_link`) and current display name (`name`). No manual profile link/username input is required.
3. The extension calls `POST /api/extension/verify/start` to get the one-time code, saves the original `full_name` locally in `storage.local` (`rtOriginalName` and `rtPendingRestore`), then changes the name **locally** with `POST https://rollercoin.com/api/profile/change-fullname` (`{"full_name":"<code>"}`, local Bearer token, `CSRF-Token` from the `x-csrf` cookie, cookies included, `referrer` set to `https://rollercoin.com/profile/personal-profile`).
4. It calls `POST /api/extension/verify/confirm`.
5. **In a `finally` block**, the original `full_name` is always restored via the same local endpoint with retries (`0ms / 800ms / 2200ms`), even when start, change or confirm failed. If restoring still fails (e.g. tab closed), the pending restore is saved and retried the next time any RollerCoin page loads, and a **Restore name now** banner is shown in the Account tab.

The verification button shows a short explanation of what will happen; there are no manual profile fields and no browser `confirm()` warning dialog.


## Files

- `manifest.json` — MV3 manifest (Chrome + Firefox).
- `background.js` — service worker / event page: API proxy, link-token storage, toolbar action shortcut.
- `content.js` — sidebar Rollertools entry, SPA routing, Rollertools page mount, sidebar customization (drag/hide/reset), pending name-restore retry.
- `marketplace.js` — marketplace live price indicators, RLT/PH & RLT/% badges, inventory badges, live new-item prepending, and native marketplace sort dropdown integration for server-ranked cards + pagination.
- `lib/core.js` — pure helpers (ratio math/formatting, order-book decoder + pure-JS inflate fallback, JWT decode, catalog index, query builder). Exported as CommonJS too for Node tests.
- `lib/catalog.js` — IndexedDB catalog cache + lookups.
- `lib/session.js` — local RollerCoin token refresh, CSRF, `change-fullname`, retry restore, public profile lookup, identity hints.
- `lib/market.js` — local RollerCoin WebSocket client + in-memory order books.
- `lib/api.js` — content-script bridge to the background worker and storage.
- `lib/verify.js` — shared RollerCoin verification + guaranteed name-restore flow.
- `lib/connect-popup.js` — RollerCoin-styled Discord connect popup and auto-verification after OAuth.
- `page/rollertools.html`, `page/rollertools.css`, `page/rollertools.js` — the embedded Rollertools hub.
- `options.html`, `options.js` — extension options page (API base + optional host permission).
- `content.css` — host-page integration and injected marketplace/badge/item styles.
- `tests/core.test.mjs`, `tests/catalog.test.mjs` — Node tests for the pure helpers and item-catalog cache/backoff.
- `icons/` — extension icons and the sidebar menu icon.

## Testing

From this folder:

```bash
node --test tests/            # pure helper tests (decoder, ratios, formatting, parsing, catalog index)
for f in $(find . -name '*.js'); do node --check "$f"; done
node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8'))"
```

Manual checks:

1. Load the extension, open RollerCoin, confirm the **Rollertools** sidebar entry appears at the top before **Home** and opens `#rollertools`.
2. Sidebar tab: by default Taskwall, Fortune, Leaderboard and Blog are hidden and the rest stay enabled in order; drag items/toggle visibility, confirm the live menu updates immediately and persists after a page reload; **Reset to defaults** restores these defaults.
3. Marketplace: open `/marketplace`, confirm cards show live price indicators and ratio badges, and the native sort dropdown includes **Best RLT/PH** and **Best RLT/%** which render server-ranked cards with pagination controls remaining. Toggle the options in the **Market** tab and confirm they apply live.
4. Inventory: open the inventory page and confirm owned miners show live ask + ratio badges.
5. Account: connect Discord (avatar/username shown), verify RollerCoin (observe the temporary name change and its restoration), then Disconnect.

## Limitations & RollerCoin assumptions

- **Marketplace / inventory DOM selectors are heuristic.** Marketplace cards are matched via `a.marketplace-buy-item-card`, `.marketplace-buy-item-card`, or `a[href*="/marketplace/buy/"]` containing `.item-price`/`.item-price-wrapper`; prices are read from `.item-price` (falling back to the live WS best ask if missing). Inventory cards are detected via `data-item-id` + `data-item-type`, marketplace/item links, or miner images resolved through the cached catalog, under `/inventory` paths or containers whose class/id contains `inventory`. If RollerCoin changes its markup, update the selectors in `marketplace.js`.
- **Server sort integration targets RollerCoin's native marketplace sort dropdown.** Rollertools adds its two options to the first `.marketplace-select-item` control and renders server-ranked results as RollerCoin-style item cards with pagination controls. If RollerCoin changes the native dropdown markup, update the selector in `marketplace.js`.
- **Live order books are in memory per tab.** After a full page reload, cards without a fresh WS frame for that item fall back to the card's displayed price for their badges until the local socket delivers an update. The socket reconnects with backoff and refreshes the local token when needed.
- **WebSocket origin:** the content script opens the browser WebSocket to `wss://nws.rollercoin.com/?token=<local token>`. The browser sets the WebSocket `Origin` header automatically (RollerCoin page origin in Chrome); if RollerCoin ever rejects content-script WS origins in a particular browser, the socket would need to be opened in the page's main world instead.
- **Verification needs a RollerCoin user ID and profile code** (manual fallback) because no local RollerCoin endpoint for the current user's own profile is assumed. A browser cannot set the `Referer` header directly; the extension uses `fetch(..., { referrer: 'https://rollercoin.com/profile/personal-profile' })`, which makes the browser send that Referer.
- **Optional host access** is only requested from the extension options page (a content script cannot call `permissions.request`). Without it, fetch to the API still works when the server allows CORS.
- **Discord OAuth polling** runs in the Rollertools page for up to 5 minutes; if you navigate away from the RollerCoin SPA while authorizing, click **Connect Discord** again.
- The server API is assumed to follow the contract in the task (catalog, best miners with `rltPerPh`/`rltPerPercent` ascending, extension auth/verify/me). `normalizeMinerRow` also tolerates older inverse fields (`phPerRlt`, `percentPerRlt`) when present.

Rollertools is a community project and is not affiliated with Rollercoin.
