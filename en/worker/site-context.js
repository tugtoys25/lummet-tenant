// ============================================================
// TENANT SITE CONTEXT
// ============================================================

import { getSiteSettings } from "./site-settings.js";
import { getLayout, publicUrl } from "./url-layout.js";
import { resolveLummetAiHost } from "./lummet/host.js";

export async function getSiteContext(request, env) {

  // ----------------------------------------------------------
  // Fallback when request URL is unavailable
  // ----------------------------------------------------------

  if (!request || !request.url) {
    const fallbackOrigin = env?.SITE_URL;

    if (!fallbackOrigin) {
      throw new Error(
        "SITE_URL is required when request URL is unavailable"
      );
    }

    const fallbackHostname =
      new URL(fallbackOrigin).hostname;

    const siteSettings =
      await getSiteSettings(
        env?.DB,
        fallbackOrigin,
        env
      );

    const layoutA = await getLayout(env);
    return {
      origin: fallbackOrigin,
      hostname: fallbackHostname,

      siteName:
        env?.SITE_NAME ||
        fallbackHostname,

      description: "",

      ...siteSettings,

      url(path = "/") {
        if (!path) return fallbackOrigin;

        if (/^https?:\/\//i.test(path)) {
          return path;
        }

        return publicUrl(layoutA, new URL(
          path.startsWith("/")
            ? path
            : `/${path}`,
          fallbackOrigin
        ).href);
      }
    };
  }


  // ----------------------------------------------------------
  // Determine tenant from request hostname
  // ----------------------------------------------------------

  const requestUrl =
    new URL(request.url);

  let hostname =
    requestUrl.hostname;

  // Lummet belongs to the tenant
  // (ai.lummet.<ext> belongs to lummet.<ext>; lummet.<ext> itself is a website and is left as it is)
  {
    const aiHost = resolveLummetAiHost(hostname);
    if (aiHost.isAi) {
      hostname = aiHost.siteHost;
    }
  }

  const origin =
    `${requestUrl.protocol}//${hostname}`;


  // ----------------------------------------------------------
  // Existing site identity settings
  // ----------------------------------------------------------


const db = env?.DB;

let siteSettings = {};

try {

  siteSettings =
    await getSiteSettings(
      db,
      origin,
      env
    );

} catch (error) {

  console.warn(
    "Site settings unavailable:",
    error.message
  );

  siteSettings =
    await getSiteSettings(
      null,
      origin,
      env
    );
}

// The address layout the administrator chose (Settings > General > Website address): links built here, which feed
// emails, structured data and the AI assistant's answers, match the public addresses. Default /en/ changes nothing.
const layoutB = await getLayout(env);

return {
  origin,
  hostname,

  siteName:
    siteSettings.siteName ||
    hostname,

  description:
    siteSettings.description ||
    "",

  ...siteSettings,

  url(path = "/") {

    if (!path) {
      return origin;
    }

    if (/^https?:\/\//i.test(path)) {
      return path;
    }

    return publicUrl(layoutB, new URL(
      path.startsWith("/")
        ? path
        : `/${path}`,
      origin
    ).href);
  }
};
}
