// Deterministic property tests for invariants from past fixes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { catalogFromSources } from '../models.mjs';
import { normalizeSite, normalizeEndpointPath, beijingDate } from '../internal.mjs';
import { _internal as io } from '../index.mjs';

const rng = seed => { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; }; };
const pick = (g, xs) => xs[Math.floor(g() * xs.length)];
const int = (g, a, b) => a + Math.floor(g() * (b - a + 1));
const safeId = g => Array.from({ length: int(g, 1, 10) }, () => pick(g, 'abcdefghijklmnopqrstuvwxyz0123456789-_.'.split(''))).join('') || 'm';

test('property: catalogFromSources keeps ids clean, deterministic and never fabricates context limits', () => {
  const g = rng(0xca7a);
  for (let round = 0; round < 150; round++) {
    const npmChoices = ['@ai-sdk/openai', '@ai-sdk/openai-compatible', '@ai-sdk/anthropic'];
    const keyCount = int(g, 1, 4);
    const keys = Array.from({ length: keyCount }, (_, i) => ({ id: i + 1, key: `k${i + 1}` }));
    const sources = [];
    const sourceCount = int(g, 1, 4);
    for (let s = 0; s < sourceCount; s++) {
      const items = [];
      for (let n = int(g, 1, 5); n-- > 0;) {
        const item = { id: safeId(g), name: pick(g, [undefined, '', 'Name ' + n, safeId(g)]) };
        if (g() < 0.5) item.context_length = pick(g, [0, -1, 8000, 128000, NaN]);
        if (g() < 0.5) item.max_output_tokens = pick(g, [0, -5, 4096, 32000]);
        if (g() < 0.1) item.id = pick(g, ['__proto__', 'constructor', 'prototype', '  ', '']);
        items.push(item);
      }
      sources.push({
        items,
        npm: pick(g, npmChoices),
        keyId: pick(g, keys).id,
        ...(g() < 0.6 ? { groupId: int(g, 1, 3) } : {}),
        ...(g() < 0.6 ? { groupName: pick(g, ['Group A', '  Group  B  ', '']) } : {}),
      });
    }
    const legacyIds = [];
    for (const key of keys) legacyIds.push(`model@sub2api:k${key.id}`);
    const options = { apiUrl: 'https://site.example/v1', groupPreference: g() < 0.5 ? [2, 'Group A'] : [], legacyIds, namespace: g() < 0.8 };
    const first = catalogFromSources(sources, options);
    const second = catalogFromSources(sources, options);
    assert.deepEqual(Object.keys(first.routes), Object.keys(second.routes));
    if (!first.models) {
      assert.deepEqual(Object.keys(first.routes), []);
      continue;
    }
    const modelIds = Object.keys(first.models);
    const routeIds = Object.keys(first.routes);
    assert.deepEqual(modelIds, routeIds, 'every exposed model has exactly one route');
    assert.equal(new Set(modelIds).size, modelIds.length);
    for (const id of modelIds) {
      assert.equal(Object.hasOwn(first.models, '__proto__'), false);
      assert.equal(['__proto__', 'constructor', 'prototype'].includes(id), false);
      const model = first.models[id];
      const route = first.routes[id];
      assert.ok(route && route.id && typeof route.npm === 'string');
      assert.ok(Array.isArray(route.keys) && route.keys.length > 0);
      assert.equal(new Set(route.keys).size, route.keys.length, 'route key ids are unique');
      // A model without a positive limit from any source keeps the field
      // absent so Magpie can consult models.dev (never a fabricated 200K).
      if (model.limit?.context !== undefined) assert.ok(Number.isFinite(model.limit.context) && model.limit.context > 0);
      else assert.equal(model.limit?.context, undefined);
      if (model.limit?.output !== undefined) assert.ok(model.limit.output > 0);
      // Namespaced ids round-trip through the parser; merged ids stay clean.
      if (id.includes('@sub2api:')) {
        const parsed = io.parseNamespacedApiId(id);
        assert.ok(parsed, id);
        assert.equal(parsed.raw, route.id, id);
        assert.equal(parsed.apiId, id);
        assert.ok(parsed.id.length > 0);
        assert.equal(/[\u0000-\u001f\u007f]/.test(id), false);
      } else {
        assert.equal(io.parseNamespacedApiId(id), null);
      }
    }
    // Legacy aliases only survive while their exact group/key entry still exists.
    for (const legacy of legacyIds) {
      if (!Object.hasOwn(first.routes, legacy)) continue;
      const parsed = io.parseNamespacedApiId(legacy);
      assert.ok(parsed);
      const route = first.routes[legacy];
      assert.ok(route.keys.includes(Number(parsed.id)));
    }
  }
});

test('property: endpoint normalization rejects unsafe paths and round-trips canonical ones', () => {
  const g = rng(0xe2d);
  const sites = ['https://api.example.test', 'https://api.example.test/base', 'http://127.0.0.1:8080', 'https://sub.example.test/api'];
  for (const site of sites) {
    const base = normalizeSite(site);
    assert.equal(normalizeSite(base), base, 'normalizeSite idempotent');
    for (let i = 0; i < 100; i++) {
      const segs = Array.from({ length: int(g, 1, 3) }, () => {
        let seg = safeId(g);
        if (!seg || seg === '.' || seg === '..') seg = `m${seg}`;
        return seg;
      });
      const path = '/' + segs.join('/');
      const normalized = normalizeEndpointPath(site, path);
      assert.equal(normalized, path);
      assert.equal(normalizeEndpointPath(site, normalized), normalized);
      // Same-origin absolute URL resolves to the same root-relative path.
      assert.equal(normalizeEndpointPath(site, new URL(path, base).href), path);
    }
    for (const bad of ['//evil.example/x', 'https://evil.example/x', '/a/../b', '/a//b', '/a\\b', '/a?x=1',
      '/a#x', '/a%2e', 'relative', '', '/a\nb']) {
      assert.throws(() => normalizeEndpointPath(site, bad), undefined, `${site} ${bad}`);
    }
  }
  const badSites = ['http://example.test', 'https://user:pass@example.test', 'https://example.test/?x=1',
    'https://example.test/#x', 'https://example.test/a//b', 'https://example.test/v1', 'ftp://example.test', ''];
  for (const bad of badSites) assert.throws(() => normalizeSite(bad), undefined, bad);
});

test('property: namespaced id parser never throws and rejects malformed tokens', () => {
  const g = rng(0x1d5);
  const alphabet = 'abcXYZ012.-_~%:@# /\\?';
  for (let i = 0; i < 500; i++) {
    const raw = pick(g, ['model', 'x/y', 'm.1', '']);
    const kind = pick(g, ['g', 'k', 'x']);
    const token = Array.from({ length: int(g, 0, 12) }, () => pick(g, alphabet.split(''))).join('');
    const id = `${raw}@sub2api:${kind}${token}`;
    let parsed;
    assert.doesNotThrow(() => { parsed = io.parseNamespacedApiId(id); });
    if (parsed) {
      assert.equal(parsed.apiId, id);
      assert.equal(parsed.kind, kind);
      assert.ok(parsed.id.length > 0 && parsed.id.length <= 200);
    }
  }
  for (const bad of [null, undefined, 42, '', '@sub2api:x', 'a@sub2api:', 'a@sub2api:x1', 'a@sub2api:g%ZZ']) {
    assert.equal(io.parseNamespacedApiId(bad), null, String(bad));
  }
});

test('property: model requests replay identical bytes, drop stale framing and fail over in order', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const body = JSON.stringify({
    model: 'gpt-test',
    store: true,
    input: [
      { role: 'developer', content: '规则：不要改字节' },
      { role: 'user', content: '你好，世界 🌍 '.repeat(200) },
    ],
  });
  const site = 'https://api.example.test';
  const keys = [{ id: 1, key: 'key-1', usable: true, platform: 'openai', active: true },
    { id: 2, key: 'key-2', usable: true, platform: 'openai' }];
  const auth = { type: 'api', key: 'key-1', metadata: { site, protocol: 'responses', apiKeyId: 1, apiKeys: keys } };
  let calls = [];
  globalThis.fetch = async req => {
    const text = await req.text();
    calls.push({ auth: req.headers.get('authorization'), text, headers: { length: req.headers.get('content-length'), encoding: req.headers.get('content-encoding'), digest: req.headers.get('digest') } });
    if (calls.length === 1) return new Response('busy', { status: 503, headers: { 'content-encoding': 'gzip', digest: 'sha-256=stale' } });
    return new Response('ok', { status: 200 });
  };
  const response = await io.runModelRequest({ input: site + '/v1/responses', init: {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }, body,
  }, site, auth });
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map(c => c.auth), ['Bearer key-1', 'Bearer key-2'], 'candidate order preserved');
  assert.equal(calls.length, 2, 'each key attempted at most once');
  assert.equal(calls[0].text, calls[1].text, 'retry bytes are identical');
  const parsed = JSON.parse(calls[0].text);
  assert.equal(parsed.store, false);
  assert.ok(parsed.instructions.includes('规则：不要改字节'));
  assert.ok(parsed.input.some(i => i.content.includes('你好，世界 🌍')), 'multibyte UTF-8 preserved');
  for (const call of calls) {
    assert.equal(call.headers.length, null, 'stale content-length removed on rewrite');
    assert.equal(call.headers.encoding, null);
    assert.equal(call.headers.digest, null);
  }
  // An unchanged body must be forwarded byte for byte without JSON re-encoding.
  calls = [];
  const unchanged = JSON.stringify({ model: 'gpt-test', store: false, input: [{ role: 'user', content: 'x'.repeat(64) }] });
  globalThis.fetch = async req => { calls.push(await req.text()); return new Response('ok', { status: 200 }); };
  const ok = await io.runModelRequest({ input: site + '/v1/responses', init: {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: unchanged,
  }, site, auth });
  assert.equal(ok.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], unchanged);
});

test('property: beijingDate matches Intl Asia/Shanghai across decades of timestamps', () => {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
  const g = rng(0xbe1);
  for (let i = 0; i < 1000; i++) {
    const ms = int(g, 946684800000, 4102444800000); // 2000-01-01 .. 2100-01-01
    assert.equal(beijingDate(ms), fmt.format(new Date(ms)), String(ms));
    assert.equal(beijingDate(new Date(ms).toISOString()), fmt.format(new Date(ms)));
  }
  assert.equal(beijingDate('not a date'), '');
  // 2026-12-31 16:00 UTC is already 2027-01-01 in Beijing (UTC+8).
  assert.equal(beijingDate('2026-12-31T16:00:00.000Z'), '2027-01-01');
  assert.equal(beijingDate('2026-12-31T15:59:59.999Z'), '2026-12-31');
});

test('property: siteRegistry assigns unique provider ids and keeps an add slot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sub2api-registry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (let round = 0; round < 20; round++) {
    const g = rng(0x510 + round);
    const auth = {};
    const sites = Array.from({ length: int(g, 1, 6) }, (_, i) => `https://s${int(g, 1, 3)}.example`);
    sites.forEach((site, i) => {
      auth[`sub2api#${i}`] = { type: 'api', key: `direct-key-${i}`, metadata: {
        providerId: 'sub2api', site, protocol: 'openai', authMode: 'api-key', directKeyDigest: `digest-${i}`, email: `User${i}@Example.test`,
      } };
    });
    for (const [name, value] of [['plugin-auth.json', auth], ['plugin-providers.json', []], ['providers.json', { providers: [], groups: [] }]]) {
      await writeFile(join(dir, name), JSON.stringify(value));
    }
    const entries = await io.siteRegistry(dir);
    const ids = entries.map(e => e.providerId);
    assert.equal(new Set(ids).size, ids.length, 'provider ids are unique');
    assert.ok(entries.some(e => e.isAddSite), 'an add slot is always available');
    assert.ok(entries.filter(e => !e.isAddSite).every(e => e.site && e.records.length > 0));
    const fixed = entries.some(e => e.providerId === 'sub2api');
    if (auth['sub2api#0'] && fixed) assert.ok(entries.some(e => e.providerId === 'sub2api'));
    assert.ok(entries.every(e => e.providerId !== 'sub2api-add' || e.isAddSite));
  }
});
