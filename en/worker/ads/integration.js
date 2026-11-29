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
const MARK = /^(.*)\/~([0-9A-Za-z]{4,16})\/?$/;
const CALL_TIMEOUT_MS = 2500;
let lastBeat = 0;

export function adsConfig(env) {
  const id = String(env?.ADS_INTEGRATION_ID || ""), secret = String(env?.ADS_SECRET || ""), base = String(env?.ADS_BASE_URL || "").replace(/\/+$/, "");
  return /^[0-9a-f-]{36}$/.test(id) && secret.length >= 32 && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(base) ? { id, secret, base } : null;
}

/** Signed POST to lummet-ads: `${METHOD}\n${PATH}\n${TIMESTAMP_MS}\n${NONCE}\n${SHA256_HEX(BODY)}`, HMAC-SHA256 with the key's secret. */
export async function callAds(cfg, path, payload, fetchImpl = fetch) {
  const body = JSON.stringify(payload);
  const ts = String(Date.now()), nonce = crypto.randomUUID().replace(/-/g, "");
  const sig = await hmacHex(cfg.secret, `POST\n${path}\n${ts}\n${nonce}\n${await sha256Hex(body)}`);
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
  try {
    const res = await fetchImpl(cfg.base + path, { method: "POST", body, signal: ctrl.signal, headers: { "content-type": "application/json", "X-Ads-Integration": cfg.id, "X-Ads-Timestamp": ts, "X-Ads-Nonce": nonce, "X-Ads-Signature": sig } });
    return res.ok ? await res.json() : null;
  } catch (_) { return null; } finally { clearTimeout(timer); }
}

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
  if (Date.now() - lastBeat > 3600000) { lastBeat = Date.now(); const beat = callAds(cfg, "/v1/heartbeat", { template_version: String(env.TEMPLATE_VERSION || "unknown").slice(0, 40) }, fetchImpl); try { ctx?.waitUntil?.(beat); } catch (_) { /* no ctx */ } }

  if (url.pathname === "/ads/sdk.js" && request.method === "GET") return new Response(ADS_SDK_JS, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "public, max-age=3600" } });

  if (url.pathname === "/ads/collect") {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const origin = request.headers.get("Origin");
    if (origin && origin !== "null") { try { if (new URL(origin).host !== url.host) return new Response(null, { status: 403 }); } catch (_) { return new Response(null, { status: 403 }); } }
    let body = null; try { const t = await request.text(); body = t.length <= 2048 ? JSON.parse(t) : null; } catch (_) { body = null; }
    const events = cleanEvents(body);
    if (!events || typeof body.token !== "string" || body.token.length > 400) return new Response(null, { status: 400 });
    const ip = request.headers.get("CF-Connecting-IP") || "";
    const work = callAds(cfg, "/v1/events", { token: body.token, events, ip_hash: ip ? await hmacHex(cfg.secret, `${ip}|${new Date().toISOString().slice(0, 10)}`) : "" }, fetchImpl);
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
    ip_hash: ip ? await hmacHex(cfg.secret, `${ip}|${new Date().toISOString().slice(0, 10)}`) : "",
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
  return new Response(i === -1 ? text : `${text.slice(0, i)}<script src="/ads/sdk.js" defer></script>${text.slice(i)}`, { status: response.status, statusText: response.statusText, headers });
}
