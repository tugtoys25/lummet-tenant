// test/ads-integration.test.js — Partner Ads on the site side (worker/ads/integration.js): the ~CODE link, /ads/sdk.js, /ads/collect, script tag.
// lummet-ads is replaced by a stub that records what the site sent. Not covered here: the real lummet-ads Worker (see the control-plane
// repository's test/adnet-interop.test.js, which runs this file's code against it).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { adsConfig, adsFront, adsInject, callAds } from '../worker/ads/integration.js';
import { ADS_SDK_JS } from '../worker/ads/sdk.js';

const ENV = { ADS_BASE_URL: 'https://ads.example.net', ADS_INTEGRATION_ID: '11111111-2222-3333-4444-555555555555', ADS_SECRET: 's'.repeat(64) };
const O = 'https://level.casino';
const stub = (answer, calls = []) => async (url, init) => { calls.push({ url, init }); return answer instanceof Error ? Promise.reject(answer) : new Response(JSON.stringify(answer), { status: answer.__status || 200 }); };
const req = (path, init = {}) => new Request(O + path, init);

describe('configuration', () => {
  test('off unless all three settings are present and valid', async () => {
    assert.equal(adsConfig({}), null);
    for (const k of Object.keys(ENV)) assert.equal(adsConfig({ ...ENV, [k]: '' }), null, k);
    assert.equal(adsConfig({ ...ENV, ADS_BASE_URL: 'http://ads.example.net' }), null);
    assert.equal(adsConfig({ ...ENV, ADS_BASE_URL: 'https://ads.example.net/path' }), null);
    assert.equal(adsConfig({ ...ENV, ADS_SECRET: 'short' }), null);
    assert.ok(adsConfig(ENV));
    // off means untouched: no tracking link handling, no extra routes, no script tag
    assert.equal(await adsFront(req('/news/~abc12345'), {}, null), null);
    assert.equal(await adsFront(req('/ads/sdk.js'), {}, null), null);
    const page = new Response('<html><body>x</body></html>', { headers: { 'content-type': 'text/html' } });
    assert.equal(await adsInject(req('/'), {}, page), page);
  });
});

describe('tracking links', () => {
  test('an eligible click is registered with a signed call and the visitor is redirected to the stored page with a token', async () => {
    const calls = [];
    const res = await adsFront(req('/en/news/some-page/~Ab3dEfGh', { headers: { 'CF-Connecting-IP': '9.9.9.9', 'User-Agent': 'UA', Referer: 'https://news.example.org/x' } }), ENV, null, stub({ eligible: true, destination: '/en/news/big-story', token: 'tok.en' }, calls));
    assert.equal(res.status, 302); assert.equal(res.headers.get('location'), `${O}/en/news/big-story?_lv=tok.en`); assert.equal(res.headers.get('cache-control'), 'no-store');
    const click = calls.find((c) => c.url.endsWith('/v1/clicks'));
    const body = JSON.parse(click.init.body);
    assert.equal(body.code, 'Ab3dEfGh'); assert.equal(body.referrer, 'https://news.example.org/x'); assert.match(body.ip_hash, /^[0-9a-f]{64}$/);
    assert.ok(!click.init.body.includes('9.9.9.9'), 'the raw address is never sent');
    const h = click.init.headers;
    assert.equal(h['X-Ads-Integration'], ENV.ADS_INTEGRATION_ID); assert.match(h['X-Ads-Signature'], /^[0-9a-f]{64}$/); assert.match(h['X-Ads-Nonce'], /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(h).includes(ENV.ADS_SECRET), 'the secret never leaves the Worker');
  });
  test('short links work; an ineligible click, an error or a slow answer still reaches the clean page, without a token', async () => {
    const miss = await adsFront(req('/~Ab3dEfGh'), ENV, null, stub({ eligible: false, destination: '/' }));
    assert.equal(miss.headers.get('location'), `${O}/`);
    const clean = await adsFront(req('/casino/lucky-spin/~Ab3dEfGh'), ENV, null, stub({ eligible: false, destination: '/' }));
    assert.equal(clean.headers.get('location'), `${O}/casino/lucky-spin`);
    for (const f of [stub(new Error('network')), stub({ __status: 500 }), stub({ __status: 401 })]) {
      const r = await adsFront(req('/casino/lucky-spin/~Ab3dEfGh'), ENV, null, f);
      assert.equal(r.status, 302); assert.equal(r.headers.get('location'), `${O}/casino/lucky-spin`);
    }
  });
  test('a hostile destination or path can never leave the site', async () => {
    const r = await adsFront(req('/~Ab3dEfGh'), ENV, null, stub({ eligible: true, destination: '//evil.example/x', token: 't.k' }));
    assert.equal(r.headers.get('location'), `${O}/?_lv=t.k`);
    const r2 = await adsFront(req('//evil.example/~Ab3dEfGh'), ENV, null, stub({ eligible: false }));
    assert.ok(r2.headers.get('location').startsWith(`${O}/`), r2.headers.get('location'));
    assert.equal(new URL(r2.headers.get('location')).origin, O);
  });
  test('only GET and HEAD, only a ~ marker of 4 to 16 letters or digits', async () => {
    for (const p of ['/news/story', '/news/Ab3dEfGh', '/news/~ab', '/news/~a_b_c_d', '/news/~Ab3dEfGh/more']) assert.equal(await adsFront(req(p), ENV, null, stub({})), null, p);
    assert.equal(await adsFront(req('/~Ab3dEfGh', { method: 'POST' }), ENV, null, stub({})), null);
    assert.equal((await adsFront(req('/~Ab3dEfGh', { method: 'HEAD' }), ENV, null, stub({ eligible: false }))).status, 302);
  });
});

describe('browser script and collect endpoint', () => {
  test('the script is served and is silent without a token', async () => {
    const r = await adsFront(req('/ads/sdk.js'), ENV, null, stub({}));
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /javascript/); assert.equal(await r.text(), ADS_SDK_JS);
    assert.ok(ADS_SDK_JS.includes("searchParams.get('_lv')") && ADS_SDK_JS.includes('replaceState'));
    assert.ok(!/document\.cookie|localStorage|innerText|textContent|value/.test(ADS_SDK_JS), 'no cookies, no text, no field values');
    assert.ok(ADS_SDK_JS.includes('sessionStorage'), 'the tab-scoped token is the only thing kept');
  });
  test('a page-load message is forwarded as a signed event; anything else is refused', async () => {
    const calls = []; const pending = [];
    const post = (body, headers = {}) => adsFront(req('/ads/collect', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { Origin: O, ...headers } }), ENV, { waitUntil: (p) => pending.push(p) }, stub({ success: true }, calls));
    assert.equal((await post({ token: 'a.b', event: 'load' })).status, 204);
    await Promise.all(pending);
    assert.equal((await post({ token: 'a.b', events: [{ t: 'engage', visible_ms: 12000.7, scroll_pct: 150, interactions: 3, text: 'secret' }, { t: 'pv' }] })).status, 204); await Promise.all(pending);
    const eng = JSON.parse(calls.filter((c) => c.url.endsWith('/v1/events')).pop().init.body).events;
    assert.deepEqual(eng, [{ t: 'engage', visible_ms: 12000, scroll_pct: 100, interactions: 3 }, { t: 'pv' }], 'values clamped, unknown fields dropped');
    const fwd = JSON.parse(calls.find((c) => c.url.endsWith('/v1/events')).init.body);
    assert.deepEqual({ token: fwd.token, events: fwd.events }, { token: 'a.b', events: [{ t: 'load' }] });
    for (const bad of [{ token: 'a.b', event: 'scroll' }, { event: 'load' }, { token: 'x'.repeat(500), event: 'load' }, { token: 'a.b', events: [] }, { token: 'a.b', events: new Array(9).fill({ t: 'pv' }) }, { token: 'a.b', events: [{ t: 'keystrokes' }] }, 'not json', 'x'.repeat(3000)]) assert.equal((await post(bad)).status, 400);
    assert.equal((await post({ token: 'a.b', event: 'load' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await adsFront(req('/ads/collect'), ENV, null, stub({}))).status, 405);
  });
  test('the script tag is added to public pages only', async () => {
    const html = (u, body = '<html><body><p>x</p></body></html>', init = {}) => adsInject(req(u), ENV, new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '999', ...init }}));
    const out = await (await html('/en/news')).text();
    assert.ok(out.includes('<script src="/ads/sdk.js" defer></script></body>'));
    assert.equal((await (await html('/en/dashboard/x')).text()).includes('/ads/sdk.js'), false);
    assert.equal((await (await html('/en/api/v1/x')).text()).includes('/ads/sdk.js'), false);
    const json = new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); assert.equal(await adsInject(req('/en/news'), ENV, json), json);
    const nf = new Response('<body></body>', { status: 404, headers: { 'content-type': 'text/html' } }); assert.equal(await adsInject(req('/en/x'), ENV, nf), nf);
    assert.equal((await html('/en/news')).headers?.get?.('content-length') ?? null, null);
  });
  test('callAds returns null on an error status and never throws', async () => {
    assert.equal(await callAds(adsConfig(ENV), '/v1/clicks', {}, stub({ __status: 500 })), null);
    assert.equal(await callAds(adsConfig(ENV), '/v1/clicks', {}, stub(new Error('x'))), null);
  });
});
