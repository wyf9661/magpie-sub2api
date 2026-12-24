import test from 'node:test'
import assert from 'node:assert/strict'
import { checkinOnce, usageOnce, savedApiKeys } from '../internal.mjs'
import { _internal } from '../index.mjs'

const json = (data) => Response.json({ code: 0, data })
const originalFetch = globalThis.fetch

function withFetch(fetcher, run) {
  globalThis.fetch = fetcher
  return Promise.resolve().then(run).finally(() => { globalThis.fetch = originalFetch })
}

test('GPT legacy group keys become read-only Sub2API key records without calling the panel key-list API', () => {
  const auth = {
    type: 'api', key: 'gpt-group-3',
    metadata: {
      site: 'https://example.test', legacyGptMigration: true, primaryGroup: 3,
      groupKeys: { 3: 'gpt-group-3', 4: 'gpt-group-4' },
      modelGroups: { 'gpt-6.1-sol': 4 },
      userAgent: 'codex_cli_rs/0.177.4 (Linux; x86_64)',
    },
  }
  const keys = savedApiKeys(auth)
  assert.equal(keys.length, 2)
  assert.equal(keys.find(key => key.groupId === 3).key, 'gpt-group-3')
  assert.equal(keys.find(key => key.groupId === 4).key, 'gpt-group-4')
  assert.equal(keys.find(key => key.key === auth.key).active, true)
})

test('Responses migration strips unsupported chaining and lifts system/developer into instructions', async () => {
  const input = new Request('https://example.test/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-6.1-sol', store: true, previous_response_id: 'prior',
      input: [
        { role: 'system', content: 'system text' },
        { role: 'developer', content: [{ type: 'input_text', text: 'developer text' }] },
        { role: 'user', content: 'hello' },
      ],
    }),
  })
  const normalized = await _internal.normalizeResponsesRequest(input)
  const body = await normalized.json()
  assert.equal(body.store, false)
  assert.equal(body.previous_response_id, undefined)
  assert.equal(body.instructions, 'system text\n\ndeveloper text')
  assert.deepEqual(body.input, [{ role: 'user', content: 'hello' }])
})

test('configured model headers and user agent are applied without replacing API-key auth', async () => {
  const auth = {
    type: 'api', key: 'primary-key',
    metadata: {
      site: 'https://example.test', userAgent: 'codex_cli_rs/0.177.4 (Linux; x86_64)',
      requestHeaders: { 'x-client-name': 'codex' },
    },
  }
  const built = _internal.modelRequest('https://example.test/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: 'hello' }),
  }, 'https://example.test', 'selected-key', auth)
  assert.ok(built.request)
  assert.equal(built.request.headers.get('authorization'), 'Bearer selected-key')
  assert.equal(built.request.headers.get('user-agent'), auth.metadata.userAgent)
  assert.equal(built.request.headers.get('x-client-name'), 'codex')
})

test('site-specific panel check-in format maps status and claim without retrying an already-completed claim', async () => {
  const auth = {
    type: 'api', key: 'model-key',
    metadata: {
      site: 'https://example.test', accessToken: 'panel-token',
      checkinStatusPath: '/api/v1/user/checkin', checkinClaimPath: '/api/v1/user/checkin',
      checkinFormat: 'panel',
    },
  }
  const calls = []
  await withFetch(async (url, init) => {
    calls.push([new URL(String(url)).pathname, init.method ?? 'GET'])
    if ((init.method ?? 'GET') === 'GET') return json({ enabled: true, claimed_today: true, amount: 30, total_count: 6 })
    throw new Error('already-signed status must not trigger POST')
  }, async () => {
    const result = await checkinOnce(auth)
    assert.equal(result.outcome, 'done')
    assert.deepEqual(calls, [['/api/v1/user/checkin', 'GET']])
  })
})

test('usage can read a site balance endpoint and a separate account usage-stat endpoint', async () => {
  const auth = {
    type: 'api', key: 'model-key',
    metadata: {
      site: 'https://example.test', accessToken: 'panel-token', email: 'person@example.test',
      usagePath: '/api/v1/user/profile', usageStatsPath: '/api/v1/usage/dashboard/stats', usageUnit: 'USD',
      userAgent: 'opencode/2.5.0', requestHeaders: { 'x-client-name': 'opencode' },
    },
  }
  const calls = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    calls.push([target.pathname, new Headers(init.headers).get('user-agent'), new Headers(init.headers).get('x-client-name')])
    if (target.pathname === '/api/v1/user/profile') return json({ balance: 87.5, dedicated_balance: 4 })
    if (target.pathname === '/api/v1/usage/dashboard/stats') return json({
      total_actual_cost: 12, today_actual_cost: 1.25, today_requests: 3, today_tokens: 640,
    })
    throw new Error(`unexpected request ${target.pathname}`)
  }, async () => {
    const result = await usageOnce(auth)
    assert.equal(result.balance, '87.50 USD')
    assert.equal(result.user, 'person@example.test')
    assert.equal(result.windows.find(item => item.name === '累计用量')?.display, '12.00 USD')
    assert.equal(result.windows.find(item => item.name === '今日消费')?.display, '1.25 USD · 3 次 · 640 tokens')
    assert.equal(result.windows.find(item => item.name === '专属额度')?.display, '4.00 USD')
    assert.deepEqual(calls.map(call => call[0]), ['/api/v1/user/profile', '/api/v1/usage/dashboard/stats'])
    assert.ok(calls.every(call => call[1] === 'opencode/2.5.0' && call[2] === 'opencode'))
  })
})


test('NBAPI claimed check-in format maps claimed true to success and claimed false to already-done', async () => {
  const auth = {
    type: 'api', key: 'nbapi-key',
    metadata: {
      site: 'https://nbapi.example.test', accessToken: 'nbapi-token',
      checkinStatusPath: '/api/v1/user/daily-checkin',
      checkinClaimPath: '/api/v1/user/daily-checkin/claim',
      checkinFormat: 'custom',
    },
  }
  const calls = []
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const method = init.method ?? 'GET'
    calls.push(`${method} ${target.pathname}`)
    if (method === 'GET') return json({ checked_in: false, claimed: true, reward: 8, min_reward: 5, max_reward: 20, next_reset_at: '2026-12-23T00:00:00+08:00' })
    return json({ checked_in: true, claimed: true, reward: 8, min_reward: 5, max_reward: 20 })
  }, async () => {
    const claimed = await checkinOnce(auth)
    assert.equal(claimed.outcome, 'claimed')
    assert.equal(claimed.credit, 8)
    assert.deepEqual(calls, ['GET /api/v1/user/daily-checkin', 'POST /api/v1/user/daily-checkin/claim'])
  })

  const doneCalls = []
  await withFetch(async (url, init) => {
    doneCalls.push(`${init.method ?? 'GET'} ${new URL(String(url)).pathname}`)
    return json({ checked_in: true, claimed: false, reward: 8, min_reward: 5, max_reward: 20 })
  }, async () => {
    const done = await checkinOnce(auth)
    assert.equal(done.outcome, 'done')
    assert.deepEqual(doneCalls, ['GET /api/v1/user/daily-checkin'])
  })
})

test('custom check-in format supports claim and perks response families', async () => {
  const cases = [
    {
      format: 'claim', statusPath: '/claim/api/status', claimPath: '/claim/api/daily',
      status: { enabled: true, claimed_today: false, claimed_amount: 0, available: 8, target_usd: 10, balance: 2 },
      claim: { amount: 8 },
    },
    {
      format: 'perks', statusPath: '/perks/api/status', claimPath: '/perks/api/checkin',
      status: { user: { banned: false }, checkin: { done: false, amount: 10, streak: 2 } },
      claim: { amount: 10, streak: 3 },
    },
  ]
  for (const entry of cases) {
    const auth = {
      type: 'api', key: 'model-key',
      metadata: {
        site: 'https://example.test', accessToken: 'panel-token',
        checkinStatusPath: entry.statusPath, checkinClaimPath: entry.claimPath,
        checkinFormat: entry.format,
      },
    }
    const calls = []
    await withFetch(async (url, init) => {
      const target = new URL(String(url))
      const method = init.method ?? 'GET'
      calls.push([target.pathname, method])
      return method === 'GET' ? json(entry.status) : json(entry.claim)
    }, async () => {
      const result = await checkinOnce(auth)
      assert.equal(result.outcome, 'claimed', entry.format)
      assert.equal(result.credit, entry.format === 'claim' ? 8 : 10)
      assert.deepEqual(calls, [[entry.statusPath, 'GET'], [entry.claimPath, 'POST']])
    })
  }
})
