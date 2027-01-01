import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import pluginModule from '../index.mjs';
import { savedKeyRecords } from '../internal.mjs';

const ID = 'sub2api';
const SITE = 'https://sync.example.test';
const EMAIL = 'sync@example.test';
const ACCESS = 'synthetic-access-token';
const REFRESH = 'synthetic-refresh-token';
const NEW_ACCESS = 'synthetic-access-token-new';
const NEW_REFRESH = 'synthetic-refresh-token-new';
const MODEL_KEY = 'sk-synthetic-sync-one';
const MODEL_KEY_TWO = 'sk-synthetic-sync-two';
const FUTURE = Date.now() + 3_600_000;
const PAST = Date.now() - 1_000;

function envelope(data, status = 200) {
  return new Response(JSON.stringify({ code: status >= 200 && status < 300 ? 0 : 1, data }), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function rejection(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function list(data) {
  return new Response(JSON.stringify({ object: 'list', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

function keysPage(items) {
  return envelope({ items, total: items.length, page: 1, page_size: 100, pages: 1 });
}

function keyItem(overrides = {}) {
  return {
    id: 11,
    key: MODEL_KEY,
    name: 'Synthetic sync key',
    status: 'active',
    quota: 0,
    quota_used: 0,
    expires_at: null,
    group: { id: 1, name: 'Group One', platform: 'anthropic' },
    ...overrides
  };
}

function panelAuth(overrides = {}, metadata = {}) {
  return {
    type: 'api',
    key: '',
    metadata: {
      site: SITE,
      email: EMAIL,
      loginEmail: EMAIL,
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: FUTURE,
      protocol: 'auto',
      ...metadata
    },
    ...overrides
  };
}

function mockFetch(...items) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/v1/sub2api/billing')) return new Response('unsupported', { status: 404 });
    calls.push({ input, init });
    if (!items.length) throw new Error('unexpected fetch');
    const item = items.shift();
    if (item instanceof Error) throw item;
    if (typeof item === 'function') return item(input, init);
    return item;
  };
  return {
    calls,
    restore() { globalThis.fetch = original; }
  };
}

async function hooks() {
  const saves = [];
  const value = await pluginModule({
    client: { auth: { set: async (request) => { saves.push(request); } } }
  });
  return { value, saves };
}

test('legacy auth without panel login uses its stored key and never reads the key list', async () => {
  const { value, saves } = await hooks();
  const auth = {
    type: 'api',
    key: MODEL_KEY,
    metadata: { site: `${SITE}/legacy`, email: EMAIL, protocol: 'auto' }
  };
  const q = mockFetch(list([{ id: 'legacy-model', name: 'Legacy Model' }]));
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models), ['legacy-model']);
    assert.equal(q.calls.length, 1);
    assert.equal(String(q.calls[0].input), `${SITE}/legacy/v1/models`);
    assert.equal(q.calls[0].init.headers.authorization, `Bearer ${MODEL_KEY}`);
    assert.equal(saves.length, 0);
  } finally { q.restore(); }
});

test('panel auth without a key snapshot migrates and preserves the signed-in key', async () => {
  const { value, saves } = await hooks();
  const auth = panelAuth({ key: MODEL_KEY }, { site: `${SITE}/migrate` });
  const q = mockFetch(
    keysPage([keyItem({ id: 11, key: MODEL_KEY })]),
    list([{ id: 'claude-migrated', name: 'Claude Migrated' }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.equal(models['claude-migrated'].api.id, 'claude-migrated');
    assert.equal(saves.length, 1);
    const saved = saves[0];
    assert.deepEqual(saved.path, { id: ID });
    assert.equal(saved.body.key, MODEL_KEY);
    assert.equal(saved.body.metadata.accessToken, ACCESS);
    assert.equal(saved.body.metadata.apiKeyId, 11);
    assert.equal(saved.body.metadata.apiPlatform, 'anthropic');
    assert.deepEqual(saved.body.metadata.apiKeys.map((key) => key.id), [11]);
    assert.equal(saved.body.metadata.apiKeys[0].active, true);
    assert.equal(String(q.calls[0].input), `${SITE}/migrate/api/v1/keys?page=1&page_size=100`);
    assert.equal(String(q.calls[1].input), `${SITE}/migrate/v1/models`);
  } finally { q.restore(); }
});

test('additions sync new usable keys, keep the explicit active key and invalidate stale routes', async () => {
  const { value, saves } = await hooks();
  const oldKeys = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: false, remaining: 10
  }], 11);
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/add`,
    apiKeyId: 11,
    apiPlatform: 'anthropic',
    apiKeys: oldKeys,
    modelRoutes: { 'old-model@sub2api:g1:k11': { id: 'old-model', npm: '@ai-sdk/anthropic', keys: ['11'] } }
  });
  const q = mockFetch(
    keysPage([
      keyItem({ id: 11, key: MODEL_KEY, quota: 100, quota_used: 90 }),
      keyItem({ id: 12, key: MODEL_KEY_TWO, group: { id: 2, name: 'Group Two', platform: 'openai' } })
    ]),
    list([{ id: 'shared-model', name: 'Shared Model' }]),
    list([{ id: 'shared-model', name: 'Shared Model' }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models).sort(), [
      'shared-model@sub2api:g1:k11', 'shared-model@sub2api:g2:k12'
    ]);
    assert.equal(saves.length, 1);
    const body = saves[0].body;
    assert.equal(body.key, MODEL_KEY);
    assert.equal(body.metadata.apiKeyId, 11);
    assert.equal(body.metadata.apiPlatform, 'anthropic');
    assert.deepEqual(body.metadata.apiKeys.map((key) => key.id), [11, 12]);
    assert.equal(body.metadata.modelRoutes, undefined);
    assert.ok(!JSON.stringify(body.metadata).includes('old-model@sub2api'));

    const loader = await value.auth.loader(async () => body);
    const upstream = mockFetch(new Response('messages-ok'), new Response('responses-ok'));
    try {
      const messages = await loader.fetch(new Request(`${SITE}/add/v1/messages`, {
        method: 'POST',
        body: JSON.stringify({ model: 'shared-model@sub2api:g1:k11', messages: [] })
      }));
      assert.equal(await messages.text(), 'messages-ok');
      const responses = await loader.fetch(new Request(`${SITE}/add/v1/responses`, {
        method: 'POST',
        body: JSON.stringify({ model: 'shared-model@sub2api:g2:k12', input: 'x' })
      }));
      assert.equal(await responses.text(), 'responses-ok');
      assert.equal(upstream.calls[0].input.headers.get('authorization'), `Bearer ${MODEL_KEY}`);
      assert.equal(upstream.calls[1].input.headers.get('authorization'), `Bearer ${MODEL_KEY_TWO}`);
      assert.deepEqual(JSON.parse(await upstream.calls[0].input.text()), { model: 'shared-model', messages: [] });
      assert.deepEqual(JSON.parse(await upstream.calls[1].input.text()), { model: 'shared-model', input: 'x' });
    } finally { upstream.restore(); }
  } finally { q.restore(); }
});

test('removals sync the remaining usable key and replace an inactive explicit selection', async () => {
  const { value, saves } = await hooks();
  const oldKeys = savedKeyRecords([
    { id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One', unlimited: true, remaining: 0 },
    { id: 12, key: MODEL_KEY_TWO, platform: 'openai', groupId: 2, groupName: 'Group Two', unlimited: true, remaining: 0 }
  ], 12);
  const auth = panelAuth({ key: MODEL_KEY_TWO }, {
    site: `${SITE}/remove`,
    apiKeyId: 12,
    apiPlatform: 'openai',
    apiKeys: oldKeys,
    modelRoutes: { 'gone@sub2api:g2:k12': { id: 'gone', npm: '@ai-sdk/openai', keys: ['12'] } }
  });
  const q = mockFetch(
    keysPage([keyItem({ id: 11, key: MODEL_KEY })]),
    list([{ id: 'claude-only', name: 'Claude Only' }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models), ['claude-only']);
    assert.equal(saves.length, 1);
    const body = saves[0].body;
    assert.equal(body.key, MODEL_KEY);
    assert.equal(body.metadata.apiKeyId, 11);
    assert.equal(body.metadata.apiPlatform, 'anthropic');
    assert.deepEqual(body.metadata.apiKeys.map((key) => key.id), [11]);
    assert.equal(body.metadata.modelRoutes, undefined);
  } finally { q.restore(); }
});

test('a successful empty key list clears keys, routes and model authorization', async () => {
  const { value, saves } = await hooks();
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/empty`,
    apiKeyId: 11,
    apiPlatform: 'anthropic',
    apiKeys: savedKeyRecords([{
      id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
      unlimited: true, remaining: 0
    }], 11),
    modelRoutes: { 'claude-gone@sub2api:g1:k11': { id: 'claude-gone', npm: '@ai-sdk/anthropic', keys: ['11'] } }
  });
  const q = mockFetch(keysPage([]));
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(models, {});
    assert.equal(q.calls.length, 1);
    assert.equal(saves.length, 1);
    const body = saves[0].body;
    assert.equal(body.key, '');
    assert.deepEqual(body.metadata.apiKeys, []);
    assert.equal(body.metadata.apiKeyId, undefined);
    assert.equal(body.metadata.apiPlatform, undefined);
    assert.equal(body.metadata.modelRoutes, undefined);

    const loader = await value.auth.loader(async () => body);
    assert.equal(loader.apiKey, '');
    const response = await loader.fetch(`${SITE}/empty/v1/models`);
    assert.equal(response.status, 401);
    assert.equal(q.calls.length, 1);
  } finally { q.restore(); }
});

test('masked model keys keep cached keys while an explicitly unusable list clears', async () => {
  const cached = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);
  const masked = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/masked`, apiKeyId: 11, apiPlatform: 'anthropic', apiKeys: cached
  });
  const { value: maskedValue, saves: maskedSaves } = await hooks();
  let q = mockFetch(
    keysPage([keyItem({ id: 11, key: 'sk-synthetic-****masked' })]),
    list([{ id: 'cached-model', name: 'Cached Model' }])
  );
  try {
    const models = await maskedValue.provider.models({}, { auth: masked });
    assert.deepEqual(Object.keys(models), ['cached-model']);
    assert.equal(maskedSaves.length, 0);
    assert.equal(q.calls.length, 2);
    assert.equal(q.calls[1].init.headers.authorization, `Bearer ${MODEL_KEY}`);
  } finally { q.restore(); }

  const explicit = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/explicit-empty`, apiKeyId: 11, apiPlatform: 'anthropic', apiKeys: cached
  });
  const { value: explicitValue, saves: explicitSaves } = await hooks();
  q = mockFetch(keysPage([keyItem({ id: 11, key: MODEL_KEY, status: 'inactive' })]));
  try {
    const models = await explicitValue.provider.models({}, { auth: explicit });
    assert.deepEqual(models, {});
    assert.equal(explicitSaves.length, 1);
    assert.deepEqual(explicitSaves[0].body.metadata.apiKeys, []);
    assert.equal(explicitSaves[0].body.key, '');
  } finally { q.restore(); }
});

test('non-authoritative key refresh cannot publish a cached key as an empty catalog', async () => {
  const cached = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/partial-empty-catalog`, apiKeyId: 11, apiPlatform: 'anthropic', apiKeys: cached
  });
  const { value, saves } = await hooks();
  const q = mockFetch(rejection(503, { code: 1, message: 'keys unavailable' }), list([]));
  try {
    await assert.rejects(value.provider.models({}, { auth }), /模型列表读取失败/);
    assert.equal(q.calls.length, 2);
    assert.equal(saves.length, 0);
  } finally { q.restore(); }
});

test('authoritative model discovery may return an empty catalog', async () => {
  const cached = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/authoritative-empty-catalog`, apiKeyId: 11, apiPlatform: 'anthropic', apiKeys: cached
  });
  const { value } = await hooks();
  const q = mockFetch(keysPage([keyItem({ id: 11, key: MODEL_KEY })]), list([]));
  try {
    assert.deepEqual(await value.provider.models({}, { auth }), {});
    assert.equal(q.calls.length, 2);
  } finally { q.restore(); }
});

test('partial or invalid key lists retain the cached snapshot without auth writes', async () => {
  const cached = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);

  const maskedAuth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/partial-masked`, apiKeyId: 11, apiPlatform: 'anthropic', apiKeys: cached
  });
  const { value, saves } = await hooks();
  let q = mockFetch(
    keysPage([
      keyItem({ id: 11, key: MODEL_KEY }),
      keyItem({ id: 12, key: 'sk-synthetic-****masked', group: { id: 2, name: 'Group Two', platform: 'openai' } })
    ]),
    list([{ id: 'cached-model', name: 'Cached Model' }])
  );
  try {
    const models = await value.provider.models({}, { auth: maskedAuth });
    assert.deepEqual(Object.keys(models), ['cached-model']);
    assert.equal(saves.length, 0);
    assert.equal(q.calls.length, 2);
    assert.equal(q.calls[1].init.headers.authorization, `Bearer ${MODEL_KEY}`);
  } finally { q.restore(); }

  const invalidAuth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/partial-invalid`, apiKeyId: 11, apiPlatform: 'anthropic', apiKeys: cached
  });
  q = mockFetch(
    keysPage([keyItem({ id: '../bad', key: MODEL_KEY })]),
    list([{ id: 'cached-model', name: 'Cached Model' }])
  );
  try {
    const models = await value.provider.models({}, { auth: invalidAuth });
    assert.deepEqual(Object.keys(models), ['cached-model']);
    assert.equal(saves.length, 0);
    assert.equal(q.calls.length, 2);
  } finally { q.restore(); }

  const duplicateAuth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/partial-duplicate`, apiKeyId: 11, apiPlatform: 'anthropic', apiKeys: cached
  });
  q = mockFetch(
    keysPage([keyItem({ id: 11, key: MODEL_KEY }), keyItem({ id: 11, key: MODEL_KEY_TWO })]),
    list([{ id: 'cached-model', name: 'Cached Model' }])
  );
  try {
    const models = await value.provider.models({}, { auth: duplicateAuth });
    assert.deepEqual(Object.keys(models), ['cached-model']);
    assert.equal(saves.length, 0);
    assert.equal(q.calls.length, 2);
  } finally { q.restore(); }
});

test('a rotated refresh token is saved when the key list then fails', async () => {
  const { value, saves } = await hooks();
  const records = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);
  const routes = { 'stable@sub2api:g1:k11': { id: 'stable', npm: '@ai-sdk/anthropic', keys: ['11'] } };
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/rotate-fail`,
    apiKeyId: 11,
    apiPlatform: 'anthropic',
    apiKeys: records,
    modelRoutes: routes,
    expiresAt: PAST
  });
  const q = mockFetch(
    envelope({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600, token_type: 'Bearer' }),
    rejection(500, { code: 1, message: 'keys unavailable' }),
    list([{ id: 'cached-model', name: 'Cached Model' }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models), ['cached-model']);
    assert.equal(saves.length, 1);
    const body = saves[0].body;
    assert.equal(body.metadata.accessToken, NEW_ACCESS);
    assert.equal(body.metadata.refreshToken, NEW_REFRESH);
    assert.deepEqual(body.metadata.apiKeys.map((key) => key.id), [11]);
    assert.deepEqual(body.metadata.modelRoutes, routes);
    assert.equal(body.key, MODEL_KEY);
    assert.equal(q.calls.filter((call) => String(call.input).endsWith('/api/v1/auth/refresh')).length, 1);
    assert.equal(q.calls.filter((call) => String(call.input).includes('/api/v1/keys?')).length, 1);
  } finally { q.restore(); }
});

test('caps saved keys at 32 before discovery and keeps the active key inside that cap', async () => {
  const { value, saves } = await hooks();
  const items = Array.from({ length: 40 }, (_, index) => keyItem({
    id: index + 1,
    key: index === 39 ? 'sk-synthetic-cap-active' : `sk-synthetic-cap-${index + 1}`
  }));
  const auth = panelAuth({ key: 'sk-synthetic-cap-active' }, {
    site: `${SITE}/cap`,
    apiKeyId: 40,
    apiPlatform: 'anthropic',
    apiKeys: savedKeyRecords(items.slice(0, 32), 40)
  });
  const q = mockFetch(
    keysPage(items),
    ...Array.from({ length: 32 }, () => list([{ id: 'shared-model', name: 'Shared Model' }]))
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.equal(saves.length, 1);
    const body = saves[0].body;
    assert.equal(body.metadata.apiKeys.length, 32);
    assert.equal(body.metadata.apiKeys[0].id, 40);
    assert.ok(body.metadata.apiKeys.some((key) => key.id === 40));
    assert.equal(body.metadata.apiKeys.some((key) => key.id > 40), false);
    const modelCalls = q.calls.filter((call) => String(call.input).endsWith('/v1/models'));
    assert.equal(modelCalls.length, 32);
    const sent = modelCalls.map((call) => call.init.headers.authorization);
    assert.ok(sent.includes('Bearer sk-synthetic-cap-active'));
    assert.equal(sent.includes('Bearer sk-synthetic-cap-32'), false);
    assert.ok(Object.keys(models).length > 0);
  } finally { q.restore(); }
});

test('a confirmed key-list failure keeps cached usable keys without writing auth', async () => {
  const { value, saves } = await hooks();
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/failure`,
    apiKeyId: 11,
    apiPlatform: 'anthropic',
    apiKeys: savedKeyRecords([{
      id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
      unlimited: true, remaining: 0
    }], 11)
  });
  const q = mockFetch(
    rejection(500, { code: 1, message: 'panel unavailable' }),
    list([{ id: 'cached-model', name: 'Cached Model' }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models), ['cached-model']);
    assert.equal(saves.length, 0);
    assert.equal(q.calls.length, 2);
    assert.equal(String(q.calls[1].input), `${SITE}/failure/v1/models`);
    assert.equal(q.calls[1].init.headers.authorization, `Bearer ${MODEL_KEY}`);
  } finally { q.restore(); }
});

test('an unchanged authoritative key snapshot causes no auth write', async () => {
  const { value, saves } = await hooks();
  const records = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/unchanged`,
    apiKeyId: 11,
    apiPlatform: 'anthropic',
    apiKeys: records,
    modelRoutes: { 'stable@sub2api:g1:k11': { id: 'stable', npm: '@ai-sdk/anthropic', keys: ['11'] } }
  });
  const q = mockFetch(
    keysPage([keyItem({ id: 11, key: MODEL_KEY, quota: 0, quota_used: 0 })]),
    list([{ id: 'stable-model', name: 'Stable Model' }])
  );
  try {
    const models = await value.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models), ['stable-model']);
    assert.equal(saves.length, 0);
    assert.equal(q.calls.length, 2);
  } finally { q.restore(); }
});

test('refreshed credentials are saved without replacing an unchanged key snapshot', async () => {
  const { value, saves } = await hooks();
  const records = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);
  const routes = { 'stable@sub2api:g1:k11': { id: 'stable', npm: '@ai-sdk/anthropic', keys: ['11'] } };
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/refresh`,
    apiKeyId: 11,
    apiPlatform: 'anthropic',
    apiKeys: records,
    modelRoutes: routes,
    expiresAt: PAST
  });
  const q = mockFetch(
    envelope({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600, token_type: 'Bearer' }),
    keysPage([keyItem({ id: 11, key: MODEL_KEY, quota: 0, quota_used: 0 })]),
    list([{ id: 'stable-model', name: 'Stable Model' }])
  );
  try {
    await value.provider.models({}, { auth });
    assert.equal(saves.length, 1);
    const body = saves[0].body;
    assert.equal(body.metadata.accessToken, NEW_ACCESS);
    assert.equal(body.metadata.refreshToken, NEW_REFRESH);
    assert.deepEqual(body.metadata.apiKeys.map((key) => key.id), [11]);
    assert.deepEqual(body.metadata.modelRoutes, routes);
    assert.equal(body.key, MODEL_KEY);
    assert.equal(q.calls.filter((call) => String(call.input).endsWith('/api/v1/auth/refresh')).length, 1);
  } finally { q.restore(); }
});

test('two identical accounts at different sites sync separately and write scoped bodies', async () => {
  const { value, saves } = await hooks();
  const authOne = panelAuth({ key: MODEL_KEY }, { site: `${SITE}/one`, email: EMAIL });
  const authTwo = panelAuth({ key: MODEL_KEY_TWO }, { site: `${SITE}/two`, email: EMAIL });
  const q = mockFetch(
    keysPage([keyItem({ id: 11, key: MODEL_KEY })]),
    list([{ id: 'one-model' }]),
    keysPage([keyItem({ id: 21, key: MODEL_KEY_TWO })]),
    list([{ id: 'two-model' }])
  );
  try {
    const one = await value.provider.models({}, { auth: authOne });
    const two = await value.provider.models({}, { auth: authTwo });
    assert.deepEqual(Object.keys(one), ['one-model']);
    assert.deepEqual(Object.keys(two), ['two-model']);
    assert.equal(saves.length, 2);
    assert.equal(saves[0].body.metadata.site, `${SITE}/one`);
    assert.deepEqual(saves[0].body.metadata.apiKeys.map((key) => key.id), [11]);
    assert.equal(saves[0].body.key, MODEL_KEY);
    assert.equal(saves[1].body.metadata.site, `${SITE}/two`);
    assert.deepEqual(saves[1].body.metadata.apiKeys.map((key) => key.id), [21]);
    assert.equal(saves[1].body.key, MODEL_KEY_TWO);
    assert.equal(JSON.stringify(saves[0].body.metadata.apiKeys).includes(MODEL_KEY_TWO), false);
    assert.equal(JSON.stringify(saves[1].body.metadata.apiKeys).includes(MODEL_KEY), false);
  } finally { q.restore(); }
});

test('concurrent expired accounts share one renewal and one key snapshot write', async () => {
  const { value, saves } = await hooks();
  const records = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/concurrent`,
    apiKeyId: 11,
    apiPlatform: 'anthropic',
    apiKeys: records,
    expiresAt: PAST
  });
  const q = mockFetch(
    envelope({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600, token_type: 'Bearer' }),
    keysPage([keyItem({ id: 11, key: MODEL_KEY })]),
    list([{ id: 'stable-model' }]),
    list([{ id: 'stable-model' }])
  );
  try {
    const [one, two] = await Promise.all([
      value.provider.models({}, { auth }),
      value.provider.models({}, { auth })
    ]);
    assert.deepEqual(Object.keys(one), ['stable-model']);
    assert.deepEqual(Object.keys(two), ['stable-model']);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].body.metadata.accessToken, NEW_ACCESS);
    assert.equal(q.calls.filter((call) => String(call.input).endsWith('/api/v1/auth/refresh')).length, 1);
    assert.equal(q.calls.filter((call) => String(call.input).includes('/api/v1/keys?')).length, 1);
  } finally { q.restore(); }
});

test('token rotation is persisted before the key list completes so a concurrent usage hook uses the new token', async () => {
  const records = savedKeyRecords([{
    id: 11, key: MODEL_KEY, platform: 'anthropic', groupId: 1, groupName: 'Group One',
    unlimited: true, remaining: 0
  }], 11);
  const auth = panelAuth({ key: MODEL_KEY }, {
    site: `${SITE}/refresh-race`,
    apiKeyId: 11,
    apiPlatform: 'anthropic',
    apiKeys: records,
    expiresAt: PAST
  });
  let current = structuredClone(auth);
  const saves = [];
  const held = new AsyncLocalStorage();
  let tail = Promise.resolve();
  const client = { auth: {
    async lock({ path }, run) {
      const id = path.id;
      const store = held.getStore();
      const read = () => current === undefined ? undefined : structuredClone(current);
      if (store?.has(id)) return run(read());
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const wait = tail;
      tail = wait.then(() => gate);
      await wait;
      try {
        return await held.run(new Set([...(store ?? []), id]), () => run(read()));
      } finally { release(); }
    },
    async set({ path, body }) { saves.push(structuredClone(body)); current = structuredClone(body); }
  } };
  const value = await pluginModule({ client });
  let refreshCalls = 0, keysCalls = 0;
  let keysStartedResolve;
  const keysStarted = new Promise((resolve) => { keysStartedResolve = resolve; });
  let keysContinue;
  const keysGate = new Promise((resolve) => { keysContinue = resolve; });
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/api/v1/auth/refresh')) {
      refreshCalls++;
      const body = JSON.parse(init.body || '{}');
      if (body.refresh_token === REFRESH) {
        return envelope({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600, token_type: 'Bearer' });
      }
      return rejection(401, { code: 1, message: 'INVALID_REFRESH_TOKEN' });
    }
    if (url.pathname.endsWith('/api/v1/keys')) {
      keysCalls++;
      if (keysCalls === 1) { keysStartedResolve(); await keysGate; }
      return keysPage([keyItem({ id: 11, key: MODEL_KEY })]);
    }
    if (url.pathname.endsWith('/api/v1/auth/me')) return envelope({ id: 11, email: EMAIL, balance: 5 });
    if (url.pathname.endsWith('/v1/models')) return list([{ id: 'race-model', name: 'Race Model' }]);
    throw new Error(`unexpected fetch: ${url.href}`);
  };
  try {
    const modelsPromise = value.provider.models({}, { auth });
    await keysStarted;
    assert.equal(current.metadata.accessToken, NEW_ACCESS);
    assert.equal(current.metadata.refreshToken, NEW_REFRESH);
    assert.equal(saves.length, 1);
    const usage = await value.auth.usage(async () => structuredClone(auth), {}, {});
    assert.equal(usage.balance, '$5.00');
    assert.equal(usage.signIn, undefined);
    assert.equal(refreshCalls, 1);
    keysContinue();
    const models = await modelsPromise;
    assert.ok(models['race-model']);
    assert.equal(refreshCalls, 1);
    assert.equal(current.metadata.accessToken, NEW_ACCESS);
    assert.equal(current.metadata.refreshToken, NEW_REFRESH);
    assert.equal(saves.length, 1);
  } finally {
    globalThis.fetch = original;
    keysContinue();
  }
});
