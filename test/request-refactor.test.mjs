import test from 'node:test'
import assert from 'node:assert/strict'
import { _internal } from '../index.mjs'

const site = 'https://unit.example.test'
const input = `${site}/v1/responses`
const payload = '{ "model":"unit", "input":[{"role":"user","content":"hello"}], "store":true }'
const auth = (count) => ({ key: 'test-key-1', metadata: {
  apiKeyId: 1, protocol: 'responses',
  apiKeys: Array.from({ length: count }, (_, i) => ({ id: i + 1, key: `test-key-${i + 1}`, usable: true, unlimited: true })),
} })

async function run(t, transport, { count = 1, body = payload, headers = {}, signal } = {}) {
  t.mock.method(globalThis, 'fetch', transport)
  return _internal.runModelRequest({ input, init: { method: 'POST', body, signal,
    headers: { 'content-type': 'application/json', ...headers } }, site, auth: auth(count) })
}

test('S1: rewritten bytes are sent without stale entity or framing metadata', async t => {
  const result = await run(t, async request => {
    for (const name of ['content-length', 'content-md5', 'content-encoding', 'transfer-encoding', 'digest']) {
      assert.equal(request.headers.get(name), null, name)
    }
    assert.equal(new TextDecoder().decode(await request.arrayBuffer()),
      '{"model":"unit","input":[{"role":"user","content":"hello"}],"store":false}')
    assert.equal(request.headers.get('x-request-id'), 'req-test')
    return new Response('ok')
  }, { headers: { 'content-length': String(payload.length), 'content-md5': 'stale',
    'content-encoding': 'identity', 'transfer-encoding': 'chunked', digest: 'stale', 'x-request-id': 'req-test' } })
  assert.equal(await result.text(), 'ok')
})

test('S2: caller abort while reading the retry body never enters the next fetch', async t => {
  const controller = new AbortController()
  const reason = new Error('caller disconnected')
  let calls = 0
  let cancelled = 0
  const result = run(t, async () => {
    if (++calls !== 1) return new Response('unexpected')
    return new Response(new ReadableStream({
      pull() { controller.abort(reason); return new Promise(() => {}) },
      cancel() { cancelled++ },
    }, { highWaterMark: 0 }), { status: 503 })
  }, { count: 2, signal: controller.signal })
  let timer
  try {
    await assert.rejects(Promise.race([result, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('abort did not release body read')), 500)
    })]), error => error === reason)
  } finally { clearTimeout(timer) }
  assert.equal(calls, 1)
  assert.equal(cancelled, 1)
})

test('aliased JSON is parsed once and the rewritten bytes are replayed in key order', async t => {
  const aliased = payload.replace('"unit"', '"unit@sub2api:g7"')
  const keys = auth(3)
  for (const key of keys.metadata.apiKeys) key.groupId = 7
  const parse = JSON.parse
  let parses = 0
  t.mock.method(JSON, 'parse', (text, ...args) => {
    if (typeof text === 'string' && text.includes('"content":"hello"')) parses++
    return parse(text, ...args)
  })
  const bodies = [], order = []
  t.mock.method(globalThis, 'fetch', async request => {
    order.push(request.headers.get('authorization'))
    bodies.push(await request.text())
    return new Response('result', { status: order.length < 3 ? 429 : 200 })
  })
  const res = await _internal.runModelRequest({ input, init: { method: 'POST', body: aliased,
    headers: { 'content-type': 'application/json' } }, site, auth: keys })
  assert.equal(res.status, 200)
  assert.deepEqual(order, ['Bearer test-key-1', 'Bearer test-key-2', 'Bearer test-key-3'])
  assert.deepEqual(bodies, Array(3).fill('{"model":"unit","input":[{"role":"user","content":"hello"}],"store":false}'))
  assert.equal(parses, 1)
})

test('unchanged JSON retains original bytes', async t => {
  const body = payload.replace('true','false')
  const result = await run(t, async request => new Response(await request.text()), { body })
  assert.equal(await result.text(), body)
})

test('over-budget retry errors are cancelled; earlier readable error survives transport failure', async t => {
  let calls = 0, cancelled = 0
  const result = await run(t, async () => {
    if (++calls === 1) return new Response('readable', { status: 429 })
    if (calls === 2) return new Response(new ReadableStream({
      start(stream) { stream.enqueue(new Uint8Array(1024 * 1024)) },
      cancel() { cancelled++ },
    }), { status: 503 })
    throw new TypeError('offline simulated network failure')
  }, { count: 3 })
  assert.equal(calls, 3)
  assert.equal(cancelled, 1)
  assert.equal(result.status, 429)
  assert.equal(await result.text(), 'readable')
})

test('an over-budget terminal retry error keeps its status but not a partial body', async t => {
  const result = await run(t, async () => new Response(new Uint8Array(1024 * 1024), { status: 503 }))
  assert.equal(result.status, 503)
  assert.equal((await result.json()).error.code, 'sub2api_model_error_body_limit')
})

test('an AbortError from a retry stream is not an invitation to try another key', async t => {
  const reason = new DOMException('stopped stream', 'AbortError')
  let calls = 0
  await assert.rejects(run(t, async () => {
    calls++
    return new Response(new ReadableStream({ start(c) { c.error(reason) } }), { status: 503 })
  }, { count: 2 }), error => error === reason)
  assert.equal(calls, 1)
})

test('invalid request headers fail before transport', async t => {
  let calls = 0
  const result = await run(t, async () => { calls++; return new Response('bad') }, { headers: { 'x-test': 'a\nb' } })
  assert.equal(result.status, 400)
  assert.equal(calls, 0)
})

test('at the 64 KiB limit an error remains byte exact, not UTF-8 decoded', async t => {
  const bytes = new Uint8Array(65536).fill(255)
  const response = await run(t, async () => new Response(bytes, { status: 503 }))
  assert.equal(response.status, 503)
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes)
})

test('explicit errors stop retries and never return an earlier misleading status', async t => {
  let calls = 0
  const response = await run(t, async () => ++calls === 1 ? new Response('retry', { status: 503 })
    : new Response(new Uint8Array(65537), { status: 400 }), { count: 3 })
  assert.equal(calls, 2)
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, 'sub2api_model_error_body_limit')
})

test('successful SSE keeps its original stream even when it subsequently fails', async t => {
  let calls = 0, writer
  const original = new Response(new ReadableStream({ start(c) { writer = c } }), { headers: { 'content-type': 'text/event-stream' } })
  const response = await run(t, async () => { calls++; return original }, { count: 3 })
  assert.equal(response, original)
  assert.equal(response.body.locked, false)
  const reader = response.body.getReader()
  writer.enqueue(new TextEncoder().encode('data: partial'))
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: partial')
  writer.error(new Error('stream ended'))
  await assert.rejects(reader.read(), /stream ended/)
  assert.equal(calls, 1)
})
