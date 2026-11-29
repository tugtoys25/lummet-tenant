# Partner Ads on a site (casino-line template)

Off unless all three are set on the site's Worker: `ADS_BASE_URL` (variable, the `lummet-ads` address, https, no path), `ADS_INTEGRATION_ID` (variable), `ADS_SECRET` (secret). Staff get all three from Partner Ads > Sites > Make a new key in the control plane. With them missing, nothing changes: no link handling, no routes, no script tag.

What it adds (`worker/ads/`):
- **`/~CODE` links**: any GET or HEAD path ending in `/~` plus 4 to 16 letters or digits. The Worker asks `lummet-ads` (signed, 2.5 s limit), then redirects to the stored page with `?_lv=<token>`. If `lummet-ads` is slow, down or says no, the visitor is redirected to the clean page (or the home page) with no token. The raw visitor address is never sent: only a daily-rotating hash.
- **`/ads/sdk.js`**: small script. Without `_lv` in the address (and no token kept in this tab) it does nothing. With it, it removes `_lv` from the address bar, keeps the token in the tab's `sessionStorage` (gone when the tab closes) and sends a few small messages to `/ads/collect`: page loaded, visible time, scroll depth, an interaction count (a number, never what was clicked or typed), further pages viewed in the tab. No cookies, no text, no recordings.
- **`/ads/collect`**: same-origin POST, 2 KB limit, `{token, events:[...]}` with at most 8 events of type `load`, `engage` or `pv`. Values are clamped and unknown fields dropped, then forwarded to `lummet-ads` signed with a hash of the address; the browser always gets 204. At click time the Worker also sends the network number, Cloudflare bot score, verified-bot flag and prefetch flag.
- The script tag is added before `</body>` on public HTML pages (not admin, dashboard or API pages). It runs after the page cache, so cached pages are unchanged; `_lv` is ignored by the page cache like other tracking parameters.
- A heartbeat to `lummet-ads` at most once an hour per Worker instance, with `TEMPLATE_VERSION` (optional variable), so staff see which sites are connected.

The secret lives only in the Worker secret. Tests: `test/ads-integration.test.js`.
