import test from 'node:test';
import assert from 'node:assert/strict';
import * as pluginModule from '../index.mjs';
import { _internal as pluginInternals } from '../index.mjs';
import { MODEL_DEFAULTS } from '../models.mjs';

const ID = 'sub2api';
const SITE = 'https://api.example.test';
const EMAIL = 'person@example.test';
const PASSWORD = 'synthetic-password-not-real';
const ACCESS = 'synthetic.jwt.access.value';
const REFRESH = 'synthetic.jwt.refresh.value';
const MODEL_KEY = 'sk-synthetic-model-key-one';
const MODEL_KEY_TWO = 'sk-synthetic-model-key-two';
const KEY_NAME_SECRET = 'do-not-echo-key-name-SYNTHETIC';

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
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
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

async function hooks(input = {}) {
  const saves = [];
  const value = await pluginModule.default({
    client: { auth: { set: async (body) => { saves.push(body); } } },
    ...input
  });
  return { value, saves };
}

test('index exports only the default factory and a non-callable _internal helper object', () => {
  assert.equal(typeof pluginModule.default, 'function');
  assert.equal(typeof pluginInternals, 'object');
  assert.deepEqual(Object.keys(pluginModule).sort(), ['_internal', 'default']);
  assert.equal(pluginModule._internal.MODEL_DEFAULTS, MODEL_DEFAULTS);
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

test('auth method asks native fields plus operation/protocol selects and has no auth.models hook', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  assert.equal(method.type, 'api');
  assert.equal(method.keyless, true);
  assert.deepEqual(method.prompts.map((prompt) => prompt.key), ['site', 'email', 'password', 'operation', 'protocol']);
  const operation = method.prompts[3];
  assert.equal(operation.type, 'select');
  assert.deepEqual(operation.options.map((option) => option.value), ['use', 'add', 'delete']);
  const select = method.prompts[4];
  assert.equal(select.type, 'select');
  assert.deepEqual(select.options.map((option) => option.value), ['auto', 'responses', 'messages', 'chat']);
  assert.equal(typeof method.ask, 'function');
  assert.equal(value.auth.models, undefined);
  assert.equal(typeof value.provider.models, 'function');
});

test('authorize logs in then auto-selects an owned key and returns the model key without saving', async () => {
  const { value, saves } = await hooks();
  const q = mockFetch(envelope(authData()), keysEnvelope([keyItem()]));
  try {
    const result = await value.auth.methods[0].authorize({
      site: SITE, email: EMAIL, password: PASSWORD, protocol: 'auto'
    }, {});
    assert.equal(result.type, 'success');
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
    { id: '__proto__' }, { id: 'constructor' }, { id: 'prototype' }, { id: '' }, {},
  ]));
  try {
    const models = await value.provider.models({ models: { stale: { name: 'stale' } } }, { auth });
    assert.equal(Object.getPrototypeOf(models), null);
    assert.deepEqual(Object.keys(models).sort(), ['claude-synthetic', 'gpt-synthetic']);
    const claude = models['claude-synthetic'];
    assert.equal(claude.id, 'claude-synthetic');
    assert.equal(claude.api.url, `${SITE}/v1`);
    assert.equal(claude.api.id, 'claude-synthetic@sub2api:kactive');
    assert.equal(claude.api.npm, '@ai-sdk/anthropic');
    assert.deepEqual(claude.limit, { context: 123456, output: 4096 });
    assert.equal(claude.capabilities.toolcall, true);
    assert.equal(claude.capabilities.reasoning, true);
    assert.equal(claude.tool_call, true);
    assert.equal(claude.reasoning, true);
    assert.equal(claude.cost, undefined);
    assert.deepEqual(models['gpt-synthetic'].limit, { context: 200000, output: 8192 });
    assert.equal(q.calls.length, 1);
    assert.equal(String(q.calls[0].input), `${SITE}/v1/models`);
    assert.equal(q.calls[0].init.headers.authorization, `Bearer ${MODEL_KEY}`);
  } finally { q.restore(); }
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

test('provider.models merges every saved key and namespaces conflicting API ids by group', async () => {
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
    assert.equal(models['claude-only'].api.id, 'claude-only@sub2api:g1:k11');
    assert.equal(models['claude-only'].api.npm, '@ai-sdk/anthropic');
    assert.equal(models['gpt-only'].api.id, 'gpt-only@sub2api:g2:k22');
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
    assert.equal(sharedMessages.limit.context, 200000);
    assert.equal(sharedResponses.limit.context, 222222);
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

test('ask builds group/key-name and safe delete selections without exposing raw keys', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  const groups = envelope([
    { id: 1, name: 'Group One', platform: 'anthropic', status: 'active' },
    { id: 2, name: 'Group Two', platform: 'openai', status: 'active' }
  ]);
  let q = mockFetch(envelope(authData()), keysEnvelope([keyItem({ id: 11 })]), groups);
  try {
    const inputs = { site: SITE, email: EMAIL, password: PASSWORD, operation: 'add', protocol: 'auto' };
    const groupPrompt = await method.ask(inputs);
    assert.equal(groupPrompt.key, 'groupId');
    assert.deepEqual(groupPrompt.options.map((option) => option.value), ['1', '2']);
    assert.ok(groupPrompt.options.every((option) => !option.label.includes(MODEL_KEY)));
    assert.ok(groupPrompt.options.every((option) => !option.label.includes(KEY_NAME_SECRET)));
    const namePrompt = await method.ask({ ...inputs, groupId: '1' });
    assert.equal(namePrompt.key, 'keyName');
    assert.ok(namePrompt.message.includes('不会显示 Key 明文'));
    assert.equal(q.calls.length, 3);
  } finally { q.restore(); }

  q = mockFetch(envelope(authData()), keysEnvelope([
    keyItem({ id: 11, name: KEY_NAME_SECRET }),
    keyItem({ id: 12, key: MODEL_KEY_TWO, name: 'Second key', group: { id: 2, platform: 'openai' } })
  ]), groups);
  try {
    const prompt = await method.ask({ site: SITE, email: EMAIL, password: PASSWORD, operation: 'delete', protocol: 'auto' });
    assert.equal(prompt.key, 'deleteKeyId');
    assert.deepEqual(prompt.options.map((option) => option.value), ['11', '12']);
    const labels = prompt.options.map((option) => option.label).join('\n');
    assert.ok(!labels.includes(MODEL_KEY));
    assert.ok(!labels.includes(MODEL_KEY_TWO));
    assert.ok(labels.includes(KEY_NAME_SECRET));
    assert.ok(labels.includes('Group One') === false);
    const confirm = await method.ask({
      site: SITE, email: EMAIL, password: PASSWORD, operation: 'delete', protocol: 'auto',
      deleteKeyId: '11'
    });
    assert.equal(confirm.key, 'deleteConfirm');
    assert.deepEqual(confirm.options.map((option) => option.value), ['no', 'yes']);
    assert.ok(confirm.message.includes('站点'));
    assert.ok(confirm.message.includes('其他应用'));
  } finally { q.restore(); }
});

test('authorize add creates a key by login, re-reads keys, and returns the new deterministic selection', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  const newKey = 'sk-synthetic-created-key';
  const newName = 'Magpie key';
  const old = keyItem({ id: 11, key: MODEL_KEY, name: 'Old key', group: { id: 1, name: 'Group One', platform: 'anthropic' } });
  const added = keyItem({ id: 12, key: newKey, name: newName, group: { id: 1, name: 'Group One', platform: 'anthropic' } });
  const q = mockFetch(
    envelope(authData()),
    keysEnvelope([old]),
    envelope([{ id: 1, name: 'Group One', platform: 'anthropic', status: 'active' }]),
    envelope(added),
    keysEnvelope([old, added]),
    list([{ id: 'claude-model', name: 'Claude Model' }]),
    list([{ id: 'claude-model', name: 'Claude Model' }])
  );
  try {
    const result = await method.authorize({
      site: SITE, email: EMAIL, password: PASSWORD, operation: 'add', protocol: 'auto',
      groupId: '1', keyName: newName
    }, {});
    assert.equal(result.type, 'success');
    assert.equal(result.key, newKey);
    assert.equal(result.metadata.apiKeyId, 12);
    assert.equal(result.metadata.email, `${EMAIL} · ${SITE}`);
    assert.equal(result.metadata.loginEmail, EMAIL);
    assert.equal(result.metadata.apiKeys.length, 2);
    assert.deepEqual(result.metadata.apiKeys.map((key) => key.id), [12, 11]);
    assert.ok(result.metadata.modelRoutes['claude-model@sub2api:g1:k11']);
    assert.deepEqual(result.metadata.modelRoutes['claude-model@sub2api:g1:k11'].keys.sort(), ['11', '12']);
    assert.equal(q.calls.filter((call) => call.init.method === 'POST' && String(call.input).endsWith('/api/v1/keys')).length, 1);
    const create = q.calls.find((call) => call.init.method === 'POST' && String(call.input).endsWith('/api/v1/keys'));
    assert.deepEqual(JSON.parse(create.init.body), { name: newName, group_id: 1 });
    assert.ok(!JSON.stringify(result.metadata).includes(newName));
  } finally { q.restore(); }
});

test('authorize add reconciles an ambiguous create by re-reading keys without retrying POST', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  const newKey = 'sk-synthetic-created-after-timeout';
  const newName = 'Ambiguous key';
  const old = keyItem({ id: 11, key: MODEL_KEY, group: { id: 1, platform: 'anthropic' } });
  const added = keyItem({ id: 12, key: newKey, name: newName, group: { id: 1, platform: 'anthropic' } });
  const q = mockFetch(
    envelope(authData()),
    keysEnvelope([old]),
    envelope([{ id: 1, name: 'Group One', platform: 'anthropic', status: 'active' }]),
    new TypeError('socket closed after create'),
    keysEnvelope([old, added]),
    list([{ id: 'claude-model' }]),
    list([{ id: 'claude-model' }])
  );
  try {
    const result = await method.authorize({
      site: SITE, email: EMAIL, password: PASSWORD, operation: 'add', protocol: 'auto',
      groupId: '1', keyName: newName
    }, {});
    assert.equal(result.type, 'success');
    assert.equal(result.key, newKey);
    const posts = q.calls.filter((call) => call.init.method === 'POST' && String(call.input).endsWith('/api/v1/keys'));
    assert.equal(posts.length, 1);
  } finally { q.restore(); }
});

test('authorize delete requires an explicit yes confirmation before any request', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  const q = mockFetch();
  try {
    const base = {
      site: SITE, email: EMAIL, password: PASSWORD, operation: 'delete', protocol: 'auto',
      deleteKeyId: '11'
    };
    for (const inputs of [base, { ...base, deleteConfirm: 'no' }]) {
      const result = await method.authorize(inputs, {});
      assert.equal(result.type, 'failed');
      assert.equal(result.error, 'API key deletion was not confirmed.');
    }
    assert.equal(q.calls.length, 0);
  } finally { q.restore(); }
});

test('authorize delete removes only the selected key and returns another active key', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  const first = keyItem({ id: 11, key: MODEL_KEY, name: 'Delete me', group: { id: 1, platform: 'anthropic' } });
  const second = keyItem({ id: 12, key: MODEL_KEY_TWO, name: 'Keep me', group: { id: 1, platform: 'anthropic' } });
  const q = mockFetch(
    envelope(authData()),
    keysEnvelope([first, second]),
    new Response(null, { status: 204 }),
    keysEnvelope([second])
  );
  try {
    const result = await method.authorize({
      site: SITE, email: EMAIL, password: PASSWORD, operation: 'delete', protocol: 'auto',
      deleteKeyId: '11', deleteConfirm: 'yes'
    }, {});
    assert.equal(result.type, 'success');
    assert.equal(result.key, MODEL_KEY_TWO);
    assert.equal(result.metadata.apiKeyId, 12);
    assert.deepEqual(result.metadata.apiKeys.map((key) => key.id), [12]);
    assert.equal(result.metadata.email, `${EMAIL} · ${SITE}`);
    const deletes = q.calls.filter((call) => call.init.method === 'DELETE');
    assert.equal(deletes.length, 1);
    assert.equal(String(deletes[0].input), `${SITE}/api/v1/keys/11`);
    assert.ok(!JSON.stringify(result.metadata).includes(MODEL_KEY));
  } finally { q.restore(); }
});

test('authorize delete refuses to remove the last usable key before sending DELETE', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  const q = mockFetch(
    envelope(authData()),
    keysEnvelope([keyItem({ id: 11, key: MODEL_KEY, group: { id: 1, platform: 'anthropic' } })])
  );
  try {
    const result = await method.authorize({
      site: SITE, email: EMAIL, password: PASSWORD, operation: 'delete', protocol: 'auto',
      deleteKeyId: '11', deleteConfirm: 'yes'
    }, {});
    assert.equal(result.type, 'failed');
    assert.equal(result.error, 'Deleting this key would leave no usable model key; add another key first.');
    assert.equal(q.calls.filter((call) => call.init.method === 'DELETE').length, 0);
  } finally { q.restore(); }
});

test('authorize delete reconciles an ambiguous DELETE by re-reading keys', async () => {
  const { value } = await hooks();
  const method = value.auth.methods[0];
  const first = keyItem({ id: 11, key: MODEL_KEY, group: { id: 1, platform: 'anthropic' } });
  const second = keyItem({ id: 12, key: MODEL_KEY_TWO, group: { id: 1, platform: 'anthropic' } });
  const q = mockFetch(
    envelope(authData()),
    keysEnvelope([first, second]),
    new TypeError('socket closed after delete'),
    keysEnvelope([second])
  );
  try {
    const result = await method.authorize({
      site: SITE, email: EMAIL, password: PASSWORD, operation: 'delete', protocol: 'auto',
      deleteKeyId: '11', deleteConfirm: 'yes'
    }, {});
    assert.equal(result.type, 'success');
    assert.equal(result.key, MODEL_KEY_TWO);
    assert.equal(q.calls.filter((call) => call.init.method === 'DELETE').length, 1);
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

test('provider.models keeps same-group keys per model in the API id namespace', async () => {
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
    assert.equal(models['model-a'].api.id, 'model-a@sub2api:g1:k11');
    assert.equal(models['model-b'].api.id, 'model-b@sub2api:g1:k12');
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
