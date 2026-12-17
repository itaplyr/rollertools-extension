# Rollertools Extension Privacy Policy

**Effective date:** December 17, 2026

Rollertools ("the Extension") is an open-source browser extension for RollerCoin. It is a community project and is not affiliated with or endorsed by RollerCoin.

## Data the Extension handles

### RollerCoin session data
On `rollercoin.com` and `www.rollercoin.com`, the Extension reads the user's RollerCoin session values from the site's `localStorage` (access token and refresh token) and the site's CSRF cookie, and uses them only locally in the browser to call RollerCoin endpoints and open RollerCoin's live market WebSocket on the user's behalf. These tokens, refresh tokens, and cookies are **not** sent to the Rollergods API, the developer, or any third party, and are not logged by the Extension.

### Settings stored in the browser
The Extension stores settings and state locally using the browser's extension storage (`chrome.storage.local` / `browser.storage.local`): the configured API base URL, sidebar layout, market display toggles, cached item-catalog metadata, cached link/verification status, heartbeat timestamps, and a temporary record used to restore a RollerCoin display name after verification.

### Optional account linking and verification
Only if the user chooses to connect their Discord account and verify their RollerCoin profile, the Extension:
- uses Discord OAuth through the configured Rollergods API and stores the resulting extension link token locally;
- sends the link token and periodic heartbeat (extension version and timestamp) to the configured Rollergods API;
- sends the user's Discord account ID/username and RollerCoin public profile information (User ID, profile code, display name, avatar, and league) to the configured Rollergods API for linking/verification;
- temporarily changes the user's RollerCoin display name to a one-time verification code and restores the original name afterwards.

The API base URL can be the default Rollergods server or a self-hosted server configured by the user. When an API base URL is configured, marketplace requests (item catalog, miner rankings, and related API calls) are sent to that server.

## What the Extension does not do
- It does not sell, rent, or share user data with advertisers or data brokers.
- It does not use analytics, telemetry, or advertising trackers.
- It does not collect browsing history or activity on sites other than RollerCoin.
- It does not send RollerCoin access tokens, refresh tokens, or cookies to the Rollergods API or any third party.

## Data retention and deletion
Local settings remain in the browser until the user clears extension data or uninstalls the Extension. Linked account data stored on a configured Rollergods API can be removed by disconnecting the account where supported or by contacting the server operator; data on the public default server can be removed by request via the project's GitHub repository. Uninstalling the Extension or clearing its storage removes locally stored settings and link tokens.

## Changes and contact
Changes to this policy will be posted in this repository. Questions or deletion requests can be opened as an issue at:
https://github.com/itaplyr/rollertools-extension/issues

Use of information received from browser extension APIs will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements.
