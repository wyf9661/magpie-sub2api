import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { site00, site01, site02, site03 } from '../site-plugins.mjs';
import * as slots from '../site-plugins.mjs';

const json = data => Response.json({ code: 0, data });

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

test('a saved add-slot auth is assigned a stable site provider and keeps a fresh add slot', async t => {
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
  assert.equal(first.auth.provider, 'sub2api-legacy-example-test');
  assert.equal(second.auth.provider, 'sub2api-add');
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

test('named site slots expose one independent Sub2API provider per configured site plus an add-site slot', async t => {
  const directory = await fixture(t);
  const [first, second, add] = await Promise.all([
    site00({ directory }), site01({ directory }), site02({ directory }),
  ]);
  assert.equal(first.auth.provider, 'sub2api');
  assert.equal(second.auth.provider, 'sub2api-two-example-test');
  assert.equal(add.auth.provider, 'sub2api-add');
  assert.equal(first.auth.single, true);
  assert.equal(second.auth.single, true);
  assert.match(first.auth.icon, /^data:image\/svg\+xml,/);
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

test('new login is saved to the already-loaded add-site hook until the next host reload', async t => {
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
    assert.equal(result.provider, 'sub2api-add');
    assert.equal(config.provider['sub2api-add'].name, 'Third Site · three.example.test');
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
    if (mode === 'group') await writeFile(join(directory, 'providers.json'), JSON.stringify({ groups: { 'sub2api-two-example-test': {} } }));
    await writeFile(file, JSON.stringify(doc));
    await site01(input);
    assert.deepEqual(writes, [], mode);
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

test('conflicting accounts at one site prevent a single-account login before I/O', async t => {
  const directory = await fixture(t);
  const file = join(directory, 'plugin-auth.json');
  const auth = JSON.parse(await readFile(file, 'utf8'));
  auth['sub2api#second'].metadata.site = auth.sub2api.metadata.site;
  await writeFile(file, JSON.stringify(auth));
  const first = await site00({ directory });
  let calls = 0;
  await withFetch(async () => { calls++; return new Response('unexpected'); }, async () => {
    const result = await first.auth.methods[1].authorize({ accessToken: 'local-test' });
    assert.equal(result.type, 'failed');
    assert.equal(calls, 0);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), auth);
  });
});
