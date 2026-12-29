import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ID, ApiError, normalizeSite, normalizeEndpointPath, request, login, ensureSession,
  authenticatedRequest, checkinOnce, usageOnce, accountInfo, meta, readModelKey,
  keyOnlyUsageLabel, ambiguousKeyOnlyUsage, readKeyList, savedApiKeys, savedKeyRecords
} from '../internal.mjs';

const SITE = 'https://api.example.test';
const EMAIL = 'person@example.test';
const PASSWORD = ['fixture', 'password', 'not-real'].join('-');
const TOKEN = 'access-token-SYNTHETIC';
const REFRESH = 'refresh-token-SYNTHETIC';
const NEW_TOKEN = 'access-token-SYNTHETIC-NEW';
const NEW_REFRESH = 'refresh-token-SYNTHETIC-NEW';
const FUTURE = Date.now() + 3_600_000;
const PAST = Date.now() - 1_000;

function envelope(data, status = 200, headers = {}) {
  return new Response(JSON.stringify({ code: 0, data }), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function rejection(status, payload, headers = {}) {
  return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function queue(...items) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (!items.length) throw new Error('unexpected fetch call');
    const item = items.shift();
    if (item instanceof Error) throw item;
    if (typeof item === 'function') return item({ url, init });
    return item;
  };
  return { fetchImpl, calls };
}

function authData(overrides = {}) {
  return {
    access_token: NEW_TOKEN,
    refresh_token: NEW_REFRESH,
    expires_in: 3600,
    token_type: 'Bearer',
    user: { id: 7, email: EMAIL, username: 'synthetic-user', role: 'user', balance: 3.5 },
    ...overrides
  };
}

function nestedAuth(metaOverrides = {}, top = {}) {
  return {
    id: 'account-synthetic-1',
    name: 'Synthetic Account',
    type: 'api',
    key: 'MODEL-KEY-DO-NOT-TOUCH',
    topLevelUnknown: { kept: true },
    metadata: {
      site: SITE,
      email: EMAIL,
      username: 'synthetic-user',
      password: PASSWORD,
      accessToken: TOKEN,
      refreshToken: REFRESH,
      expiresAt: FUTURE,
      metadataUnknown: { kept: true },
      ...metaOverrides
    },
    ...top
  };
}

function flatAuth(overrides = {}) {
  return {
    id: 'account-synthetic-2',
    type: 'api',
    key: 'MODEL-KEY-DO-NOT-TOUCH',
    topLevelUnknown: { kept: true },
    site: SITE,
    email: EMAIL,
    username: 'synthetic-user',
    password: PASSWORD,
    accessToken: TOKEN,
    refreshToken: REFRESH,
    expiresAt: FUTURE,
    ...overrides
  };
}

function assertSafe(error, marks = [PASSWORD, TOKEN, REFRESH]) {
  assert.ok(error instanceof ApiError);
  const visible = [error.message, error.code, error.reason, String(error.stack || '')].join(' ');
  for (const mark of marks) assert.ok(!visible.includes(mark), `leaked ${mark}`);
}

function checkinStatus(overrides = {}) {
  return {
    enabled: true,
    checked_in_today: false,
    reward_min: 0.1,
    reward_max: 1,
    ...overrides
  };
}

function siteCheckinStatus(overrides = {}) {
  return {
    checked_in: false,
    reward: 0.5,
    ...overrides
  };
}

test('accountInfo and meta field reader are safe for flat and nested auth records', () => {
  assert.equal(ID, 'sub2api');
  const nested = accountInfo(nestedAuth(), 'Custom Label');
  assert.equal(nested.id, 'sub2api');
  assert.equal(nested.name, 'Custom Label');
  assert.equal(nested.email, EMAIL);
  assert.equal(nested.username, 'synthetic-user');
  const flat = accountInfo(flatAuth());
  assert.equal(flat.name, 'synthetic-user');
  assert.equal(flat.site, SITE);
  assert.equal(meta(nestedAuth(), 'site'), SITE);
  assert.equal(meta(flatAuth(), 'email'), EMAIL);
  assert.ok(!JSON.stringify(nested).includes(PASSWORD));
  assert.ok(!JSON.stringify(nested).includes(TOKEN));
  assert.ok(!JSON.stringify(flat).includes('MODEL-KEY-DO-NOT-TOUCH'));
});

test('normalizeSite accepts https and http loopback roots or path prefixes', () => {
  assert.equal(normalizeSite('https://Example.test/tenant/sub2api/'), 'https://example.test/tenant/sub2api');
  assert.equal(normalizeSite('https://example.test'), 'https://example.test');
  assert.equal(normalizeSite('http://localhost:3000/sub2api'), 'http://localhost:3000/sub2api');
  assert.equal(normalizeSite('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(normalizeSite('http://[::1]:8080/'), 'http://[::1]:8080');
  assert.equal(normalizeSite('https://example.test/api/v10'), 'https://example.test/api/v10');
});

test('normalizeSite rejects unsafe or API-duplicating sites without echoing input', () => {
  const cases = [
    'http://example.test', 'https://user:pass@example.test', 'https://example.test?x=1',
    'https://example.test/#frag', 'https://example.test/a/../b', 'https://example.test/a\\b',
    'https://example.test/api/v1', 'https://example.test/tenant/v1/', 'ftp://example.test',
    'https://example.test/a//b', 'https://example.test/%2e%2e/secret', 'not a url', ''
  ];
  for (const value of cases) {
    assert.throws(() => normalizeSite(value), (error) => {
      assertSafe(error, ['pass', '%2e']);
      assert.equal(error.code, 'invalid_site');
      if (value) assert.ok(!error.message.includes(value));
      return true;
    });
  }
});

test('request unwraps data, uses site prefix and enforces redirect errors', async () => {
  const q = queue(envelope({ ok: true }));
  const data = await request('https://api.example.test/tenant/sub2api/', '/api/v1/ping', {
    fetchImpl: q.fetchImpl, token: TOKEN
  });
  assert.deepEqual(data, { ok: true });
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].url, 'https://api.example.test/tenant/sub2api/api/v1/ping');
  assert.equal(q.calls[0].init.redirect, 'error');
  assert.equal(q.calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(q.calls[0].init.method, 'GET');
});

test('request rejects unsafe paths and destinations before calling fetch', async () => {
  const q = queue();
  for (const path of ['https://evil.test/x', '//evil.test/x', '/api/../secret', '/api/%2e%2e/x', '/api?x=1', 'api/v1/x', '']) {
    await assert.rejects(request(SITE, path, { fetchImpl: q.fetchImpl }), (error) => {
      assert.equal(error.code, 'invalid_path');
      assert.ok(!error.message.includes(path || 'empty'));
      return true;
    });
  }
  assert.equal(q.calls.length, 0);
});

test('request rejects non-2xx, malformed envelopes and HTML without raw server text', async () => {
  const raw = 'RAW-SERVER-MARKER {{SECRET_2f4v2u4r}}';
  let q = queue(rejection(500, { code: 1, message: raw, data: { reason: 'UNKNOWN_INTERNAL_STATE' } }));
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error, ['RAW-SERVER-MARKER', 'UNKNOWN_INTERNAL_STATE']);
    assert.equal(error.status, 500);
    return true;
  });

  q = queue(rejection(200, { code: 1, message: raw }));
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error, ['RAW-SERVER-MARKER']);
    assert.equal(error.code, 'api_error');
    assert.equal(error.status, 200);
    return true;
  });

  q = queue(rejection(200, { error: { message: raw }, data: [] }));
  await assert.rejects(request(SITE, '/api/v1/models', { fetchImpl: q.fetchImpl, format: 'openai' }), (error) => {
    assertSafe(error, ['RAW-SERVER-MARKER']);
    assert.equal(error.code, 'api_error');
    return true;
  });

  q = queue(new Response('<html>RAW-SERVER-MARKER</html>', {
    status: 200, headers: { 'content-type': 'text/html' }
  }));
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error, ['RAW-SERVER-MARKER']);
    assert.equal(error.code, 'invalid_response');
    assert.equal(error.reason, 'unsupported');
    return true;
  });

  q = queue(rejection(200, '{not json RAW-SERVER-MARKER'));
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error, ['RAW-SERVER-MARKER']);
    assert.equal(error.code, 'invalid_response');
    return true;
  });
});

test('request bounds response bodies and rejects out-of-scope response URLs', async () => {
  let q = queue(new Response('x'.repeat(2 * 1024 * 1024 + 32), {
    status: 200, headers: { 'content-type': 'application/json' }
  }));
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: q.fetchImpl }), (error) => {
    assert.equal(error.code, 'body_too_large');
    return true;
  });

  const bytes = new TextEncoder().encode(JSON.stringify({ code: 0, data: { unsafe: true } }));
  const fake = {
    status: 200,
    url: 'https://evil.test/api/v1/x',
    redirected: false,
    type: 'basic',
    headers: new Headers({ 'content-type': 'application/json' }),
    body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } })
  };
  q = queue(fake);
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: q.fetchImpl }), (error) => {
    assert.equal(error.code, 'redirect');
    return true;
  });
});

test('request classifies redirects, timeouts and cancellation', async () => {
  const redirectError = new TypeError('unexpected redirect');
  let q = queue(redirectError);
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: q.fetchImpl }), (error) => {
    assert.equal(error.code, 'redirect');
    return true;
  });

  const timeoutFetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: timeoutFetch, timeoutMs: 5 }), (error) => {
    assert.equal(error.code, 'timeout');
    return true;
  });

  const controller = new AbortController();
  controller.abort();
  q = queue(envelope({ never: true }));
  await assert.rejects(request(SITE, '/api/v1/x', { fetchImpl: q.fetchImpl, signal: controller.signal }), (error) => {
    assert.equal(error.code, 'aborted');
    return true;
  });
  assert.equal(q.calls.length, 0);
});

test('login sends only the documented body and returns a plain full auth record', async () => {
  const before = Date.now();
  const q = queue(envelope(authData()));
  const record = await login('https://api.example.test/tenant/sub2api/', EMAIL, PASSWORD, { fetchImpl: q.fetchImpl });
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].url, 'https://api.example.test/tenant/sub2api/api/v1/auth/login');
  assert.equal(q.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(q.calls[0].init.body), { email: EMAIL, password: PASSWORD });
  assert.equal(record.type, 'api');
  assert.equal(record.key, '');
  assert.equal(record.metadata.site, 'https://api.example.test/tenant/sub2api');
  assert.equal(record.metadata.email, EMAIL);
  assert.equal(record.metadata.username, 'synthetic-user');
  assert.equal(record.metadata.password, PASSWORD);
  assert.equal(record.metadata.accessToken, NEW_TOKEN);
  assert.equal(record.metadata.refreshToken, NEW_REFRESH);
  assert.ok(record.metadata.expiresAt >= before + 3_600_000);
  assert.equal(record.metadata.user, undefined);
});

test('login blocks 2FA and captcha and maps credential rejection', async () => {
  let q = queue(envelope({ requires_2fa: true }));
  await assert.rejects(login(SITE, EMAIL, PASSWORD, { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error);
    assert.equal(error.code, 'two_factor_required');
    return true;
  });

  q = queue(rejection(200, { code: 1, message: 'CAPTCHA_REQUIRED' }));
  await assert.rejects(login(SITE, EMAIL, PASSWORD, { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error);
    assert.equal(error.code, 'captcha_required');
    return true;
  });

  q = queue(rejection(401, { code: 1, message: 'invalid credentials' }));
  await assert.rejects(login(SITE, EMAIL, PASSWORD, { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error);
    assert.equal(error.code, 'credentials');
    assert.equal(error.reason, 'credentials');
    return true;
  });
});

test('login maps 429, 5xx and malformed token payloads without raw echoes', async () => {
  const raw = 'RAW-SIGNIN-MARKER {{SECRET_6pbp8c9s}}';
  let q = queue(rejection(429, { code: 1, message: raw }));
  await assert.rejects(login(SITE, EMAIL, PASSWORD, { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error, [PASSWORD, raw]);
    assert.equal(error.code, 'rate_limited');
    return true;
  });

  q = queue(rejection(503, { code: 1, message: raw, data: { detail: raw } }));
  await assert.rejects(login(SITE, EMAIL, PASSWORD, { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error, [PASSWORD, raw]);
    assert.equal(error.code, 'transient');
    return true;
  });

  q = queue(envelope({ access_token: '', token_type: 'Bearer' }));
  await assert.rejects(login(SITE, EMAIL, PASSWORD, { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error);
    assert.equal(error.code, 'invalid_response');
    return true;
  });
});

test('ensureSession returns a valid unexpired auth unchanged', async () => {
  const auth = nestedAuth();
  const q = queue();
  let saves = 0;
  const result = await ensureSession(auth, { fetchImpl: q.fetchImpl, save: async () => { saves += 1; } });
  assert.equal(result, auth);
  assert.equal(q.calls.length, 0);
  assert.equal(saves, 0);
});

test('ensureSession refreshes expired nested auth, saves, and preserves unknown fields and model key', async () => {
  const auth = nestedAuth({ expiresAt: PAST });
  const q = queue(envelope({
    access_token: NEW_TOKEN, refresh_token: NEW_REFRESH, expires_in: 1800, token_type: 'Bearer'
  }));
  let saved;
  const result = await ensureSession(auth, { fetchImpl: q.fetchImpl, save: async (record) => { saved = record; } });
  assert.notEqual(result, auth);
  assert.equal(result.key, 'MODEL-KEY-DO-NOT-TOUCH');
  assert.equal(result.type, 'api');
  assert.deepEqual(result.topLevelUnknown, { kept: true });
  assert.deepEqual(result.metadata.metadataUnknown, { kept: true });
  assert.equal(result.metadata.accessToken, NEW_TOKEN);
  assert.equal(result.metadata.refreshToken, NEW_REFRESH);
  assert.ok(result.metadata.expiresAt > Date.now());
  assert.equal(result.accessToken, undefined);
  assert.equal(saved, result);
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].url, `${SITE}/api/v1/auth/refresh`);
  assert.equal(q.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(q.calls[0].init.body), { refresh_token: REFRESH });
});

test('ensureSession refreshes expired flat auth without creating a nested record', async () => {
  const auth = flatAuth({ expiresAt: PAST });
  const q = queue(envelope({ access_token: NEW_TOKEN, expires_in: 3600, token_type: 'Bearer' }));
  const result = await ensureSession(auth, { fetchImpl: q.fetchImpl });
  assert.equal(result.key, 'MODEL-KEY-DO-NOT-TOUCH');
  assert.equal(result.accessToken, NEW_TOKEN);
  assert.equal(result.refreshToken, REFRESH);
  assert.ok(result.expiresAt > Date.now());
  assert.equal(result.metadata, undefined);
  assert.deepEqual(result.topLevelUnknown, { kept: true });
});

test('ensureSession logs in only when refresh is absent and password exists', async () => {
  const auth = nestedAuth({ refreshToken: undefined, expiresAt: PAST });
  const q = queue(envelope(authData()));
  const result = await ensureSession(auth, { fetchImpl: q.fetchImpl });
  assert.equal(result.metadata.accessToken, NEW_TOKEN);
  assert.equal(result.metadata.refreshToken, NEW_REFRESH);
  assert.equal(result.metadata.password, PASSWORD);
  assert.equal(result.metadata.email, EMAIL);
  assert.equal(result.metadata.loginEmail, EMAIL);
  assert.equal(result.key, 'MODEL-KEY-DO-NOT-TOUCH');
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].url, `${SITE}/api/v1/auth/login`);
});

test('ensureSession does not fall back to password on transient, 429 or captcha refresh failures', async () => {
  const auth = nestedAuth({ expiresAt: PAST });
  for (const [response, code] of [
    [rejection(500, { code: 1, message: 'server boom' }), 'transient'],
    [rejection(429, { code: 1, message: 'RATE_LIMIT' }), 'rate_limited'],
    [rejection(200, { code: 1, message: 'CAPTCHA_REQUIRED' }), 'captcha_required']
  ]) {
    const q = queue(response);
    await assert.rejects(ensureSession(auth, { fetchImpl: q.fetchImpl }), (error) => {
      assertSafe(error);
      assert.equal(error.code, code);
      return true;
    });
    assert.equal(q.calls.length, 1, `${code} must not attempt login`);
    assert.equal(q.calls[0].url, `${SITE}/api/v1/auth/refresh`);
  }
});

test('ensureSession falls back to login after an explicitly invalid refresh', async () => {
  const auth = nestedAuth({ expiresAt: PAST });
  const q = queue(rejection(401, { code: 1, message: 'INVALID_REFRESH_TOKEN' }), envelope(authData()));
  const result = await ensureSession(auth, { fetchImpl: q.fetchImpl });
  assert.equal(q.calls.length, 2);
  assert.equal(q.calls[0].url, `${SITE}/api/v1/auth/refresh`);
  assert.equal(q.calls[1].url, `${SITE}/api/v1/auth/login`);
  assert.equal(result.metadata.accessToken, NEW_TOKEN);
  assert.equal(result.key, 'MODEL-KEY-DO-NOT-TOUCH');
});

test('ensureSession reports session_expired when refresh is invalid and no password exists', async () => {
  const auth = nestedAuth({ password: undefined, expiresAt: PAST });
  const q = queue(rejection(401, { code: 1, message: 'INVALID_REFRESH_TOKEN' }));
  await assert.rejects(ensureSession(auth, { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error);
    assert.equal(error.code, 'session_expired');
    return true;
  });
  assert.equal(q.calls.length, 1);
});

test('ensureSession save failures are best-effort', async () => {
  const auth = nestedAuth({ expiresAt: PAST });
  const q = queue(envelope({ access_token: NEW_TOKEN, expires_in: 3600, token_type: 'Bearer' }));
  const result = await ensureSession(auth, {
    fetchImpl: q.fetchImpl,
    save: async () => { throw new Error('host persistence failed'); }
  });
  assert.equal(result.metadata.accessToken, NEW_TOKEN);
});

test('authenticatedRequest saves refreshed creds and retries once after 401', async () => {
  const auth = nestedAuth();
  const q = queue(
    rejection(401, { code: 1, message: 'token expired' }),
    envelope({ access_token: NEW_TOKEN, refresh_token: NEW_REFRESH, expires_in: 3600, token_type: 'Bearer' }),
    envelope({ id: 1, email: EMAIL })
  );
  let saves = 0;
  const result = await authenticatedRequest(auth, '/api/v1/auth/me', {
    fetchImpl: q.fetchImpl,
    save: async (record) => { saves += 1; assert.equal(record.key, 'MODEL-KEY-DO-NOT-TOUCH'); }
  });
  assert.deepEqual(result.data, { id: 1, email: EMAIL });
  assert.equal(result.auth.metadata.accessToken, NEW_TOKEN);
  assert.equal(result.auth.key, 'MODEL-KEY-DO-NOT-TOUCH');
  assert.equal(saves, 1);
  assert.equal(q.calls.length, 3);
  assert.equal(q.calls[0].url, `${SITE}/api/v1/auth/me`);
  assert.equal(q.calls[1].url, `${SITE}/api/v1/auth/refresh`);
  assert.equal(q.calls[2].url, `${SITE}/api/v1/auth/me`);
  assert.equal(q.calls[2].init.headers.authorization, `Bearer ${NEW_TOKEN}`);
});

test('authenticatedRequest never loops after a second 401', async () => {
  const auth = nestedAuth();
  const q = queue(
    rejection(401, { code: 1, message: 'invalid token' }),
    envelope({ access_token: NEW_TOKEN, expires_in: 3600, token_type: 'Bearer' }),
    rejection(401, { code: 1, message: 'still invalid' })
  );
  await assert.rejects(authenticatedRequest(auth, '/api/v1/auth/me', { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error);
    assert.equal(error.code, 'session_expired');
    assert.equal(error.status, 401);
    return true;
  });
  assert.equal(q.calls.length, 3);
});

test('authenticatedRequest does not fall back to login on transient refresh failure', async () => {
  const auth = nestedAuth();
  const q = queue(
    rejection(401, { code: 1, message: 'token expired' }),
    rejection(500, { code: 1, message: 'boom' })
  );
  await assert.rejects(authenticatedRequest(auth, '/api/v1/auth/me', { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error);
    assert.equal(error.code, 'transient');
    return true;
  });
  assert.equal(q.calls.length, 2);
});

test('check-in disabled and already signed never POST', async () => {
  let q = queue(envelope(checkinStatus({ enabled: false })));
  let result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'ineligible');
  assert.equal(q.calls.length, 1);
  assert.ok(!q.calls.some((call) => call.url.endsWith('/api/v1/redeem/checkin')));

  q = queue(envelope(checkinStatus({ checked_in_today: true, reward_amount: 0 })));
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'done');
  assert.equal(result.credit, 0);
  assert.equal(q.calls.length, 1);
  assert.ok(!q.calls.some((call) => call.url.endsWith('/api/v1/redeem/checkin')));
});

test('check-in malformed booleans and error statuses never POST', async () => {
  for (const status of [
    { enabled: 'true', checked_in_today: false },
    { enabled: true, checked_in_today: 'false' },
    { enabled: true }
  ]) {
    const q = queue(envelope(status));
    const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'failed');
    assert.equal(q.calls.length, 1);
  }

  let q = queue(rejection(500, { code: 1, message: 'boom' }));
  let result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 1);

  q = queue(rejection(404, { code: 1, message: 'NOT_FOUND' }), rejection(404, { code: 1, message: 'NOT_FOUND' }));
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'ineligible');
  assert.equal(q.calls.length, 2);
  assert.ok(!q.calls.some((call) => call.init.method === 'POST'));
});

test('check-in status HTML is a failure, not success or a claim', async () => {
  const q = queue(new Response('<html>SYNTHETIC-HTML-MARKER</html>', {
    status: 200, headers: { 'content-type': 'text/html' }
  }));
  const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.ok(!result.message.includes('SYNTHETIC-HTML-MARKER'));
  assert.equal(result.credit, undefined);
  assert.equal(q.calls.length, 1);
});

test('check-in claims only with exact finite success fields', async () => {
  const q = queue(
    envelope(checkinStatus()),
    envelope({
      reward_amount: 0.25,
      new_balance: 10,
      checked_in_at: '2026-01-02T03:04:05Z',
      message: 'synthetic check-in ok'
    })
  );
  const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 0.25);
  assert.equal(q.calls.length, 2);
  assert.equal(q.calls[0].url, `${SITE}/api/v1/redeem/checkin/status`);
  assert.equal(q.calls[1].url, `${SITE}/api/v1/redeem/checkin`);
  assert.equal(q.calls[1].init.method, 'POST');
  assert.equal(q.calls[1].init.body, undefined);
  assert.equal(q.calls[1].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(Object.hasOwn(q.calls[1].init.headers, 'content-type'), false);
});

test('check-in site override moves check-in requests to the configured origin', async () => {
  const CHECKIN = 'https://checkin.example.test';
  const auth = nestedAuth({
    checkinSite: `${CHECKIN}/`,
    checkinFormat: 'custom',
    checkinStatusPath: '/api/history',
    checkinClaimPath: '/api/checkin'
  });
  const q = queue(
    envelope({ checked_in: false, claimed: true, reward: 8 }),
    envelope({ checked_in: true, claimed: true, reward: 8 })
  );
  const result = await checkinOnce(auth, { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 8);
  assert.deepEqual(q.calls.map((call) => `${call.init.method ?? 'GET'} ${call.url}`), [
    `GET ${CHECKIN}/api/history`,
    `POST ${CHECKIN}/api/checkin`
  ]);
  assert.equal(q.calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
});

test('invalid checkinSite fails closed without any request', async () => {
  const q = queue();
  const result = await checkinOnce(nestedAuth({ checkinSite: 'http://checkin.example.test' }), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 0);
});

test('history check-in format reads the ledger and posts the claim body with the check-in cookie', async () => {
  const CHECKIN = 'https://checkin.example.test';
  const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const meta = {
    checkinSite: CHECKIN, checkinFormat: 'history', checkinCookie: 'sid=synthetic-cookie',
    checkinStatusPath: '/api/history', checkinClaimPath: '/api/checkin', checkinClaimBody: { mode: 'normal' }
  };
  let q = queue(
    envelope({ ok: true, records: [{ date: '2026-01-01', amount: 10, lucky: false }] }),
    envelope({ ok: true, amount: 10 })
  );
  let result = await checkinOnce(nestedAuth(meta), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 10);
  assert.deepEqual(q.calls.map((call) => `${call.init.method ?? 'GET'} ${call.url}`), [
    `GET ${CHECKIN}/api/history`,
    `POST ${CHECKIN}/api/checkin`
  ]);
  assert.equal(q.calls[0].init.headers.cookie, 'sid=synthetic-cookie');
  assert.equal(q.calls[1].init.headers.cookie, 'sid=synthetic-cookie');
  assert.equal(q.calls[1].init.body, '{"mode":"normal"}');

  // 2026-12-25T16:30Z is 2026-12-26 00:30 in UTC+8: the ledger date must use the UTC+8 day.
  const realNow = Date.now;
  try {
    Date.now = () => Date.parse('2026-12-25T16:30:00Z');
    const laterAuth = nestedAuth({ ...meta, expiresAt: Date.parse('2026-12-26T02:00:00Z') });
    q = queue(envelope({ ok: true, records: [{ date: '2026-12-26', amount: 10, lucky: false }] }));
    result = await checkinOnce(laterAuth, { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'done');
    assert.equal(result.credit, 10);
    assert.equal(q.calls.length, 1);

    q = queue(
      envelope({ ok: true, records: [{ date: '2026-12-25', amount: 10, lucky: false }] }),
      envelope({ ok: true, amount: 10 })
    );
    result = await checkinOnce(laterAuth, { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'claimed');
    assert.equal(q.calls.length, 2);
  } finally { Date.now = realNow; }

  q = queue(envelope({ ok: true, records: [{ date: today, amount: '10' }] }));
  result = await checkinOnce(nestedAuth(meta), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'done');
  assert.equal(result.credit, undefined);

  q = queue(envelope({ ok: false, error: '未登录' }));
  result = await checkinOnce(nestedAuth(meta), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /malformed/);
});

test('checkinCookie is only sent on check-in requests and expired cookies are reported', async () => {
  const q = queue(envelope({ balance: 3, username: 'synthetic-user', email: EMAIL }));
  const result = await usageOnce(nestedAuth({ checkinCookie: 'sid=synthetic-cookie' }), { fetchImpl: q.fetchImpl });
  assert.equal(result.balance, '$3.00');
  assert.equal(Object.hasOwn(q.calls[0].init.headers, 'cookie'), false);

  const leaked = queue(envelope({ balance: 3, username: 'synthetic-user', email: EMAIL }));
  await usageOnce(nestedAuth(), { fetchImpl: leaked.fetchImpl, cookie: 'sid=synthetic-cookie' });
  assert.equal(Object.hasOwn(leaked.calls[0].init.headers, 'cookie'), false);

  const expired = queue(rejection(401, { ok: false, error: '未登录' }));
  const failed = await checkinOnce(nestedAuth({
    checkinSite: 'https://checkin.example.test', checkinFormat: 'history', checkinCookie: 'sid=synthetic-cookie',
    checkinStatusPath: '/api/history', checkinClaimPath: '/api/checkin'
  }), { fetchImpl: expired.fetchImpl });
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.message, /check-in cookie/);
  assert.equal(failed.signIn, undefined);
  assert.equal(expired.calls.length, 1);
  assert.equal(expired.calls[0].url, 'https://checkin.example.test/api/history');

  const badCookie = queue();
  const rejected = await checkinOnce(nestedAuth({
    checkinSite: 'https://checkin.example.test', checkinFormat: 'history', checkinCookie: 'sid=bad\r\ncookie',
    checkinStatusPath: '/api/history', checkinClaimPath: '/api/checkin'
  }), { fetchImpl: badCookie.fetchImpl });
  assert.equal(rejected.outcome, 'failed');
  assert.match(rejected.message, /cookie is invalid/);
  assert.equal(badCookie.calls.length, 0);

  const apiExpired = queue();
  const sessionExpired = await checkinOnce(nestedAuth({
    checkinSite: 'https://checkin.example.test', checkinFormat: 'history', checkinCookie: 'sid=synthetic-cookie',
    checkinStatusPath: '/api/history', checkinClaimPath: '/api/checkin',
    expiresAt: PAST, refreshToken: undefined, password: undefined
  }), { fetchImpl: apiExpired.fetchImpl });
  assert.equal(sessionExpired.outcome, 'failed');
  assert.equal(sessionExpired.signIn, 'expired');
  assert.match(sessionExpired.message, /update the account session/);
  assert.equal(apiExpired.calls.length, 0);
});

test('default check-in paths and 401 renewal follow checkinSite without moving the API origin', async () => {
  const CHECKIN = 'https://checkin.example.test';
  const q = queue(
    rejection(401, { code: 1, message: 'token expired' }),
    envelope({ access_token: NEW_TOKEN, refresh_token: NEW_REFRESH, expires_in: 3600, token_type: 'Bearer' }),
    rejection(404, { code: 1, message: 'NOT_FOUND' }),
    envelope(siteCheckinStatus({ checked_in: false, reward: 0 }))
  );
  const result = await checkinOnce(nestedAuth({ checkinSite: CHECKIN }), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'ineligible');
  assert.deepEqual(q.calls.map((call) => call.url), [
    `${CHECKIN}/api/v1/redeem/checkin/status`,
    `${SITE}/api/v1/auth/refresh`,
    `${CHECKIN}/api/v1/redeem/checkin/status`,
    `${CHECKIN}/api/v1/redeem/checkin`
  ]);
  assert.equal(q.calls[2].init.headers.authorization, `Bearer ${NEW_TOKEN}`);
});

test('check-in 409 is done and 403 role/disabled are ineligible without extra POSTs', async () => {
  let q = queue(
    envelope(checkinStatus()),
    rejection(409, { code: 409, reason: 'DAILY_CHECKIN_ALREADY_DONE', message: 'already checked in today' })
  );
  let result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'done');
  assert.equal(q.calls.length, 2);
  assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);

  q = queue(
    envelope(checkinStatus()),
    rejection(403, { code: 1, message: 'DAILY_CHECKIN_ROLE_FORBIDDEN' })
  );
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'ineligible');
  assert.equal(q.calls.length, 2);

  q = queue(
    envelope(checkinStatus()),
    rejection(403, { code: 1, message: 'DAILY_CHECKIN_DISABLED' })
  );
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'ineligible');
  assert.equal(q.calls.length, 2);
});

test('check-in captcha and rate-limit responses do not claim or retry POST', async () => {
  let q = queue(
    envelope(checkinStatus()),
    rejection(200, { code: 1, message: 'CAPTCHA_REQUIRED' })
  );
  let result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'captcha');
  assert.equal(q.calls.length, 2);

  q = queue(
    envelope(checkinStatus()),
    rejection(429, { code: 1, message: 'RATE_LIMIT' })
  );
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 2);
});

test('check-in ambiguous network failure rereads status once and never repeats POST', async () => {
  let q = queue(
    envelope(checkinStatus()),
    new TypeError('socket closed after send'),
    envelope(checkinStatus({ checked_in_today: false }))
  );
  let result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 3);
  assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);
  assert.equal(q.calls[2].url, `${SITE}/api/v1/redeem/checkin/status`);

  q = queue(
    envelope(checkinStatus()),
    rejection(500, { code: 1, message: 'ambiguous' }),
    envelope(checkinStatus({ checked_in_today: true, reward_amount: 0.5 }))
  );
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'done');
  assert.equal(result.credit, 0.5);
  assert.equal(q.calls.length, 3);
  assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);
});

test('check-in incomplete claim fields are not claimed and may only settle as done', async () => {
  for (const data of [
    { reward_amount: '0.25', new_balance: 10, checked_in_at: '2026-01-02', message: 'x' },
    { reward_amount: null, new_balance: 10, checked_in_at: '2026-01-02', message: 'x' },
    { reward_amount: -1, new_balance: 10, checked_in_at: '2026-01-02', message: 'x' },
    { new_balance: 10, checked_in_at: '2026-01-02', message: 'x' },
    { reward_amount: 0.25, new_balance: 10, checked_in_at: 'not-a-timestamp', message: 'x' },
    { reward_amount: 0.25, new_balance: 10, checked_in_at: '2026-01-02 03:04:05', message: 'x' }
  ]) {
    const q = queue(
      envelope(checkinStatus()),
      envelope(data),
      envelope(checkinStatus({ checked_in_today: false }))
    );
    const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'failed');
    assert.equal(result.credit, undefined);
    assert.equal(q.calls.length, 3);
    assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);
  }
});

test('check-in status falls back only on 404/405 to the site GET route', async () => {
  for (const status of [404, 405]) {
    const q = queue(
      rejection(status, { code: 1, message: status === 404 ? 'NOT_FOUND' : 'METHOD_NOT_ALLOWED' }),
      envelope(siteCheckinStatus({ checked_in: false, reward: 0 }))
    );
    const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'ineligible');
    assert.deepEqual(q.calls.map((call) => new URL(call.url).pathname), [
      '/api/v1/redeem/checkin/status',
      '/api/v1/redeem/checkin'
    ]);
    assert.deepEqual(q.calls.map((call) => call.init.method), ['GET', 'GET']);
    assert.equal(q.calls[1].init.body, undefined);
  }

  const noCreds = nestedAuth({ refreshToken: undefined, password: undefined });
  let q = queue(rejection(401, { code: 1, message: 'expired' }));
  let result = await checkinOnce(noCreds, { fetchImpl: q.fetchImpl });
  assert.equal(result.signIn, 'expired');
  assert.equal(q.calls.length, 1);

  q = queue(rejection(403, { code: 1, message: 'DAILY_CHECKIN_ROLE_FORBIDDEN' }));
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'ineligible');
  assert.equal(q.calls.length, 1);

  q = queue(rejection(429, { code: 1, message: 'RATE_LIMIT' }));
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 1);

  q = queue(rejection(500, { code: 1, message: 'boom' }));
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 1);

  q = queue(new TypeError('offline'));
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 1);

  q = queue(envelope({ enabled: true, checked_in_today: false }));
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 1);

  q = queue(rejection(200, { code: 1, message: 'CAPTCHA_REQUIRED' }));
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'captcha');
  assert.equal(q.calls.length, 1);
});

test('check-in site fallback disabled and already done statuses never POST', async () => {
  let q = queue(
    rejection(404, { code: 1, message: 'NOT_FOUND' }),
    envelope(siteCheckinStatus({ checked_in: false, reward: 0 }))
  );
  let result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'ineligible');
  assert.equal(q.calls.length, 2);
  assert.ok(!q.calls.some((call) => call.init.method === 'POST'));

  for (const reward of [0, 0.35]) {
    q = queue(
      rejection(404, { code: 1, message: 'NOT_FOUND' }),
      envelope(siteCheckinStatus({ checked_in: true, reward }))
    );
    result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'done');
    assert.equal(result.credit, reward);
    assert.equal(q.calls.length, 2);
    assert.ok(!q.calls.some((call) => call.init.method === 'POST'));
  }
});

test('check-in site fallback claims only a confirmed site success', async () => {
  const q = queue(
    rejection(404, { code: 1, message: 'NOT_FOUND' }),
    envelope(siteCheckinStatus({ checked_in: false, reward: 0.5 })),
    envelope({ checked_in: true, reward: 0.25 })
  );
  const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 0.25);
  assert.equal(q.calls.length, 3);
  assert.deepEqual(q.calls.map((call) => new URL(call.url).pathname), [
    '/api/v1/redeem/checkin/status',
    '/api/v1/redeem/checkin',
    '/api/v1/redeem/checkin'
  ]);
  assert.deepEqual(q.calls.map((call) => call.init.method), ['GET', 'GET', 'POST']);
  assert.equal(q.calls[2].init.body, undefined);
  assert.equal(q.calls[2].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(Object.hasOwn(q.calls[2].init.headers, 'content-type'), false);
  assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);
});

test('check-in site fallback malformed status shapes never POST', async () => {
  const nonFinite = new Response('{"code":0,"data":{"checked_in":false,"reward":1e999}}', {
    status: 200, headers: { 'content-type': 'application/json' }
  });
  const cases = [
    envelope({ checked_in: 'false', reward: 0.5 }),
    envelope({ checked_in: 1, reward: 0.5 }),
    envelope({ reward: 0.5 }),
    envelope({ checked_in: false }),
    envelope({ checked_in: false, reward: null }),
    envelope({ checked_in: false, reward: '0.5' }),
    envelope({ checked_in: false, reward: -1 }),
    envelope({ checked_in: false, reward: NaN }),
    nonFinite
  ];
  for (const status of cases) {
    const q = queue(rejection(404, { code: 1, message: 'NOT_FOUND' }), status);
    const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'failed');
    assert.equal(result.credit, undefined);
    assert.equal(q.calls.length, 2);
    assert.ok(!q.calls.some((call) => call.init.method === 'POST'));
  }
});

test('check-in site fallback failures never POST', async () => {
  const cases = [
    { fallback: rejection(404, { code: 1, message: 'NOT_FOUND' }), outcome: 'ineligible', auth: nestedAuth() },
    { fallback: rejection(401, { code: 1, message: 'expired' }), outcome: 'failed', signIn: 'expired', auth: nestedAuth({ refreshToken: undefined, password: undefined }) },
    { fallback: rejection(403, { code: 1, message: 'DAILY_CHECKIN_ROLE_FORBIDDEN' }), outcome: 'ineligible', auth: nestedAuth() },
    { fallback: rejection(429, { code: 1, message: 'RATE_LIMIT' }), outcome: 'failed', auth: nestedAuth() },
    { fallback: rejection(500, { code: 1, message: 'boom' }), outcome: 'failed', auth: nestedAuth() },
    { fallback: new TypeError('offline'), outcome: 'failed', auth: nestedAuth() }
  ];
  for (const { fallback, outcome, signIn, auth } of cases) {
    const q = queue(rejection(404, { code: 1, message: 'NOT_FOUND' }), fallback);
    const result = await checkinOnce(auth, { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, outcome);
    assert.equal(result.signIn, signIn);
    assert.equal(q.calls.length, 2);
    assert.ok(!q.calls.some((call) => call.init.method === 'POST'));
  }
});

test('check-in site fallback ambiguous POST rereads the selected site route once', async () => {
  const status = () => envelope(siteCheckinStatus({ checked_in: false, reward: 0.5 }));
  const cases = [
    new TypeError('socket closed after send'),
    rejection(500, { code: 1, message: 'ambiguous' }),
    envelope({}),
    envelope({ checked_in: false, reward: 0.2 }),
    envelope({ checked_in: true, reward: '0.3' })
  ];
  for (const post of cases) {
    const q = queue(
      rejection(404, { code: 1, message: 'NOT_FOUND' }),
      status(),
      post,
      envelope(siteCheckinStatus({ checked_in: true, reward: 0.3 }))
    );
    const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'done');
    assert.equal(result.credit, 0.3);
    assert.equal(q.calls.length, 4);
    assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);
    assert.deepEqual(q.calls.map((call) => new URL(call.url).pathname), [
      '/api/v1/redeem/checkin/status',
      '/api/v1/redeem/checkin',
      '/api/v1/redeem/checkin',
      '/api/v1/redeem/checkin'
    ]);
    assert.deepEqual(q.calls.map((call) => call.init.method), ['GET', 'GET', 'POST', 'GET']);
  }

  let q = queue(
    rejection(404, { code: 1, message: 'NOT_FOUND' }),
    status(),
    envelope({ checked_in: false, reward: 0.2 }),
    envelope(siteCheckinStatus({ checked_in: false, reward: 0.5 }))
  );
  let result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.credit, undefined);
  assert.equal(q.calls.length, 4);
  assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);

  q = queue(
    rejection(404, { code: 1, message: 'NOT_FOUND' }),
    status(),
    new TypeError('socket closed'),
    envelope({ checked_in: true })
  );
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.credit, undefined);
  assert.equal(q.calls.length, 4);
  assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);
});

test('check-in expired session reports signIn expired without POST', async () => {
  const q = queue(
    rejection(401, { code: 1, message: 'expired' }),
    rejection(401, { code: 1, message: 'refresh invalid' })
  );
  const auth = nestedAuth({ refreshToken: undefined, password: undefined });
  const result = await checkinOnce(auth, { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.signIn, 'expired');
  assert.equal(q.calls.length, 1);
  assert.ok(!q.calls.some((call) => call.init.method === 'POST'));
});

test('usageOnce reads wallet balance dollars, preserves zero and rejects unknown values', async () => {
  let q = queue(envelope({ id: 1, email: EMAIL, username: 'synthetic-user', role: 'user', balance: 0 }));
  let result = await usageOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.deepEqual(result, { plan: 'api.example.test', user: 'synthetic-user', balance: '$0.00', windows: [] });
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].url, `${SITE}/api/v1/auth/me`);

  q = queue(envelope({ id: 1, email: EMAIL, username: 'synthetic-user', role: 'user', balance: 12.3 }));
  result = await usageOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.balance, '$12.30');

  for (const balance of [undefined, '0', null, NaN]) {
    q = queue(envelope({ id: 1, email: EMAIL, balance }));
    result = await usageOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
    assert.deepEqual(result, { plan: 'api.example.test', error: 'Wallet balance is unavailable.', windows: [] });
  }
});

test('usageOnce reports expired sign-in without inventing balance or windows', async () => {
  const auth = nestedAuth({ refreshToken: undefined, password: undefined });
  const q = queue(rejection(401, { code: 1, message: 'expired' }));
  const result = await usageOnce(auth, { fetchImpl: q.fetchImpl });
  assert.deepEqual(result, { plan: 'api.example.test', error: 'Sign-in is required.', windows: [], signIn: 'expired' });
  assert.equal(q.calls.length, 1);
});

test('configured endpoints accept same-origin root-relative paths and reject unsafe URL forms locally', async () => {
  assert.equal(normalizeEndpointPath(SITE, '/wallet/current'), '/wallet/current');
  assert.equal(normalizeEndpointPath(SITE, `${SITE}/wallet/current`), '/wallet/current');
  for (const value of [
    'https://other.example.test/wallet',
    'https://user:password@api.example.test/wallet',
    '/wallet?token=secret', '/wallet#fragment', '/wallet/../admin', '/wallet/%2e%2e/admin',
    '/wallet\\admin', '//other.example.test/wallet', 'wallet/current', 'https://api.example.test/a/../b'
  ]) {
    assert.throws(() => normalizeEndpointPath(SITE, value), (error) => {
      assert.equal(error.code, 'invalid_path');
      assert.ok(!error.message.includes(value));
      return true;
    });
  }

  const balance = queue(envelope({ username: 'synthetic-user', balance: 4.25 }));
  const result = await usageOnce(nestedAuth({ usageUrl: `${SITE}/wallet/current` }), { fetchImpl: balance.fetchImpl });
  assert.equal(result.balance, '$4.25');
  assert.equal(balance.calls[0].url, `${SITE}/wallet/current`);
  assert.equal(balance.calls[0].init.method, 'GET');

  const invalidBalance = queue();
  const rejected = await usageOnce(nestedAuth({ usagePath: 'https://evil.example.test/wallet' }), { fetchImpl: invalidBalance.fetchImpl });
  assert.deepEqual(rejected, { plan: 'api.example.test', error: 'The request path is invalid.', windows: [] });
  assert.equal(invalidBalance.calls.length, 0);
});

test('checkinOnce routes custom status and claim paths as same-origin root-relative requests', async () => {
  const q = queue(
    envelope(checkinStatus()),
    envelope({ reward_amount: 0.25, new_balance: 10, checked_in_at: '2026-01-02T03:04:05Z', message: 'claimed' })
  );
  const auth = nestedAuth({
    checkinStatusPath: '/v2/checkin/status',
    checkinClaimUrl: `${SITE}/v2/checkin/claim`
  });
  const result = await checkinOnce(auth, { fetchImpl: q.fetchImpl });
  assert.deepEqual(result, { outcome: 'claimed', credit: 0.25, message: 'Check-in claimed.' });
  assert.deepEqual(q.calls.map((call) => call.url), [`${SITE}/v2/checkin/status`, `${SITE}/v2/checkin/claim`]);
  assert.deepEqual(q.calls.map((call) => call.init.method), ['GET', 'POST']);

  const invalid = queue();
  const failure = await checkinOnce(nestedAuth({ checkinStatusUrl: 'https://evil.example.test/status' }), { fetchImpl: invalid.fetchImpl });
  assert.equal(failure.outcome, 'failed');
  assert.equal(invalid.calls.length, 0);
});

test('configured endpoint failures and account display never expose credentials', async () => {
  const secret = 'RAW-ENDPOINT-ERROR-ACCESS-REFRESH-PASSWORD-KEY';
  const q = queue(rejection(500, { code: 1, message: secret }));
  const result = await usageOnce(nestedAuth({ usagePath: '/private/balance' }), { fetchImpl: q.fetchImpl });
  assert.equal(JSON.stringify(result).includes(secret), false);
  const shown = accountInfo(nestedAuth({ accessToken: TOKEN, refreshToken: REFRESH, password: PASSWORD }), 'Account');
  const display = JSON.stringify(shown);
  for (const credential of [TOKEN, REFRESH, PASSWORD, 'MODEL-KEY-DO-NOT-TOUCH']) assert.equal(display.includes(credential), false);
});
test('expiry parsing accepts numeric millis strings and renews malformed expiries', async () => {
  const auth = nestedAuth({ expiresAt: String(Date.now() + 3_600_000) });
  let q = queue();
  assert.equal(await ensureSession(auth, { fetchImpl: q.fetchImpl }), auth);
  assert.equal(q.calls.length, 0);

  for (const expiresAt of [String(PAST), 'not-a-date', '']) {
    q = queue(envelope({ access_token: NEW_TOKEN, expires_in: 3600, token_type: 'Bearer' }));
    const result = await ensureSession(nestedAuth({ expiresAt }), { fetchImpl: q.fetchImpl });
    assert.equal(result.metadata.accessToken, NEW_TOKEN);
    assert.equal(q.calls.length, 1);
    assert.equal(q.calls[0].url, `${SITE}/api/v1/auth/refresh`);
  }
});

test('generic refresh 400 does not fall back to password login', async () => {
  const auth = nestedAuth({ expiresAt: PAST });
  const q = queue(rejection(400, { code: 400, reason: 'BAD_REQUEST', message: 'bad request' }));
  await assert.rejects(ensureSession(auth, { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error);
    assert.equal(error.code, 'sign_in_rejected');
    return true;
  });
  assert.equal(q.calls.length, 1);
});

test('check-in strict status bounds are required before POST', async () => {
  for (const status of [
    { enabled: true, checked_in_today: false, reward_min: null, reward_max: 1 },
    { enabled: true, checked_in_today: false, reward_min: 0, reward_max: null },
    { enabled: true, checked_in_today: false, reward_min: '0', reward_max: 1 },
    { enabled: true, checked_in_today: false, reward_min: 2, reward_max: 1 },
    { enabled: true, checked_in_today: false, reward_min: -1, reward_max: 1 }
  ]) {
    const q = queue(envelope(status));
    const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
    assert.equal(result.outcome, 'failed');
    assert.equal(q.calls.length, 1);
    assert.ok(!q.calls.some((call) => call.init.method === 'POST'));
  }
});

test('only a confirmed 409 reason settles check-in as done', async () => {
  let q = queue(
    envelope(checkinStatus()),
    rejection(409, { code: 409, message: 'some other conflict' })
  );
  let result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 2);

  q = queue(
    envelope(checkinStatus()),
    rejection(409, { code: 1, reason: 'DAILY_CHECKIN_ALREADY_DONE' })
  );
  result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 2);
});

test('ambiguous check-in re-read requires a complete valid status shape', async () => {
  const q = queue(
    envelope(checkinStatus()),
    new TypeError('socket closed'),
    envelope({ checked_in_today: true })
  );
  const result = await checkinOnce(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.outcome, 'failed');
  assert.equal(q.calls.length, 3);
  assert.equal(q.calls.filter((call) => call.init.method === 'POST').length, 1);
});

function keyItem(overrides = {}) {
  return {
    id: 1,
    key: 'sk-synthetic-key-one',
    name: 'Synthetic key',
    status: 'active',
    quota: 100,
    quota_used: 10,
    expires_at: null,
    group: { platform: 'openai' },
    ...overrides,
  };
}

function keysPayload(items, overrides = {}) {
  return { items, total: items.length, page: 1, page_size: 100, pages: 1, ...overrides };
}

test('refresh and password fallback preserve qualified host identity and raw loginEmail', async () => {
  const qualified = `${EMAIL} · ${SITE}`;
  let auth = nestedAuth({ email: qualified, loginEmail: EMAIL, expiresAt: PAST });
  let q = queue(envelope({ access_token: NEW_TOKEN, expires_in: 3600, token_type: 'Bearer' }));
  let result = await ensureSession(auth, { fetchImpl: q.fetchImpl });
  assert.equal(result.metadata.email, qualified);
  assert.equal(result.metadata.loginEmail, EMAIL);

  auth = nestedAuth({ email: qualified, loginEmail: EMAIL, refreshToken: undefined, expiresAt: PAST });
  q = queue(envelope(authData()));
  result = await ensureSession(auth, { fetchImpl: q.fetchImpl });
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].url, `${SITE}/api/v1/auth/login`);
  assert.deepEqual(JSON.parse(q.calls[0].init.body), { email: EMAIL, password: PASSWORD });
  assert.equal(result.metadata.email, qualified);
  assert.equal(result.metadata.loginEmail, EMAIL);
});

test('usage user prefers raw /me email or loginEmail over the qualified host email', async () => {
  const qualified = `${EMAIL} · ${SITE}`;
  const auth = nestedAuth({ email: qualified, loginEmail: EMAIL });
  let q = queue(envelope({ id: 1, email: EMAIL, balance: 0 }));
  let result = await usageOnce(auth, { fetchImpl: q.fetchImpl });
  assert.deepEqual(result, { plan: 'api.example.test', user: EMAIL, balance: '$0.00', windows: [] });

  q = queue(envelope({ id: 1, balance: 0 }));
  result = await usageOnce(auth, { fetchImpl: q.fetchImpl });
  assert.deepEqual(result, { plan: 'api.example.test', user: EMAIL, balance: '$0.00', windows: [] });
});

test('usageOnce includes the selected key plan and a model window when provider models are known', async () => {
  const auth = nestedAuth({
    apiKeyId: 11,
    apiKeys: [
      { id: 11, key: 'sk-stable-key', active: true, usable: true, unlimited: true, remaining: 0, groupName: 'Stable' },
      { id: 22, key: 'sk-free-key', usable: true, unlimited: true, remaining: 0, groupName: 'Free' }
    ]
  });
  const q = queue(envelope({ id: 1, email: EMAIL, balance: 1 }));
  const result = await usageOnce(auth, { fetchImpl: q.fetchImpl, provider: { models: { 'model-a': {}, 'model-b': {} } } });
  assert.equal(result.plan, 'Stable');
  assert.deepEqual(result.windows.find((item) => item.name === '模型'), { name: '模型', display: '2 个 · model-a、model-b' });
});

test('usageOnce excludes compatibility aliases from the model count and label', async () => {
  const auth = nestedAuth();
  const q = queue(envelope({ id: 1, email: EMAIL, balance: 1 }));
  const result = await usageOnce(auth, {
    fetchImpl: q.fetchImpl,
    provider: { models: {
      'shared-model': { name: 'Shared Model' },
      'shared-model@sub2api:g1:k11': { name: 'Shared Model · 分组 One' },
    } }
  });
  const model = result.windows.find((item) => item.name === '模型');
  assert.deepEqual(model, { name: '模型', display: '1 个 · Shared Model' });
  assert.ok(!model.display.includes('@sub2api:'));
});

test('readModelKey selects deterministically and rejects unsafe or unusable keys', async () => {
  const items = [
    keyItem({ id: 3, key: 'sk-synthetic-finite-two', quota: 20, quota_used: 5 }),
    keyItem({ id: 2, key: 'sk-synthetic-unlimited', status: 1, quota: 0, quota_used: 0, group: { platform: 'anthropic' } }),
    keyItem({ id: 1, key: 'sk-synthetic-finite-one', quota: 20, quota_used: 5 }),
    keyItem({ id: 4, key: 'sk-synthetic-****' }),
    keyItem({ id: 5, key: 'sk-synthetic-...' }),
    keyItem({ id: 6, key: 'sk-synthetic-expired', expires_at: '2020-01-02T03:04:05Z' }),
    keyItem({ id: 7, key: 'sk-synthetic-exhausted', quota: 5, quota_used: 5 }),
    keyItem({ id: 8, key: 'sk-synthetic-null-quota', quota: null }),
    keyItem({ id: 9, key: 'sk-synthetic-bad-status', status: 'inactive' }),
    keyItem({ id: 10, key: 'sk-synthetic bad-space' }),
    keyItem({ id: 11, key: '' }),
    keyItem({ id: 12, key: 'sk-synthetic-string-status', status: '1' }),
  ];
  const q = queue(envelope(keysPayload(items)));
  const selected = await readModelKey(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.deepEqual(selected, { key: 'sk-synthetic-unlimited', id: 2, name: 'Synthetic key', platform: 'anthropic' });
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].url, `${SITE}/api/v1/keys?page=1&page_size=100`);
  assert.equal(q.calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
});

test('readModelKey uses remaining quota then ascending id without an unlimited key', async () => {
  const q = queue(envelope(keysPayload([
    keyItem({ id: 9, key: 'sk-synthetic-nine', quota: 100, quota_used: 50 }),
    keyItem({ id: 4, key: 'sk-synthetic-four', quota: 100, quota_used: 10 }),
    keyItem({ id: 2, key: 'sk-synthetic-two', quota: 100, quota_used: 10 }),
  ])));
  const selected = await readModelKey(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(selected.key, 'sk-synthetic-two');
  assert.equal(selected.id, 2);
});

test('readModelKey paginates in order and carries refreshed auth', async () => {
  const auth = nestedAuth({ expiresAt: PAST });
  const q = queue(
    envelope({ access_token: NEW_TOKEN, expires_in: 3600, token_type: 'Bearer' }),
    envelope(keysPayload([keyItem({ id: 1 })], { total: 2, page: 1, pages: 2 })),
    envelope(keysPayload([keyItem({ id: 2, key: 'sk-synthetic-page-two' })], { total: 2, page: 2, pages: 2 }))
  );
  let saved;
  const selected = await readModelKey(auth, { fetchImpl: q.fetchImpl, save: async (record) => { saved = record; } });
  assert.equal(selected.id, 1);
  assert.equal(q.calls.length, 3);
  assert.equal(q.calls[1].url, `${SITE}/api/v1/keys?page=1&page_size=100`);
  assert.equal(q.calls[2].url, `${SITE}/api/v1/keys?page=2&page_size=100`);
  assert.equal(q.calls[2].init.headers.authorization, `Bearer ${NEW_TOKEN}`);
  assert.equal(saved.key, 'MODEL-KEY-DO-NOT-TOUCH');
});

test('readModelKey fails explicitly for unsupported, incomplete, over-page and empty lists', async () => {
  const cases = [
    [envelope({ items: [], total: 0, page: 1, page_size: 100, pages: 1, extra: true }), 'no_valid_key'],
    [envelope({ items: [], total: 0, page: 1, page_size: 100 }), 'keys_unsupported'],
    [envelope({ items: [keyItem()], total: 2, page: 1, page_size: 100, pages: 1 }), 'keys_incomplete'],
    [envelope({ items: [], total: 0, page: 1, page_size: 100, pages: 11 }), 'keys_incomplete'],
  ];
  for (const [response, code] of cases) {
    const q = queue(response);
    await assert.rejects(readModelKey(nestedAuth(), { fetchImpl: q.fetchImpl }), (error) => {
      assertSafe(error);
      assert.equal(error.code, code);
      return true;
    });
  }
});

test('readModelKey errors never echo a rejected key', async () => {
  const masked = 'sk-synthetic-LIVE-MARKER-****';
  const q = queue(envelope(keysPayload([keyItem({ key: masked })])));
  await assert.rejects(readModelKey(nestedAuth(), { fetchImpl: q.fetchImpl }), (error) => {
    assertSafe(error, [masked]);
    assert.equal(error.code, 'no_valid_key');
    return true;
  });
});

test('readKeyList returns all keys with safe group metadata and keeps unusable rows', async () => {
  const q = queue(envelope(keysPayload([
    keyItem({ id: 11, status: 'inactive', group: { id: 10, name: 'Group One', platform: 'anthropic' } }),
    keyItem({ id: 12, key: 'sk-synthetic-usable', group: { id: 10, name: 'Group One', platform: 'anthropic' } }),
    keyItem({ id: 13, key: 'sk-synthetic-masked-****' })
  ])));
  const result = await readKeyList(nestedAuth(), { fetchImpl: q.fetchImpl });
  assert.equal(result.keys.length, 3);
  assert.equal(result.keys[0].id, 12);
  assert.equal(result.keys[0].usable, true);
  assert.equal(result.keys[0].groupId, 10);
  assert.equal(result.keys[0].groupName, 'Group One');
  assert.equal(result.keys[1].id, 11);
  assert.equal(result.keys[1].usable, false);
  assert.equal(result.keys[2].key, null);
  assert.equal(result.auth.metadata.accessToken, TOKEN);
  assert.equal(q.calls.length, 1);
});

test('savedApiKeys upgrades legacy auth and filters unsafe or expired metadata keys', () => {
  const legacy = savedApiKeys(nestedAuth());
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].key, 'MODEL-KEY-DO-NOT-TOUCH');
  assert.equal(legacy[0].usable, true);
  assert.equal(legacy[0].active, true);

  const auth = nestedAuth({
    apiKeyId: 12,
    apiKeys: [
      { id: 11, key: 'sk-synthetic-old', platform: 'anthropic', groupId: 10, unlimited: true, remaining: 0 },
      { id: 12, key: 'sk-synthetic-active', platform: 'openai', groupId: 20, unlimited: false, remaining: 5 },
      { id: 13, key: 'sk-synthetic-expired', expiresAt: '2020-01-02T03:04:05Z', unlimited: true },
      { id: 14, key: 'sk-synthetic-masked-****' },
      { id: '../bad', key: 'sk-synthetic-bad-id', unlimited: true }
    ]
  });
  auth.key = 'sk-synthetic-active';
  const keys = savedApiKeys(auth);
  assert.deepEqual(keys.map((key) => key.id), [12, 11]);
  assert.equal(keys[0].active, true);
  assert.equal(keys[0].groupId, 20);
  assert.equal(keys[1].platform, 'anthropic');

  const records = savedKeyRecords([
    { id: 11, key: 'sk-old', platform: 'anthropic', groupId: 10, unlimited: true, remaining: 0 },
    { id: 12, key: 'sk-active', platform: 'openai', groupId: 20, unlimited: false, remaining: 5 }
  ], 12);
  assert.deepEqual(records.map((record) => record.id), [12, 11]);
  assert.equal(JSON.stringify(records).includes('MODEL-KEY-DO-NOT-TOUCH'), false);
  assert.equal(records[0].active, true);
});

test('savedKeyRecords caps stored keys at MAX_SAVED_KEYS and keeps the active key first', () => {
  const keys = Array.from({ length: 40 }, (_, index) => ({
    id: index + 1,
    key: `sk-synthetic-capped-${index + 1}`,
    platform: 'openai',
    groupId: 1,
    unlimited: true,
    remaining: 0
  }));
  const records = savedKeyRecords(keys, 39);
  assert.equal(records.length, 32);
  assert.equal(records[0].id, 39);
});

test('savedApiKeys never resurrects auth.key when an apiKeys array exists', () => {
  const empty = nestedAuth({ apiKeys: [] });
  empty.key = 'sk-synthetic-should-not-resurrect';
  assert.deepEqual(savedApiKeys(empty), []);

  const expired = nestedAuth({
    apiKeys: [{ id: 11, key: 'sk-synthetic-expired-active', unlimited: true, remaining: 0, expiresAt: '2020-01-02T03:04:05Z' }]
  });
  expired.key = 'sk-synthetic-expired-active';
  assert.deepEqual(savedApiKeys(expired), []);
});

function lockedState(auth) {
  let current = structuredClone(auth);
  let held = false;
  const waiters = [];
  const saves = [];
  const lock = async (fn) => {
    if (held) await new Promise((resolve) => waiters.push(resolve));
    held = true;
    try { return await fn(structuredClone(current)); }
    finally {
      held = false;
      const next = waiters.shift();
      if (next) next();
    }
  };
  const save = async (updated) => { saves.push(updated); current = structuredClone(updated); };
  return { lock, save, saves, write(updated) { current = structuredClone(updated); }, get current() { return current; } };
}

test('ensureSession serializes concurrent expired refreshes under auth.lock and spends one refresh token', async () => {
  const expired = () => nestedAuth({ accessToken: TOKEN, expiresAt: PAST });
  const state = lockedState(expired());
  const q = queue(envelope(authData()));
  const [one, two] = await Promise.all([
    ensureSession(expired(), { fetchImpl: q.fetchImpl, lock: state.lock, save: state.save }),
    ensureSession(expired(), { fetchImpl: q.fetchImpl, lock: state.lock, save: state.save }),
  ]);
  assert.equal(q.calls.filter((call) => call.url.endsWith('/api/v1/auth/refresh')).length, 1);
  assert.equal(state.saves.length, 1);
  assert.equal(one.metadata.accessToken, NEW_TOKEN);
  assert.equal(two.metadata.accessToken, NEW_TOKEN);
  assert.equal(state.current.metadata.accessToken, NEW_TOKEN);
  assert.equal(state.current.metadata.refreshToken, NEW_REFRESH);
});

test('ensureSession takes credentials another host already renewed instead of refreshing again', async () => {
  const state = lockedState(nestedAuth({ accessToken: TOKEN, expiresAt: PAST }));
  state.write(nestedAuth({ accessToken: NEW_TOKEN, refreshToken: NEW_REFRESH, expiresAt: FUTURE }));
  const q = queue(envelope(authData()));
  const result = await ensureSession(nestedAuth({ accessToken: TOKEN, expiresAt: PAST }),
    { fetchImpl: q.fetchImpl, lock: state.lock, save: state.save });
  assert.equal(result.metadata.accessToken, NEW_TOKEN);
  assert.equal(q.calls.length, 0);
  assert.equal(state.saves.length, 0);
});

test('ensureSession cancellation aborts before a refresh request is made', async () => {
  const state = lockedState(nestedAuth({ accessToken: TOKEN, expiresAt: PAST }));
  const q = queue(envelope(authData()));
  const signal = AbortSignal.abort();
  await assert.rejects(ensureSession(nestedAuth({ accessToken: TOKEN, expiresAt: PAST }),
    { fetchImpl: q.fetchImpl, lock: state.lock, save: state.save, signal }),
  (error) => error.name === 'AbortError' || error.code === 'aborted');
  assert.equal(q.calls.length, 0);
});

test('authenticatedRequest retries a 401 with a token another host saved, without refreshing', async () => {
  const stale = nestedAuth({ accessToken: TOKEN, expiresAt: FUTURE });
  const state = lockedState(nestedAuth({ accessToken: NEW_TOKEN, refreshToken: NEW_REFRESH, expiresAt: FUTURE }));
  const q = queue(rejection(401, { code: 1, message: 'token expired' }), envelope({ email: EMAIL, balance: 1 }));
  const result = await authenticatedRequest(stale, '/api/v1/auth/me', { fetchImpl: q.fetchImpl, lock: state.lock, save: state.save });
  assert.equal(result.auth.metadata.accessToken, NEW_TOKEN);
  assert.equal(q.calls.length, 2);
  assert.equal(q.calls[1].init.headers.authorization, `Bearer ${NEW_TOKEN}`);
  assert.equal(q.calls.filter((call) => call.url.includes('/api/v1/auth/refresh')).length, 0);
  assert.equal(state.saves.length, 0);
});

test('key-only accounts answer usage and check-in locally without a panel session', async () => {
  const direct = {
    type: 'api', key: 'direct-key-one',
    metadata: { site: SITE, authMode: 'api-key', protocol: 'responses', accountName: 'Direct One' },
  };
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error('key-only must not call the network'); };
  const usage = await usageOnce(direct, {
    fetchImpl,
    provider: { models: { 'model-a': {}, 'model-b': { name: 'Model B' } } },
  });
  assert.equal(usage.plan, 'API Key 直连');
  assert.equal(usage.user, 'Direct One');
  assert.equal(usage.balance, undefined);
  assert.deepEqual(usage.windows, [
    { name: '累计用量', display: '本机用量记录不可用' },
    { name: '今日消费', display: '本机用量记录不可用' },
    { name: '模型', display: '2 个 · model-a、Model B' },
  ]);
  assert.equal(usage.signIn, undefined);
  assert.equal(usage.error, undefined);
  const checkin = await checkinOnce(direct, { fetchImpl });
  assert.equal(checkin.outcome, 'inactive');
  assert.equal(checkin.message, undefined);
  assert.equal(checkin.signIn, undefined);
  assert.equal(calls, 0);

  // A legacy key-only record (no panel session fields) is treated the same.
  const legacy = { type: 'api', key: 'legacy-key', metadata: { site: SITE, baseURL: `${SITE}/v1` } };
  const legacyUsage = await usageOnce(legacy, { fetchImpl });
  assert.equal(legacyUsage.plan, 'API Key 直连');
  assert.equal(legacyUsage.balance, undefined);
  assert.deepEqual(legacyUsage.windows.slice(0, 2), [
    { name: '累计用量', display: '本机用量记录不可用' },
    { name: '今日消费', display: '本机用量记录不可用' },
  ]);
  assert.equal((await checkinOnce(legacy, { fetchImpl })).outcome, 'inactive');
  assert.equal(calls, 0);
});

test('key-only accounts calculate local cumulative and Beijing-day usage from the ledger', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-direct-usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = Date.now();
  const row = (time, extra = {}) => JSON.stringify({
    t: new Date(time).toISOString(), provider: 'sub2api-site', providerAccount: 'API Key 直连',
    model: 'model-a', status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0, ...extra,
  });
  await writeFile(join(directory, 'usage.jsonl'), [
    row(now - 2 * 86_400_000),
    row(now, { in: 200, out: 50, cache_read: 0 }),
    row(now, { status: 503, handed_on: true, in: 999, out: 999 }),
    row(now, { providerAccount: 'other-account', in: 700, out: 700 }),
  ].join('\n') + '\n');
  const direct = {
    type: 'api', key: 'local-key',
    metadata: { site: SITE, authMode: 'api-key', protocol: 'responses', accountName: 'API Key 直连' },
  };
  const usage = await usageOnce(direct, {
    usagePath: join(directory, 'usage.jsonl'), usageProviderId: 'sub2api-site',
    provider: { models: { 'model-a': {} } }, fetchImpl: async () => { throw new Error('no network'); },
  });
  assert.equal(usage.balance, undefined);
  assert.deepEqual(usage.windows, [
    { name: '累计用量', display: '400 tokens · 2 次（本机记录）' },
    { name: '今日消费', display: '250 tokens · 1 次（本机记录）' },
    { name: '模型', display: '1 个 · model-a' },
  ]);
});

test('key-only local usage streams rows across chunks, skips malformed rows and refreshes when the file grows', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-direct-stream-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = Date.now();
  const path = join(directory, 'usage.jsonl');
  const row = (time, extra = {}) => JSON.stringify({
    t: new Date(time).toISOString(), provider: 'sub2api-site', providerAccount: 'API Key 直连',
    model: 'model-a', status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0, ...extra,
  });
  await writeFile(path, [
    row(now - 2 * 86_400_000, { cache_write: 5, pad: 'x'.repeat(70 * 1024) }),
    'not json {',
    '[]',
    '',
    row(now, { status: 503, handed_on: true, in: 999, out: 999 }),
    row(now, { providerAccount: 'other-account', in: 700, out: 700 }),
    row(now, { in: 200, out: 50, cache_read: 0 }),
    row(now - 86_400_000),
  ].join('\n') + '\n');
  const direct = {
    type: 'api', key: 'local-key',
    metadata: { site: SITE, authMode: 'api-key', protocol: 'responses', accountName: 'API Key 直连' },
  };
  const options = { usagePath: path, usageProviderId: 'sub2api-site', provider: { models: { 'model-a': {} } } };
  const first = await usageOnce(direct, options);
  assert.deepEqual(first.windows.slice(0, 2), [
    { name: '累计用量', display: '555 tokens · 3 次（本机记录）' },
    { name: '今日消费', display: '250 tokens · 1 次（本机记录）' },
  ]);
  await appendFile(path, row(now, { in: 10, out: 5, cache_read: 0 }) + '\n');
  const second = await usageOnce(direct, options);
  assert.deepEqual(second.windows.slice(0, 2), [
    { name: '累计用量', display: '570 tokens · 4 次（本机记录）' },
    { name: '今日消费', display: '265 tokens · 2 次（本机记录）' },
  ]);
});

test('key-only local usage enforces the stat size limit before scanning rows', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-direct-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = Date.now();
  const path = join(directory, 'usage.jsonl');
  const row = JSON.stringify({
    t: new Date(now).toISOString(), provider: 'sub2api-site', providerAccount: 'API Key 直连',
    status: 200, in: 10, out: 5,
  });
  const content = row + '\n' + row + '\n';
  await writeFile(path, content);
  const direct = {
    type: 'api', key: 'local-key',
    metadata: { site: SITE, authMode: 'api-key', protocol: 'responses', accountName: 'API Key 直连' },
  };
  const base = { usagePath: path, usageProviderId: 'sub2api-site' };
  const rejected = await usageOnce(direct, { ...base, usageMaxBytes: Buffer.byteLength(content) - 1 });
  assert.deepEqual(rejected.windows.slice(0, 2), [
    { name: '累计用量', display: '本机用量记录不可用' },
    { name: '今日消费', display: '本机用量记录不可用' },
  ]);
  const accepted = await usageOnce(direct, { ...base, usageMaxBytes: Buffer.byteLength(content) });
  assert.deepEqual(accepted.windows.slice(0, 2), [
    { name: '累计用量', display: '30 tokens · 2 次（本机记录）' },
    { name: '今日消费', display: '30 tokens · 2 次（本机记录）' },
  ]);
  // The default cap rejects an oversized sparse ledger from stat alone.
  const huge = join(directory, 'huge.jsonl');
  const handle = await open(huge, 'w');
  try { await handle.truncate(128 * 1024 * 1024 + 1); } finally { await handle.close(); }
  const oversized = await usageOnce(direct, { ...base, usagePath: huge });
  assert.deepEqual(oversized.windows.slice(0, 2), [
    { name: '累计用量', display: '本机用量记录不可用' },
    { name: '今日消费', display: '本机用量记录不可用' },
  ]);
});

test('key-only local usage refuses to attribute the same label to two direct accounts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-direct-ambiguous-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = Date.now();
  const path = join(directory, 'usage.jsonl');
  await writeFile(path, JSON.stringify({
    t: new Date(now).toISOString(), provider: 'sub2api-site', providerAccount: 'API Key 直连',
    status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0,
  }) + '\n');
  const direct = key => ({
    type: 'api', key,
    metadata: { site: SITE, authMode: 'api-key', protocol: 'responses', accountName: 'API Key 直连', email: 'API Key 直连' },
  });
  const one = direct('local-key-one'), two = direct('local-key-two');
  const base = { usagePath: path, usageProviderId: 'sub2api-site', provider: { models: { 'model-a': {} } },
    usageAccounts: [one, two] };
  for (const current of [one, two]) {
    const usage = await usageOnce(current, base);
    assert.deepEqual(usage.windows, [
      { name: '累计用量', display: '本机用量无法按账号区分' },
      { name: '今日消费', display: '本机用量无法按账号区分' },
      { name: '模型', display: '1 个 · model-a' },
    ]);
  }
  // Default display names derive one shared "API Key 直连" label too.
  const unnamed = key => ({ type: 'api', key, metadata: { site: SITE, authMode: 'api-key', protocol: 'responses' } });
  assert.equal(keyOnlyUsageLabel(unnamed('local-key-a')), 'API Key 直连');
  assert.equal(keyOnlyUsageLabel({ type: 'api', key: 'k', accountId: 'who@example.test', metadata: { site: SITE } }), 'who@example.test');
  assert.equal(keyOnlyUsageLabel({ type: 'api', key: 'k', metadata: { site: SITE, email: 'mail@example.test' } }), 'mail@example.test');
  assert.equal(ambiguousKeyOnlyUsage(unnamed('local-key-a'), [unnamed('local-key-a'), unnamed('local-key-b')]), true);
  assert.equal(ambiguousKeyOnlyUsage(unnamed('local-key-a'), [unnamed('local-key-a')]), false);
  assert.equal(ambiguousKeyOnlyUsage(unnamed('local-key-a'), [unnamed('local-key-a'), unnamed('local-key-a')]), false);
});

test('key-only local usage treats same-label direct keys as ambiguous even with a copied metadata key', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-direct-metadata-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'usage.jsonl');
  await writeFile(path, JSON.stringify({
    t: new Date().toISOString(), provider: 'sub2api-site', providerAccount: 'Shared Label',
    status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0,
  }) + '\n');
  const direct = key => ({
    type: 'api', key,
    metadata: {
      site: SITE, authMode: 'api-key', protocol: 'responses',
      accountName: 'Shared Label', email: 'Shared Label', key: 'stale-metadata-key',
    },
  });
  const one = direct('local-key-one'), two = direct('local-key-two');
  assert.equal(ambiguousKeyOnlyUsage(one, [one, two]), true);
  const usage = await usageOnce(one, {
    usagePath: path, usageProviderId: 'sub2api-site', provider: { models: { 'model-a': {} } },
    usageAccounts: [one, two],
  });
  assert.deepEqual(usage.windows, [
    { name: '累计用量', display: '本机用量无法按账号区分' },
    { name: '今日消费', display: '本机用量无法按账号区分' },
    { name: '模型', display: '1 个 · model-a' },
  ]);
});

test('key-only local usage counts only the unique account label among site records', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-direct-unique-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = Date.now();
  const path = join(directory, 'usage.jsonl');
  const row = (label, extra = {}) => JSON.stringify({
    t: new Date(now).toISOString(), provider: 'sub2api-site', providerAccount: label,
    status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0, ...extra,
  });
  await writeFile(path, [
    row('Direct A'),
    row('Direct B', { in: 500, out: 500 }),
    row('API Key 直连', { in: 999, out: 999 }),
  ].join('\n') + '\n');
  const direct = label => ({
    type: 'api', key: `key-${label}`,
    metadata: { site: SITE, authMode: 'api-key', protocol: 'responses', accountName: label, email: label },
  });
  const usage = await usageOnce(direct('Direct A'), {
    usagePath: path, usageProviderId: 'sub2api-site', provider: { models: { 'model-a': {} } },
    usageAccounts: [direct('Direct A'), direct('Direct B')],
  });
  assert.deepEqual(usage.windows, [
    { name: '累计用量', display: '150 tokens · 1 次（本机记录）' },
    { name: '今日消费', display: '150 tokens · 1 次（本机记录）' },
    { name: '模型', display: '1 个 · model-a' },
  ]);
  // The same unchanged file now answers the other unique label from the
  // cached per-label aggregate without mixing the two accounts.
  const other = await usageOnce(direct('Direct B'), {
    usagePath: path, usageProviderId: 'sub2api-site', provider: { models: { 'model-a': {} } },
    usageAccounts: [direct('Direct A'), direct('Direct B')],
  });
  assert.deepEqual(other.windows.slice(0, 2), [
    { name: '累计用量', display: '1030 tokens · 1 次（本机记录）' },
    { name: '今日消费', display: '1030 tokens · 1 次（本机记录）' },
  ]);
});
