import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as pluginModule from '../index.mjs';
import { _internal as pluginInternals } from '../index.mjs';
import { MODEL_DEFAULTS, modelPricesFromBilling } from '../models.mjs';

const ID = 'sub2api';
const SITE = 'https://api.example.test';
const EMAIL = 'person@example.test';
const PASSWORD = 'synthetic-password-not-real';
const ACCESS = 'synthetic.jwt.access.value';
const REFRESH = 'synthetic.jwt.refresh.value';
const MODEL_KEY = 'sk-synthetic-model-key-one';
const MODEL_KEY_TWO = 'sk-synthetic-model-key-two';
const KEY_NAME_SECRET = 'do-not-echo-key-name-SYNTHETIC';
const OFFICIAL_SUB2API_ICON = 'https://raw.githubusercontent.com/Wei-Shaw/sub2api/07309401b38b37b62a89d184bf4b4094eb3efc71/assets/logo.svg';

function envelope(data) {
  return new Response(JSON.stringify({ code: 0, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

function list(data) {
  return new Response(JSON.stringify({ object: 'list', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

function billingResponse(rate, ids) {
  const models = Object.fromEntries(ids.map(id => [id, {
    mode: 'token', bands: [{ through_context: null, token_prices: { default: { input: 0.000002, output: 0.00001 } } }],
  }]));
  return new Response(JSON.stringify({
    object: 'sub2api.key_billing', schema_version: 1, effective_rate_multiplier: rate,
    model_pricing: { version: 1, currency: 'USD', models },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function authData() {
  return {
    access_token: ACCESS,
    refresh_token: REFRESH,
    expires_in: 3600,
    token_type: 'Bearer',
    user: { id: 7, email: EMAIL, username: 'synthetic-user', role: 'user', balance: 0 }
  };
}

function keyItem(overrides = {}) {
  return {
    id: 11,
    key: MODEL_KEY,
    name: KEY_NAME_SECRET,
    status: 'active',
    quota: 0,
    quota_used: 0,
    expires_at: null,
    group: { platform: 'anthropic' },
    ...overrides
  };
}

function keysEnvelope(items) {
  return envelope({ items, total: items.length, page: 1, page_size: 100, pages: 1 });
}

function mockFetch(...items) {
  const original = globalThis.fetch;
  const calls = [], billingCalls = [], billingItems = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const isBilling = url.pathname.endsWith('/v1/sub2api/billing');
    const call = { input, init };
    if (isBilling) billingCalls.push(call); else calls.push(call);
    const queue = isBilling ? billingItems : items;
    if (!queue.length) {
      if (isBilling) return new Response('unsupported', { status: 404 });
      throw new Error('unexpected fetch');
    }
    const item = queue.shift();
    if (item instanceof Error) throw item;
    if (typeof item === 'function') return item(input, init);
    return item;
  };
  return {
    calls, billingCalls,
    billing(...responses) { billingItems.push(...responses); },
    restore() { globalThis.fetch = original; }
  };
}

async function hooks(input = {}) {
  const saves = [];
  const value = await pluginModule.default({
    client: { auth: { set: async (body) => { saves.push(body); } } },
    ...input
  });
  return { value, saves };
}

test('merged same-protocol models expose legacy namespaced ids only for recorded picks', () => {
  const sources = [
    { groupId: 1, groupName: 'One', npm: '@ai-sdk/openai', keyId: 99, items: [{ id: 'shared-model', name: 'Shared' }] },
    { groupId: 2, groupName: 'Two', npm: '@ai-sdk/openai', keyId: 22, items: [{ id: 'shared-model', name: 'Shared' }] },
  ];
  const plain = pluginInternals.catalogFromSources(sources, { apiUrl: 'https://api.example.test/v1' });
  assert.deepEqual(Object.keys(plain.models), ['shared-model']);
  const aliasId = 'shared-model@sub2api:g1:k99';
  const kept = pluginInternals.catalogFromSources(sources, { apiUrl: 'https://api.example.test/v1', legacyIds: [aliasId] });
  assert.deepEqual(Object.keys(kept.models).sort(), ['shared-model', aliasId]);
  assert.equal(kept.models[aliasId].api.id, aliasId);
  assert.deepEqual(kept.routes[aliasId], { id: 'shared-model', npm: '@ai-sdk/openai', keys: ['99', '22'] });
  assert.deepEqual(kept.routes['shared-model'], { id: 'shared-model', npm: '@ai-sdk/openai', keys: ['99', '22'] });

  const vanishedGroup = pluginInternals.catalogFromSources([
    { groupId: 2, groupName: 'Two', npm: '@ai-sdk/openai', keyId: 22, items: [{ id: 'shared-model', name: 'Shared' }] },
  ], { apiUrl: 'https://api.example.test/v1', legacyIds: [aliasId] });
  assert.equal(vanishedGroup.models[aliasId], undefined);
  assert.equal(vanishedGroup.routes[aliasId], undefined);
});

test('Sub2API billing quotes are multiplied into exact per-million token prices', () => {
  const info = {
    object: 'sub2api.key_billing', schema_version: 1, effective_rate_multiplier: 0.01,
    model_pricing: { version: 1, currency: 'USD', models: {
      'gpt-6.3-astra': { mode: 'token', bands: [
        { through_context: 272000, token_prices: { default: {
          input: 0.000002, output: 0.00001, cache_read: 0.0000001, cache_write: 0.0000025,
        } } },
        { through_context: null, token_prices: { default: {
          input: 0.000004, output: 0.00002, cache_read: 0.0000002, cache_write: 0.000005,
        } } },
      ] },
    } },
  };
  const prices = modelPricesFromBilling(info);
  const price = prices['gpt-6.3-astra'];
  assert.equal(price.input, 0.02);
  assert.equal(price.output, 0.1);
  assert.equal(price.cache.read, 0.001);
  assert.equal(price.cache.write, 0.025);
  assert.equal(price.tiers[0].above, 272000);
  assert.equal(price.tiers[0].input, 0.04);
  const cost = (8347 * price.input + 2465 * price.output + 53504 * price.cache.read) / 1_000_000;
  assert.equal(cost, 0.000466944);
});

test('Sub2API billing parser rejects unsupported or mismatched price contracts', () => {
  const base = {
    object: 'sub2api.key_billing', schema_version: 1, resolved_rate_multiplier: 0.5,
    applied_peak_multiplier: 2, peak_rate_enabled: true,
    model_pricing: { version: 1, currency: 'USD', models: {
      simple: { mode: 'token', bands: [{ through_context: null, token_prices: { default: { input: 1, output: 2 } } }] },
      timed: { mode: 'token', time_pricing: { periods: [] }, bands: [{ through_context: null, token_prices: { default: { input: 1, output: 2 } } }] },
      serviceTier: { mode: 'token', bands: [{ through_context: null, token_prices: {
        default: { input: 1, output: 2 }, priority: { input: 2, output: 3 },
      } }] },
      malformed: { mode: 'token', bands: [null] },
      perRequest: { mode: 'per_request', bands: [{ through_context: null, request_price: 0.01 }] },
    } },
  };
  const prices = modelPricesFromBilling(base);
  assert.equal(prices.simple.input, 1_000_000);
  assert.equal(prices.timed, undefined);
  assert.equal(prices.serviceTier, undefined);
  assert.equal(prices.malformed, undefined);
  assert.equal(prices.perRequest, undefined);
  assert.equal(modelPricesFromBilling({ ...base, schema_version: 2 }), null);
  assert.equal(modelPricesFromBilling({ ...base, model_pricing: { ...base.model_pricing, currency: 'CNY' } }), null);
});

test('catalog pricing is authoritative only when all model-serving groups agree', () => {
  const base = { input: 0.02, output: 0.1, cache: { read: 0.001, write: 0.025 } };
  const sources = [1, 2].map((groupId) => ({
    groupId, groupName: `Group ${groupId}`, npm: '@ai-sdk/openai', keyId: groupId,
    pricingKnown: true, prices: { shared: base }, items: [{ id: 'shared' }],
  }));
  const agreed = pluginInternals.catalogFromSources(sources);
  assert.deepEqual(agreed.models.shared.cost, base);
  assert.equal(agreed.models.shared.costOverridesCatalog, true);

  const mixed = pluginInternals.catalogFromSources([
    ...sources.slice(0, 1),
    { ...sources[1], prices: { shared: { ...base, input: 0.04 } } },
  ]);
  assert.equal(mixed.models.shared.cost, undefined);
  assert.equal(mixed.models.shared.costOverridesCatalog, undefined);
});

test('index exports only the default factory and a non-callable _internal helper object', () => {
  assert.equal(typeof pluginModule.default, 'function');
  assert.equal(typeof pluginInternals, 'object');
  assert.deepEqual(Object.keys(pluginModule).sort(), ['_internal', 'default']);
  assert.equal(pluginModule._internal.MODEL_DEFAULTS, MODEL_DEFAULTS);
});

test('Magpie marketplace and provider icons use the pinned official Sub2API logo', async () => {
  const packageJSON = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJSON.magpie.icon, OFFICIAL_SUB2API_ICON);
  const { value } = await hooks();
  assert.equal(value.auth.icon, OFFICIAL_SUB2API_ICON);
});

test('own-plugin spec matching accepts both repository names and rejects forks', () => {
  assert.equal(pluginInternals.ownPluginSpec('github:wyf9661/magpie-sub2api'), true);
  assert.equal(pluginInternals.ownPluginSpec('github:wyf9661/magpie-sub2api#feature/refactor'), true);
  assert.equal(pluginInternals.ownPluginSpec('github:wyf9661/magpie-sub2api-at'), true);
  assert.equal(pluginInternals.ownPluginSpec('github:wyf9661/magpie-sub2api-at#dd6805e'), true);
  assert.equal(pluginInternals.ownPluginSpec('github:wyf9661/magpie-sub2api-fork#abc'), false);
  assert.equal(pluginInternals.ownPluginSpec('github:other/magpie-sub2api#abc'), false);
  assert.equal(pluginInternals.ownPluginSpec(''), false);
});

test('config adds only the sentinel Sub2API provider and preserves user config', async () => {
  const { value } = await hooks();
  const fresh = { provider: { other: { name: 'Keep me' } } };
  value.config(fresh);
  assert.deepEqual(fresh.provider.other, { name: 'Keep me' });
  assert.equal(fresh.provider[ID].name, 'Sub2API');
  assert.equal(fresh.provider[ID].npm, '@ai-sdk/openai-compatible');
  assert.equal(fresh.provider[ID].api, 'https://sub2api.invalid/v1');
  assert.deepEqual(fresh.provider[ID].models, {});
  assert.equal(Object.keys(fresh.provider[ID].models).length, 0);

  const existing = {
    provider: { [ID]: { name: 'Mine', npm: 'custom', api: 'https://mine.invalid/v1', models: { keep: { name: 'keep' } } } }
  };
  value.config(existing);
  assert.deepEqual(existing.provider[ID], {
    name: 'Mine', npm: 'custom', api: 'https://mine.invalid/v1', models: { keep: { name: 'keep' } }
  });
});

test('auth method is read-only and has no auth.models hook', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  assert.equal(method.type, 'api');
  assert.equal(method.keyless, true);
  assert.deepEqual(method.prompts.map((prompt) => prompt.key), ['site', 'siteName', 'email', 'password', 'operation', 'protocol']);
  assert.deepEqual(method.prompts[4].options.map((option) => option.value), ['read']);
  const select = method.prompts[5];
  assert.equal(select.type, 'select');
  assert.deepEqual(select.options.map((option) => option.value), ['auto', 'responses', 'messages', 'chat']);
  assert.equal(typeof method.ask, 'function');
  assert.equal(value.auth.models, undefined);
  assert.equal(typeof value.provider.models, 'function');
});

test('direct API key sign-in stores one key and never probes panel or check-in endpoints', async () => {
  const { value } = await hooks();
  const method = value.auth.methods.find(item => item.label === 'API Key 直连');
  assert.ok(method);
  const secret = 'sk-direct-fixture-secret';
  const q = mockFetch(list([{ id: 'direct-model', name: 'Direct Model' }]));
  try {
    const result = await method.authorize({ site: SITE, apiKey: secret, accountName: 'Direct A', protocol: 'responses' });
    assert.equal(result.type, 'success');
    assert.equal(result.key, secret);
    assert.equal(result.metadata.accountName, 'Direct A');
    assert.equal(result.metadata.authMode, 'api-key');
    assert.equal(JSON.stringify(result.metadata).includes(secret), false);
    assert.deepEqual(q.calls.map(call => new URL(String(call.input)).pathname), ['/v1/models']);
    assert.deepEqual(await value.auth.usage(async () => result, {}, {}), {
      user: 'Direct A', plan: 'API Key 直连', windows: [
        { name: '累计用量', display: '本机用量记录不可用' },
        { name: '今日消费', display: '本机用量记录不可用' },
      ],
    });
    assert.equal((await value.auth.checkin(async () => result, {}, {})).outcome, 'inactive');
  } finally { q.restore(); }
});

test('auth method asks for the site display name and preserves it through provider config', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  const first = await method.ask({ site: SITE, email: EMAIL, password: PASSWORD, operation: 'read', protocol: 'auto' });
  assert.equal(first.key, 'siteName');
  assert.equal((await method.ask({ site: SITE, siteName: '  ', email: EMAIL, password: PASSWORD, operation: 'read', protocol: 'auto' })), null);
  const prompt = method.prompts.find((item) => item.key === 'siteName');
  const rejected = prompt.validate('x'.repeat(121));
  assert.match(rejected, /120/);
  assert.equal(prompt.validate(EMAIL), undefined);
  assert.equal(method.prompts.find((item) => item.key === 'email').validate(EMAIL), undefined);
});

test('authorize logs in then auto-selects an owned key and returns the model key without saving', async () => {
  const { value, saves } = await hooks();
  const q = mockFetch(envelope(authData()), keysEnvelope([keyItem()]));
  try {
    const result = await value.auth.methods[0].authorize({
      site: SITE, siteName: 'My Site', email: EMAIL, password: PASSWORD, protocol: 'auto'
    }, {});
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.siteName, 'My Site');
    assert.equal(result.key, MODEL_KEY);
    assert.equal(result.metadata.accessToken, ACCESS);
    assert.equal(result.metadata.refreshToken, REFRESH);
    assert.equal(result.metadata.password, PASSWORD);
    assert.equal(result.metadata.apiKeyId, 11);
    assert.equal(result.metadata.apiPlatform, 'anthropic');
    assert.equal(result.metadata.protocol, 'auto');
    assert.equal(result.metadata.apiKeyName, undefined);
    assert.ok(!JSON.stringify(result.metadata).includes(KEY_NAME_SECRET));
    assert.equal(q.calls.length, 2);
    assert.equal(String(q.calls[0].input), `${SITE}/api/v1/auth/login`);
    assert.equal(String(q.calls[1].input), `${SITE}/api/v1/keys?page=1&page_size=100`);
    assert.ok(!q.calls.some((call) => String(call.input).includes('/v1/models')));
    assert.equal(saves.length, 0);
  } finally { q.restore(); }
});

test('same email on two sites signs in with the raw email but distinct qualified host identities', async () => {
  const { value } = await hooks();
  const siteOne = 'https://one.example.test', siteTwo = 'https://two.example.test';
  const q = mockFetch(
    envelope(authData()), keysEnvelope([keyItem()]),
    envelope(authData()), keysEnvelope([keyItem()])
  );
  try {
    const method = value.auth.methods[0];
    const one = await method.authorize({ site: siteOne, email: EMAIL, password: PASSWORD, protocol: 'auto' }, {});
    const two = await method.authorize({ site: siteTwo, email: EMAIL, password: PASSWORD, protocol: 'auto' }, {});
    assert.equal(one.type, 'success');
    assert.equal(two.type, 'success');
    assert.equal(one.metadata.loginEmail, EMAIL);
    assert.equal(two.metadata.loginEmail, EMAIL);
    assert.equal(one.metadata.email, `${EMAIL} · ${siteOne}`);
    assert.equal(two.metadata.email, `${EMAIL} · ${siteTwo}`);
    assert.notEqual(one.metadata.email, two.metadata.email);
    assert.deepEqual(JSON.parse(q.calls[0].init.body), { email: EMAIL, password: PASSWORD });
    assert.deepEqual(JSON.parse(q.calls[2].init.body), { email: EMAIL, password: PASSWORD });
  } finally { q.restore(); }
});

test('authorize fails before success when key reading fails, with no raw key or name echo', async () => {
  const { value } = await hooks();
  const q = mockFetch(
    envelope(authData()),
    envelope({ items: [keyItem({ key: 'sk-****masked' })], total: 1, page: 1, page_size: 100, pages: 1 })
  );
  try {
    const result = await value.auth.methods[0].authorize({
      site: SITE, email: EMAIL, password: PASSWORD, protocol: 'auto'
    }, {});
    assert.equal(result.type, 'failed');
    assert.ok(!result.error.includes(KEY_NAME_SECRET));
    assert.ok(!result.error.includes('****'));
    assert.equal(q.calls.length, 2);
  } finally { q.restore(); }
});

test('protocol mapping covers auto groups and explicit choices', () => {
  const p = pluginInternals.protocolNpm;
  assert.equal(p('auto', 'anthropic'), '@ai-sdk/anthropic');
  assert.equal(p('auto', 'openai'), '@ai-sdk/openai');
  assert.equal(p('auto', 'grok'), '@ai-sdk/openai');
  assert.equal(p('auto', 'custom-relay'), '@ai-sdk/openai-compatible');
  assert.equal(p('auto', ''), '@ai-sdk/openai-compatible');
  assert.equal(p('messages', 'openai'), '@ai-sdk/anthropic');
  assert.equal(p('responses', 'anthropic'), '@ai-sdk/openai');
  assert.equal(p('chat', 'anthropic'), '@ai-sdk/openai-compatible');
  assert.equal(p('bogus', 'openai'), '@ai-sdk/openai');
});

test('provider.models fetches /v1/models with the model key and builds per-account catalog', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: { site: SITE, email: EMAIL, password: PASSWORD, protocol: 'messages', apiPlatform: 'openai' }
  };
  const q = mockFetch(list([
    { id: 'claude-synthetic', name: 'Claude synthetic', context_length: 123456, max_output_tokens: 4096 },
    { id: 'gpt-synthetic', context_length: '999999', max_tokens: null },
    { id: 'window-only', context_window: 500000 },
    { id: '__proto__' }, { id: 'constructor' }, { id: 'prototype' }, { id: '' }, {},
  ]));
  try {
    const models = await value.provider.models({ models: { stale: { name: 'stale' } } }, { auth });
    assert.equal(Object.getPrototypeOf(models), null);
    assert.deepEqual(Object.keys(models).sort(), ['claude-synthetic', 'gpt-synthetic', 'window-only']);
    const claude = models['claude-synthetic'];
    assert.equal(claude.id, 'claude-synthetic');
    assert.equal(claude.api.url, `${SITE}/v1`);
    assert.equal(claude.api.id, 'claude-synthetic');
    assert.equal(claude.api.npm, '@ai-sdk/anthropic');
    assert.deepEqual(claude.limit, { context: 123456, output: 4096 });
    assert.equal(claude.capabilities.toolcall, true);
    assert.equal(claude.capabilities.reasoning, true);
    assert.equal(claude.tool_call, true);
    assert.equal(claude.reasoning, true);
    assert.equal(claude.cost, undefined);
    assert.equal(models['gpt-synthetic'].limit, undefined);
    assert.deepEqual(models['window-only'].limit, { context: 500000 });
    assert.equal(q.calls.length, 1);
    assert.equal(String(q.calls[0].input), `${SITE}/v1/models`);
    assert.equal(q.calls[0].init.headers.authorization, `Bearer ${MODEL_KEY}`);
  } finally { q.restore(); }
});

test('provider.models applies an upstream API-key tariff and effective group multiplier', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, apiKeyId: 11,
      apiKeys: [{ id: 11, key: MODEL_KEY, usable: true, unlimited: true, groupId: 3, groupName: 'standard' }],
    },
  };
  const q = mockFetch(list([{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }]));
  q.billing(new Response(JSON.stringify({
    object: 'sub2api.key_billing', schema_version: 1, effective_rate_multiplier: 0.01,
    model_pricing: { version: 1, currency: 'USD', models: {
      'gpt-6.3-astra': { mode: 'token', bands: [{ through_context: null, token_prices: { default: {
        input: 0.000002, output: 0.00001, cache_read: 0.0000001, cache_write: 0.0000025,
      } } }] },
    } },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  try {
    const models = await value.provider.models({}, { auth });
    const model = models['gpt-6.3-astra'];
    assert.equal(model.cost.input, 0.02);
    assert.equal(model.cost.output, 0.1);
    assert.equal(model.cost.cache.read, 0.001);
    assert.equal(model.costOverridesCatalog, true);
    assert.equal(q.calls.length, 1);
    assert.equal(q.billingCalls.length, 1);
    assert.equal(new URL(q.billingCalls[0].input).pathname, '/v1/sub2api/billing');
    assert.equal(new URL(q.billingCalls[0].input).searchParams.get('include'), 'model_pricing');
    assert.equal(new URL(q.billingCalls[0].input).searchParams.get('models'), 'gpt-6.3-astra');
    assert.equal(q.billingCalls[0].init.headers.authorization, `Bearer ${MODEL_KEY}`);
  } finally { q.restore(); }
});

test('API Key direct accounts read pricing with the model Key without panel credentials', async () => {
  const { value } = await hooks();
  const auth = { type: 'api', key: MODEL_KEY, metadata: { site: SITE, authMode: 'api-key' } };
  const q = mockFetch(list([{ id: 'direct-model', name: 'Direct Model' }]));
  q.billing(new Response(JSON.stringify({
    object: 'sub2api.key_billing', schema_version: 1, effective_rate_multiplier: 0.25,
    model_pricing: { version: 1, currency: 'USD', models: {
      'direct-model': { mode: 'token', bands: [{ through_context: null, token_prices: { default: { input: 0.000004, output: 0.00002 } } }] },
    } },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  try {
    const models = await value.provider.models({}, { auth });
    assert.equal(models['direct-model'].cost.input, 1);
    assert.equal(models['direct-model'].cost.output, 5);
    assert.equal(q.billingCalls.length, 1);
    assert.equal(q.billingCalls[0].init.headers.authorization, `Bearer ${MODEL_KEY}`);
  } finally { q.restore(); }
});

test('provider.models batches pricing at the upstream limit and rejects mixed-rate snapshots', async () => {
  const { value } = await hooks();
  const ids = Array.from({ length: 65 }, (_, i) => `model-${i}`);
  const auth = { type: 'api', key: MODEL_KEY, metadata: { site: SITE } };
  const q = mockFetch(list(ids.map(id => ({ id }))));
  q.billing(billingResponse(0.01, ids.slice(0, 64)), billingResponse(0.01, ids.slice(64)));
  try {
    const models = await value.provider.models({}, { auth });
    assert.equal(models['model-0'].cost.input, 0.02);
    assert.equal(models['model-64'].cost.input, 0.02);
    const batches = q.billingCalls.map(call => new URL(call.input).searchParams.get('models').split(','));
    assert.deepEqual(batches.map(batch => batch.length), [64, 1]);
  } finally { q.restore(); }

  const mixed = mockFetch(list(ids.map(id => ({ id }))));
  mixed.billing(billingResponse(0.01, ids.slice(0, 64)), billingResponse(0.02, ids.slice(64)));
  try {
    const models = await value.provider.models({}, { auth });
    assert.equal(models['model-0'].cost, undefined);
    assert.equal(models['model-64'].cost, undefined);
  } finally { mixed.restore(); }
});

test('provider.models rejects wrong envelopes and fetch failures instead of advertising fallbacks', async () => {
  const { value } = await hooks();
  const auth = { type: 'api', key: MODEL_KEY, metadata: { site: SITE } };
  for (const response of [
    envelope({ items: [{ id: 'web-shape' }] }),
    new Response(JSON.stringify({ code: 1, message: 'bad' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    new Response('nope', { status: 500 })
  ]) {
    const q = mockFetch(response);
    try {
      await assert.rejects(value.provider.models({ models: { stale: {} } }, { auth }), (error) => {
        assert.equal(error.message, 'Sub2API 模型列表读取失败');
        assert.ok(!error.message.includes(MODEL_KEY));
        return true;
      });
      assert.equal(q.calls.length, 1);
    } finally { q.restore(); }
  }
  const empty = mockFetch(envelope([]));
  try {
    assert.deepEqual(await value.provider.models({ models: { stale: {} } }, { auth }), {});
    assert.equal(empty.calls.length, 1);
  } finally { empty.restore(); }
  const multi = {
    ...auth,
    key: MODEL_KEY,
    metadata: {
      ...auth.metadata,
      apiKeys: [
        { id: 1, key: MODEL_KEY, usable: true },
        { id: 2, key: MODEL_KEY_TWO, usable: true },
      ],
      apiKeyId: 1,
    },
  };
  const partial = mockFetch(envelope([]), new Response('temporary failure', { status: 503 }));
  try {
    await assert.rejects(value.provider.models({ models: { stale: {} } }, { auth: multi }), /模型列表读取失败/);
    assert.equal(partial.calls.length, 2);
  } finally { partial.restore(); }
  const invalid = mockFetch(envelope([{}]));
  try {
    await assert.rejects(value.provider.models({ models: { stale: {} } }, { auth }), /模型列表读取失败/);
  } finally { invalid.restore(); }
  const invalidPath = mockFetch();
  try {
    await assert.rejects(value.provider.models({ models: { stale: {} } }, {
      auth: { ...auth, metadata: { ...auth.metadata, modelsPath: 'https://evil.example.test/models' } },
    }), /模型列表读取失败/);
    assert.equal(invalidPath.calls.length, 0);
  } finally { invalidPath.restore(); }
  assert.deepEqual(await value.provider.models({ models: { stale: {} } }, { auth: null }), {});
  const q = mockFetch();
  try {
    await assert.rejects(value.provider.models({}, { auth: { metadata: { site: SITE }, key: '' } }), /模型 Key/);
    assert.equal(q.calls.length, 0);
  } finally { q.restore(); }
});

test('loader reads getAuth per request and passes a long model response through untouched', async () => {
  const { value } = await hooks();
  let current = {
    type: 'api', key: MODEL_KEY,
    metadata: { site: SITE, email: EMAIL, password: PASSWORD, accessToken: ACCESS }
  };
  const getAuth = async () => current;
  const loader = await value.auth.loader(getAuth);
  assert.equal(loader.baseURL, `${SITE}/v1`);
  assert.equal(loader.apiKey, MODEL_KEY);

  current = { ...current, key: MODEL_KEY_TWO };
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('x'.repeat(3 * 1024 * 1024)));
      controller.close();
    }
  });
  const upstream = new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const q = mockFetch(upstream);
  try {
    const request = new Request(`${SITE}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'synthetic', stream: true }),
      headers: {
        'content-type': 'application/json',
        cookie: 'synthetic-cookie-value',
        'x-api-key': 'synthetic-web-key',
        'proxy-authorization': 'synthetic-proxy'
      }
    });
    const result = await loader.fetch(request);
    assert.equal(result, upstream);
    assert.equal(result.bodyUsed, false);
    assert.equal(q.calls.length, 1);
    const sent = q.calls[0].input;
    assert.ok(sent instanceof Request);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.redirect, 'error');
    assert.equal(sent.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.equal(sent.headers.get('cookie'), null);
    assert.equal(sent.headers.get('x-api-key'), null);
    assert.equal(sent.headers.get('proxy-authorization'), null);
    assert.ok(!JSON.stringify([...sent.headers]).includes(PASSWORD));
    assert.ok(!JSON.stringify([...sent.headers]).includes(ACCESS));
    assert.deepEqual(JSON.parse(await sent.text()), { model: 'synthetic', stream: true });
  } finally { q.restore(); }
});

test('loader preserves method/body override semantics and rejects cross-site, hash and dot targets', async () => {
  const { value } = await hooks();
  const auth = { type: 'api', key: MODEL_KEY, metadata: { site: SITE, accessToken: ACCESS } };
  const loader = await value.auth.loader(async () => auth);
  let q = mockFetch(new Response('ok'));
  try {
    const base = new Request(`${SITE}/v1/chat/completions`, { method: 'POST', body: 'old' });
    const result = await loader.fetch(base, { method: 'PUT', body: 'new-body', headers: { 'x-extra': 'kept' } });
    assert.equal(await result.text(), 'ok');
    const sent = q.calls[0].input;
    assert.equal(sent.method, 'PUT');
    assert.equal(await sent.text(), 'new-body');
    assert.equal(sent.headers.get('x-extra'), 'kept');
  } finally { q.restore(); }

  for (const target of [
    'https://evil.test/v1/models',
    `${SITE}/other/v1/models`,
    `${SITE}/v1/../admin`,
    `${SITE}/v1/%2e%2e/admin`,
    `${SITE}/v1/models#fragment`,
    `https://user:${PASSWORD}@api.example.test/v1/models`
  ]) {
    q = mockFetch();
    try {
      const response = await loader.fetch(target);
      assert.ok(response.status === 400 || response.status === 403);
      assert.equal(q.calls.length, 0);
    } finally { q.restore(); }
  }
});

test('provider.models merges every saved key and namespaces models whose groups use different protocols', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, email: EMAIL, protocol: 'auto', apiKeyId: 11,
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One', unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 2, groupName: 'Group Two', unlimited: true, remaining: 0 }
      ]
    }
  };
  const q = mockFetch(
    list([
      { id: 'claude-only', name: 'Claude Only', context_length: 100000 },
      { id: 'shared-model', name: 'Shared Model', max_output_tokens: 4096 }
    ]),
    list([
      { id: 'gpt-only', name: 'GPT Only' },
      { id: 'shared-model', name: 'Shared Model', context_length: 222222 }
    ])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models).sort(), [
      'claude-only', 'gpt-only', 'shared-model@sub2api:g1:k11', 'shared-model@sub2api:g2:k22'
    ]);
    assert.equal(models['claude-only'].api.id, 'claude-only');
    assert.equal(models['claude-only'].api.npm, '@ai-sdk/anthropic');
    assert.equal(models['gpt-only'].api.id, 'gpt-only');
    assert.equal(models['gpt-only'].api.npm, '@ai-sdk/openai');
    const sharedMessages = models['shared-model@sub2api:g1:k11'];
    const sharedResponses = models['shared-model@sub2api:g2:k22'];
    assert.equal(sharedMessages.api.id, 'shared-model@sub2api:g1:k11');
    assert.equal(sharedResponses.api.id, 'shared-model@sub2api:g2:k22');
    assert.equal(sharedMessages.api.npm, '@ai-sdk/anthropic');
    assert.equal(sharedResponses.api.npm, '@ai-sdk/openai');
    assert.equal(sharedMessages.name, 'Shared Model · 分组 Group One');
    assert.equal(sharedResponses.name, 'Shared Model · 分组 Group Two');
    assert.notEqual(sharedMessages.name, sharedResponses.name);
    assert.deepEqual(sharedMessages.limit, { output: 4096 });
    assert.deepEqual(sharedResponses.limit, { context: 222222 });
    assert.equal(q.calls.length, 2);
    const keys = q.calls.map((call) => call.init.headers.authorization).sort();
    assert.deepEqual(keys, [`Bearer ${MODEL_KEY}`, `Bearer ${MODEL_KEY_TWO}`].sort());
  } finally { q.restore(); }
});

test('loader decodes a group namespace, strips it from the body and uses that group key', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, email: EMAIL, protocol: 'auto', apiKeyId: 11,
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 2, unlimited: true, remaining: 0 }
      ],
      modelRoutes: {
        'shared-model@sub2api:g2': { id: 'shared-model', npm: '@ai-sdk/openai', keys: ['22'] }
      }
    }
  };
  const loader = await value.auth.loader(async () => auth);
  const q = mockFetch(new Response('ok'));
  try {
    const request = new Request(`${SITE}/v1/responses`, {
      method: 'POST',
      body: JSON.stringify({ model: 'shared-model@sub2api:g2', input: 'hello' }),
      headers: { 'content-type': 'application/json', 'x-api-key': 'stale-key', 'proxy-authorization': 'stale-proxy' }
    });
    const result = await loader.fetch(request);
    assert.equal(await result.text(), 'ok');
    const sent = q.calls[0].input;
    assert.equal(sent.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.equal(sent.headers.get('x-api-key'), null);
    assert.equal(sent.headers.get('proxy-authorization'), null);
    assert.deepEqual(JSON.parse(await sent.text()), { model: 'shared-model', input: 'hello' });
  } finally { q.restore(); }
});

test('loader rejects a namespaced model whose group protocol does not match the request path', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, accessToken: ACCESS, protocol: 'auto',
      apiKeys: [{ id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 2, unlimited: true, remaining: 0 }],
      modelRoutes: {
        'shared-model@sub2api:g2': { id: 'shared-model', npm: '@ai-sdk/anthropic', keys: ['22'] }
      }
    }
  };
  const loader = await value.auth.loader(async () => auth);
  const q = mockFetch();
  try {
    const request = new Request(`${SITE}/v1/responses`, {
      method: 'POST',
      body: JSON.stringify({ model: 'shared-model@sub2api:g2' })
    });
    const result = await loader.fetch(request);
    assert.equal(result.status, 404);
    assert.equal(q.calls.length, 0);
  } finally { q.restore(); }
});

test('auth method exposes no key-management interaction and production paths only read keys', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  assert.deepEqual(method.prompts.map((prompt) => prompt.key), ['site', 'siteName', 'email', 'password', 'operation', 'protocol']);
  assert.deepEqual(method.prompts[4].options.map((option) => option.value), ['read']);
  assert.equal(await method.ask({ site: SITE, siteName: '', email: EMAIL, password: PASSWORD, operation: 'read', protocol: 'auto' }), null);

  const q = mockFetch(
    envelope(authData()), keysEnvelope([keyItem()]),
    keysEnvelope([keyItem()]), list([{ id: 'fixture-model', name: 'Fixture Model' }]),
    envelope({ email: EMAIL, username: 'synthetic-user', balance: 2.5 }),
    envelope({ enabled: false, checked_in_today: false, reward_min: 0, reward_max: 0 })
  );
  try {
    const authorized = await method.authorize({
      site: SITE, email: EMAIL, password: PASSWORD, protocol: 'auto', operation: 'read'
    }, {});
    assert.equal(authorized.type, 'success');
    assert.equal(authorized.key, MODEL_KEY);
    const models = await value.provider.models({}, { auth: authorized });
    assert.equal(models['fixture-model'].id, 'fixture-model');
    const usage = await value.auth.usage(async () => authorized, {}, {});
    assert.equal(usage.balance, '$2.50');
    const checkin = await value.auth.checkin(async () => authorized, {}, {});
    assert.equal(checkin.outcome, 'ineligible');

    const keyCalls = q.calls.filter((call) => {
      const url = new URL(String(call.input));
      return url.pathname === '/api/v1/keys' || url.pathname.startsWith('/api/v1/keys/');
    });
    assert.equal(keyCalls.length, 2);
    assert.ok(keyCalls.every((call) => call.init.method === 'GET'));
    assert.ok(q.calls.every((call) => call.init.method !== 'DELETE' || !String(call.input).includes('/api/v1/keys')));
    assert.ok(q.calls.every((call) => call.init.method !== 'POST' || !String(call.input).includes('/api/v1/keys')));
    assert.ok(!q.calls.some((call) => String(call.input).includes('/api/v1/groups')));
  } finally { q.restore(); }
});

test('AT login saves validated custom endpoints and rotated access/refresh tokens', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[1];
  const askBase = { site: SITE, siteName: '', accessToken: ACCESS, refreshToken: REFRESH, protocol: 'auto' };
  assert.equal((await method.ask(askBase)).key, 'usagePath');
  assert.equal((await method.ask({ ...askBase, usagePath: '' })).key, 'checkinSite');
  assert.equal((await method.ask({ ...askBase, usagePath: '', checkinSite: '' })).key, 'checkinStatusPath');
  assert.equal((await method.ask({ ...askBase, usagePath: '', checkinSite: '', checkinStatusPath: '' })).key, 'checkinClaimPath');
  assert.equal(await method.ask({ ...askBase, usagePath: '', checkinSite: '', checkinStatusPath: '', checkinClaimPath: '' }), null);

  const rotatedAccess = 'synthetic-access-token-rotated';
  const rotatedRefresh = 'synthetic-refresh-token-rotated';
  const q = mockFetch(
    new Response(JSON.stringify({ code: 1, message: 'expired' }), { status: 401, headers: { 'content-type': 'application/json' } }),
    envelope({ access_token: rotatedAccess, refresh_token: rotatedRefresh, expires_in: 3600, token_type: 'Bearer' }),
    envelope({ email: EMAIL, username: 'synthetic-user', balance: 0 }),
    keysEnvelope([keyItem()])
  );
  try {
    const result = await method.authorize({
      ...askBase, siteName: 'Token Site', usagePath: `${SITE}/wallet/custom`,
      checkinSite: 'https://checkin.example.test/',
      checkinStatusPath: '/v2/checkin/status', checkinClaimPath: '/v2/checkin/claim'
    }, {});
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.siteName, 'Token Site');
    assert.equal(result.metadata.accessToken, rotatedAccess);
    assert.equal(result.metadata.refreshToken, rotatedRefresh);
    assert.equal(result.metadata.usagePath, '/wallet/custom');
    assert.equal(result.metadata.checkinSite, 'https://checkin.example.test');
    assert.equal(result.metadata.checkinStatusPath, '/v2/checkin/status');
    assert.equal(result.metadata.checkinClaimPath, '/v2/checkin/claim');
    assert.equal(q.calls[1].init.method, 'POST');
    assert.equal(String(q.calls[1].input), `${SITE}/api/v1/auth/refresh`);
    assert.equal(q.calls[2].init.headers.authorization, `Bearer ${rotatedAccess}`);
    assert.equal(q.calls[3].init.headers.authorization, `Bearer ${rotatedAccess}`);
  } finally { q.restore(); }
});

test('invalid custom endpoint fails locally without exposing credentials', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[1];
  const q = mockFetch();
  try {
    const result = await method.authorize({
      site: SITE, accessToken: ACCESS, refreshToken: REFRESH, protocol: 'auto',
      usagePath: `https://evil.example.test/${ACCESS}`
    }, {});
    assert.equal(result.type, 'failed');
    for (const secret of [ACCESS, REFRESH, PASSWORD, MODEL_KEY]) assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(q.calls.length, 0);
    const insecureCheckinSite = await method.authorize({
      site: SITE, accessToken: ACCESS, refreshToken: REFRESH, protocol: 'auto',
      checkinSite: 'http://checkin.example.test'
    }, {});
    assert.equal(insecureCheckinSite.type, 'failed');
    const crossOriginCheckinPath = await method.authorize({
      site: SITE, accessToken: ACCESS, refreshToken: REFRESH, protocol: 'auto',
      checkinSite: 'https://checkin.example.test',
      checkinStatusUrl: `${SITE}/v2/checkin/status`
    }, {});
    assert.equal(crossOriginCheckinPath.type, 'failed');
    assert.equal(q.calls.length, 0);
  } finally { q.restore(); }
});

test('loader falls back to the group encoded in the API id without a stored route map', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, accessToken: ACCESS, protocol: 'auto',
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 2, unlimited: true, remaining: 0 }
      ]
    }
  };
  const loader = await value.auth.loader(async () => auth);
  const q = mockFetch(new Response('ok'));
  try {
    const request = new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'gpt-synthetic@sub2api:g2', messages: [] })
    });
    await loader.fetch(request);
    const sent = q.calls[0].input;
    assert.equal(sent.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.deepEqual(JSON.parse(await sent.text()), { model: 'gpt-synthetic', messages: [] });
  } finally { q.restore(); }
});

test('loader uses the key encoded after the group when same-group keys list different models', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto',
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 1, unlimited: true, remaining: 0, active: true },
        { id: 12, key: MODEL_KEY_TWO, platform: 'openai', groupId: 1, unlimited: true, remaining: 0 }
      ]
    }
  };
  const loader = await value.auth.loader(async () => auth);
  const q = mockFetch(new Response('ok'));
  try {
    const request = new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'model-b@sub2api:g1:k12', input: 'x' })
    });
    await loader.fetch(request);
    const sent = q.calls[0].input;
    assert.equal(sent.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.deepEqual(JSON.parse(await sent.text()), { model: 'model-b', input: 'x' });
  } finally { q.restore(); }
});

test('provider.models keeps same-group keys per model in the plain model route', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto',
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 1, unlimited: true, remaining: 0, active: true },
        { id: 12, key: MODEL_KEY_TWO, platform: 'openai', groupId: 1, unlimited: true, remaining: 0 }
      ]
    }
  };
  const q = mockFetch(list([{ id: 'model-a', name: 'Model A' }]), list([{ id: 'model-b', name: 'Model B' }]));
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models).sort(), ['model-a', 'model-b']);
    assert.equal(models['model-a'].api.id, 'model-a');
    assert.equal(models['model-b'].api.id, 'model-b');
    assert.equal(models['model-a'].name, 'Model A');
    assert.equal(models['model-b'].name, 'Model B');
  } finally { q.restore(); }
});

test('colliding model names are group-labelled while API ids and routes stay distinct', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto', apiKeyId: 11,
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One', unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 2, groupName: 'Group Two', unlimited: true, remaining: 0 }
      ]
    }
  };
  const q = mockFetch(
    list([{ id: 'shared-model', name: 'Shared Model' }]),
    list([{ id: 'shared-model', name: 'Shared Model' }]),
    new Response('one'),
    new Response('two')
  );
  try {
    const models = await value.provider.models({}, { auth });
    const messagesId = 'shared-model@sub2api:g1:k11';
    const responsesId = 'shared-model@sub2api:g2:k22';
    assert.deepEqual(Object.keys(models).sort(), [messagesId, responsesId]);
    assert.equal(models[messagesId].api.id, messagesId);
    assert.equal(models[responsesId].api.id, responsesId);
    assert.equal(models[messagesId].api.npm, '@ai-sdk/anthropic');
    assert.equal(models[responsesId].api.npm, '@ai-sdk/openai');
    assert.equal(models[messagesId].name, 'Shared Model · 分组 Group One');
    assert.equal(models[responsesId].name, 'Shared Model · 分组 Group Two');
    assert.notEqual(models[messagesId].name, models[responsesId].name);

    const loader = await value.auth.loader(async () => auth);
    const first = await loader.fetch(new Request(`${SITE}/v1/messages`, {
      method: 'POST', body: JSON.stringify({ model: messagesId, messages: [] })
    }));
    const second = await loader.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: responsesId, input: 'x' })
    }));
    assert.equal(await first.text(), 'one');
    assert.equal(await second.text(), 'two');
    assert.equal(q.calls[2].input.headers.get('authorization'), `Bearer ${MODEL_KEY}`);
    assert.equal(q.calls[3].input.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.deepEqual(JSON.parse(await q.calls[2].input.text()), { model: 'shared-model', messages: [] });
    assert.deepEqual(JSON.parse(await q.calls[3].input.text()), { model: 'shared-model', input: 'x' });
  } finally { q.restore(); }
});

test('loader enforces the configured site path prefix and fails missing keys/upstreams locally', async () => {
  const { value } = await hooks();
  const prefixed = { type: 'api', key: MODEL_KEY, metadata: { site: `${SITE}/tenant`, accessToken: ACCESS } };
  let loader = await value.auth.loader(async () => prefixed);
  let q = mockFetch(new Response('ok'));
  try {
    const allowed = await loader.fetch(`${SITE}/tenant/v1/models`);
    assert.equal(await allowed.text(), 'ok');
    const rejected = await loader.fetch(`${SITE}/v1/models`);
    assert.equal(rejected.status, 403);
    assert.equal(q.calls.length, 1);
  } finally { q.restore(); }

  loader = await value.auth.loader(async () => ({ type: 'api', key: '', metadata: { site: SITE } }));
  q = mockFetch();
  try {
    const response = await loader.fetch(`${SITE}/v1/models`);
    assert.equal(response.status, 401);
    assert.equal(q.calls.length, 0);
  } finally { q.restore(); }

  loader = await value.auth.loader(async () => ({ type: 'api', key: MODEL_KEY, metadata: { site: SITE } }));
  q = mockFetch(new TypeError('network down'));
  try {
    const response = await loader.fetch(`${SITE}/v1/models`);
    assert.equal(response.status, 502);
    assert.equal(q.calls.length, 1);
  } finally { q.restore(); }
});

test('same-protocol groups merge into one clean model and fail over in preferred group order', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto', apiKeyId: 11, preferredGroups: ['公益', '稳定'],
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 8, groupName: '稳定', unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 14, groupName: '公益', unlimited: true, remaining: 0 }
      ]
    }
  };
  const q = mockFetch(
    list([{ id: 'shared-model', name: 'Shared Model' }]),
    list([{ id: 'shared-model', name: 'Shared Model' }, { id: 'paid-only', name: 'Paid Only' }]),
    new Response('limited', { status: 429 }),
    new Response('ok'),
    new Response('paid-ok')
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models).sort(), ['paid-only', 'shared-model']);
    assert.equal(models['shared-model'].id, 'shared-model');
    assert.equal(models['shared-model'].api.id, 'shared-model');
    assert.equal(models['shared-model'].name, 'Shared Model');
    assert.equal(models['paid-only'].api.id, 'paid-only');
    assert.equal(models['paid-only'].name, 'Paid Only');

    const loader = await value.auth.loader(async () => auth);
    const result = await loader.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'shared-model', input: 'x' }),
      headers: { 'content-type': 'application/json', cookie: 'synthetic-cookie-value', 'x-api-key': 'synthetic-web-key' }
    }));
    assert.equal(await result.text(), 'ok');
    const calls = q.calls.filter((call) => call.input instanceof Request && call.input.url.endsWith('/v1/responses'));
    assert.equal(calls.length, 2);
    // 公益 (key 22) is preferred and tried first; the 429 fails over to 稳定 (key 11)
    assert.equal(calls[0].input.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.equal(calls[1].input.headers.get('authorization'), `Bearer ${MODEL_KEY}`);
    assert.deepEqual(JSON.parse(await calls[1].input.text()), { model: 'shared-model', input: 'x' });
    assert.equal(calls[1].input.headers.get('cookie'), null);
    assert.equal(calls[1].input.headers.get('x-api-key'), null);

    const paid = await loader.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'paid-only', input: 'y' })
    }));
    assert.equal(await paid.text(), 'paid-ok');
    const paidCall = q.calls[q.calls.length - 1];
    assert.equal(paidCall.input.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.deepEqual(JSON.parse(await paidCall.input.text()), { model: 'paid-only', input: 'y' });
  } finally { q.restore(); }
});

test('preferred groups order request keys even before a model list is cached', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto', preferredGroups: ['公益', '稳定'],
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 8, groupName: '稳定', unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 14, groupName: '公益', unlimited: true, remaining: 0 }
      ]
    }
  };
  const loader = await value.auth.loader(async () => auth);
  const q = mockFetch(new Response('ok'));
  try {
    const result = await loader.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'any-model', input: 'x' })
    }));
    assert.equal(await result.text(), 'ok');
    assert.equal(q.calls.length, 1);
    assert.equal(q.calls[0].input.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
  } finally { q.restore(); }
});

test('loader fails over across keys on retryable failures and returns the last failure when all fail', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'chat', preferredGroups: [14, 8],
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 8, unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 14, unlimited: true, remaining: 0 }
      ]
    }
  };
  const loader = await value.auth.loader(async () => auth);
  let q = mockFetch(new TypeError('network down'), new Response('second-ok'));
  try {
    const result = await loader.fetch(new Request(`${SITE}/v1/chat/completions`, {
      method: 'POST', body: JSON.stringify({ model: 'any-model', messages: [] })
    }));
    assert.equal(await result.text(), 'second-ok');
    assert.equal(q.calls.length, 2);
    assert.equal(q.calls[0].input.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.equal(q.calls[1].input.headers.get('authorization'), `Bearer ${MODEL_KEY}`);
  } finally { q.restore(); }

  q = mockFetch(new Response('a', { status: 400 }));
  try {
    const result = await loader.fetch(new Request(`${SITE}/v1/chat/completions`, {
      method: 'POST', body: JSON.stringify({ model: 'any-model', messages: [] })
    }));
    assert.equal(result.status, 400);
    assert.equal(q.calls.length, 1);
  } finally { q.restore(); }

  q = mockFetch(new Response('busy', { status: 503 }), new Response('busy-again', { status: 429 }));
  try {
    const result = await loader.fetch(new Request(`${SITE}/v1/chat/completions`, {
      method: 'POST', body: JSON.stringify({ model: 'any-model', messages: [] })
    }));
    assert.equal(result.status, 429);
    assert.equal(await result.text(), 'busy-again');
    assert.equal(q.calls.length, 2);
  } finally { q.restore(); }
});


test('a retained retryable failure keeps a readable body when later keys fail on the network', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto', preferredGroups: ['公益', '稳定'],
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 8, groupName: '稳定', unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 14, groupName: '公益', unlimited: true, remaining: 0 }
      ]
    }
  };
  const loader = await value.auth.loader(async () => auth);
  const q = mockFetch(new Response('rate limited', {
    status: 429,
    headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': '12' }
  }), new TypeError('network down'));
  try {
    const result = await loader.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'any-model', input: 'x' })
    }));
    assert.equal(result.status, 429);
    assert.equal(await result.text(), 'rate limited');
    assert.equal(result.headers.has('content-encoding'), false);
    assert.equal(result.headers.has('content-length'), false);
    assert.equal(q.calls.length, 2);
  } finally { q.restore(); }
});

test('failover keeps an earlier readable retryable response when a later body cannot be read', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto', preferredGroups: [1, 2, 3],
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 1, unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 2, unlimited: true, remaining: 0 },
        { id: 33, key: 'synthetic-key-three', platform: 'openai', groupId: 3, unlimited: true, remaining: 0 }
      ]
    }
  };
  const loader = await value.auth.loader(async () => auth);
  const unreadable = new Response(new ReadableStream({ start(stream) { stream.error(new Error('body unavailable')); } }), { status: 503 });
  const q = mockFetch(new Response('rate limited', { status: 429 }), unreadable, new TypeError('network down'));
  try {
    const result = await loader.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'any-model', input: 'x' })
    }));
    assert.equal(result.status, 429);
    assert.equal(await result.text(), 'rate limited');
    assert.equal(q.calls.length, 3);
  } finally { q.restore(); }
});

test('failover replays an init body and retries moved-model responses', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto', preferredGroups: ['公益', '稳定'],
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 8, groupName: '稳定', unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 14, groupName: '公益', unlimited: true, remaining: 0 }
      ]
    }
  };
  const loader = await value.auth.loader(async () => auth);
  const q = mockFetch(new Response('missing', { status: 404 }), new Response('ok'));
  try {
    const result = await loader.fetch(`${SITE}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'any-model', input: 'x' })
    });
    assert.equal(await result.text(), 'ok');
    assert.equal(q.calls.length, 2);
    assert.equal(q.calls[0].input.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
    assert.equal(q.calls[1].input.headers.get('authorization'), `Bearer ${MODEL_KEY}`);
    assert.deepEqual(JSON.parse(await q.calls[0].input.text()), { model: 'any-model', input: 'x' });
    assert.deepEqual(JSON.parse(await q.calls[1].input.text()), { model: 'any-model', input: 'x' });
  } finally { q.restore(); }
});

test('merged model limits stay within the smallest window across groups', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto', preferredGroups: ['公益', '稳定'],
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 8, groupName: '稳定', unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 14, groupName: '公益', unlimited: true, remaining: 0 }
      ]
    }
  };
  const q = mockFetch(
    list([{ id: 'shared-model', name: 'Shared Model', context_length: 1000000 }]),
    list([{ id: 'shared-model', name: 'Shared Model', context_length: 128000 }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.equal(models['shared-model'].limit.context, 128000);
  } finally { q.restore(); }
});

test('merged models without a reported window leave limits unset for Magpie catalog fallback', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: MODEL_KEY,
    metadata: {
      site: SITE, protocol: 'auto', preferredGroups: ['公益', '稳定'],
      apiKeys: [
        { id: 11, key: MODEL_KEY, platform: 'openai', groupId: 8, groupName: '稳定', unlimited: true, remaining: 0, active: true },
        { id: 22, key: MODEL_KEY_TWO, platform: 'openai', groupId: 14, groupName: '公益', unlimited: true, remaining: 0 }
      ]
    }
  };
  const q = mockFetch(
    list([{ id: 'shared-model', name: 'Shared Model' }]),
    list([{ id: 'shared-model', name: 'Shared Model', context_length: 128000, max_output_tokens: 16384 }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(models['shared-model'].limit, { context: 128000, output: 16384 });
  } finally { q.restore(); }

  const q2 = mockFetch(
    list([{ id: 'shared-model', name: 'Shared Model', context_length: 'unknown' }]),
    list([{ id: 'shared-model', name: 'Shared Model' }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.equal(models['shared-model'].limit, undefined);
  } finally { q2.restore(); }
});

test('direct sign-in uses a configurable same-origin model path and keeps panel secrets out', async () => {
  const { value } = await hooks();
  const method = value.auth.methods.find((item) => item.label === 'API Key 直连');
  assert.equal(method.keyless, true);
  assert.deepEqual(method.prompts.filter((p) => p.key !== 'site').map((p) => p.key),
    ['siteName', 'apiKey', 'accountName', 'protocol', 'modelsPath']);
  const q = mockFetch(list([{ id: 'm-one' }, { id: 'm-two' }]));
  try {
    const result = await method.authorize({
      site: SITE, apiKey: 'direct-key-one', accountName: '', protocol: 'responses', modelsPath: '/custom/models',
    });
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.modelsPath, '/custom/models');
    assert.equal(result.metadata.apiKeyId, 'active');
    assert.equal(result.metadata.authMode, 'api-key');
    for (const field of ['accessToken', 'refreshToken', 'password']) assert.equal(result.metadata[field], undefined);
    assert.deepEqual(q.calls.map((call) => new URL(String(call.input)).pathname), ['/custom/models']);
    assert.equal(JSON.stringify(result.metadata).includes('direct-key-one'), false);
  } finally { q.restore(); }

  const bad = mockFetch();
  try {
    const rejected = await method.authorize({ site: SITE, apiKey: 'direct-key-one', protocol: 'responses', modelsPath: 'https://evil.example.test/models' });
    assert.equal(rejected.type, 'failed');
    assert.equal(bad.calls.length, 0);
  } finally { bad.restore(); }
});

test('custom modelsPath resolves as same-origin root-relative without doubling a site base path', async () => {
  const { value } = await hooks();
  const method = value.auth.methods.find((item) => item.label === 'API Key 直连');
  const prefixed = 'https://api.example.test/service/';
  const normalizedPrefixed = 'https://api.example.test/service';
  const cases = [
    [prefixed, `${normalizedPrefixed}/v1/models`, '/service/v1/models'],
    [prefixed, '/service/v1/models', '/service/v1/models'],
    [prefixed, '/v1/models', '/v1/models'],
    [SITE, `${SITE}/api/v1/models`, '/api/v1/models'],
    [SITE, '/api/v1/models', '/api/v1/models'],
  ];
  for (const [site, modelsPath, expected] of cases) {
    const q = mockFetch(list([{ id: 'm-one' }]), list([{ id: 'm-one' }]));
    try {
      const result = await method.authorize({ site, apiKey: 'direct-key-one', accountName: '', protocol: 'responses', modelsPath });
      assert.equal(result.type, 'success', `${site} ${modelsPath}`);
      assert.equal(new URL(String(q.calls[0].input)).pathname, expected, `${site} ${modelsPath}`);
      assert.equal(result.metadata.modelsPath, expected, `${site} ${modelsPath}`);
      const auth = { type: 'api', key: result.key, metadata: result.metadata };
      const models = await value.provider.models({}, { auth });
      assert.ok(models['m-one']);
      assert.equal(new URL(String(q.calls[1].input)).pathname, expected, `${site} ${modelsPath} models`);
    } finally { q.restore(); }
  }
  const bad = mockFetch();
  try {
    const rejected = await method.authorize({
      site: prefixed, apiKey: 'direct-key-one', accountName: '', protocol: 'responses',
      modelsPath: 'https://evil.example.test/service/v1/models',
    });
    assert.equal(rejected.type, 'failed');
    assert.equal(bad.calls.length, 0);
  } finally { bad.restore(); }
});

test('direct-only accounts answer usage and check-in locally with no network or refresh', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: 'direct-key-one',
    metadata: {
      site: SITE, providerId: ID, authMode: 'api-key', apiKeyId: 'active', protocol: 'responses',
      directKeyDigest: createHash('sha256').update('direct-key-one').digest('hex'),
      modelRoutes: { 'm-one': { id: 'm-one', npm: '@ai-sdk/openai', keys: ['active'] } },
    },
  };
  const q = mockFetch(new Response('must not be called', { status: 500 }));
  try {
    assert.deepEqual(await value.auth.usage(async () => auth, {}, {}),
      { user: 'API Key 直连', plan: 'API Key 直连', windows: [
        { name: '累计用量', display: '本机用量记录不可用' },
        { name: '今日消费', display: '本机用量记录不可用' },
      ] });
    const checked = await value.auth.checkin(async () => auth, {}, {});
    assert.equal(checked.outcome, 'inactive');
    assert.equal(q.calls.length, 0);
  } finally { q.restore(); }
});

test('a final direct-key 401 is not retried as a panel refresh and carries no sign-in header', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: 'direct-key-one',
    metadata: {
      site: SITE, providerId: ID, authMode: 'api-key', apiKeyId: 'active', protocol: 'responses',
      directKeyDigest: createHash('sha256').update('direct-key-one').digest('hex'),
      apiKeys: [{ id: 'active', key: 'direct-key-one', usable: true, unlimited: true, remaining: 0, active: true }],
      modelRoutes: { 'm-one': { id: 'm-one', npm: '@ai-sdk/openai', keys: ['active'] } },
    },
  };
  const q = mockFetch(new Response('denied', { status: 401 }));
  try {
    const loader = await value.auth.loader(async () => auth);
    const response = await loader.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm-one', input: 'x' }),
    }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('x-magpie-sign-in'), null);
    assert.equal(q.calls.filter((call) => String(call.input).includes('/auth/refresh')).length, 0);
    assert.equal(q.calls.filter((call) => String(call.input).includes('/api/v1/keys')).length, 0);
  } finally { q.restore(); }
});

test('a final model-key 401 for a panel account is marked kept, not a whole-login expiry', async () => {
  const { value } = await hooks();
  const auth = {
    type: 'api', key: 'panel-model-key',
    metadata: {
      site: SITE, providerId: ID, protocol: 'responses', accessToken: 'panel-access', refreshToken: 'panel-refresh',
      apiKeys: [{ id: 1, key: 'panel-model-key', usable: true, unlimited: true, remaining: 0, active: true, platform: 'openai' }],
    },
  };
  const q = mockFetch(new Response('denied', { status: 401 }));
  try {
    const loader = await value.auth.loader(async () => auth);
    const response = await loader.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm-one', input: 'x' }),
    }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('x-magpie-sign-in'), 'kept');
  } finally { q.restore(); }
});

test('same() keeps direct keys, same-label keys and panel users distinct at one site', async () => {
  const { value } = await hooks();
  const digest = (key) => createHash('sha256').update(key).digest('hex');
  const direct = (key, label) => ({ type: 'api', key, metadata: {
    site: SITE, providerId: ID, authMode: 'api-key', directKeyDigest: digest(key), accountName: label } });
  const panel = (uid, email) => ({ type: 'api', key: `model-${uid}`, metadata: {
    site: SITE, providerId: ID, userId: uid, loginEmail: email, email: `${email} · ${SITE}` } });
  const same = value.auth.same;
  assert.equal(same(direct('key-a', 'Same label'), direct('key-b', 'Same label')), false);
  assert.equal(same(direct('key-a', 'Same label'), direct('key-a', 'Same label')), true);
  assert.equal(same(direct('key-a', 'Same label'), panel(1, 'one@example.test')), false);
  assert.equal(same(panel(1, 'one@example.test'), panel(2, 'two@example.test')), false);
  assert.equal(same(panel(1, 'one@example.test'), panel(1, 'one@example.test')), true);
  assert.equal(same(panel(1, 'one@example.test'), { type: 'api', key: 'legacy', metadata: {
    site: SITE, engine: 'old', email: `one@example.test · ${SITE}` } }), true);
  assert.equal(same(panel(1, 'one@example.test'), panel(2, 'one@example.test')), false);
  assert.equal(same(direct('key-a', 'x'), { ...direct('key-a', 'x'), metadata: { ...direct('key-a', 'x').metadata, site: 'https://other.example.test' } }), false);
});

test('authAliasMatches compares immutable site identity and ignores rotated session tokens', async () => {
  const base = {
    type: 'api', key: 'model-key',
    metadata: {
      site: SITE, providerId: ID, userId: 7, loginEmail: 'seven@example.test',
      email: `seven@example.test · ${SITE}`, accessToken: 'access-one', refreshToken: 'refresh-one',
    },
  };
  const rotated = {
    type: 'api', key: 'model-key',
    metadata: { ...base.metadata, accessToken: 'access-two', refreshToken: 'refresh-two', expiresAt: Date.now() + 3_600_000 },
  };
  assert.equal(pluginInternals.authAliasMatches(base, rotated), true);
  assert.equal(pluginInternals.authAliasMatches(base, {
    ...base, metadata: { ...base.metadata, userId: 8, loginEmail: 'eight@example.test' },
  }), false);
  assert.equal(pluginInternals.authAliasMatches(base, {
    ...base, metadata: { ...base.metadata, site: 'https://other.example.test' },
  }), false);
  const legacyEmail = {
    type: 'api', key: 'model-key',
    metadata: { site: SITE, loginEmail: 'Seven@Example.Test', accessToken: 'old-access' },
  };
  const rotatedEmail = {
    type: 'api', key: 'model-key',
    metadata: { site: SITE, email: `seven@example.test · ${SITE}`, accessToken: 'new-access' },
  };
  assert.equal(pluginInternals.authAliasMatches(legacyEmail, rotatedEmail), true);
  const direct = (key) => ({
    type: 'api', key,
    metadata: { site: SITE, authMode: 'api-key', directKeyDigest: createHash('sha256').update(key).digest('hex') },
  });
  assert.equal(pluginInternals.authAliasMatches(direct('key-one'), direct('key-one')), true);
  assert.equal(pluginInternals.authAliasMatches(direct('key-one'), direct('key-two')), false);
  const cookieOnly = { type: 'api', key: 'k', metadata: { site: SITE, checkinCookie: 'sid=one', accessToken: 'a' } };
  const cookieOther = { type: 'api', key: 'k', metadata: { site: SITE, checkinCookie: 'sid=two', accessToken: 'b' } };
  assert.equal(pluginInternals.authAliasMatches(cookieOnly, cookieOther), false);
  const siteAsEmail = { type: 'api', key: 'k', metadata: { site: SITE, loginEmail: SITE, accessToken: 'a' } };
  const siteAsEmailOther = { type: 'api', key: 'k', metadata: { site: SITE, loginEmail: SITE, accessToken: 'b' } };
  assert.equal(pluginInternals.authAliasMatches(siteAsEmail, siteAsEmailOther), false);
});

test('per-account route caches stay isolated for two users of one site', async () => {
  const { value } = await hooks();
  const panel = (id, key, email) => ({ type: 'api', key, metadata: {
    site: SITE, providerId: ID, protocol: 'auto', apiKeyId: id, loginEmail: email, email: `${email} · ${SITE}`,
    apiKeys: [{ id, key, usable: true, unlimited: true, remaining: 0, active: true, platform: 'openai', groupId: 1 }],
  } });
  const one = panel(11, 'key-eleven', 'one@example.test');
  const two = panel(22, 'key-twenty-two', 'two@example.test');
  const q = mockFetch(
    list([{ id: 'shared-model', name: 'Shared' }]),
    list([{ id: 'shared-model', name: 'Shared' }]),
    new Response('one'),
    new Response('two'),
  );
  try {
    assert.ok((await value.provider.models({}, { auth: one }))['shared-model']);
    assert.ok((await value.provider.models({}, { auth: two }))['shared-model']);
    const loaderOne = await value.auth.loader(async () => one);
    const loaderTwo = await value.auth.loader(async () => two);
    assert.equal(await (await loaderOne.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'shared-model', input: 'x' }) }))).text(), 'one');
    assert.equal(await (await loaderTwo.fetch(new Request(`${SITE}/v1/responses`, {
      method: 'POST', body: JSON.stringify({ model: 'shared-model', input: 'x' }) }))).text(), 'two');
    const calls = q.calls.filter((call) => call.input instanceof Request);
    assert.equal(calls[0].input.headers.get('authorization'), 'Bearer key-eleven');
    assert.equal(calls[1].input.headers.get('authorization'), 'Bearer key-twenty-two');
  } finally { q.restore(); }
});

test('usage passes current site records and guards same-label direct accounts from shared local totals', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-usage-site-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = new Date().toISOString();
  const digest = (key) => createHash('sha256').update(key).digest('hex');
  const direct = (key, label) => ({
    type: 'api', key,
    metadata: {
      site: SITE, providerId: ID, authMode: 'api-key', apiKeyId: 'active', protocol: 'responses',
      accountName: label, email: label, keyLabel: label, directKeyDigest: digest(key),
    },
  });
  const first = direct('usage-key-one', 'Direct Label');
  const second = direct('usage-key-two', 'Direct Label');
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({ sub2api: first }));
  await writeFile(join(directory, 'usage.jsonl'), [
    JSON.stringify({ t: now, provider: ID, providerAccount: 'Direct Label', status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0 }),
    JSON.stringify({ t: now, provider: ID, providerAccount: 'Other Label', status: 200, in: 999, out: 999 }),
    JSON.stringify({ t: now, provider: 'other-provider', providerAccount: 'Direct Label', status: 200, in: 888, out: 888 }),
  ].join('\n') + '\n');
  const value = await pluginModule.default({ directory, client: { auth: { set: async () => {} } } });
  assert.deepEqual(await value.auth.usage(async () => first, {}), {
    user: 'Direct Label', plan: 'API Key 直连', windows: [
      { name: '累计用量', display: '150 tokens · 1 次（本机记录）' },
      { name: '今日消费', display: '150 tokens · 1 次（本机记录）' },
    ],
  });
  // A second same-label direct account added while the host runs must flip
  // the guard without needing a host reload or a stale registry snapshot.
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({ sub2api: first, 'sub2api#second': second }));
  assert.deepEqual(await value.auth.usage(async () => first, {}), {
    user: 'Direct Label', plan: 'API Key 直连', windows: [
      { name: '累计用量', display: '本机用量无法按账号区分' },
      { name: '今日消费', display: '本机用量无法按账号区分' },
    ],
  });
  assert.deepEqual(await value.auth.usage(async () => second, {}), {
    user: 'Direct Label', plan: 'API Key 直连', windows: [
      { name: '累计用量', display: '本机用量无法按账号区分' },
      { name: '今日消费', display: '本机用量无法按账号区分' },
    ],
  });
});
