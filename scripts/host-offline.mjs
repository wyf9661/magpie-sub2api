// Run with Node in a loopback-only network namespace. Pass Magpie's host.js;
// all accounts and the test server live only for this invocation.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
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
const rpcHost = async ({ directory: dir = directory, authPath: file = authPath } = {}) => {
  const child = spawn('bun', [host], { stdio: ['pipe', 'pipe', 'inherit'], env: {
    PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir() } })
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
  const { plugins } = await rpc('init', { authPath: file, directory: dir, plugins: [{ spec: 'local-sub2api', target }] })
  assert.equal(plugins[0].error, undefined)
  return { rpc, ids: plugins[0].provides }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const sent = []
const hits = []
const modelKeys = [1, 2].map(id => ({ id, key: `test-model-key-${id}`, status: 'active', quota: 0,
  quota_used: 0, group: { id, name: `Group ${id}`, platform: 'openai' } }))
const users = {
  'local@example.test': { id: 1, password: 'pw-local' },
  'second@example.test': { id: 2, password: 'pw-second' },
  'third@example.test': { id: 3, password: 'pw-third' },
  'race@example.test': { id: 4, password: 'race-pw-offline' },
}
const tokens = new Map([['test-current', 'local@example.test'], ['test-extra', 'third@example.test'], ['race-old-access', 'race@example.test']])
const panelKeys = new Map([
  ['local@example.test', modelKeys],
  ['second@example.test', [{ id: 21, key: 'panel-two-key', status: 'active', quota: 0, quota_used: 0,
    group: { id: 2, name: 'Group 2', platform: 'openai' } }]],
  ['third@example.test', modelKeys],
  ['race@example.test', [{ id: 41, key: 'race-model-key', status: 'active', quota: 0, quota_used: 0,
    group: { id: 1, name: 'Group 1', platform: 'openai' } }]],
])
let raceRefreshCalls = 0, raceRefreshUsed = false, raceKeysCalls = 0
let raceKeysStartedResolve, raceKeysContinue
const raceKeysStarted = new Promise(resolve => raceKeysStartedResolve = resolve)
const raceKeysGate = new Promise(resolve => raceKeysContinue = resolve)
const bytes = 'data: {"delta":"offline"}\n\n'
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  const auth = String(req.headers.authorization ?? '')
  hits.push({ path, auth })
  const json = data => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ code: 0, data })) }
  const emailOf = () => tokens.get(auth.replace(/^Bearer /, '')) ?? ''
  if (path === '/api/v1/auth/login' && req.method === 'POST') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    const user = users[body.email]
    if (!user || body.password !== user.password) { res.statusCode = 401; return res.end('denied') }
    const local = body.email.split('@')[0]
    const token = `access-${local}`
    tokens.set(token, body.email)
    return json({ access_token: token, refresh_token: `refresh-${local}`, expires_in: 3600,
      user: { id: user.id, email: body.email, username: local } })
  }
  if (path.endsWith('/auth/refresh') && req.method === 'POST') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    raceRefreshCalls++
    if (body.refresh_token === 'race-r1' && !raceRefreshUsed) {
      raceRefreshUsed = true
      tokens.set('race-new-access', 'race@example.test')
      return json({ access_token: 'race-new-access', refresh_token: 'race-r2', expires_in: 3600, token_type: 'Bearer' })
    }
    res.statusCode = 401
    res.setHeader('content-type', 'application/json')
    return res.end(JSON.stringify({ code: 401, message: 'INVALID_REFRESH_TOKEN' }))
  }
  if (path.endsWith('/auth/me')) {
    const email = emailOf() || 'local@example.test'
    return json({ id: users[email]?.id ?? 1, email, balance: 5 })
  }
  if (path.endsWith('/checkin/status')) return json({ enabled: true, checked_in_today: true, reward_min: 0, reward_max: 1 })
  if (path.endsWith('/keys')) {
    const email = emailOf() || 'local@example.test'
    if (email === 'race@example.test') {
      raceKeysCalls++
      if (raceKeysCalls === 1) { raceKeysStartedResolve(); await raceKeysGate }
    }
    const items = panelKeys.get(email) ?? modelKeys
    return json({ items, total: items.length, pages: 1, page: 1, page_size: 100 })
  }
  if (path.endsWith('/models')) {
    res.setHeader('content-type', 'application/json')
    const items = auth.includes('direct-key-') ? [{ id: 'direct-model' }] : [{ id: 'fixture-model' }]
    return res.end(JSON.stringify({ object: 'list', data: items }))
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
  site, providerId: provider, protocol: 'responses', siteName: 'Site One', email: 'local@example.test',
  accessToken: 'test-current', apiKeyId: 1,
  apiKeys: modelKeys.map(({ id, key }) => ({ id, key, groupId: id, groupName: `Group ${id}`,
    platform: 'openai', unlimited: true, remaining: 0, ...(id === 1 ? { active: true } : {}) })) } }
const fetchBody = (model) => JSON.stringify({ model, input: 'offline' })
const fetchEvents = async (hostRpc, accountKey, model) => {
  const body = fetchBody(model)
  const events = []
  await hostRpc.rpc('fetch', { provider, account: accountKey, npm: '@ai-sdk/openai', model,
    url: site + '/v1/responses', method: 'POST', headers: { 'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)) }, body: Buffer.from(body).toString('base64') }, event => events.push(event))
  return events
}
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

  // Adding a site from the add slot saves the account under the new site's
  // own provider id. The host that was loaded before the site existed keeps
  // its old slot set (its `providers` answer cannot see the new id), and the
  // host's `reload` only forgets account caches. A fresh host load sees it.
  const add = await a.rpc('apiKey', { provider: 'sub2api-add', method: 1,
    inputs: { site: site + '/extra', accessToken: 'test-extra', protocol: 'responses', siteName: 'Extra site' } })
  assert.equal(add.ok, true)
  const afterAdd = await readAuth()
  assert.equal(afterAdd['sub2api-add'], undefined)
  const stale = await a.rpc('providers', {})
  assert.equal(stale.some(row => row.id !== provider && row.id !== 'sub2api-add'), false)
  await a.rpc('reload', {})
  const stillStale = await a.rpc('providers', {})
  assert.equal(stillStale.some(row => row.id !== provider && row.id !== 'sub2api-add'), false)
  const reloaded = await rpcHost()
  assert.equal(reloaded.ids.length, 3)
  const stable = reloaded.ids.find(id => id !== provider && id !== 'sub2api-add')
  const latest = await readAuth()
  assert.equal(latest[stable].metadata.site, site + '/extra')
  assert.equal(latest['sub2api-add'], undefined)
  assert.equal(latest[account].metadata.accessToken, 'test-current')
  console.log('RPC apiKey and fresh host: registered extra site, original account intact; old host stays stale until reload')

  // One site, many accounts: two panel users, two direct keys and a mix all
  // join the same provider id. Same label with different keys stays two
  // accounts; the identical key or user again updates that account in place.
  assert.deepEqual(reloaded.ids, [provider, stable, 'sub2api-add'])
  const emailSiteLabel = await reloaded.rpc('apiKey', { provider, method: 0,
    inputs: { siteName: 'local@example.test', email: 'local@example.test', password: 'pw-local', operation: 'read', protocol: 'responses' } })
  assert.equal(emailSiteLabel.ok, true)
  const afterEmailSiteLabel = await readAuth()
  const keptEmailAccount = afterEmailSiteLabel[emailSiteLabel.account]
  assert.equal(keptEmailAccount.metadata.loginEmail, 'local@example.test')
  assert.equal(keptEmailAccount.metadata.siteName, 'Site One')
  assert.equal(emailSiteLabel.account, account)

  const panel = (email, password) => ({ site, siteName: '', email, password, operation: 'read', protocol: 'responses' })
  const second = await reloaded.rpc('apiKey', { provider: 'sub2api-add', method: 0, inputs: panel('second@example.test', 'pw-second') })
  assert.equal(second.ok, true)
  assert.equal(second.provider, provider)
  assert.ok((second.account === provider || second.account.startsWith(provider + '#')) && second.account !== account)
  let now = await readAuth()
  assert.equal(now[account].metadata.accessToken, 'access-local')
  assert.equal(now[second.account].metadata.loginEmail, 'second@example.test')
  assert.equal(now[second.account].metadata.userId, 2)
  assert.equal(now[second.account].metadata.providerId, provider)
  const again = await reloaded.rpc('apiKey', { provider: 'sub2api-add', method: 0, inputs: panel('second@example.test', 'pw-second') })
  assert.equal(again.ok, true)
  assert.equal(again.account, second.account)
  assert.equal(Object.keys(await readAuth()).length, Object.keys(now).length)

  // A third panel user signs in from the site's own fixed provider slot.
  const third = await reloaded.rpc('apiKey', { provider, method: 0,
    inputs: { siteName: '', email: 'third@example.test', password: 'pw-third', operation: 'read', protocol: 'responses' } })
  assert.equal(third.ok, true)
  assert.equal(third.provider, provider)
  assert.notEqual(third.account, second.account)
  assert.notEqual(third.account, account)
  now = await readAuth()
  assert.equal(now[third.account].metadata.loginEmail, 'third@example.test')
  assert.equal(now[third.account].metadata.userId, 3)
  assert.equal(now[third.account].metadata.providerId, provider)

  const beforeDirect = hits.length
  const directInput = (apiKey, label) => ({ site, apiKey, accountName: label, protocol: 'responses', modelsPath: '' })
  const alpha = await reloaded.rpc('apiKey', { provider: 'sub2api-add', method: 2, inputs: directInput('direct-key-alpha', 'Same label') })
  assert.equal(alpha.ok, true)
  assert.equal(alpha.provider, provider)
  assert.notEqual(alpha.account, second.account)
  const beta = await reloaded.rpc('apiKey', { provider: 'sub2api-add', method: 2, inputs: directInput('direct-key-beta', 'Same label') })
  assert.equal(beta.ok, true)
  assert.equal(beta.provider, provider)
  assert.notEqual(beta.account, alpha.account)
  const duplicate = await reloaded.rpc('apiKey', { provider: 'sub2api-add', method: 2, inputs: directInput('direct-key-alpha', 'Same label') })
  assert.equal(duplicate.ok, true)
  assert.equal(duplicate.account, alpha.account)
  now = await readAuth()
  assert.equal(now[alpha.account].key, 'direct-key-alpha')
  assert.equal(now[beta.account].key, 'direct-key-beta')
  assert.equal(now[alpha.account].metadata.accountName, 'Same label')
  assert.equal(now[beta.account].metadata.accountName, 'Same label')
  assert.equal(now[alpha.account].metadata.providerId, provider)
  const directHits = hits.slice(beforeDirect)
  assert.ok(directHits.length > 0)
  assert.ok(directHits.every(hit => hit.path === '/v1/models' || hit.path === '/v1/responses'), JSON.stringify(directHits))
  assert.ok(directHits.filter(hit => hit.path === '/v1/models')
    .every(hit => hit.auth === 'Bearer direct-key-alpha' || hit.auth === 'Bearer direct-key-beta'))
  const panelAccountKeys = [account, second.account, third.account].sort()
  assert.deepEqual(Object.keys(now).filter(key => key === provider || key.startsWith(provider + '#')).sort(),
    [...panelAccountKeys, alpha.account, beta.account].sort())

  // Key-only accounts answer usage/check-in locally: no panel call, no throw.
  // The host's second direct account is not saved under a stale load-time
  // snapshot: two direct accounts sharing "Same label" cannot be told apart
  // in usage.jsonl, so their local windows refuse to aggregate.
  const beforeLocal = hits.length
  const localUsage = await reloaded.rpc('usage', { provider, account: alpha.account })
  assert.equal(localUsage.plan, 'API Key 直连')
  assert.equal(localUsage.balance, '')
  assert.deepEqual(localUsage.windows.slice(0, 2).map(({ name, display }) => ({ name, display })), [
    { name: '累计用量', display: '本机用量无法按账号区分' },
    { name: '今日消费', display: '本机用量无法按账号区分' },
  ])
  await writeFile(join(directory, 'usage.jsonl'), [
    JSON.stringify({ t: new Date().toISOString(), provider, providerAccount: 'Same label',
      model: 'direct-model', status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0 }),
    JSON.stringify({ t: new Date().toISOString(), provider, providerAccount: 'Other label',
      model: 'direct-model', status: 200, in: 900, out: 900 }),
  ].join('\n') + '\n')
  const stillAmbiguous = await reloaded.rpc('usage', { provider, account: alpha.account })
  assert.deepEqual(stillAmbiguous.windows.slice(0, 2).map(({ display }) => display),
    ['本机用量无法按账号区分', '本机用量无法按账号区分'])
  const localCheckin = await reloaded.rpc('checkin', { provider, account: alpha.account })
  assert.equal(localCheckin.outcome, 'inactive')
  // Only the host's own model listing for the account may touch the site;
  // nothing under the panel API is requested for a key-only account.
  assert.ok(hits.slice(beforeLocal).every(hit => !hit.path.startsWith('/api/v1/')), JSON.stringify(hits.slice(beforeLocal)))

  // Per-account logout removes only that account.
  await reloaded.rpc('signOut', { provider, account: beta.account })
  now = await readAuth()
  assert.equal(now[beta.account], undefined)
  for (const key of [account, second.account, third.account, alpha.account]) assert.ok(now[key], key)
  // Once the same-label sibling is gone, the surviving direct account is the
  // only owner of the label and reads its own successful local rows again.
  const uniqueUsage = await reloaded.rpc('usage', { provider, account: alpha.account })
  assert.deepEqual(uniqueUsage.windows.slice(0, 2).map(({ name, display }) => ({ name, display })), [
    { name: '累计用量', display: '150 tokens · 1 次（本机记录）' },
    { name: '今日消费', display: '150 tokens · 1 次（本机记录）' },
  ])

  // A fresh host reload keeps one provider id per site, lists every surviving
  // account with models, and each account's requests use its own credential.
  const finalHost = await rpcHost()
  assert.deepEqual(finalHost.ids, [provider, stable, 'sub2api-add'])
  const finalRows = await finalHost.rpc('providers', {})
  assert.equal(finalRows.filter(row => row.id.startsWith('sub2api')).length, 3)
  const row = finalRows.find(item => item.id === provider)
  assert.equal(row.signedIn, true)
  assert.deepEqual(row.accounts.map(a => a.key).sort(), [account, second.account, third.account, alpha.account].sort())
  assert.ok(row.models.some(m => m.id === 'fixture-model'))
  assert.ok(row.models.some(m => m.id === 'direct-model'))
  for (const item of row.accounts) assert.ok(Array.isArray(item.models) && item.models.length > 0, `models for ${item.key}`)
  const extraRow = finalRows.find(item => item.id === stable)
  assert.equal(extraRow.accounts.length, 1)
  assert.ok(extraRow.models.length > 0)

  const panelSent = sent.length
  await fetchEvents(finalHost, second.account, 'fixture-model')
  assert.equal(sent[panelSent].key, 'Bearer panel-two-key')
  const directSent = sent.length
  await fetchEvents(finalHost, alpha.account, 'direct-model')
  assert.equal(sent[directSent].key, 'Bearer direct-key-alpha')
  const finalSaved = await readAuth()
  assert.equal(finalSaved[account].metadata.accessToken, 'access-local')
  assert.equal(finalSaved[second.account].metadata.loginEmail, 'second@example.test')
  assert.equal(finalSaved[third.account].metadata.loginEmail, 'third@example.test')
  assert.equal(finalSaved[alpha.account].key, 'direct-key-alpha')
  console.log('Same-site multi-account: two panel users, two direct keys, mixed, dedupe, per-account logout, isolated models/usage/checkin verified')

  // First site added to an empty host under the initial add provider id
  // (sub2api) must accept a second account for that same site in the same
  // running host process, inherit site-shared non-secret policy, keep host
  // auth.same dedupe, and reject a different site on the same slot.
  const firstDir = join(directory, 'first-site')
  const firstAuthPath = join(firstDir, 'plugin-auth.json')
  await mkdir(firstDir, { recursive: true })
  const firstHost = await rpcHost({ directory: firstDir, authPath: firstAuthPath })
  assert.deepEqual(firstHost.ids, ['sub2api'])
  const passwordKeyOf = email => Object.keys(users[email]).find(key => key !== 'id')
  const panelInput = (email, extra = {}) => ({
    site, siteName: '', email, [passwordKeyOf(email)]: users[email][passwordKeyOf(email)],
    operation: 'read', protocol: 'responses', ...extra,
  })
  const firstLogin = await firstHost.rpc('apiKey', { provider: 'sub2api', method: 0, inputs: panelInput('local@example.test', {
    usagePath: '/wallet/custom', preferredGroups: ['Group 1'], userAgent: 'offline-agent/1.0',
    requestHeaders: { 'x-client-name': 'offline', authorization: 'Bearer ignored' }, checkinCookie: 'sid=first-cookie',
  }) })
  assert.equal(firstLogin.ok, true)
  assert.equal(firstLogin.provider, 'sub2api')
  assert.equal(firstLogin.account, 'sub2api')
  const secondLogin = await firstHost.rpc('apiKey', { provider: 'sub2api', method: 0, inputs: panelInput('second@example.test') })
  assert.equal(secondLogin.ok, true)
  assert.equal(secondLogin.provider, 'sub2api')
  assert.ok(secondLogin.account.startsWith('sub2api#') && secondLogin.account !== firstLogin.account)
  let firstSaved = JSON.parse(await readFile(firstAuthPath, 'utf8'))
  assert.deepEqual(Object.keys(firstSaved).sort(), [firstLogin.account, secondLogin.account].sort())
  assert.equal(firstSaved[secondLogin.account].metadata.usagePath, '/wallet/custom')
  assert.equal(firstSaved[secondLogin.account].metadata.userAgent, 'offline-agent/1.0')
  assert.deepEqual(firstSaved[secondLogin.account].metadata.requestHeaders, { 'x-client-name': 'offline' })
  assert.deepEqual(firstSaved[secondLogin.account].metadata.preferredGroups, ['Group 1'])
  assert.equal(firstSaved[secondLogin.account].metadata.checkinCookie, undefined)
  assert.notEqual(firstSaved[secondLogin.account].metadata.accessToken, firstSaved[firstLogin.account].metadata.accessToken)
  const duplicateSecond = await firstHost.rpc('apiKey', { provider: 'sub2api', method: 0, inputs: panelInput('second@example.test') })
  assert.equal(duplicateSecond.ok, true)
  assert.equal(duplicateSecond.account, secondLogin.account)
  firstSaved = JSON.parse(await readFile(firstAuthPath, 'utf8'))
  assert.equal(Object.keys(firstSaved).length, 2)
  const hitsBeforeCollision = hits.length
  const collision = await firstHost.rpc('apiKey', { provider: 'sub2api', method: 0, inputs: panelInput('third@example.test', { site: site + '/other' }) })
  assert.equal(collision.ok, false)
  assert.equal(hits.length, hitsBeforeCollision)
  assert.equal(Object.keys(JSON.parse(await readFile(firstAuthPath, 'utf8'))).length, 2)
  console.log('First-site add hook: second same-site account, shared policy, duplicate same account and different-site collision verified in one host')

  // A rival-prefix record at an existing site is copied under the canonical
  // provider id while its source stays; the source is accepted as an alias
  // only because the canonical copy exists and matches. Same and another
  // account can then sign in and a fresh host stays usable.
  const migrateDir = join(directory, 'migration')
  const migrateAuthPath = join(migrateDir, 'plugin-auth.json')
  await mkdir(migrateDir, { recursive: true })
  const migrateRecord = (key, provider, email, token, userId, keyId) => ({
    type: 'api', key,
    metadata: {
      site, providerId: provider, email, loginEmail: email, userId, protocol: 'responses', accessToken: token,
      apiKeyId: keyId, apiKeys: [{ id: keyId, key, usable: true, unlimited: true, remaining: 0, active: true,
        groupId: keyId, groupName: `Group ${keyId}`, platform: 'openai' }],
    },
  })
  const migrateDoc = {
    sub2api: migrateRecord('test-model-key-1', 'sub2api', 'local@example.test', 'test-current', 1, 1),
    'sub2api-rival': migrateRecord('test-model-key-2', 'sub2api-rival', 'third@example.test', 'test-extra', 3, 2),
  }
  await writeFile(migrateAuthPath, JSON.stringify(migrateDoc))
  const migrated = await rpcHost({ directory: migrateDir, authPath: migrateAuthPath })
  assert.deepEqual(migrated.ids, ['sub2api', 'sub2api-add'])
  let migratedAuth = JSON.parse(await readFile(migrateAuthPath, 'utf8'))
  assert.deepEqual(migratedAuth['sub2api-rival'], migrateDoc['sub2api-rival'])
  const migratedCopy = Object.keys(migratedAuth).find(key => key.startsWith('sub2api#') && key !== 'sub2api')
  assert.ok(migratedCopy)
  assert.equal(migratedAuth[migratedCopy].metadata.providerId, 'sub2api')
  assert.equal(migratedAuth[migratedCopy].metadata.loginEmail, 'third@example.test')
  const atInput = token => ({ siteName: '', accessToken: token, refreshToken: '', protocol: 'responses',
    usagePath: '', checkinSite: '', checkinStatusPath: '', checkinClaimPath: '' })
  const sameAccount = await migrated.rpc('apiKey', { provider: 'sub2api', method: 1, inputs: atInput('test-current') })
  assert.equal(sameAccount.ok, true)
  assert.equal(sameAccount.account, 'sub2api')
  const anotherAccount = await migrated.rpc('apiKey', { provider: 'sub2api', method: 1, inputs: atInput('test-extra') })
  assert.equal(anotherAccount.ok, true)
  assert.equal(anotherAccount.account, migratedCopy)
  migratedAuth = JSON.parse(await readFile(migrateAuthPath, 'utf8'))
  assert.ok(migratedAuth.sub2api)
  assert.ok(migratedAuth[migratedCopy])
  assert.deepEqual(migratedAuth['sub2api-rival'], migrateDoc['sub2api-rival'])
  migratedAuth[migratedCopy].metadata.accessToken = 'rotated-access'
  migratedAuth[migratedCopy].metadata.refreshToken = 'rotated-refresh'
  migratedAuth[migratedCopy].metadata.expiresAt = Date.now() + 3_600_000
  await writeFile(migrateAuthPath, JSON.stringify(migratedAuth))
  const migratedReload = await rpcHost({ directory: migrateDir, authPath: migrateAuthPath })
  assert.deepEqual(migratedReload.ids, ['sub2api', 'sub2api-add'])
  const usableAgain = await migratedReload.rpc('apiKey', { provider: 'sub2api', method: 1, inputs: atInput('test-extra') })
  assert.equal(usableAgain.ok, true)
  assert.equal(usableAgain.account, migratedCopy)

  // Signing out the canonical copy must not let the retained rival source
  // resurrect the account on a fresh host load, and signing out the whole
  // provider must not promote the source to a provider of its own.
  await migratedReload.rpc('signOut', { provider: 'sub2api', account: migratedCopy })
  let afterSignOut = JSON.parse(await readFile(migrateAuthPath, 'utf8'))
  assert.equal(afterSignOut[migratedCopy], undefined)
  assert.ok(afterSignOut['sub2api-rival'])
  const signOutReload = await rpcHost({ directory: migrateDir, authPath: migrateAuthPath })
  afterSignOut = JSON.parse(await readFile(migrateAuthPath, 'utf8'))
  assert.equal(afterSignOut[migratedCopy], undefined)
  assert.deepEqual(afterSignOut['sub2api-rival'], migrateDoc['sub2api-rival'])
  assert.equal(signOutReload.ids.includes('sub2api-rival'), false)
  await signOutReload.rpc('signOut', { provider: 'sub2api', account: 'sub2api' })
  const emptyReload = await rpcHost({ directory: migrateDir, authPath: migrateAuthPath })
  const finalMigrate = JSON.parse(await readFile(migrateAuthPath, 'utf8'))
  assert.deepEqual(Object.keys(finalMigrate), ['sub2api-rival'])
  assert.equal(emptyReload.ids.includes('sub2api-rival'), false)
  console.log('Rival migration: source kept, canonical alias usable after rotation, fresh host verified, sign-out does not resurrect')

  // Refresh rotation is persisted before /api/v1/keys completes; a concurrent
  // same-account usage hook uses the new access token instead of spending the
  // single-use refresh token again.
  const raceDir = join(directory, 'refresh-race')
  const raceAuthPath = join(raceDir, 'plugin-auth.json')
  await mkdir(raceDir, { recursive: true })
  const raceAuth = { sub2api: { type: 'api', key: 'race-model-key', metadata: {
    site, providerId: 'sub2api', protocol: 'responses', email: 'race@example.test', loginEmail: 'race@example.test', userId: 4,
    accessToken: 'race-old-access', refreshToken: 'race-r1', expiresAt: Date.now() - 1000,
    apiKeyId: 41, apiKeys: [{ id: 41, key: 'race-model-key', usable: true, unlimited: true, remaining: 0, active: true,
      platform: 'openai', groupId: 1, groupName: 'Group 1' }],
  } } }
  await writeFile(raceAuthPath, JSON.stringify(raceAuth))
  const raceHost = await rpcHost({ directory: raceDir, authPath: raceAuthPath })
  const raceProviders = raceHost.rpc('providers', { refresh: ['sub2api'] })
  await raceKeysStarted
  let raceStored = JSON.parse(await readFile(raceAuthPath, 'utf8'))
  assert.equal(raceStored.sub2api.metadata.accessToken, 'race-new-access')
  assert.equal(raceStored.sub2api.metadata.refreshToken, 'race-r2')
  // A second host sharing the same auth file asks for usage while the first
  // host's key list request is still in flight.
  const raceUsageHost = await rpcHost({ directory: raceDir, authPath: raceAuthPath })
  const raceUsage = await raceUsageHost.rpc('usage', { provider: 'sub2api', account: 'sub2api' })
  assert.equal(raceUsage.balance, '$5.00')
  assert.equal(raceUsage.signIn, '')
  assert.equal(raceRefreshCalls, 1)
  raceKeysContinue()
  await raceProviders
  assert.equal(raceRefreshCalls, 1)
  raceStored = JSON.parse(await readFile(raceAuthPath, 'utf8'))
  assert.equal(raceStored.sub2api.metadata.accessToken, 'race-new-access')
  assert.equal(raceStored.sub2api.metadata.refreshToken, 'race-r2')
  console.log('Refresh race: token rotation persisted before key list completes; concurrent usage uses new token')
  assert.equal((await readdir(directory)).filter(name => name.endsWith('.lock')).length, 0)
} finally {
  for (const child of children) child.stdin.end()
  server.closeAllConnections()
  server.close()
  await Promise.all(children.map(child => child.exitCode === null ? once(child, 'exit') : null))
  await rm(directory, { recursive: true, force: true })
}
