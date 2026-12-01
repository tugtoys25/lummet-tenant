// Partner Ads integration for the casino-line template. Does nothing unless all three settings exist:
//   ADS_BASE_URL (variable)  public https address of the lummet-ads Worker, no path
//   ADS_INTEGRATION_ID (variable)  the id of this site's key, from Partner Ads > Sites
//   ADS_SECRET (secret)  that key's secret (wrangler secret put ADS_SECRET)
// With them it (1) recognises tracking links ending in /~CODE, registers the click with lummet-ads and redirects to the clean page,
// (2) serves /ads/sdk.js and receives its "page loaded" message at /ads/collect, and (3) adds the script tag to public pages.
// The secret never reaches a browser. If lummet-ads is slow or down, the visitor still reaches the page and the visit earns nothing.
import { ADS_SDK_JS } from "./sdk.js";

const enc = new TextEncoder();
const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const sha256Hex = async (t) => hex(await crypto.subtle.digest("SHA-256", enc.encode(t)));
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
/** The visitor's network as text. IPv6 is the /64 (one household or phone rotates addresses inside it). Same function as the control plane's protocol.js. */
export function ipKey(ip) {
  const s = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!s.includes(":")) return s;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s); if (mapped) return mapped[1];
  const [head, tail = null] = s.split("::");
  const a = head ? head.split(":") : [], b = tail === null ? [] : tail ? tail.split(":") : [];
  const groups = tail === null ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "") || "0").join(":")}::/64`;
}
/** Daily-rotating network hashes: today's, and yesterday's so the control plane can match a visit across one midnight. Never the raw address. */
/**
 * The visitor address, for ONE lookup by lummet-ads (VPN / proxy detection). Sent only on the click call, inside the signed HTTPS request, and
 * never stored by lummet-ads. Set ADS_FORWARD_IP to "off" on a site to keep the address on the site (the lookup is then skipped for its clicks).
 */
export const forwardIp = (env, ip) => (String(env?.ADS_FORWARD_IP || "").toLowerCase() === "off" || !ip ? {} : { ip: String(ip).slice(0, 45) });

async function networkHashes(cfg, ip, now = new Date()) {
  if (!ip) return { ip_hash: "", ip_hash_prev: "" };
  const day = (d) => `${ipKey(ip)}|${d.toISOString().slice(0, 10)}`;
  return { ip_hash: await hmacHex(cfg.secret, day(now)), ip_hash_prev: await hmacHex(cfg.secret, day(new Date(now.getTime() - 86400000))) };
}

// ---- visit tokens: the site holds the same secret as lummet-ads, so it can check a token before spending a call on it
const TOKEN_TTL_MS = 15 * 60 * 1000, ENGAGEMENT_WINDOW_MS = 2 * 3600 * 1000;
const unb64url = (t) => decodeURIComponent(escape(atob(t.replace(/-/g, "+").replace(/_/g, "/"))));
/** True only for a token made for THIS site's key, correctly signed, and not older than the longest time lummet-ads still accepts events for. */
export async function tokenLooksValid(cfg, token, now = Date.now()) {
  if (typeof token !== "string" || token.length > 400 || !/^[A-Za-z0-9_-]+\.[0-9a-f]{64}$/.test(token)) return null;
  const [payload, sig] = token.split(".");
  let data; try { data = JSON.parse(unb64url(payload)); } catch (_) { return null; }
  if (!data || data.v !== 1 || data.kid !== cfg.id || typeof data.vid !== "string" || !Number.isFinite(data.exp)) return null;
  if (now > data.exp + ENGAGEMENT_WINDOW_MS) return null;
  const expected = await hmacHex(cfg.secret, `adnet-token\n${payload}`);
  let diff = expected.length ^ sig.length; for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (sig.charCodeAt(i) || 0);
  return diff === 0 ? { visitId: data.vid } : null;
}

// ---- rate limit for /ads/collect. In memory, per Worker instance: it does not need to be exact, it only has to stop one visit or one address
// from turning this endpoint into a stream of calls to lummet-ads. A real visit sends a handful of messages.
const BUCKETS = new Map();
export function allow(key, limit, windowMs, now = Date.now()) {
  if (BUCKETS.size > 5000) for (const [k, b] of BUCKETS) if (now - b.start > b.windowMs) BUCKETS.delete(k);
  const b = BUCKETS.get(key);
  if (!b || now - b.start > windowMs) { BUCKETS.set(key, { start: now, n: 1, windowMs }); return true; }
  return ++b.n <= limit;
}
export const VISIT_LIMIT = 40, VISIT_WINDOW_MS = 10 * 60 * 1000, ADDRESS_LIMIT = 120, ADDRESS_WINDOW_MS = 60 * 1000;

const MARK = /^(.*)\/~([0-9A-Za-z]{4,16})\/?$/;
const CALL_TIMEOUT_MS = 2500;
let lastBeat = 0;
// Calls to lummet-ads that failed (error status, timeout, network) since the last heartbeat. Nothing is lost silently: each one is logged, and the
// heartbeat tells lummet-ads how many there were, so staff see "N failed calls" next to the site's key instead of finding out from missing earnings.
let failedCalls = 0, lastFailure = null;
const noteFailure = (path, why) => { failedCalls += 1; lastFailure = `${path}:${why}`; try { console.error(JSON.stringify({ event: "ads_call_failed", path, why })); } catch (_) { /* logging is best effort */ } };
export function takeFailures() { const out = { failed_calls: failedCalls, last_failure: lastFailure }; failedCalls = 0; lastFailure = null; return out; }

export function adsConfig(env) {
  const id = String(env?.ADS_INTEGRATION_ID || ""), secret = String(env?.ADS_SECRET || ""), base = String(env?.ADS_BASE_URL || "").replace(/\/+$/, "");
  return /^[0-9a-f-]{36}$/.test(id) && secret.length >= 32 && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(base) ? { id, secret, base } : null;
}

/**
 * Signed POST to lummet-ads: `${METHOD}\n${PATH}\n${TIMESTAMP_MS}\n${NONCE}\n${SHA256_HEX(BODY)}`, HMAC-SHA256 with the key's secret.
 *
 * `attempts` > 1 retries what is worth retrying (a network error, a timeout, 429 or a 5xx) with the SAME signed request, after the pauses in
 * `delaysMs`. lummet-ads gives the nonce back when it fails on its side, and keeps it when the work was done, so:
 *   - the first attempt failed before the work      -> the retry is accepted and does the work once;
 *   - the first attempt worked but the answer lost  -> the retry is refused as replayed_request, which on a retry means "already delivered".
 * Other 4xx answers are permanent (a bad key, a bad body) and are not retried. Failures are counted once per call, not once per attempt.
 */
export async function callAds(cfg, path, payload, fetchImpl = fetch, { attempts = 1, delaysMs = [], sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const body = JSON.stringify(payload);
  const ts = String(Date.now()), nonce = crypto.randomUUID().replace(/-/g, "");
  const sig = await hmacHex(cfg.secret, `POST\n${path}\n${ts}\n${nonce}\n${await sha256Hex(body)}`);
  let why = "network";
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    if (attempt > 0) await sleep(delaysMs[attempt - 1] ?? delaysMs[delaysMs.length - 1] ?? 500);
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
    try {
      const res = await fetchImpl(cfg.base + path, { method: "POST", body, signal: ctrl.signal, headers: { "content-type": "application/json", "X-Ads-Integration": cfg.id, "X-Ads-Timestamp": ts, "X-Ads-Nonce": nonce, "X-Ads-Signature": sig } });
      if (res.ok) return await res.json();
      if (res.status === 401 && attempt > 0) { const j = await res.json().catch(() => null); if (j && j.error === "replayed_request") return { success: true, replayed: true }; }
      why = res.status;
      if (res.status < 500 && res.status !== 429) break;            // permanent: do not retry
    } catch (e) { why = e && e.name === "AbortError" ? "timeout" : "network"; } finally { clearTimeout(timer); }
  }
  noteFailure(path, why);
  return null;
}
/** Browser events are the part that must not be lost: three attempts, 0.3 s and 1.2 s apart, in the background after the visitor has been answered. */
export const EVENT_RETRY = { attempts: 3, delaysMs: [300, 1200] };

const num = (v, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(0, Math.trunc(Number(v)))) : 0);
/** The browser message, reduced to the few fields the protocol accepts. Anything else is dropped; a bad shape returns null. */
function cleanEvents(body) {
  const raw = Array.isArray(body?.events) ? body.events : body?.event !== undefined ? [{ t: body.event }] : null;
  if (!raw || raw.length < 1 || raw.length > 8) return null;
  const out = [];
  for (const e of raw) {
    if (!e || typeof e !== "object") return null;
    if (e.t === "load" || e.t === "pv") out.push({ t: e.t });
    else if (e.t === "engage") out.push({ t: "engage", visible_ms: num(e.visible_ms, 7200000), scroll_pct: num(e.scroll_pct, 100), interactions: num(e.interactions, 200) });
    else return null;
  }
  return out;
}

const safePath = (p) => (p && p.startsWith("/") && !p.startsWith("//") && !/[\\\s]/.test(p) ? p : "/");
const redirect = (to) => new Response(null, { status: 302, headers: { Location: to, "cache-control": "no-store" } });

export async function adsFront(request, env, ctx, fetchImpl = fetch) {
  const cfg = adsConfig(env);
  if (!cfg) return null;
  const url = new URL(request.url);
  if (Date.now() - lastBeat > 3600000) { lastBeat = Date.now(); const beat = callAds(cfg, "/v1/heartbeat", { template_version: String(env.TEMPLATE_VERSION || "unknown").slice(0, 40), ...takeFailures() }, fetchImpl, { attempts: 2, delaysMs: [1000] }); try { ctx?.waitUntil?.(beat); } catch (_) { /* no ctx */ } }

  if (url.pathname === "/ads/sdk.js" && request.method === "GET") return new Response(ADS_SDK_JS, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "public, max-age=3600" } });

  if (url.pathname === "/ads/collect") {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    // Only this site's own pages may post here. A browser always sends Origin (or Sec-Fetch-Site) on a POST; a request with neither is a script.
    const origin = request.headers.get("Origin"), fetchSite = request.headers.get("Sec-Fetch-Site");
    if (origin && origin !== "null") { try { if (new URL(origin).host !== url.host) return new Response(null, { status: 403 }); } catch (_) { return new Response(null, { status: 403 }); } }
    else if (fetchSite !== "same-origin") return new Response(null, { status: 403 });
    const ip = request.headers.get("CF-Connecting-IP") || "";
    if (!allow(`addr:${ip || "none"}`, ADDRESS_LIMIT, ADDRESS_WINDOW_MS)) return new Response(null, { status: 429, headers: { "retry-after": "60" } });
    let body = null; try { const t = await request.text(); body = t.length <= 2048 ? JSON.parse(t) : null; } catch (_) { body = null; }
    const events = cleanEvents(body);
    if (!events || typeof body.token !== "string" || body.token.length > 400) return new Response(null, { status: 400 });
    const tok = await tokenLooksValid(cfg, body.token);
    if (!tok) return new Response(null, { status: 400 });                         // forged, for another site, or too old: lummet-ads is never called
    if (!allow(`visit:${tok.visitId}`, VISIT_LIMIT, VISIT_WINDOW_MS)) return new Response(null, { status: 429, headers: { "retry-after": "60" } });
    const work = callAds(cfg, "/v1/events", { token: body.token, events, ...(await networkHashes(cfg, ip)) }, fetchImpl, EVENT_RETRY);
    try { ctx?.waitUntil?.(work); } catch (_) { await work; }
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }

  const m = request.method === "GET" || request.method === "HEAD" ? MARK.exec(url.pathname) : null;
  if (!m) return null;
  const clean = safePath(m[1] || "/");
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const cf = request.cf || {};
  const answer = await callAds(cfg, "/v1/clicks", {
    code: m[2], country: cf.country || request.headers.get("CF-IPCountry") || "", continent: cf.continent || "",
    ...(await networkHashes(cfg, ip)),
    ...forwardIp(env, ip),
    ua: String(request.headers.get("User-Agent") || "").slice(0, 300), referrer: String(request.headers.get("Referer") || "").slice(0, 300),
    asn: cf.asn ?? null, bot_score: cf.botManagement?.score ?? null, verified_bot: cf.botManagement?.verifiedBot === true,
    prefetch: /prefetch|prerender/i.test(`${request.headers.get("Sec-Purpose") || ""} ${request.headers.get("Purpose") || ""} ${request.headers.get("X-Purpose") || ""}`) || request.headers.get("X-Moz") === "prefetch"
  }, fetchImpl);
  if (answer && answer.eligible === true && typeof answer.token === "string") return redirect(`${url.origin}${safePath(answer.destination)}?_lv=${encodeURIComponent(answer.token)}`);
  return redirect(`${url.origin}${clean}`);
}

/** Adds the script tag to public HTML pages. Admin, dashboard and API pages are left alone. */
export async function adsInject(request, env, response) {
  if (!adsConfig(env) || request.method !== "GET" || response.status !== 200) return response;
  if (!/text\/html/i.test(response.headers.get("content-type") || "")) return response;
  if (/\/(?:api|admin|dashboard)(?:\/|$)/.test(new URL(request.url).pathname)) return response;
  const text = await response.text();
  const i = text.lastIndexOf("</body>");
  const headers = new Headers(response.headers); headers.delete("content-length"); headers.delete("content-encoding");
  // When this page also loads the cookie-consent banner, the script waits for the visitor's choice before it sends anything.
  const gate = text.includes("/static/js/cookie-consent.js") ? ' data-consent="required"' : "";
  return new Response(i === -1 ? text : `${text.slice(0, i)}<script src="/ads/sdk.js" defer${gate}></script>${text.slice(i)}`, { status: response.status, statusText: response.statusText, headers });
}
