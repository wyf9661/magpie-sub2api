// Run in a fresh process per scenario. Pass the candidate or an archived base
// directory, e.g. bun scripts/bench-phase2.mjs . responses 3 30.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , dir, scenario, size, samples = '30', parallel = '1'] = process.argv
const count = Number(size), rounds = Number(samples), concurrency = Number(parallel)
const target = file => pathToFileURL(resolve(dir, file)).href
const slots = await import(target('site-plugins.mjs'))
const { _internal } = await import(target('index.mjs'))
const work = await mkdtemp(join(tmpdir(), 'sub2api-bench-'))
const site = 'https://bench.example.test'
const nbytes = 3_410_000
const apiKeys = Array.from({ length: count }, (_, i) => ({ id: i + 1, key: `test-key-${i + 1}`,
  usable: true, platform: 'openai', unlimited: true, active: i === 0 }))
const auth = { type: 'api', key: apiKeys[0].key, metadata: { site, protocol: 'responses', apiKeyId: 1, apiKeys } }
let attempts = 0, verify = false

function request() {
  const data = { model: 'test-model', input: [{ role: 'user', content: '' }], stream: true, store: false }
  data.input[0].content = 'x'.repeat(nbytes - JSON.stringify(data).length)
  const body = JSON.stringify(data)
  assert.equal(Buffer.byteLength(body), nbytes)
  globalThis.fetch = async req => {
    attempts++
    const id = Number(req.headers.get('authorization').split('-').at(-1))
    if (verify) {
      assert.equal(id, attempts)
      assert.equal(await req.text(), body)
    }
    return id === count ? new Response('ok') : new Response('busy', { status: 503 })
  }
  return async () => {
    const result = await _internal.runModelRequest({ input: site + '/v1/responses', init: {
      method: 'POST', headers: { 'content-type': 'application/json' }, body }, site, auth })
    assert.equal(result.status, 200)
  }
}

async function registry() {
  const rows = Array.from({ length: count }, (_, i) => {
    const providerId = `sub2api-test-${i}`
    return [providerId, { type: 'api', key: `fixture-${i}`, metadata: {
      providerId, site: `https://site${i}.example.test`, email: `${i}@example.test` } }]
  })
  for (const [file, value] of [['plugin-auth.json', Object.fromEntries(rows)],
    ['providers.json', { providers: [], groups: [{ id: 'test' }] }], ['plugin-providers.json', []]]) {
    await writeFile(join(work, file), JSON.stringify(value))
  }
  return async () => {
    const input = { directory: work }, ids = new Set()
    for (const fn of Object.values(slots)) {
      const plugin = await fn(input)
      if (plugin.auth) ids.add(plugin.auth.provider)
    }
    assert.equal(ids.size, count + 1)
    assert.ok(ids.has('sub2api-add'))
  }
}

try {
  assert.ok(['registry', 'responses'].includes(scenario))
  const run = scenario === 'registry' ? await registry() : request()
  verify = true
  await run()
  verify = false
  for (let i = 0; i < 5; i++) await run()
  globalThis.Bun?.gc(true)
  attempts = 0
  const times = [], cpu = process.cpuUsage()
  for (let i = 0; i < rounds; i++) {
    const started = performance.now()
    if (concurrency === 1) await run()
    else await Promise.all(Array.from({ length: concurrency }, run))
    times.push(performance.now() - started)
  }
  const used = process.cpuUsage(cpu)
  assert.equal(attempts, scenario === 'registry' ? 0 : count * rounds * concurrency)
  times.sort((a, b) => a - b)
  console.log(JSON.stringify({ scenario, count, rounds, concurrency, attempts,
    inputBytes: scenario === 'responses' ? nbytes : undefined,
    cpuMs: (used.user + used.system) / (rounds * concurrency * 1000),
    p95Ms: times[Math.ceil(times.length * 0.95) - 1], maxRssKiB: process.resourceUsage().maxRSS }))
} finally { await rm(work, { recursive: true, force: true }) }
