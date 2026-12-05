// lummet.<extension> (lummet.app, lummet.rw ...) is a normal website; its AI assistant is ai.lummet.<extension>.
// Every other host keeps the old rule: lummet.<host> is the AI of <host>.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLummetBrandHost, resolveLummetAiHost, lummetAiHostFor } from '../worker/lummet/host.js';
import { handleLummetRequest } from '../worker/lummet/router.js';
import { isCacheableRequest } from '../worker/page-cache.js';
import { feedbackSource } from '../worker/ai/feedback.js';
import { getCookieDomain } from '../worker/auth/security.js';
import { getSiteContext } from '../worker/site-context.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const req = (url) => ({ method: 'GET', url, headers: new Headers(), cf: {} });

describe('brand host detection', () => {
  test('lummet.<extension> is the brand domain', () => {
    for (const h of ['lummet.app', 'lummet.rw', 'lummet.com', 'lummet.io', 'lummet.co.uk', 'lummet.com.ng', 'LUMMET.APP', 'lummet.app.']) assert.equal(isLummetBrandHost(h), true, h);
  });
  test('tenant hosts under lummet. and everything else are not', () => {
    for (const h of ['lummet.freewin.xyz', 'lummet.example.com', 'lummet.site.test', 'lummet.localhost', 'lummet.test', 'lummet.lummet.app', 'app.lummet.app', 'www.lummet.app', 'ai.lummet.app', 'lummet', 'freewin.xyz', '']) assert.equal(isLummetBrandHost(h), false, h);
  });
});

describe('who answers: website or AI', () => {
  test('existing behaviour is unchanged for every lummet.<tenant-host>', () => {
    assert.deepEqual(resolveLummetAiHost('lummet.freewin.xyz'), { isAi: true, siteHost: 'freewin.xyz' });
    assert.deepEqual(resolveLummetAiHost('lummet.example.com'), { isAi: true, siteHost: 'example.com' });
    assert.deepEqual(resolveLummetAiHost('lummet.site.test'), { isAi: true, siteHost: 'site.test' });
    assert.deepEqual(resolveLummetAiHost('lummet.lummet.app'), { isAi: true, siteHost: 'lummet.app' });
    assert.deepEqual(resolveLummetAiHost('lummet.localhost'), { isAi: true, siteHost: 'localhost' });
  });
  test('lummet.<extension> hosts the website', () => {
    for (const h of ['lummet.app', 'lummet.rw', 'lummet.co.uk']) assert.deepEqual(resolveLummetAiHost(h), { isAi: false, siteHost: null }, h);
  });
  test('ai.lummet.<extension> is the AI of lummet.<extension>', () => {
    assert.deepEqual(resolveLummetAiHost('ai.lummet.app'), { isAi: true, siteHost: 'lummet.app' });
    assert.deepEqual(resolveLummetAiHost('ai.lummet.rw'), { isAi: true, siteHost: 'lummet.rw' });
    assert.deepEqual(resolveLummetAiHost('ai.lummet.co.uk'), { isAi: true, siteHost: 'lummet.co.uk' });
  });
  test('ordinary hosts, including other ai. hosts, are websites', () => {
    for (const h of ['freewin.xyz', 'www.freewin.xyz', 'ai.freewin.xyz', 'ai.example.com', 'my-site.lummet.app', 'www.lummet.app']) assert.equal(resolveLummetAiHost(h).isAi, false, h);
  });
  test('lummetAiHostFor names the AI address', () => {
    assert.equal(lummetAiHostFor('freewin.xyz'), 'lummet.freewin.xyz');
    assert.equal(lummetAiHostFor('lummet.app'), 'ai.lummet.app');
  });
});

describe('the worker modules follow the same rule', () => {
  test('the router leaves lummet.app to the website and answers ai.lummet.app', async () => {
    assert.equal(await handleLummetRequest(req('https://lummet.app/'), { ASSETS: { fetch: async () => new Response('x') } }, {}), null);
    const r = await handleLummetRequest(req('https://ai.lummet.app/static/x.css'), { ASSETS: { fetch: async () => new Response('asset') } }, {});
    assert.equal(await r.text(), 'asset');
    const old = await handleLummetRequest(req('https://lummet.freewin.xyz/static/x.css'), { ASSETS: { fetch: async () => new Response('asset') } }, {});
    assert.equal(await old.text(), 'asset');
  });
  test('page cache: the brand website is cacheable like any site, the AI hosts never are', () => {
    assert.equal(isCacheableRequest(req('https://lummet.app/en/'), 'x'), isCacheableRequest(req('https://freewin.xyz/en/'), 'x'));
    assert.equal(isCacheableRequest(req('https://ai.lummet.app/'), 'home'), false);
    assert.equal(isCacheableRequest(req('https://lummet.freewin.xyz/'), 'home'), false);
  });
  test('feedback source', () => {
    assert.equal(feedbackSource(req('https://ai.lummet.app/api/feedback')), 'subdomain');
    assert.equal(feedbackSource(req('https://lummet.freewin.xyz/api/feedback')), 'subdomain');
    assert.equal(feedbackSource(req('https://lummet.app/en/api/v1/ai/feedback')), 'widget');
  });
  test('cookie: shared with the AI subdomain as before, but host-only on the brand domain (its siblings are other sites)', () => {
    assert.equal(getCookieDomain(req('https://freewin.xyz/en/login')), '.freewin.xyz');
    assert.equal(getCookieDomain(req('https://www.freewin.xyz/en/login')), '.freewin.xyz');
    assert.equal(getCookieDomain(req('https://lummet.app/en/login')), null);
    assert.equal(getCookieDomain(req('https://www.lummet.app/en/login')), null);
    assert.equal(getCookieDomain(req('https://my-site.lummet.app/en/login')), '.my-site.lummet.app');
  });
  test('site context: the AI hosts resolve to their website host, the brand website to itself', async () => {
    const origin = async (url) => (await getSiteContext(req(url), { DB: null })).origin;
    assert.equal(await origin('https://lummet.freewin.xyz/'), 'https://freewin.xyz');
    assert.equal(await origin('https://ai.lummet.app/'), 'https://lummet.app');
    assert.equal(await origin('https://lummet.app/'), 'https://lummet.app');
  });
  test('login redirect allowlist in main.js knows ai.<brand host>', () => {
    const js = readFileSync(join(ROOT, 'static/js/main.js'), 'utf-8');
    assert.match(js, /ai\.\$\{window\.location\.hostname\}/);
    assert.match(js, /lummet\.\$\{window\.location\.hostname\}/);
  });
});
