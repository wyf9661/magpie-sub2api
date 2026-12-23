import test from 'node:test'
import assert from 'node:assert/strict'
import { checkinOnce } from '../internal.mjs'

const originalFetch = globalThis.fetch
function withFetch(fetcher, run) {
  globalThis.fetch = fetcher
  return Promise.resolve().then(run).finally(() => { globalThis.fetch = originalFetch })
}
const raw = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

test('bare JSON check-in endpoints are accepted for claim format', async () => {
  const auth = {
    type: 'api', key: 'sk-test',
    metadata: {
      site: 'https://openminds.example.test', accessToken: 'tok', userAgent: 'opencode/2.5.0',
      checkinFormat: 'claim', checkinStatusPath: '/claim/api/status', checkinClaimPath: '/claim/api/daily',
    },
  }
  const calls = []
  await withFetch(async (url, init) => {
    const u = new URL(String(url)), method = init.method ?? 'GET'
    calls.push(`${method} ${u.pathname}`)
    if (method === 'GET') return raw({ enabled: true, claimed_today: false, claimed_amount: 0, available: 9.79 })
    return raw({ amount: 9.79 })
  }, async () => {
    const claimed = await checkinOnce(auth)
    assert.equal(claimed.outcome, 'claimed')
    assert.equal(claimed.credit, 9.79)
    assert.deepEqual(calls, ['GET /claim/api/status', 'POST /claim/api/daily'])
  })

  await withFetch(async () => raw({ enabled: true, claimed_today: true, claimed_amount: 9.79, available: 0 }), async () => {
    const done = await checkinOnce(auth)
    assert.equal(done.outcome, 'done')
  })
})

test('bare JSON check-in endpoints are accepted for perks format and keep HTTP errors', async () => {
  const auth = {
    type: 'api', key: 'sk-test',
    metadata: {
      site: 'https://jarvisai.example.test', accessToken: 'tok', userAgent: 'opencode/2.5.0',
      checkinFormat: 'perks', checkinStatusPath: '/perks/api/status', checkinClaimPath: '/perks/api/checkin',
    },
  }
  await withFetch(async (url, init) => {
    if ((init.method ?? 'GET') === 'GET') return raw({ user: { id: 1, banned: false }, checkin: { done: false, amount: 420, streak: 6 } })
    return raw({ error: 'maintenance' }, 503)
  }, async () => {
    const result = await checkinOnce(auth)
    assert.equal(result.outcome, 'failed')
    assert.match(result.message, /could not be confirmed/)
  })
})
