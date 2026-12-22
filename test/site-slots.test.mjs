import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { site00, site01, site02 } from '../site-plugins.mjs';

const KEY = 'sk-slot-fixture-key';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-slots-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify({
    sub2api: {
      type: 'api', key: KEY,
      metadata: {
        site: 'https://one.example.test', email: 'one@example.test', loginEmail: 'one@example.test',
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

test('named site slots expose one independent Sub2API provider per configured site plus an add-site slot', async t => {
  const directory = await fixture(t);
  const [first, second, add] = await Promise.all([
    site00({ directory }), site01({ directory }), site02({ directory }),
  ]);
  assert.equal(first.auth.provider, 'sub2api');
  assert.equal(second.auth.provider, 'sub2api-site-01');
  assert.equal(add.auth.provider, 'sub2api-add');
  assert.equal(first.auth.single, true);
  assert.equal(second.auth.single, true);
  assert.equal(first.config && typeof first.config, 'function');
  const config = { provider: {} };
  await first.config(config);
  await second.config(config);
  await add.config(config);
  assert.equal(config.provider.sub2api.name, 'Sub2API · one.example.test');
  assert.equal(config.provider['sub2api-site-01'].name, 'Sub2API · two.example.test');
  assert.equal(config.provider['sub2api-add'].name, 'Sub2API');
});
