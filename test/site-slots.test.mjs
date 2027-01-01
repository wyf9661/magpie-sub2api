import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { site00, site01, site02, site03 } from '../site-plugins.mjs';
import * as slots from '../site-plugins.mjs';
import { _internal as pluginInternals } from '../index.mjs';

const json = data => Response.json({ code: 0, data });

async function readJournal(directory) {
  const raw = await readFile(join(directory, 'sub2api-migrations.jsonl'), 'utf8');
  const sources = {};
  for (const line of raw.trim().split('\n')) {
    const record = JSON.parse(line);
    sources[record.sourceKey] = record.entry;
  }
  return { version: 2, sources };
}

const KEY = 'sk-slot-fixture-key';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-slots-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
    sub2api: {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://one.example.test', siteName: 'First Site', email: 'one@example.test', loginEmail: 'one@example.test',
        protocol: 'auto', accessToken: 'access-one', apiKeyId: 1,
        apiKeys: [{ id: 1, key: KEY, usable: true, unlimited: true, remaining: 0, active: true }],
      },
    },
    'sub2api#second': {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://two.example.test', email: 'two@example.test', loginEmail: 'two@example.test',
        protocol: 'auto', accessToken: 'access-two', apiKeyId: 2,
        apiKeys: [{ id: 2, key: KEY, usable: true, unlimited: true, remaining: 0, active: true }],
      },
    },
  }));
  return directory;
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { await run(); } finally { globalThis.fetch = original; }
}

test('provider models restores legacy per-group model ids kept in providers.json picks', async t => {
  const directory = await fixture(t);
  const aliasId = 'shared-model@sub2api:g1:k1';
  await writeFile(join(directory, 'providers.json'), JSON.stringify({
    providers: [{ id: 'sub2api', models: [aliasId], delisted: [] }],
  }));
  const first = await site00({ directory });
  const auth = {
    type: 'api', key: 'key-one',
    metadata: {
      site: 'https://one.example.test', protocol: 'auto', apiKeyId: 1,
      apiKeys: [
        { id: 1, key: 'key-one', usable: true, unlimited: true, remaining: 0, active: true, platform: 'openai', groupId: 1, groupName: 'One' },
        { id: 2, key: 'key-two', usable: true, unlimited: true, remaining: 0, platform: 'openai', groupId: 2, groupName: 'Two' },
      ],
    },
  };
  const modelList = (items) => Response.json({ object: 'list', data: items });
  await withFetch(async (url) => {
    if (new URL(String(url)).pathname === '/v1/models') {
      return modelList([{ id: 'shared-model', name: 'Shared Model' }]);
    }
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const models = await first.provider.models({}, { auth });
    assert.ok(models['shared-model']);
    assert.ok(models[aliasId]);
    assert.equal(models[aliasId].api.id, aliasId);
  });
});

test('invalid providers.json shapes fail closed instead of dropping legacy picks', async t => {
  const directory = await fixture(t);
  const first = await site00({ directory });
  const auth = {
    type: 'api', key: 'key-one',
    metadata: {
      site: 'https://one.example.test', protocol: 'auto', apiKeyId: 1,
      apiKeys: [{ id: 1, key: 'key-one', usable: true, unlimited: true, remaining: 0, active: true, platform: 'openai', groupId: 1 }],
    },
  };
  await withFetch(async () => Response.json({ object: 'list', data: [{ id: 'shared-model' }] }), async () => {
    for (const value of [
      { providers: 42 },
      { providers: null },
      { providers: [{ id: 'sub2api', models: 'legacy-model' }] },
      { providers: [{ id: 'sub2api', models: null }] },
    ]) {
      await writeFile(join(directory, 'providers.json'), JSON.stringify(value));
      await assert.rejects(first.provider.models({}, { auth }), /模型列表读取失败/);
    }
  });
});

test('delisted legacy model ids are not restored', async t => {
  const directory = await fixture(t);
  const aliasId = 'shared-model@sub2api:g1:k1';
  await writeFile(join(directory, 'providers.json'), JSON.stringify({
    providers: [{ id: 'sub2api', models: [], delisted: [aliasId] }],
  }));
  const first = await site00({ directory });
  const auth = {
    type: 'api', key: 'key-one',
    metadata: {
      site: 'https://one.example.test', protocol: 'auto', apiKeyId: 1,
      apiKeys: [
        { id: 1, key: 'key-one', usable: true, unlimited: true, remaining: 0, active: true, platform: 'openai', groupId: 1, groupName: 'One' },
        { id: 2, key: 'key-two', usable: true, unlimited: true, remaining: 0, platform: 'openai', groupId: 2, groupName: 'Two' },
      ],
    },
  };
  await withFetch(async () => Response.json({ object: 'list', data: [{ id: 'shared-model', name: 'Shared Model' }] }),
    async () => {
      const models = await first.provider.models({}, { auth });
      assert.ok(models['shared-model']);
      assert.equal(models[aliasId], undefined);
    });
});

test('a saved add-slot auth keeps its provider key and a fresh add slot gets another id', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-add-reload-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
    'sub2api-add': {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://legacy.example.test', email: 'legacy@example.test', loginEmail: 'legacy@example.test',
        protocol: 'auto', accessToken: 'access-legacy', apiKeyId: 1,
        apiKeys: [{ id: 1, key: KEY, usable: true, unlimited: true, remaining: 0, active: true }],
      },
    },
  }));
  const first = await site00({ directory });
  const second = await site01({ directory });
  assert.equal(first.auth.provider, 'sub2api-add');
  assert.equal(second.auth.provider, 'sub2api-site-01');
});

test('derived site provider ids avoid external providers, route groups and the add slot', async t => {
  const directory = await fixture(t);
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
    sub2api: {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://one.example.test', siteName: 'First Site', email: 'one@example.test',
        protocol: 'auto', accessToken: 'access-one', apiKeyId: 1,
        apiKeys: [{ id: 1, key: KEY, usable: true, unlimited: true, remaining: 0, active: true }],
      },
    },
    'sub2api#second': {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://two.example.test', email: 'two@example.test',
        protocol: 'auto', accessToken: 'access-two', apiKeyId: 2,
        apiKeys: [{ id: 2, key: KEY, usable: true, unlimited: true, remaining: 0, active: true }],
      },
    },
    'sub2api#third': {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://legacy.example.test', email: 'legacy@example.test',
        protocol: 'auto', accessToken: 'access-three', apiKeyId: 3,
        apiKeys: [{ id: 3, key: KEY, usable: true, unlimited: true, remaining: 0, active: true }],
      },
    },
  }));
  await writeFile(join(directory, 'providers.json'), JSON.stringify({
    providers: [{ id: 'sub2api-two-example-test', name: 'Foreign' }],
    groups: [{ id: 'sub2api-legacy-example-test', members: [] }],
  }));
  const [first, second, third, add] = await Promise.all([
    site00({ directory }), site01({ directory }), site02({ directory }), site03({ directory }),
  ]);
  assert.equal(first.auth.provider, 'sub2api');
  assert.equal(second.auth.provider, 'sub2api-legacy-example-test-879b21fa');
  assert.notEqual(third.auth.provider, 'sub2api-two-example-test');
  assert.equal(add.auth.provider, 'sub2api-add');
});

test('add-slot target provider ids reserve foreign, listed and group ids', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-target-reserve-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'plugin-auth.json');
  await writeFile(file, JSON.stringify({
    sub2api: {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://one.example.test', providerId: 'sub2api', email: 'one@example.test', loginEmail: 'one@example.test',
        accessToken: 'access-one', apiKeyId: 1,
        apiKeys: [{ id: 1, key: KEY, usable: true, unlimited: true, remaining: 0, active: true }],
      },
    },
  }));
  await writeFile(join(directory, 'plugin-providers.json'), JSON.stringify({ providers: [
    { id: 'sub2api', spec: 'github:wyf9661/magpie-sub2api' },
    { id: 'sub2api-three-example-test', spec: 'github:other/other-plugin' },
  ] }));
  await writeFile(join(directory, 'providers.json'), JSON.stringify({
    providers: [{ id: 'sub2api-four-example-test' }],
    groups: [{ id: 'sub2api-five-example-test', members: [] }],
  }));
  const add = await site01({ directory });
  assert.equal(add.auth.provider, 'sub2api-add');
  const doc = JSON.parse(await readFile(file, 'utf8'));
  const cases = [
    ['https://three.example.test', 'sub2api-three-example-test'],
    ['https://four.example.test', 'sub2api-four-example-test'],
    ['https://five.example.test', 'sub2api-five-example-test'],
  ];
  await withFetch(async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/me') return json({ id: 3, email: 'new@example.test' });
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 3, group_id: 1, status: 'active', key: 'key-new', quota: 0, quota_used: 0 }] });
    return Response.json({ object: 'list', data: [{ id: 'model' }] });
  }, async () => {
    for (const [site, base] of cases) {
      const result = await add.auth.methods[1].authorize({
        site, siteName: '', accessToken: 'access-new', refreshToken: '', protocol: 'responses',
        usagePath: '', checkinSite: '', checkinStatusPath: '', checkinClaimPath: '',
      });
      assert.equal(result.type, 'success', site);
      assert.notEqual(result.provider, base, site);
      assert.match(result.provider, new RegExp(`^${base}-[0-9a-f]{8}$`), site);
      doc[result.provider] = { type: 'api', key: result.key, metadata: result.metadata };
      await writeFile(file, JSON.stringify(doc));
    }
  });
  const registry = await pluginInternals.siteRegistry(directory);
  for (const [site] of cases) {
    const entry = registry.find(item => item.site === site);
    assert.ok(entry, site);
    assert.match(entry.providerId, /-([0-9a-f]{8})$/, site);
  }
});

test('named site slots expose one independent Sub2API provider per configured site plus an add-site slot', async t => {
  const directory = await fixture(t);
  const [first, second, add] = await Promise.all([
    site00({ directory }), site01({ directory }), site02({ directory }),
  ]);
  assert.equal(first.auth.provider, 'sub2api');
  assert.equal(second.auth.provider, 'sub2api-two-example-test');
  assert.equal(add.auth.provider, 'sub2api-add');
  assert.equal(first.auth.single, false);
  assert.equal(second.auth.single, false);
  const officialIcon = 'https://raw.githubusercontent.com/Wei-Shaw/sub2api/07309401b38b37b62a89d184bf4b4094eb3efc71/assets/logo.svg';
  assert.equal(first.auth.icon, officialIcon);
  assert.equal(first.auth.icon, second.auth.icon);
  assert.equal(first.config && typeof first.config, 'function');
  const config = { provider: {} };
  await first.config(config);
  await second.config(config);
  await add.config(config);
  assert.equal(config.provider.sub2api.name, 'First Site · one.example.test');
  assert.equal(config.provider['sub2api-two-example-test'].name, 'Sub2API · two.example.test');
  assert.equal(config.provider['sub2api-add'].name, 'Sub2API');
});

test('new login is saved under the derived site provider id before the next host reload', async t => {
  const directory = await fixture(t);
  const add = await site02({ directory });
  const config = { provider: {} };
  await add.config(config);
  await withFetch(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/me') return json({ email: 'three@example.test' });
    if (path === '/api/v1/keys') return json({
      page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 3, group_id: 7, status: 'active', key: 'key-three', quota: 0, quota_used: 0 }],
    });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const method = add.auth.methods.find(item => item.label.includes('访问令牌'));
    const result = await method.authorize({
      site: 'https://three.example.test', siteName: 'Third Site', accessToken: 'access-three', refreshToken: '', protocol: 'responses',
      usagePath: '', checkinStatusPath: '', checkinClaimPath: '',
    });
    assert.equal(result.type, 'success');
    assert.equal(result.provider, 'sub2api-three-example-test');
    assert.equal(result.metadata.providerId, 'sub2api-three-example-test');
    assert.equal(config.provider['sub2api-add'].name, 'Sub2API');
    assert.equal(result.metadata.site, 'https://three.example.test');
  });
});

test('all 100 serial slots share one snapshot; a new host input rebuilds it', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-host-load-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const items = Object.fromEntries(Array.from({ length: 99 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    const id = `sub2api-site-${n}`;
    return [id, { type: 'api', key: KEY, metadata: { providerId: id, site: `https://test-${n}.example.test` } }];
  }));
  const save = () => writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(items));
  await save();
  const hostInput = { directory };
  const providers = [];
  for (const factory of Object.values(slots)) {
    providers.push((await factory(hostInput)).auth?.provider);
    if (providers.length === 1) {
      delete items['sub2api-site-01'];
      await save();
    }
  }
  assert.equal(providers.length, 100);
  assert.equal(new Set(providers).size, 100);
  assert.deepEqual(providers.slice(-3), ['sub2api-site-98', 'sub2api-site-99', 'sub2api-add']);
  const reload = { directory };
  assert.equal((await slots.site00(reload)).auth.provider, 'sub2api-site-02');
  assert.equal((await slots.site98(reload)).auth.provider, 'sub2api-add');
  assert.deepEqual(await slots.site99(reload), {});
});

test('a host load keeps its site slot assignment after auth changes; a new load refreshes it', async t => {
  const directory = await fixture(t);
  const file = join(directory, 'plugin-auth.json');
  const hostInput = { directory };
  assert.equal((await slots.site00(hostInput)).auth.provider, 'sub2api');
  const changed = JSON.parse(await readFile(file, 'utf8'));
  changed['sub2api#second'].metadata.accessToken = 'new-local-login';
  await writeFile(file, JSON.stringify(changed));
  assert.equal((await slots.site01(hostInput)).auth.provider, 'sub2api-two-example-test');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), changed);
  delete changed['sub2api#second'];
  await writeFile(file, JSON.stringify(changed));
  assert.equal((await slots.site02(hostInput)).auth.provider, 'sub2api-add');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), changed);
  const reload = { directory };
  assert.equal((await slots.site00(reload)).auth.provider, 'sub2api');
  assert.equal((await slots.site01(reload)).auth.provider, 'sub2api-add');
  assert.deepEqual(await slots.site02(reload), {});
});

test('the host snapshot cannot move a changed legacy credential or overwrite an occupied target', async t => {
  for (const mode of ['removed', 'replaced', 'target', 'group']) {
    const directory = await fixture(t);
    const file = join(directory, 'plugin-auth.json');
    const doc = JSON.parse(await readFile(file, 'utf8'));
    doc.sub2api.metadata.providerId = 'sub2api';
    await writeFile(file, JSON.stringify(doc));
    if (mode === 'group') await writeFile(join(directory, 'providers.json'), JSON.stringify({ groups: { 'sub2api-two-example-test': {} } }));
    const writes = [];
    const input = { directory, client: { auth: {
      async lock({ path }, run) { return run(structuredClone(doc[path.id])); },
      async set({ path, body }) { writes.push(path.id); doc[path.id] = body; },
      async remove({ path }) { writes.push(path.id); delete doc[path.id]; },
    } } };
    await site00(input);
    if (mode === 'removed') delete doc['sub2api#second'];
    if (mode === 'replaced') doc['sub2api#second'].metadata.accessToken = 'new-auth';
    if (mode === 'target') doc['sub2api-two-example-test#second'] = structuredClone(doc.sub2api);
    await writeFile(file, JSON.stringify(doc));
    await site01(input);
    if (mode === 'group') {
      // Copied under a derived id that stays clear of the occupied provider
      // id; the source keeps its own key because the host has no conditional
      // delete.
      assert.equal(writes.length, 1);
      assert.match(writes[0], /^sub2api-two-example-test-[0-9a-f]{8}#second$/);
      assert.ok(!writes.includes('sub2api-two-example-test#second'));
    } else if (mode === 'target') {
      // The occupied key is never overwritten; a deterministic fallback alias
      // target is used instead of leaving the account permanently dead.
      assert.equal(writes.length, 1);
      assert.match(writes[0], /^sub2api-two-example-test#[0-9a-f]{8}$/);
      assert.notEqual(writes[0], 'sub2api-two-example-test#second');
      assert.deepEqual(doc['sub2api-two-example-test#second'], doc.sub2api);
    } else {
      assert.deepEqual(writes, [], mode);
    }
  }
});

test('reserves persisted IDs before assigning sorted sites and checks map keys and hashed collisions', async t => {
  const directory = await fixture(t);
  const stable = 'sub2api-legacy-example-test';
  const occupied = stable + '-879b21fa';
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
    'sub2api-add': { metadata: { site: 'https://legacy.example.test' } },
    [stable]: { metadata: { site: 'https://z.example.test', providerId: stable } },
  }));
  await writeFile(join(directory, 'providers.json'), JSON.stringify({ groups: { [occupied]: { id: 'other' } } }));
  const input = { directory };
  const a = await site00(input), b = await site01(input);
  assert.equal(b.auth.provider, stable);
  assert.notEqual(a.auth.provider, stable);
  assert.notEqual(a.auth.provider, occupied);
});

test('revalidates the add slot after login I/O before changing live config or returning success', async t => {
  const directory = await fixture(t);
  const add = await site02({ directory });
  const config = {};
  add.config(config);
  await withFetch(async url => {
    if (String(url).endsWith('/auth/me')) {
      const file = join(directory, 'plugin-auth.json');
      const records = JSON.parse(await readFile(file, 'utf8'));
      records['sub2api-add'] = { type: 'api', key: 'another', metadata: { site: 'https://other.example.test' } };
      await writeFile(file, JSON.stringify(records));
      return json({ email: 'three@example.test' });
    }
    if (String(url).includes('/keys?')) return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 3, group_id: 7, status: 'active', key: 'key-three', quota: 0, quota_used: 0 }] });
    return Response.json({ object: 'list', data: [{ id: 'model' }] });
  }, async () => {
    const result = await add.auth.methods[1].authorize({ site: 'https://three.example.test', accessToken: 'test', protocol: 'responses' });
    assert.equal(result.type, 'failed');
    assert.equal(config.provider['sub2api-add'].name, 'Sub2API');
  });
});

test('same-host overlapping adds cannot both return a write for the same slot', async t => {
  const directory = await fixture(t);
  const add = await site02({ directory });
  let calls = 0;
  await withFetch(async url => {
    if (String(url).endsWith('/auth/me')) { calls++; return json({ email: 'three@example.test' }); }
    if (String(url).includes('/keys?')) return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 3, group_id: 7, status: 'active', key: 'key-three', quota: 0, quota_used: 0 }] });
    return Response.json({ object: 'list', data: [{ id: 'model' }] });
  }, async () => {
    const results = await Promise.all(['three', 'four'].map(host => add.auth.methods[1].authorize({
      site: `https://${host}.example.test`, accessToken: 'test', protocol: 'responses' })));
    assert.equal(results.filter(r => r.type === 'success').length, 1);
    assert.equal(calls, 1);
  });
});

test('a provider slot never forwards a mismatched account or site', async t => {
  const directory = await fixture(t);
  const first = await site00({ directory });
  const account = { key: 'test-model', metadata: { site: 'https://other.example.test', protocol: 'responses' } };
  let calls = 0;
  await withFetch(async () => { calls++; return new Response('unexpected'); }, async () => {
    const loader = await first.auth.loader(async () => account);
    assert.equal(loader.apiKey, '');
    assert.equal((await loader.fetch('https://other.example.test/v1/responses')).status, 403);
    assert.deepEqual(await first.provider.models({}, { auth: account }), {});
    assert.equal(calls, 0);
  });
});

test('multiple accounts at one site are allowed to sign in without a record-count conflict', async t => {
  const directory = await fixture(t);
  const file = join(directory, 'plugin-auth.json');
  const auth = JSON.parse(await readFile(file, 'utf8'));
  auth['sub2api#second'].metadata.site = auth.sub2api.metadata.site;
  await writeFile(file, JSON.stringify(auth));
  const first = await site00({ directory });
  let calls = 0;
  await withFetch(async url => {
    calls++;
    if (String(url).endsWith('/auth/me')) return json({ email: 'another@example.test', id: 9 });
    if (String(url).includes('/keys?')) return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 9, group_id: 7, status: 'active', key: 'key-nine', quota: 0, quota_used: 0 }] });
    return Response.json({ object: 'list', data: [{ id: 'model' }] });
  }, async () => {
    const result = await first.auth.methods[1].authorize({ accessToken: 'test-access' });
    assert.equal(result.type, 'success');
    assert.ok(calls > 0);
  });
});

test('a second sign-in to an existing site joins its provider instead of creating a rival entry', async t => {
  const directory = await fixture(t);
  const file = join(directory, 'plugin-auth.json');
  const doc = JSON.parse(await readFile(file, 'utf8'));
  doc['sub2api#direct'] = {
    type: 'api', key: 'direct-key-one',
    metadata: {
      site: 'https://one.example.test', providerId: 'sub2api', authMode: 'api-key',
      apiKeyId: 'active', protocol: 'responses', accountName: 'Direct One',
    },
  };
  await writeFile(file, JSON.stringify(doc));
  const [first, second, add] = await Promise.all([site00({ directory }), site01({ directory }), site02({ directory })]);
  assert.equal(first.auth.provider, 'sub2api');
  assert.equal(second.auth.provider, 'sub2api-two-example-test');
  assert.equal(add.auth.provider, 'sub2api-add');
  await withFetch(async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/me') return json({ id: 9, email: 'nine@example.test' });
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 9, group_id: 7, status: 'active', key: 'key-nine', quota: 0, quota_used: 0 }] });
    return Response.json({ object: 'list', data: [{ id: 'model-nine' }] });
  }, async () => {
    const panel = await add.auth.methods[1].authorize({
      site: 'https://one.example.test', accessToken: 'test-nine', refreshToken: '', protocol: 'responses',
      usagePath: '', checkinStatusPath: '', checkinClaimPath: '',
    });
    assert.equal(panel.type, 'success');
    assert.equal(panel.provider, 'sub2api');
    assert.equal(panel.metadata.providerId, 'sub2api');
    const direct = await add.auth.methods[2].authorize({
      site: 'https://one.example.test', apiKey: 'direct-key-two', accountName: 'Direct Two',
      protocol: 'responses', modelsPath: '',
    });
    assert.equal(direct.type, 'success');
    assert.equal(direct.provider, 'sub2api');
    assert.equal(direct.metadata.providerId, 'sub2api');
    // What the host does with those results: save each under result.provider
    // with a fresh account key (host.js save()/freshKey()).
    doc['sub2api#nine'] = { type: 'api', key: panel.key, metadata: panel.metadata };
    doc['sub2api#direct-two'] = { type: 'api', key: direct.key, metadata: direct.metadata };
    await writeFile(file, JSON.stringify(doc));
  });
  const registry = await pluginInternals.siteRegistry(directory);
  const entries = registry.filter(entry => entry.site === 'https://one.example.test');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].providerId, 'sub2api');
  assert.deepEqual(entries[0].records.map(({ key }) => key).sort(),
    ['sub2api', 'sub2api#direct', 'sub2api#direct-two', 'sub2api#nine']);
  const reload = await site00({ directory });
  assert.equal(reload.auth.provider, 'sub2api');
  const reloadAdd = await site02({ directory });
  assert.equal(reloadAdd.auth.provider, 'sub2api-add');
});

test('an account another plugin owns is never grouped into a Sub2API site provider', async t => {
  const directory = await fixture(t);
  const file = join(directory, 'plugin-auth.json');
  const doc = JSON.parse(await readFile(file, 'utf8'));
  doc['sub2api-foreign#x'] = {
    type: 'api', key: 'foreign-key',
    metadata: { site: 'https://one.example.test', providerId: 'sub2api-foreign' },
  };
  await writeFile(file, JSON.stringify(doc));
  await writeFile(join(directory, 'plugin-providers.json'), JSON.stringify({
    providers: [{ id: 'sub2api-foreign', spec: 'github:someone/other-plugin' }],
  }));
  const first = await site00({ directory });
  assert.equal(first.auth.provider, 'sub2api');
  const registry = await pluginInternals.siteRegistry(directory);
  const siteOne = registry.find(entry => entry.site === 'https://one.example.test');
  assert.deepEqual(siteOne.records.map(({ key }) => key), ['sub2api']);
  assert.equal(registry.some(entry => entry.providerId === 'sub2api-foreign'), false);
});

test('a derived site id named in providers.json before plugin-providers lists it stays the provider id', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-derived-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const id = 'sub2api-one-example-test';
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
    [id]: {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://one.example.test', providerId: id, email: 'one@example.test', accessToken: 'access-one',
        apiKeyId: 1, apiKeys: [{ id: 1, key: KEY, usable: true, unlimited: true, remaining: 0, active: true }],
      },
    },
  }));
  await writeFile(join(directory, 'providers.json'), JSON.stringify({ providers: [{ id, models: ['m'] }] }));
  const first = await site00({ directory });
  assert.equal(first.auth.provider, id);
  const add = await site01({ directory });
  assert.equal(add.auth.provider, 'sub2api-add');
});

test('a rival account key at one site is copied under the chosen provider id and idempotent on reload', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-rival-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canonical = 'sub2api-one-example-test';
  const rival = 'sub2api-one-example-test-879b21fa';
  const doc = {
    [canonical]: {
      type: 'api', key: 'key-one',
      metadata: { site: 'https://one.example.test', providerId: canonical, email: 'one@example.test',
        loginEmail: 'one@example.test', accessToken: 'tok-one', apiKeyId: 1,
        apiKeys: [{ id: 1, key: 'key-one', usable: true, unlimited: true, remaining: 0, active: true }] },
    },
    [rival]: {
      type: 'api', key: 'key-two',
      metadata: { site: 'https://one.example.test', providerId: rival, email: 'two@example.test',
        loginEmail: 'two@example.test', accessToken: 'tok-two', apiKeyId: 2,
        apiKeys: [{ id: 2, key: 'key-two', usable: true, unlimited: true, remaining: 0, active: true }] },
    },
  };
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(doc));
  const load = async () => {
    const writes = [];
    const current = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
    const input = { directory, client: { auth: {
      async lock({ path }, run) { return run(current[path.id] === undefined ? undefined : structuredClone(current[path.id])); },
      async set({ path, body }) { writes.push(path.id); current[path.id] = body; },
    } } };
    const first = await site00(input);
    await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(current));
    return { first, writes, doc: current };
  };
  const one = await load();
  assert.equal(one.first.auth.provider, canonical);
  assert.equal(one.writes.length, 1);
  assert.match(one.writes[0], /^sub2api-one-example-test#[0-9a-f]{8}$/);
  assert.equal(one.doc[one.writes[0]].metadata.providerId, canonical);
  assert.equal(one.doc[one.writes[0]].metadata.loginEmail, 'two@example.test');
  assert.equal(one.doc[rival].metadata.loginEmail, 'two@example.test');
  assert.equal(one.doc[canonical].metadata.loginEmail, 'one@example.test');
  const two = await load();
  assert.equal(two.first.auth.provider, canonical);
  assert.deepEqual(two.writes, []);
});

test('same loaded first-site add hook accepts a second account for its site and rejects another site', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-first-add-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'plugin-auth.json');
  const hostInput = { directory };
  const hook = await site00(hostInput);
  assert.equal(hook.auth.provider, 'sub2api');
  const site = 'https://one.example.test';
  const models = [];
  await withFetch(async url => {
    const path = new URL(String(url)).pathname;
    models.push(path);
    if (path === '/v1/models') return Response.json({ object: 'list', data: [{ id: 'model-one' }] });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const method = hook.auth.methods.find(item => item.label === 'API Key 直连');
    const first = await method.authorize({ site, apiKey: 'key-first', accountName: 'First', protocol: 'responses', modelsPath: '' });
    assert.equal(first.type, 'success');
    assert.equal(first.provider, 'sub2api');
    const firstRecord = { type: 'api', key: first.key, metadata: first.metadata };
    await writeFile(file, JSON.stringify({ sub2api: firstRecord }));
    const second = await method.authorize({ site, apiKey: 'key-second', accountName: 'Second', protocol: 'responses', modelsPath: '' });
    assert.equal(second.type, 'success');
    assert.equal(second.provider, 'sub2api');
    assert.equal(second.metadata.providerId, 'sub2api');
    const secondRecord = { type: 'api', key: second.key, metadata: second.metadata };
    await writeFile(file, JSON.stringify({ sub2api: firstRecord, 'sub2api#second': secondRecord }));
    assert.equal(hook.auth.same(firstRecord, secondRecord), false);
    const calls = models.length;
    const other = await method.authorize({ site: 'https://other.example.test', apiKey: 'key-other', accountName: 'Other', protocol: 'responses', modelsPath: '' });
    assert.equal(other.type, 'failed');
    assert.equal(models.length, calls);
    const registry = await pluginInternals.siteRegistry(directory);
    const entry = registry.find(item => item.site === site);
    assert.equal(entry.providerId, 'sub2api');
    assert.deepEqual(entry.records.map(({ key }) => key).sort(), ['sub2api', 'sub2api#second']);
  });
  const reload = await site00({ directory });
  assert.equal(reload.auth.provider, 'sub2api');
  await withFetch(async url => {
    if (new URL(String(url)).pathname === '/v1/models') return Response.json({ object: 'list', data: [{ id: 'model-one' }] });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const method = reload.auth.methods.find(item => item.label === 'API Key 直连');
    const third = await method.authorize({ apiKey: 'key-third', accountName: 'Third', protocol: 'responses', modelsPath: '' });
    assert.equal(third.type, 'success');
    assert.equal(third.metadata.providerId, 'sub2api');
  });
});

function migratedFixture(provider, site, key, email, token, id) {
  return {
    type: 'api', key,
    metadata: {
      site, providerId: provider, email, loginEmail: email, accessToken: token, apiKeyId: id,
      apiKeys: [{ id, key, usable: true, unlimited: true, remaining: 0, active: true }],
    },
  };
}

function mockHostClient(directory, doc, writes, options = {}) {
  let current = structuredClone(doc)
  const removed = []
  const client = { auth: {
    async lock({ path }, run) {
      return run(current[path.id] === undefined ? undefined : structuredClone(current[path.id]));
    },
    async set({ path, body }) {
      writes.push(path.id);
      const stored = options.corrupt === path.id ? options.corruptBody(body) : structuredClone(body);
      current[path.id] = stored;
      await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(current));
    },
    async remove({ path }) { removed.push(path.id); delete current[path.id]; },
  } };
  return { client, removed, current: () => current };
}

test('migration only treats a target as placed after readback matches and keeps the source', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-migrate-readback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canonical = 'sub2api-first';
  const rival = 'sub2api-rival';
  const site = 'https://one.example.test';
  const source = migratedFixture(canonical, site, 'key-two', 'two@example.test', 'tok-two', 2);
  const doc = { [rival]: source };
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(doc));
  const writes = [];
  const { client, removed, current } = mockHostClient(directory, doc, writes, {
    corrupt: canonical,
    corruptBody: body => ({ ...body, metadata: { ...body.metadata, accessToken: 'tampered' } }),
  });
  await pluginInternals.server({ directory, client }, {}, 0);
  assert.equal(writes.length, 2);
  assert.equal(writes[0], canonical);
  assert.match(writes[1], /^sub2api-first#[0-9a-f]{8}$/);
  assert.deepEqual(current()[rival], source);
  assert.equal(current()[writes[1]].metadata.providerId, canonical);
  assert.equal(current()[writes[1]].metadata.accessToken, 'tok-two');
  assert.deepEqual(removed, []);
});

test('migrated rival source is an alias only while an equivalent canonical copy exists', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-migrate-alias-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canonical = 'sub2api-first';
  const rival = 'sub2api-rival';
  const site = 'https://one.example.test';
  const doc = {
    [canonical]: migratedFixture(canonical, site, 'key-one', 'one@example.test', 'tok-one', 1),
    [rival]: migratedFixture(rival, site, 'key-two', 'two@example.test', 'tok-two', 2),
  };
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(doc));
  const writes = [];
  const { client, removed } = mockHostClient(directory, doc, writes);
  const hook = await pluginInternals.server({ directory, client }, {}, 0);
  assert.equal(hook.auth.provider, canonical);
  assert.equal(writes.length, 1);
  assert.match(writes[0], /^sub2api-first#[0-9a-f]{8}$/);
  const fetchFor = (tokenId, email) => async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/me') return json({ id: tokenId, email });
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: tokenId, group_id: 1, status: 'active', key: `model-key-${tokenId}`, quota: 0, quota_used: 0 }] });
    return Response.json({ object: 'list', data: [{ id: 'model' }] });
  };
  await withFetch(fetchFor(2, 'two@example.test'), async () => {
    const same = await hook.auth.methods[1].authorize({ accessToken: 'tok-two-new', refreshToken: '', protocol: 'responses', usagePath: '', checkinStatusPath: '', checkinClaimPath: '' });
    assert.equal(same.type, 'success');
    assert.equal(same.metadata.providerId, canonical);
  });
  await withFetch(fetchFor(3, 'three@example.test'), async () => {
    const another = await hook.auth.methods[1].authorize({ accessToken: 'tok-three', refreshToken: '', protocol: 'responses', usagePath: '', checkinStatusPath: '', checkinClaimPath: '' });
    assert.equal(another.type, 'success');
    assert.equal(another.metadata.providerId, canonical);
  });
  assert.deepEqual(removed, []);
  const saved = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  assert.equal(saved[rival].metadata.accessToken, 'tok-two');
  assert.equal(saved[rival].metadata.providerId, rival);
  const fresh = await pluginInternals.server({ directory }, {}, 0);
  await withFetch(fetchFor(4, 'four@example.test'), async () => {
    const again = await fresh.auth.methods[1].authorize({ accessToken: 'tok-four', refreshToken: '', protocol: 'responses', usagePath: '', checkinStatusPath: '', checkinClaimPath: '' });
    assert.equal(again.type, 'success');
    assert.equal(again.metadata.providerId, canonical);
  });
});

test('migrated source stays an alias after canonical credentials rotate and the journal stays nonsecret', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-migrate-rotate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canonical = 'sub2api-first';
  const rival = 'sub2api-rival';
  const site = 'https://one.example.test';
  const doc = {
    [canonical]: migratedFixture(canonical, site, 'key-one', 'one@example.test', 'tok-one', 1),
    [rival]: migratedFixture(rival, site, 'key-two', 'two@example.test', 'tok-two', 2),
  };
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(doc));
  const writes = [];
  const { client } = mockHostClient(directory, doc, writes);
  const hook = await pluginInternals.server({ directory, client }, {}, 0);
  assert.equal(hook.auth.provider, canonical);
  assert.equal(writes.length, 1);
  const copyKey = writes[0];
  const journal = await readJournal(directory);
  assert.deepEqual(Object.keys(journal.sources), [rival]);
  assert.equal(journal.sources[rival].targetKey, copyKey);
  assert.equal(journal.sources[rival].providerId, canonical);
  assert.equal(typeof journal.sources[rival].identity.emailDigest, 'string');
  assert.equal(journal.sources[rival].identity.email, undefined);
  assert.equal(journal.sources[rival].identity.userId, undefined);
  assert.equal((await stat(join(directory, 'sub2api-migrations.jsonl'))).mode & 0o777, 0o600);
  const journalText = JSON.stringify(journal);
  for (const forbidden of ['tok-one', 'tok-two', 'key-one', 'key-two', 'two@example.test', 'accessToken', 'refreshToken', 'password', 'checkinCookie', 'cookie']) {
    assert.equal(journalText.includes(forbidden), false, forbidden);
  }

  const rotated = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  rotated[copyKey].metadata.accessToken = 'tok-two-rotated';
  rotated[copyKey].metadata.refreshToken = 'refresh-two-rotated';
  rotated[copyKey].metadata.expiresAt = Date.now() + 3_600_000;
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(rotated));
  const secondWrites = [];
  const second = mockHostClient(directory, rotated, secondWrites);
  const fresh = await pluginInternals.server({ directory, client: second.client }, {}, 0);
  assert.equal(fresh.auth.provider, canonical);
  assert.deepEqual(secondWrites, []);
  assert.deepEqual(await readJournal(directory), journal);
  const fetchFor = (tokenId, email) => async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/me') return json({ id: tokenId, email });
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: tokenId, group_id: 1, status: 'active', key: `model-key-${tokenId}`, quota: 0, quota_used: 0 }] });
    return Response.json({ object: 'list', data: [{ id: 'model' }] });
  };
  await withFetch(fetchFor(4, 'four@example.test'), async () => {
    const result = await fresh.auth.methods[1].authorize({ accessToken: 'tok-four', refreshToken: '', protocol: 'responses', usagePath: '', checkinStatusPath: '', checkinClaimPath: '' });
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.providerId, canonical);
  });
  const saved = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  assert.equal(saved[copyKey].metadata.accessToken, 'tok-two-rotated');
  assert.equal(saved[rival].metadata.accessToken, 'tok-two');
});

test('migration journal uses permissioned atomic appends under concurrent writers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-journal-concurrent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entries = Array.from({ length: 32 }, (_, index) => ({
    sourceKey: `sub2api-rival#${index}`,
    entry: {
      providerId: 'sub2api-site',
      targetKey: `sub2api-site#${index}`,
      identity: { kind: 'panel', site: 'https://example.test', emailDigest: `${String(index).padStart(2, '0')}${'a'.repeat(62)}` },
    },
  }));
  await Promise.all(entries.map(({ sourceKey, entry }) => pluginInternals.updateMigrationJournal(directory, sourceKey, entry)));
  const journal = await readJournal(directory);
  assert.equal(Object.keys(journal.sources).length, entries.length);
  assert.equal((await stat(join(directory, 'sub2api-migrations.jsonl'))).mode & 0o777, 0o600);
  await writeFile(join(directory, 'sub2api-migrations.jsonl'), '{"version":2');
  await assert.rejects(
    () => pluginInternals.readMigrationJournal(directory),
    /Cannot read sub2api-migrations\.jsonl safely/,
  );
});

test('an existing empty or blank journal blocks source migration on reload', async t => {
  const directory = await fixture(t);
  const doc = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  const writes = [];
  const { client } = mockHostClient(directory, doc, writes);
  for (const text of ['', '\n', '\n\n']) {
    await writeFile(join(directory, 'sub2api-migrations.jsonl'), text);
    await assert.rejects(pluginInternals.server({ directory, client }, {}, 1), /Cannot read sub2api-migrations\.jsonl safely/);
    assert.deepEqual(writes, []);
  }
});

test('migration journal rejects malformed records before writing and on reload', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'sub2api-migrations.jsonl');
  const entry = { providerId: 'sub2api', targetKey: 'sub2api#two', identity: {
    kind: 'panel', site: 'https://two.example.test', userIdDigest: 'a'.repeat(64),
  } };
  for (const [sourceKey, bad] of [
    ['sub2api-other\n', entry],
    ['sub2api-other', { ...entry, identity: { ...entry.identity, userIdDigest: 'A'.repeat(64) } }],
    ['sub2api-other', { ...entry, identity: { ...entry.identity, email: 'private@example.test' } }],
    ['sub2api-other', { ...entry, targetKey: 'sub2api#bad\n' }],
  ]) {
    await assert.rejects(pluginInternals.updateMigrationJournal(directory, sourceKey, bad), /migration/i);
    await assert.rejects(stat(path), { code: 'ENOENT' });
    await writeFile(path, JSON.stringify({ version: 2, sourceKey, entry: bad }) + '\n');
    await assert.rejects(pluginInternals.readMigrationJournal(directory), /Cannot read/);
    await rm(path);
  }
});

test('a queued migration rechecks retirement after acquiring the source lock', async t => {
  const directory = await fixture(t);
  const doc = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  const writes = [];
  const { client } = mockHostClient(directory, doc, writes);
  const lock = client.auth.lock;
  client.auth.lock = async (request, run) => {
    const key = request.path.id;
    if (key === 'sub2api#second') {
      // Another host migrated the source and the user signed out while we waited.
      await pluginInternals.updateMigrationJournal(directory, key, {
        providerId: 'sub2api-two-example-test', targetKey: 'sub2api-two-example-test#second',
        identity: pluginInternals.authIdentityOf(doc[key]),
      });
    }
    return lock(request, run);
  };
  await pluginInternals.server({ directory, client }, {}, 1);
  assert.deepEqual(writes, []);
});

test('migration does not report success when the retirement record cannot be persisted', async t => {
  const directory = await fixture(t);
  const doc = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  const { client } = mockHostClient(directory, doc, []);
  const save = client.auth.set;
  client.auth.set = async request => {
    await save(request);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(directory, 'sub2api-migrations.jsonl'));
  };
  await assert.rejects(pluginInternals.server({ directory, client }, {}, 1), /migration/i);
});

test('canonical sign-out and fresh host reload do not resurrect a migrated rival source', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-migrate-signout-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canonical = 'sub2api-first';
  const rival = 'sub2api-rival';
  const site = 'https://one.example.test';
  const doc = {
    [canonical]: migratedFixture(canonical, site, 'key-one', 'one@example.test', 'tok-one', 1),
    [rival]: migratedFixture(rival, site, 'key-two', 'two@example.test', 'tok-two', 2),
  };
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(doc));
  const writes = [];
  const first = mockHostClient(directory, doc, writes);
  await pluginInternals.server({ directory, client: first.client }, {}, 0);
  assert.equal(writes.length, 1);
  const copyKey = writes[0];

  // The host can only sign out keys under the canonical provider prefix.
  const signedOut = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  delete signedOut[copyKey];
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(signedOut));
  const secondWrites = [];
  const second = mockHostClient(directory, signedOut, secondWrites);
  const fresh = await pluginInternals.server({ directory, client: second.client }, {}, 0);
  assert.equal(fresh.auth.provider, canonical);
  assert.deepEqual(secondWrites, []);
  const afterReload = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  assert.equal(afterReload[copyKey], undefined);
  assert.ok(afterReload[rival]);
  const registry = await pluginInternals.siteRegistry(directory);
  const entry = registry.find(item => item.site === site);
  assert.ok(entry);
  assert.deepEqual(entry.records.map(({ key }) => key), [canonical]);
  assert.equal(registry.some(item => item.providerId === rival), false);

  // Signing out the remaining canonical account leaves only the hidden source.
  delete afterReload[canonical];
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(afterReload));
  const thirdWrites = [];
  const third = mockHostClient(directory, afterReload, thirdWrites);
  await pluginInternals.server({ directory, client: third.client }, {}, 0);
  assert.deepEqual(thirdWrites, []);
  const finalDoc = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  assert.deepEqual(Object.keys(finalDoc), [rival]);
  const finalRegistry = await pluginInternals.siteRegistry(directory);
  assert.equal(finalRegistry.some(item => item.site === site), false);
  assert.equal(finalRegistry.some(item => item.providerId === rival), false);
});

test('migration target collision uses a deterministic fallback alias target', async t => {
  for (const occupyFallback of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), 'sub2api-migrate-collision-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const site = 'https://one.example.test';
    const canonical = 'sub2api';
    const rival = 'sub2api-rival';
    const sourceKey = `${rival}#second`;
    const occupiedTarget = `${canonical}#second`;
    const digest = createHash('sha256').update(sourceKey).digest('hex').slice(0, 8);
    const fallbackTarget = `${canonical}#${digest}`;
    const expectedTarget = occupyFallback ? `${canonical}#${digest}-2` : fallbackTarget;
    const doc = {
      [canonical]: migratedFixture(canonical, site, 'key-one', 'one@example.test', 'tok-one', 1),
      [occupiedTarget]: migratedFixture(canonical, site, 'key-nine', 'nine@example.test', 'tok-nine', 9),
      [sourceKey]: migratedFixture(rival, site, 'key-two', 'two@example.test', 'tok-two', 2),
    };
    if (occupyFallback) doc[fallbackTarget] = migratedFixture(canonical, site, 'key-eight', 'eight@example.test', 'tok-eight', 8);
    await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(doc));
    const writes = [];
    const { client } = mockHostClient(directory, doc, writes);
    const hook = await pluginInternals.server({ directory, client }, {}, 0);
    assert.equal(hook.auth.provider, canonical);
    assert.deepEqual(writes, [expectedTarget]);
    const saved = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
    assert.equal(saved[occupiedTarget].metadata.loginEmail, 'nine@example.test');
    assert.equal(saved[expectedTarget].metadata.loginEmail, 'two@example.test');
    assert.equal(saved[expectedTarget].metadata.providerId, canonical);
    assert.equal(saved[sourceKey].metadata.loginEmail, 'two@example.test');
    const journal = await readJournal(directory);
    assert.equal(journal.sources[sourceKey].targetKey, expectedTarget);
    const secondWrites = [];
    const second = mockHostClient(directory, saved, secondWrites);
    const fresh = await pluginInternals.server({ directory, client: second.client }, {}, 0);
    assert.equal(fresh.auth.provider, canonical);
    assert.deepEqual(secondWrites, []);
    await withFetch(async url => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/auth/me') return json({ id: 5, email: 'five@example.test' });
      if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
        items: [{ id: 5, group_id: 1, status: 'active', key: 'key-five', quota: 0, quota_used: 0 }] });
      return Response.json({ object: 'list', data: [{ id: 'model' }] });
    }, async () => {
      const result = await fresh.auth.methods[1].authorize({ accessToken: 'tok-five', refreshToken: '', protocol: 'responses', usagePath: '', checkinStatusPath: '', checkinClaimPath: '' });
      assert.equal(result.type, 'success');
      assert.equal(result.metadata.providerId, canonical);
    });
  }
});

test('a hidden legacy sub2api#second source does not steal the canonical sub2api provider id', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-migrate-prefix-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const siteA = 'https://one.example.test';
  const siteB = 'https://two.example.test';
  const doc = {
    sub2api: migratedFixture('sub2api', siteA, 'key-one', 'one@example.test', 'tok-one', 1),
    'sub2api#second': migratedFixture('sub2api', siteB, 'key-two', 'two@example.test', 'tok-two', 2),
  };
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(doc));
  const writes = [];
  const first = mockHostClient(directory, doc, writes);
  const firstInput = { directory, client: first.client };
  const hook = await pluginInternals.server(firstInput, {}, 0);
  await pluginInternals.server(firstInput, {}, 1);
  assert.equal(hook.auth.provider, 'sub2api');
  assert.equal(writes.length, 1);
  assert.match(writes[0], /^sub2api-two-example-test#second$/);
  const journal = await readJournal(directory);
  assert.equal(journal.sources['sub2api#second'].targetKey, writes[0]);
  const saved = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  const registry = await pluginInternals.siteRegistry(directory);
  const siteAEntry = registry.find(item => item.site === siteA);
  const siteBEntry = registry.find(item => item.site === siteB);
  assert.equal(siteAEntry.providerId, 'sub2api');
  assert.deepEqual(siteAEntry.records.map(({ key }) => key), ['sub2api']);
  assert.equal(siteBEntry.providerId, 'sub2api-two-example-test');
  assert.deepEqual(siteBEntry.records.map(({ key }) => key), [writes[0]]);
  assert.ok(saved['sub2api#second']);
  const secondWrites = [];
  const second = mockHostClient(directory, saved, secondWrites);
  const fresh = await pluginInternals.server({ directory, client: second.client }, {}, 0);
  assert.equal(fresh.auth.provider, 'sub2api');
  assert.deepEqual(secondWrites, []);
});

test('shared policy prefers canonical records over a retained rival source', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-policy-source-first-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  const rival = 'sub2api-rival';
  const canonical = 'sub2api';
  const source = {
    type: 'api', key: 'source-key',
    metadata: {
      site, providerId: rival, email: 'source@example.test', loginEmail: 'source@example.test', userId: 2,
      accessToken: 'source-access', refreshToken: 'source-refresh', password: 'source-password',
      checkinCookie: 'sid=source-cookie', usagePath: '/old/wallet', modelsPath: '/old/models', siteName: 'Old Site',
      apiKeys: [{ id: 2, key: 'source-key', usable: true, unlimited: true, remaining: 0, active: true }],
    },
  };
  const canonicalRecord = {
    type: 'api', key: 'canon-key',
    metadata: {
      site, providerId: canonical, email: 'canon@example.test', loginEmail: 'canon@example.test', userId: 1,
      accessToken: 'canon-access', refreshToken: 'canon-refresh', password: 'canon-password',
      checkinCookie: 'sid=canon-cookie', usagePath: '/new/wallet', modelsPath: '/new/models', siteName: 'New Site',
      preferredGroups: ['Group New'], userAgent: 'canon-agent/1.0',
      requestHeaders: { 'x-canon': 'yes', authorization: 'Bearer leak', cookie: 'leak', 'x-api-key': 'leak' },
      apiKeys: [{ id: 1, key: 'canon-key', usable: true, unlimited: true, remaining: 0, active: true }],
    },
  };
  const sourceCopy = {
    type: 'api', key: 'source-copy-key',
    metadata: {
      site, providerId: canonical, email: 'source@example.test', loginEmail: 'source@example.test', userId: 2,
      accessToken: 'copy-access', refreshToken: 'copy-refresh',
      apiKeys: [{ id: 2, key: 'source-copy-key', usable: true, unlimited: true, remaining: 0, active: true }],
    },
  };
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
    [rival]: source,
    [canonical]: canonicalRecord,
    [`${canonical}#sourcecopy`]: sourceCopy,
  }));
  const hook = await pluginInternals.server({ directory }, {}, 0);
  assert.equal(hook.auth.provider, canonical);
  let meHeaders;
  await withFetch(async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/me') { meHeaders = init.headers; return json({ id: 3, email: 'new@example.test' }); }
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 3, group_id: 3, status: 'active', key: 'key-new', quota: 0, quota_used: 0 }] });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const result = await hook.auth.methods[1].authorize({
      accessToken: 'new-access', refreshToken: '', protocol: 'responses', usagePath: '', checkinSite: '', checkinStatusPath: '', checkinClaimPath: '',
    });
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.usagePath, '/new/wallet');
    assert.equal(result.metadata.modelsPath, '/new/models');
    assert.equal(result.metadata.siteName, 'New Site');
    assert.deepEqual(result.metadata.preferredGroups, ['Group New']);
    assert.equal(result.metadata.userAgent, 'canon-agent/1.0');
    assert.deepEqual(result.metadata.requestHeaders, { 'x-canon': 'yes' });
    assert.equal(result.metadata.checkinCookie, undefined);
    const text = JSON.stringify(result.metadata);
    for (const secret of ['source-access', 'source-refresh', 'source-password', 'source-cookie', 'canon-access', 'canon-refresh', 'canon-password', 'canon-cookie']) {
      assert.equal(text.includes(secret), false, secret);
    }
    assert.equal(meHeaders['user-agent'], 'canon-agent/1.0');
    assert.equal(meHeaders['x-canon'], 'yes');
  });
});

test('conflicting rival metadata rejects authorize when no canonical copy matches', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-migrate-stale-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canonical = 'sub2api-first';
  const rival = 'sub2api-rival';
  const site = 'https://one.example.test';
  const doc = {
    [canonical]: migratedFixture(canonical, site, 'key-one', 'one@example.test', 'tok-one', 1),
    [rival]: migratedFixture(rival, site, 'key-two', 'two@example.test', 'tok-two', 2),
  };
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(doc));
  const hook = await pluginInternals.server({ directory }, {}, 0);
  let calls = 0;
  await withFetch(async () => { calls++; throw new Error('unexpected fetch'); }, async () => {
    const result = await hook.auth.methods[1].authorize({ accessToken: 'tok-new', refreshToken: '', protocol: 'responses', usagePath: '', checkinStatusPath: '', checkinClaimPath: '' });
    assert.equal(result.type, 'failed');
    assert.match(result.error, /更改|changed|重新加载/);
  });
  assert.equal(calls, 0);
});

function sitePolicyFixture(directory, site, metadata = {}) {
  return writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
    sub2api: {
      type: 'api', key: 'key-one',
      metadata: {
        site, providerId: 'sub2api', siteName: 'Site One',
        email: 'one@example.test', loginEmail: 'one@example.test', userId: 1,
        accessToken: 'access-one', refreshToken: 'refresh-one', password: 'password-one',
        apiKeyId: 1, apiKeys: [{ id: 1, key: 'key-one', usable: true, unlimited: true, remaining: 0, active: true }],
        usagePath: '/wallet/custom', usageStatsPath: '/stats/custom', usageUnit: 'USD',
        checkinSite: 'https://checkin.example.test', checkinStatusPath: '/checkin/status', checkinClaimPath: '/checkin/claim',
        checkinFormat: 'history', checkinStatusQuery: { month: '2026-12' }, checkinClaimBody: { mode: 'normal' },
        checkinCookie: 'sid=first-cookie',
        preferredGroups: ['公益', 14], userAgent: 'codex_cli_rs/1.0',
        requestHeaders: { 'x-client-name': 'codex', authorization: 'Bearer leak', cookie: 'sid=leak', 'x-api-key': 'leak' },
        ...metadata,
      },
    },
  }));
}

test('second account on a site inherits shared non-secret policy and never sibling secrets', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-policy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  await sitePolicyFixture(directory, site);
  const hook = await site00({ directory });
  let meHeaders;
  await withFetch(async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/me') {
      meHeaders = init.headers;
      return json({ id: 2, email: 'two@example.test', balance: 3 });
    }
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 2, group_id: 2, status: 'active', key: 'key-two', quota: 0, quota_used: 0 }] });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const result = await hook.auth.methods[1].authorize({
      siteName: '', accessToken: 'access-two', refreshToken: 'refresh-two', protocol: 'responses',
      usagePath: '', checkinSite: '', checkinStatusPath: '', checkinClaimPath: '',
    });
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.siteName, 'Site One');
    assert.equal(result.metadata.usagePath, '/wallet/custom');
    assert.equal(result.metadata.usageStatsPath, '/stats/custom');
    assert.equal(result.metadata.usageUnit, 'USD');
    assert.equal(result.metadata.checkinSite, 'https://checkin.example.test');
    assert.equal(result.metadata.checkinStatusPath, '/checkin/status');
    assert.equal(result.metadata.checkinClaimPath, '/checkin/claim');
    assert.equal(result.metadata.checkinFormat, 'history');
    assert.deepEqual(result.metadata.checkinStatusQuery, { month: '2026-12' });
    assert.deepEqual(result.metadata.checkinClaimBody, { mode: 'normal' });
    assert.deepEqual(result.metadata.preferredGroups, ['公益', 14]);
    assert.equal(result.metadata.userAgent, 'codex_cli_rs/1.0');
    assert.deepEqual(result.metadata.requestHeaders, { 'x-client-name': 'codex' });
    assert.equal(result.metadata.checkinCookie, undefined);
    assert.equal(result.metadata.accessToken, 'access-two');
    assert.equal(result.metadata.refreshToken, 'refresh-two');
    assert.equal(result.metadata.password, undefined);
    assert.equal(JSON.stringify(result.metadata).includes('access-one'), false);
    assert.equal(JSON.stringify(result.metadata).includes('refresh-one'), false);
    assert.equal(JSON.stringify(result.metadata).includes('password-one'), false);
    assert.equal(JSON.stringify(result.metadata).includes('first-cookie'), false);
    assert.deepEqual(result.metadata.apiKeys.map(key => key.id), [2]);
    assert.equal(meHeaders['user-agent'], 'codex_cli_rs/1.0');
    assert.equal(meHeaders['x-client-name'], 'codex');
    assert.equal(meHeaders.cookie, undefined);
    assert.equal(meHeaders['x-api-key'], undefined);
  });
});

test('re-login prompts show current site endpoints and keep them when left blank', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-prompt-hint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  await sitePolicyFixture(directory, site, { modelsPath: '/models/custom' });
  const hook = await site00({ directory });
  const byKey = (method) => Object.fromEntries(method.prompts.map(prompt => [prompt.key, prompt]));
  const at = byKey(hook.auth.methods.find(m => m.label === 'Sub2API 访问令牌（AT）'));
  assert.equal(at.usagePath.placeholder, '/wallet/custom');
  assert.match(at.usagePath.message, /留空保持不变/);
  assert.equal(at.checkinSite.placeholder, 'https://checkin.example.test');
  assert.match(at.checkinSite.message, /留空保持不变/);
  assert.equal(at.checkinStatusPath.placeholder, '/checkin/status');
  assert.match(at.checkinStatusPath.message, /留空保持不变/);
  assert.equal(at.checkinClaimPath.placeholder, '/checkin/claim');
  assert.match(at.checkinClaimPath.message, /留空保持不变/);
  const direct = byKey(hook.auth.methods.find(m => m.label === 'API Key 直连'));
  assert.equal(direct.modelsPath.placeholder, '/models/custom');
  assert.match(direct.modelsPath.message, /留空保持不变/);
});

test('a login email in the site-name field preserves the existing site label', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-site-name-email-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  await sitePolicyFixture(directory, site);
  const hook = await site00({ directory });
  await withFetch(async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/login') return json({ access_token: 'access-three', refresh_token: 'refresh-three', expires_in: 3600,
      user: { id: 3, email: 'three@example.test' } });
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 3, group_id: 3, status: 'active', key: 'key-three', quota: 0, quota_used: 0 }] });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const result = await hook.auth.methods[0].authorize({
      siteName: 'three@example.test', email: 'three@example.test', password: 'password-three',
      operation: 'read', protocol: 'responses',
    });
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.loginEmail, 'three@example.test');
    assert.equal(result.metadata.siteName, 'Site One');
  });
});

test('a stored login email is not reused as the site display name', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-site-name-stored-email-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  await sitePolicyFixture(directory, site, {
    siteName: 'one@example.test', email: 'one@example.test', loginEmail: 'one@example.test',
  });
  const hook = await site00({ directory });
  const config = { provider: {} };
  await hook.config(config);
  assert.equal(config.provider.sub2api.name, 'Sub2API · one.example.test');
});

test('a stored login email is not reused after answering the email prompt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-site-name-stored-email-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  await sitePolicyFixture(directory, site, {
    siteName: 'one@example.test', email: 'one@example.test', loginEmail: 'one@example.test',
  });
  const hook = await site00({ directory });
  const method = hook.auth.methods[0];
  const inputs = {};
  let prompt = await method.ask(inputs);
  assert.equal(prompt.key, 'siteName');
  inputs.siteName = '';
  prompt = await method.ask(inputs);
  assert.equal(prompt.key, 'email');
  inputs.email = 'one@example.test';
  prompt = await method.ask(inputs);
  assert.equal(prompt.key, 'password');
  inputs.password = 'password-three';
  inputs.operation = 'read';
  inputs.protocol = 'responses';
  await withFetch(async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/login') return json({ access_token: 'access-three', refresh_token: 'refresh-three', expires_in: 3600,
      user: { id: 1, email: 'one@example.test' } });
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 1, group_id: 1, status: 'active', key: 'key-three', quota: 0, quota_used: 0 }] });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const result = await method.authorize(inputs);
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.loginEmail, 'one@example.test');
    assert.notEqual(result.metadata.siteName, 'one@example.test');
  });
});

test('an email-shaped custom site name that differs from the login email is preserved', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-site-name-custom-email-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  await sitePolicyFixture(directory, site, { siteName: 'ops@example.test' });
  const hook = await site00({ directory });
  const config = { provider: {} };
  await hook.config(config);
  assert.equal(config.provider.sub2api.name, 'ops@example.test · one.example.test');
});

test('direct-key site name may match its account name', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-site-name-direct-account-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  await sitePolicyFixture(directory, site);
  const hook = await site00({ directory });
  await withFetch(async url => {
    if (new URL(String(url)).pathname === '/v1/models') return Response.json({ object: 'list', data: [{ id: 'direct-model' }] });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const method = hook.auth.methods.find(item => item.label === 'API Key 直连');
    const result = await method.authorize({ siteName: 'Work', apiKey: 'direct-key-work', accountName: 'Work', protocol: 'responses', modelsPath: '' });
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.siteName, 'Work');
    assert.equal(result.metadata.accountName, 'Work');
    await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
      sub2api: { type: 'api', key: result.key, metadata: result.metadata },
    }));
    const reloaded = await site00({ directory });
    const config = { provider: {} };
    await reloaded.config(config);
    assert.equal(config.provider.sub2api.name, 'Work · one.example.test');
  });
});

test('explicit shared policy fields override inherited site policy on a password sign-in', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-policy-explicit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test';
  await sitePolicyFixture(directory, site);
  const hook = await site00({ directory });
  await withFetch(async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/login') return json({ access_token: 'access-three', refresh_token: 'refresh-three', expires_in: 3600,
      user: { id: 3, email: 'three@example.test' } });
    if (path === '/api/v1/keys') return json({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 3, group_id: 3, status: 'active', key: 'key-three', quota: 0, quota_used: 0 }] });
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const result = await hook.auth.methods[0].authorize({
      siteName: '', email: 'three@example.test', password: 'password-three', operation: 'read', protocol: 'responses',
      usagePath: '/override/wallet', preferredGroups: [7, 'Group Seven'],
      userAgent: 'custom-agent/2.0', requestHeaders: { 'x-custom': 'yes', authorization: 'Bearer no' },
      checkinCookie: 'sid=second-cookie',
    });
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.usagePath, '/override/wallet');
    assert.equal(result.metadata.usageStatsPath, '/stats/custom');
    assert.equal(result.metadata.checkinSite, 'https://checkin.example.test');
    assert.deepEqual(result.metadata.preferredGroups, [7, 'Group Seven']);
    assert.equal(result.metadata.userAgent, 'custom-agent/2.0');
    assert.deepEqual(result.metadata.requestHeaders, { 'x-custom': 'yes' });
    assert.equal(result.metadata.checkinCookie, 'sid=second-cookie');
    assert.equal(result.metadata.accessToken, 'access-three');
    assert.equal(result.metadata.refreshToken, 'refresh-three');
    assert.equal(JSON.stringify(result.metadata).includes('first-cookie'), false);
  });
});

test('direct key account inherits shared site policy and modelsPath without panel secrets', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-policy-direct-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = 'https://one.example.test/service';
  await sitePolicyFixture(directory, site, { modelsPath: '/service/v1/models' });
  const hook = await site00({ directory });
  let calls = [];
  await withFetch(async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers });
    if (new URL(String(url)).pathname === '/service/v1/models') {
      return Response.json({ object: 'list', data: [{ id: 'direct-model' }] });
    }
    throw new Error(`unexpected request: ${url}`);
  }, async () => {
    const method = hook.auth.methods.find(item => item.label === 'API Key 直连');
    const result = await method.authorize({ apiKey: 'direct-key-one', accountName: 'Direct', protocol: 'responses', modelsPath: '' });
    assert.equal(result.type, 'success');
    assert.equal(new URL(calls[0].url).pathname, '/service/v1/models');
    assert.equal(calls[0].headers['user-agent'], 'codex_cli_rs/1.0');
    assert.equal(calls[0].headers['x-client-name'], 'codex');
    assert.equal(result.metadata.modelsPath, '/service/v1/models');
    assert.equal(result.metadata.userAgent, 'codex_cli_rs/1.0');
    assert.deepEqual(result.metadata.requestHeaders, { 'x-client-name': 'codex' });
    assert.deepEqual(result.metadata.preferredGroups, ['公益', 14]);
    assert.equal(result.metadata.checkinCookie, undefined);
    assert.equal(result.metadata.accessToken, undefined);
    assert.equal(result.metadata.refreshToken, undefined);
    assert.equal(result.metadata.password, undefined);
    assert.equal(JSON.stringify(result.metadata).includes('password-one'), false);
  });
});
