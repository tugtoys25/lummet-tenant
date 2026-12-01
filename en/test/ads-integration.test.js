// test/ads-integration.test.js — Partner Ads on the site side (worker/ads/integration.js): the ~CODE link, /ads/sdk.js, /ads/collect, script tag.
// lummet-ads is replaced by a stub that records what the site sent. Not covered here: the real lummet-ads Worker (see the control-plane
// repository's test/adnet-interop.test.js, which runs this file's code against it).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { forwardIp, adsConfig, adsFront, adsInject, callAds, ipKey, tokenLooksValid, allow, takeFailures } from '../worker/ads/integration.js';
import { ADS_SDK_JS } from '../worker/ads/sdk.js';

const ENV = { ADS_BASE_URL: 'https://ads.example.net', ADS_INTEGRATION_ID: '11111111-2222-3333-4444-555555555555', ADS_SECRET: 's'.repeat(64) };
const O = 'https://level.casino';
const stub = (answer, calls = []) => async (url, init) => { calls.push({ url, init }); return answer instanceof Error ? Promise.reject(answer) : new Response(JSON.stringify(answer), { status: answer.__status || 200 }); };
const req = (path, init = {}) => new Request(O + path, init);
// a visit token as lummet-ads makes it: base64url(payload) + '.' + HMAC-SHA256(secret, 'adnet-token\n' + payload)
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mkToken = (vid = 'visit-1', { kid = ENV.ADS_INTEGRATION_ID, secret = ENV.ADS_SECRET, exp = Date.now() + 15 * 60 * 1000 } = {}) => { const payload = b64({ v: 1, vid, kid, exp }); return `${payload}.${createHmac('sha256', secret).update(`adnet-token\n${payload}`).digest('hex')}`; };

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
    assert.equal(body.ip, '9.9.9.9', 'the address goes on the click call only, for one lookup by lummet-ads');
    assert.equal(forwardIp({ ADS_FORWARD_IP: 'off' }, '9.9.9.9').ip, undefined, 'a site can keep it local');
    assert.deepEqual(forwardIp(ENV, ''), {});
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
    const calls = []; const pending = []; const TOK = mkToken('visit-main');
    const post = (body, headers = {}) => adsFront(req('/ads/collect', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { Origin: O, ...headers } }), ENV, { waitUntil: (p) => pending.push(p) }, stub({ success: true }, calls));
    assert.equal((await post({ token: TOK, event: 'load' })).status, 204);
    await Promise.all(pending);
    assert.equal((await post({ token: TOK, events: [{ t: 'engage', visible_ms: 12000.7, scroll_pct: 150, interactions: 3, text: 'secret' }, { t: 'pv' }] })).status, 204); await Promise.all(pending);
    const eng = JSON.parse(calls.filter((c) => c.url.endsWith('/v1/events')).pop().init.body).events;
    assert.deepEqual(eng, [{ t: 'engage', visible_ms: 12000, scroll_pct: 100, interactions: 3 }, { t: 'pv' }], 'values clamped, unknown fields dropped');
    const fwd = JSON.parse(calls.find((c) => c.url.endsWith('/v1/events')).init.body);
    assert.deepEqual({ token: fwd.token, events: fwd.events }, { token: TOK, events: [{ t: 'load' }] });
    for (const bad of [{ token: TOK, event: 'scroll' }, { event: 'load' }, { token: 'x'.repeat(500), event: 'load' }, { token: TOK, events: [] }, { token: TOK, events: new Array(9).fill({ t: 'pv' }) }, { token: TOK, events: [{ t: 'keystrokes' }] }, 'not json', 'x'.repeat(3000)]) assert.equal((await post(bad)).status, 400);
    assert.equal((await post({ token: TOK, event: 'load' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await adsFront(req('/ads/collect'), ENV, null, stub({}))).status, 405);
  });
  test('a forged, foreign or stale token is stopped here: lummet-ads is never called', async () => {
    const calls = [], pending = []; const post = (token, headers = { Origin: O }) => adsFront(req('/ads/collect', { method: 'POST', body: JSON.stringify({ token, event: 'load' }), headers }), ENV, { waitUntil: (p) => pending.push(p) }, stub({ success: true }, calls));
    const good = mkToken('visit-ok'); assert.equal((await post(good)).status, 204); await Promise.all(pending); assert.equal(calls.length, 1);
    const bad = [mkToken('v2', { secret: 'x'.repeat(64) }), mkToken('v3', { kid: '99999999-2222-3333-4444-555555555555' }), mkToken('v4', { exp: Date.now() - 3 * 3600 * 1000 }),
      good.slice(0, -4) + '0000', 'a.b', good.split('.')[0], `${good.split('.')[0]}.${'0'.repeat(64)}`];
    for (const tk of bad) assert.equal((await post(tk)).status, 400, tk.slice(0, 20));
    await Promise.all(pending); assert.equal(calls.length, 1, 'only the good token reached lummet-ads');
    assert.deepEqual(await tokenLooksValid(adsConfig(ENV), good), { visitId: 'visit-ok' });
    assert.equal(await tokenLooksValid(adsConfig(ENV), mkToken('late', { exp: Date.now() - 2 * 3600 * 1000 + 60000 })) !== null, true, 'inside the 2 h engagement window it is still accepted');
  });
  test('a request with neither Origin nor Sec-Fetch-Site is refused; a same-origin browser POST without Origin is accepted', async () => {
    const calls = [], pending = []; const post = (headers) => adsFront(req('/ads/collect', { method: 'POST', body: JSON.stringify({ token: mkToken('visit-origin'), event: 'load' }), headers }), ENV, { waitUntil: (p) => pending.push(p) }, stub({ success: true }, calls));
    assert.equal((await post({})).status, 403); assert.equal((await post({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await post({ 'Sec-Fetch-Site': 'same-origin' })).status, 204); await Promise.all(pending); assert.equal(calls.length, 1);
  });
  test('one visit and one address are rate limited, so the endpoint cannot be used to flood lummet-ads', async () => {
    const calls = [], pending = []; const post = (token, ip) => adsFront(req('/ads/collect', { method: 'POST', body: JSON.stringify({ token, event: 'load' }), headers: { Origin: O, 'CF-Connecting-IP': ip } }), ENV, { waitUntil: (p) => pending.push(p) }, stub({ success: true }, calls));
    const tok = mkToken('visit-flood'); const codes = [];
    for (let i = 0; i < 45; i++) codes.push((await post(tok, `10.0.0.${i % 200}`)).status);
    await Promise.all(pending); assert.equal(codes.filter((c) => c === 204).length, 40); assert.equal(codes.filter((c) => c === 429).length, 5); assert.equal(calls.length, 40);
    assert.ok(calls.every((c) => !/"ip":|10\.0\.0\./.test(c.init.body)), 'browser events never carry the raw address');
    const codes2 = []; for (let i = 0; i < 125; i++) codes2.push((await post(mkToken(`visit-addr-${i}`), '10.9.9.9')).status);
    assert.equal(codes2.filter((c) => c === 204).length, 120); assert.equal(codes2[124], 429);
    assert.equal(allow('k', 2, 1000, 0), true); assert.equal(allow('k', 2, 1000, 1), true); assert.equal(allow('k', 2, 1000, 2), false); assert.equal(allow('k', 2, 1000, 5000), true, 'a new window');
  });
  test('the network hash groups IPv6 by /64 and a visit also carries yesterday\'s hash', async () => {
    assert.equal(ipKey('2001:db8:85a3:0:0:8a2e:370:7334'), ipKey('2001:DB8:85A3::1')); assert.equal(ipKey('198.51.100.4'), '198.51.100.4');
    const hashes = async (ip) => { const calls = []; await adsFront(req('/~Ab3dEfGh', { headers: { 'CF-Connecting-IP': ip, 'User-Agent': 'UA' } }), ENV, null, stub({ eligible: false }, calls)); return JSON.parse(calls[0].init.body); };
    const a = await hashes('2001:db8:85a3::1'), b = await hashes('2001:db8:85a3:0:aaaa:bbbb:cccc:dddd'), c = await hashes('2001:db8:85a4::1');
    assert.equal(a.ip_hash, b.ip_hash); assert.notEqual(a.ip_hash, c.ip_hash);
    assert.match(a.ip_hash_prev, /^[0-9a-f]{64}$/); assert.notEqual(a.ip_hash, a.ip_hash_prev);
  });
  test('consent: the script waits for the visitor\'s choice when the page has the cookie banner, and does nothing without a token', async () => {
    const page = (body) => adsInject(req('/en/news'), ENV, new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })).then((r) => r.text());
    assert.ok((await page('<html><body><script defer src="/static/js/cookie-consent.js"></script></body></html>')).includes('<script src="/ads/sdk.js" defer data-consent="required"></script>'));
    assert.ok((await page('<html><body><p>no banner</p></body></html>')).includes('<script src="/ads/sdk.js" defer></script>'));
    for (const needle of ["data-consent", "lummet:consent", "lummetConsent", "forget()"]) assert.ok(ADS_SDK_JS.includes(needle), needle);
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
  test('failed calls are counted for the next heartbeat instead of vanishing', async () => {
    takeFailures();
    await callAds(adsConfig(ENV), '/v1/clicks', {}, stub({ __status: 500 })); await callAds(adsConfig(ENV), '/v1/events', {}, stub(new Error('network')));
    assert.deepEqual(takeFailures(), { failed_calls: 2, last_failure: '/v1/events:network' });
    assert.deepEqual(takeFailures(), { failed_calls: 0, last_failure: null }, 'reset after it is reported');
  });
  test('events are retried with the same signature; a replay on a retry means it already arrived; permanent errors are not retried', async () => {
    takeFailures(); const cfg = adsConfig(ENV);
    const seq = (answers) => { const calls = []; let i = 0; const f = async (url, init) => { calls.push(init.headers); const a = answers[Math.min(i++, answers.length - 1)]; if (a instanceof Error) throw a; return new Response(JSON.stringify(a.body ?? {}), { status: a.status }); }; return { f, calls }; };
    const noSleep = { sleep: async () => {} };
    let r = seq([new Error('net'), { status: 503 }, { status: 200, body: { success: true } }]);
    assert.deepEqual(await callAds(cfg, '/v1/events', { a: 1 }, r.f, { attempts: 3, delaysMs: [1, 1], ...noSleep }), { success: true }); assert.equal(r.calls.length, 3);
    assert.equal(new Set(r.calls.map((h) => h['X-Ads-Nonce'])).size, 1, 'same nonce'); assert.equal(new Set(r.calls.map((h) => h['X-Ads-Signature'])).size, 1, 'same signature');
    assert.deepEqual(takeFailures(), { failed_calls: 0, last_failure: null }, 'a call that got through is not a failure');
    r = seq([new Error('timeout lost the answer'), { status: 401, body: { success: false, error: 'replayed_request' } }]);
    assert.deepEqual(await callAds(cfg, '/v1/events', {}, r.f, { attempts: 3, delaysMs: [1], ...noSleep }), { success: true, replayed: true }); assert.equal(r.calls.length, 2);
    r = seq([{ status: 401, body: { error: 'bad_signature' } }]);
    assert.equal(await callAds(cfg, '/v1/events', {}, r.f, { attempts: 3, ...noSleep }), null); assert.equal(r.calls.length, 1, 'a 4xx is permanent');
    r = seq([{ status: 401, body: { error: 'replayed_request' } }]);
    assert.equal(await callAds(cfg, '/v1/clicks', {}, r.f, { attempts: 1 }), null, 'a replay on the FIRST attempt is not success');
    takeFailures(); r = seq([{ status: 500 }]);
    assert.equal(await callAds(cfg, '/v1/events', {}, r.f, { attempts: 3, delaysMs: [1], ...noSleep }), null); assert.equal(r.calls.length, 3);
    assert.deepEqual(takeFailures(), { failed_calls: 1, last_failure: '/v1/events:500' }, 'one failure per call, not per attempt');
  });
  test('callAds returns null on an error status and never throws', async () => {
    assert.equal(await callAds(adsConfig(ENV), '/v1/clicks', {}, stub({ __status: 500 })), null);
    assert.equal(await callAds(adsConfig(ENV), '/v1/clicks', {}, stub(new Error('x'))), null);
  });
});
