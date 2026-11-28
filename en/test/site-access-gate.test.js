import test from "node:test";
import assert from "node:assert/strict";
import { siteAccessResponse, resetSiteAccessCacheForTests } from "../worker/site-access-gate.js";

async function signature(secret, payload) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(JSON.stringify(payload))))].map(b=>b.toString(16).padStart(2,"0")).join("");
}
function envFor(record, {throwRead=false}={}) { return { SUPER_API_SECRET:"test-secret", DB:{ prepare(sql){ return { async first(){ if(throwRead) throw new Error("db offline"); return {value:JSON.stringify(record)}; } }; } } }; }
async function record(state, issuedAt=Date.now(), generation=1) { const payload={state,issuedAt,generation,siteId:"site-test"}; return {payload,signature:await signature("test-secret",payload)}; }

test("suspended site returns neutral unavailable page", async()=>{resetSiteAccessCacheForTests();const r=await siteAccessResponse(new Request("https://site.test/"),envFor(await record("suspended")));assert.equal(r.status,503);assert.match(await r.text(),/Temporarily unavailable/);assert.equal(r.headers.get("cache-control"),"no-store");});
test("serving state does not gate the tenant", async()=>{resetSiteAccessCacheForTests();assert.equal(await siteAccessResponse(new Request("https://site.test/"),envFor(await record("serving"))),null);});
test("missing state fails open", async()=>{resetSiteAccessCacheForTests();const env={SUPER_API_SECRET:"test-secret",DB:{prepare(){return {async first(){return null}}}}};assert.equal(await siteAccessResponse(new Request("https://site.test/"),env),null);});
test("stale signed state fails open", async()=>{resetSiteAccessCacheForTests();assert.equal(await siteAccessResponse(new Request("https://site.test/"),envFor(await record("closed",Date.now()-601000))),null);});
test("database outage fails open", async()=>{resetSiteAccessCacheForTests();assert.equal(await siteAccessResponse(new Request("https://site.test/"),envFor(null,{throwRead:true})),null);});
test("Super API is not intercepted by the public serve gate", async()=>{resetSiteAccessCacheForTests();const r=await siteAccessResponse(new Request("https://site.test/en/api/super/health"),envFor(await record("suspended")));assert.equal(r,null);});

import { handleSetSiteAccessState } from "../worker/super/handlers/site-access.js";
test("invalid state signature is refused without changing tenant state", async()=>{let writes=0;const payload={state:"suspended",issuedAt:Date.now(),generation:1,siteId:"site-test"};const env={SUPER_API_SECRET:"test-secret",DB:{prepare(sql){return {bind(){return this},async first(){return null},async run(){writes++;return {success:true}}}}}};const response=await handleSetSiteAccessState(new Request("https://site.test/en/api/super/site-access-state",{method:"PUT",body:JSON.stringify({payload,signature:"00"})}),env,null,JSON.stringify({payload,signature:"00"}));assert.equal(response.status,401);assert.equal(writes,0);});

test("public API routes are gated too, while the HMAC Super API remains reachable", async()=>{resetSiteAccessCacheForTests();const r=await siteAccessResponse(new Request("https://site.test/api/public/content"),envFor(await record("suspended")));assert.equal(r.status,503);});

test("no state row: the database is asked once, not on every request; a suspension is still noticed within seconds", async () => {
  resetSiteAccessCacheForTests();
  let reads = 0, row = null;
  const env = { SUPER_API_SECRET: "test-secret", DB: { prepare() { return { async first() { reads++; return row; } }; } } };
  const t0 = 1_000_000;
  for (let i = 0; i < 20; i++) assert.equal(await siteAccessResponse(new Request("https://site.test/en"), env, t0 + i * 100), null);
  assert.equal(reads, 1, "twenty requests, one read");
  // a suspension written later is read again once the short memory has run out
  row = { value: JSON.stringify(await (async () => { const payload = { state: "suspended", issuedAt: t0 + 16000, generation: 1, siteId: "s" }; return { payload, signature: await signature("test-secret", payload) }; })()) };
  const r = await siteAccessResponse(new Request("https://site.test/en"), env, t0 + 16000);
  assert.equal(r.status, 503);
  assert.equal(reads, 2);
});

test("a failing database read is not retried on every request", async () => {
  resetSiteAccessCacheForTests();
  let reads = 0;
  const env = { SUPER_API_SECRET: "test-secret", DB: { prepare() { return { async first() { reads++; throw new Error("down"); } }; } } };
  for (let i = 0; i < 10; i++) assert.equal(await siteAccessResponse(new Request("https://site.test/en"), env, 2_000_000 + i * 50), null);
  assert.equal(reads, 1);
});

import { describeSiteAccessState } from "../worker/site-access-gate.js";
test("a blocked response says which state it is and how long it can last", async () => {
  resetSiteAccessCacheForTests();
  const now = Date.now();
  const r = await siteAccessResponse(new Request("https://site.test/"), envFor(await record("suspended", now - 60000)), now);
  assert.equal(r.status, 503);
  assert.equal(r.headers.get("x-lummet-access"), "suspended");
  assert.equal(r.headers.get("x-lummet-access-expires"), "540");
  assert.doesNotMatch(await r.text(), /suspended|closed|generation/i, "the public page stays neutral");
});
test("diagnostics: a valid fresh suspension is reported as blocking, without the signature", async () => {
  const d = await describeSiteAccessState(envFor(await record("suspended", Date.now() - 1000, 7)));
  assert.equal(d.blocking, true); assert.equal(d.state, "suspended"); assert.equal(d.generation, 7); assert.equal(d.signature_valid, true); assert.equal(d.problem, null);
  assert.ok(!JSON.stringify(d).includes("signature\":\""));
});
test("diagnostics: no row, bad signature, expired and an unreadable database are told apart", async () => {
  const none = { SUPER_API_SECRET: "test-secret", DB: { prepare() { return { async first() { return null; } }; } } };
  assert.deepEqual((await describeSiteAccessState(none)).problem, null);
  assert.equal((await describeSiteAccessState(none)).present, false);
  const bad = await record("suspended"); bad.signature = "00".repeat(32);
  const b = await describeSiteAccessState(envFor(bad));
  assert.equal(b.problem, "bad_signature"); assert.equal(b.blocking, false);
  const e = await describeSiteAccessState(envFor(await record("closed", Date.now() - 700000)));
  assert.equal(e.problem, "expired"); assert.equal(e.blocking, false);
  assert.equal((await describeSiteAccessState(envFor(null, { throwRead: true }))).problem, "unreadable");
});
