// Which hostnames are the Lummet AI assistant, and which tenant host each one belongs to.
//
// Existing rule (unchanged): lummet.<tenant-host> is the AI of <tenant-host>
//   lummet.freewin.xyz  -> AI of freewin.xyz
//   lummet.example.com  -> AI of example.com
//
// Added rule: a host that is exactly "lummet." + a public suffix is the Lummet brand's OWN domain
// (lummet.app, lummet.rw, lummet.co.uk ...). It serves the website like any other tenant host, and its AI lives on
// ai.<that host>, so the name is not "lummet.lummet.app":
//   lummet.app    -> website
//   ai.lummet.app -> AI of lummet.app
//
// Pure functions, no I/O, so every worker module can use the same answer.

export const AI_SUBDOMAIN_LABEL = "ai";
const BRAND = "lummet";

// Common second-level labels under a two-letter country suffix (co.uk, com.rw, ac.za ...).
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "or", "ne", "go", "gob", "mil", "ltd", "plc", "nom", "sch", "me"]);
// Single labels that are development names, never a real extension: lummet.localhost / lummet.test keep behaving as before.
const DEV_SUFFIX = new Set(["localhost", "test", "local", "invalid", "example", "internal"]);

function clean(hostname) {
  return String(hostname == null ? "" : hostname).trim().toLowerCase().replace(/\.$/, "");
}

/** True for lummet.<extension> only: lummet.app, lummet.rw, lummet.com, lummet.co.uk. False for lummet.freewin.xyz. */
export function isLummetBrandHost(hostname) {
  const h = clean(hostname);
  if (!h.startsWith(`${BRAND}.`)) return false;
  const rest = h.slice(BRAND.length + 1);
  if (!rest || !/^[a-z0-9-]+(\.[a-z0-9-]+)?$/.test(rest)) return false;
  const labels = rest.split(".");
  if (labels.length === 1) return !DEV_SUFFIX.has(rest);
  return SECOND_LEVEL.has(labels[0]) && /^[a-z]{2}$/.test(labels[1]);
}

/**
 * { isAi, siteHost }
 *   isAi     true when this request is for the Lummet AI assistant
 *   siteHost the tenant host the assistant belongs to (null when isAi is false)
 */
export function resolveLummetAiHost(hostname) {
  const h = clean(hostname);
  if (isLummetBrandHost(h)) return { isAi: false, siteHost: null };                       // lummet.app is a website
  const aiPrefix = `${AI_SUBDOMAIN_LABEL}.`;
  if (h.startsWith(aiPrefix) && isLummetBrandHost(h.slice(aiPrefix.length))) {
    return { isAi: true, siteHost: h.slice(aiPrefix.length) };                            // ai.lummet.app -> lummet.app
  }
  if (h.startsWith(`${BRAND}.`)) return { isAi: true, siteHost: h.slice(BRAND.length + 1) };   // lummet.<host>: as before
  return { isAi: false, siteHost: null };
}

/** The address of a tenant host's AI: lummet.<host> normally, ai.<host> for the brand's own domain. */
export function lummetAiHostFor(siteHost) {
  const h = clean(siteHost);
  return isLummetBrandHost(h) ? `${AI_SUBDOMAIN_LABEL}.${h}` : `${BRAND}.${h}`;
}
