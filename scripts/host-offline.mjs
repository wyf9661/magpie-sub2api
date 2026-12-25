// Run with Node in a loopback-only network namespace. Pass Magpie's host.js;
// all accounts and the test server live only for this invocation.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

assert.ok(Object.values(networkInterfaces()).flat().every(i => i.internal), 'Run in an isolated network namespace')
const host = resolve(process.argv[2])
const target = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'sub2api-host-'))
const authPath = join(directory, 'plugin-auth.json')
const readAuth = async () => JSON.parse(await readFile(authPath, 'utf8'))
const children = []
const rpcHost = async () => {
  const child = spawn('bun', [host], { stdio: ['pipe', 'pipe', 'inherit'], env: {
    PATH: process.env.PATH, HOME: directory, TMPDIR: tmpdir() } })
  children.push(child)
  let seq = 0
  const pending = new Map()
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line)
    const call = pending.get(msg.id)
    if (!call) return
    if (msg.event) { call.event(msg); return }
    pending.delete(msg.id)
    clearTimeout(call.timer)
    if (msg.error) call.reject(new Error(msg.error.message))
    else call.resolve(msg.result)
  })
  function rpc(method, params = {}, event = () => {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq
      const timer = setTimeout(() => reject(new Error(`host timeout: ${method}`)), 8000)
      pending.set(id, { resolve, reject, timer, event })
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    })
  }
  const { plugins } = await rpc('init', { authPath, directory, plugins: [{ spec: 'local-sub2api', target }] })
  assert.equal(plugins[0].error, undefined)
  return { rpc, ids: plugins[0].provides }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const sent = []
const modelKeys = [1, 2].map(id => ({ id, key: `test-model-key-${id}`, status: 'active', quota: 0,
  quota_used: 0, group: { id, name: `Group ${id}`, platform: 'openai' } }))
const bytes = 'data: {"delta":"offline"}\n\n'
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  const json = data => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ code: 0, data })) }
  if (path.endsWith('/auth/me')) return json({ email: 'local@example.test', balance: 5 })
  if (path.endsWith('/checkin/status')) return json({ enabled: true, checked_in_today: true, reward_min: 0, reward_max: 1 })
  if (path.endsWith('/keys')) return json({ items: modelKeys, total: 2, pages: 1, page: 1, page_size: 100 })
  if (path.endsWith('/models')) {
    res.setHeader('content-type', 'application/json')
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model' }] }))
  }
  if (path.endsWith('/responses')) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    sent.push({ key: req.headers.authorization, body: body.toString(), length: Number(req.headers['content-length']), digest: req.headers.digest })
    if (sent.length === 1) { res.statusCode = 503; return res.end('busy') }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(bytes)
    await pause(40)
    return res.end('data: [DONE]\n\n')
  }
  res.statusCode = 404
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const site = `http://127.0.0.1:${server.address().port}`
const provider = 'sub2api', account = 'sub2api#kept'
const auth = { type: 'api', key: modelKeys[0].key, metadata: {
  site, providerId: provider, protocol: 'responses', email: 'local@example.test',
  accessToken: 'test-current', apiKeyId: 1,
  apiKeys: modelKeys.map(({ id, key }) => ({ id, key, groupId: id, groupName: `Group ${id}`,
    platform: 'openai', unlimited: true, remaining: 0, ...(id === 1 ? { active: true } : {}) })) } }
try {
  await writeFile(authPath, JSON.stringify({ [account]: auth }))
  const [a, b] = await Promise.all([rpcHost(), rpcHost()])
  assert.deepEqual(a.ids, [provider, 'sub2api-add'])
  assert.deepEqual(b.ids, a.ids)
  const usage = await Promise.all([a.rpc('usage', { provider, account }), b.rpc('usage', { provider, account })])
  assert.deepEqual(usage.map(u => u.balance), ['$5.00', '$5.00'])
  const saved = await readAuth()
  assert.deepEqual(Object.keys(saved), [account])
  assert.equal(saved[account].metadata.accessToken, 'test-current')
  const checkin = await a.rpc('checkin', { provider, account })
  assert.equal(checkin.outcome, 'done')
  const rows = await a.rpc('providers', { refresh: [provider] })
  assert.ok(JSON.stringify(rows).includes('fixture-model'))
  const body = JSON.stringify({ model: 'fixture-model', store: true, input: [{ role: 'user', content: '离线' }], previous_response_id: 'prior' })
  const events = []
  await a.rpc('fetch', { provider, account, npm: '@ai-sdk/openai', model: 'fixture-model',
    url: site + '/v1/responses', method: 'POST', headers: { 'content-type': 'application/json', digest: 'stale',
      'content-length': String(Buffer.byteLength(body)) }, body: Buffer.from(body).toString('base64') }, event => events.push(event))
  assert.equal(events[0].status, 200)
  assert.equal(events.filter(e => e.event === 'chunk').map(e => Buffer.from(e.data, 'base64').toString()).join(''), bytes + 'data: [DONE]\n\n')
  assert.equal(sent.length, 2)
  assert.deepEqual(sent.map(s => s.key), modelKeys.map(k => `Bearer ${k.key}`))
  for (const s of sent) {
    assert.equal(s.digest, undefined)
    assert.equal(s.length, Buffer.byteLength(s.body))
    assert.equal(s.body, sent[0].body)
    assert.equal(JSON.parse(s.body).store, false)
    assert.equal(JSON.parse(s.body).previous_response_id, undefined)
  }
  console.log('Two hosts: scoped account, usage, checkin, catalog, 503 replay and SSE verified')
  const add = await a.rpc('apiKey', { provider: 'sub2api-add', method: 1,
    inputs: { site: site + '/extra', accessToken: 'test-extra', protocol: 'responses', siteName: 'Extra site' } })
  assert.equal(add.ok, true)
  assert.equal((await readAuth())['sub2api-add'].metadata.site, site + '/extra')
  const reloaded = await rpcHost()
  assert.equal(reloaded.ids.length, 3)
  const stable = reloaded.ids.find(id => id !== provider && id !== 'sub2api-add')
  const latest = await readAuth()
  assert.equal(latest[stable].metadata.site, site + '/extra')
  assert.equal(latest['sub2api-add'], undefined)
  assert.equal(latest[account].metadata.accessToken, 'test-current')
  console.log('RPC apiKey and fresh host: registered extra site, original account intact')
  assert.equal((await readdir(directory)).filter(name => name.endsWith('.lock')).length, 0)
} finally {
  for (const child of children) child.stdin.end()
  server.closeAllConnections()
  server.close()
  await Promise.all(children.map(child => child.exitCode === null ? once(child, 'exit') : null))
  await rm(directory, { recursive: true, force: true })
}
