import { siteAccessResponse } from "./site-access-gate.js";
import { appWorker } from "./app/app-worker.js";
import { bumpPageEpoch, cachedPage, isCacheableRequest, isContentWrite } from "./page-cache.js";
import { finalizeResponse } from "./static-assets.js";
import { getRoute } from "./routes.js";
import { fallbackResponse } from "./app/fallback.js";
import { recordSample } from "./perf.js";
import { withTenantCsp } from "./security-headers.js";
import { recordError } from "./newsroom-safety.js";
import { withUrlLayout } from "./url-layout.js";
import { adsFront, adsInject } from "./ads/integration.js";

// ==========================================================
// MAINTENANCE FALLBACK WRAPPER
// ==========================================================
// Any uncaught error from appWorker.fetch (D1 quota exhaustion,
// KV quota exhaustion, etc.) is caught here and turned into a
// static, inlined maintenance page instead of a raw 500. This
// page makes ZERO calls to D1/KV/R2/templates, so it renders
// correctly even while those services are rate-limited or down.
// Remove this wrapper (or just revert to exporting appWorker
// directly) once the underlying quota/outage issue is resolved.
// ==========================================================

async function handle(request, env, ctx) {
    try {
      const gated = await siteAccessResponse(request, env);
      if (gated) return withTenantCsp(await finalizeResponse(request, gated), env);
      let response;
      const routeType = request.method === "GET" ? getRoute(request).type : null;
      if (routeType && isCacheableRequest(request, routeType)) {
        const startedAt = Date.now();
        response = await cachedPage(request, env, ctx, routeType, (c) => appWorker.fetch(request, env, c));
        const tookMs = Date.now() - startedAt;
        recordSample(env, ctx, request, routeType, response, tookMs);
        if (response.status === 200 || response.status === 404) {
          // Visible in the browser's Network tab (Timing) and in curl -D -
          const headers = new Headers(response.headers);
          headers.append("server-timing", `app;dur=${tookMs}, cache;desc="${response.headers.get("x-page-cache") || "miss"}"`);
          response = new Response(response.body, { status: response.status, headers });
        }
      } else {
        response = await appWorker.fetch(request, env, ctx);
        if (isContentWrite(request, response.status)) {
          ctx.waitUntil(bumpPageEpoch(env));
        }
      }
      if (response.status >= 500) ctx.waitUntil(recordError(env, { path: new URL(request.url).pathname, status: response.status, message: "server error response" }));
      return withTenantCsp(await finalizeResponse(request, response), env);
    } catch (err) {
      try { ctx.waitUntil(recordError(env, { path: new URL(request.url).pathname, status: 500, message: err && err.message ? err.message : "unhandled error" })); } catch { /* never block the fallback */ }
      return fallbackResponse(request, err);
    }
}

export default {
  async fetch(request, env, ctx) {
    // Partner Ads (off unless ADS_BASE_URL, ADS_INTEGRATION_ID and ADS_SECRET are all set): tracking links, /ads/sdk.js, /ads/collect.
    const ads = await adsFront(request, env, ctx);
    if (ads) return ads;
    return adsInject(request, env, await withUrlLayout(request, env, (req) => handle(req, env, ctx)));
  },

  async scheduled(event, env, ctx) {
    try {
      return await appWorker.scheduled(event, env, ctx);
    } catch (err) {
      console.error("Scheduled handler failed, skipping this run:", err && err.message ? err.message : err);
    }
  },
};
