// Sub2API core lane for Magpie. No persistence, UI, or model-provider API-key logic.
import { open, stat } from 'node:fs/promises';
export const ID = 'sub2api';
const LOGIN_PATH = '/api/v1/auth/login', REFRESH_PATH = '/api/v1/auth/refresh', ME_PATH = '/api/v1/auth/me';
const CHECKIN_STATUS_PATH = '/api/v1/redeem/checkin/status', CHECKIN_PATH = '/api/v1/redeem/checkin';
const KEYS_PATH = '/api/v1/keys';
const CRED_FIELDS = ['site', 'email', 'username', 'password', 'accessToken', 'refreshToken', 'expiresAt'];
const DEFAULT_TIMEOUT = 10_000, CHECKIN_BUDGET = 24_000, USAGE_BUDGET = 24_000, KEYS_BUDGET = 20_000;
const MAX_BODY = 2 * 1024 * 1024, KEYS_PAGE_SIZE = 100, KEYS_MAX_PAGES = 10;
const LOCAL_USAGE_MAX_BYTES = 128 * 1024 * 1024;
const LOCAL_USAGE_CHUNK_BYTES = 64 * 1024, LOCAL_USAGE_LINE_MAX_CHARS = 1024 * 1024;
const LOCAL_USAGE_CACHE_LIMIT = 16, LOCAL_USAGE_CACHE_LABELS_LIMIT = 64, LOCAL_USAGE_CACHE = new Map();
const LOCAL_USAGE_AMBIGUOUS = '本机用量无法按账号区分';
export const MAX_SAVED_KEYS = 32;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
export class ApiError extends Error {
  constructor(code, message, info = {}) {
    super(message); this.name = 'ApiError'; this.code = typeof code === 'string' ? code : 'api_error';
    if (Number.isInteger(info.status)) this.status = info.status;
    if (Number.isInteger(info.serverCode)) this.serverCode = info.serverCode;
    if (typeof info.reason === 'string') this.reason = info.reason;
    this.retryable = info.retryable ?? (this.code === 'network' || this.code === 'timeout' || this.status >= 500 ||
      this.status === 429 || this.reason === 'rate_limit' || this.reason === 'server_error');
  }
}
const badSite = () => { throw new ApiError('invalid_site', 'The site URL is invalid.', { reason: 'invalid_site' }); };
const badPath = () => { throw new ApiError('invalid_path', 'The request path is invalid.', { reason: 'invalid_path' }); };
const badToken = (reason = 'malformed') => { throw new ApiError('invalid_response', 'The server returned an invalid session.', { status: 200, reason }); };
export function apiBase(site) {
  return `${normalizeSite(site)}/v1`;
}

export function normalizeSite(value) {
  if (typeof value !== 'string') badSite();
  const raw = value.trim();
  if (!raw || raw.length > 2048 || /[\u0000-\u0020\u007f\\?#]/.test(raw)) badSite();
  let parsed; try { parsed = new URL(raw); } catch { badSite(); }
  if (parsed.username || parsed.password) badSite();
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback(parsed.hostname))) badSite();
  const rest = raw.slice(raw.indexOf('://') + 3), slashAt = rest.indexOf('/');
  const authority = slashAt < 0 ? rest : rest.slice(0, slashAt), rawPath = slashAt < 0 ? '' : rest.slice(slashAt);
  if (authority.includes('@') || rawPath.includes('//') || rawPath.includes('%')) badSite();
  for (const segment of rawPath.split('/').slice(1)) if (segment === '.' || segment === '..') badSite();
  const path = (parsed.pathname === '/' ? '' : parsed.pathname).replace(/\/+$/, '');
  if (/(?:^|\/)(?:api\/)?v1$/i.test(path)) badSite();
  return parsed.origin + path;
}
function isLoopback(hostname) {
  const host = String(hostname).toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}
function safePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('//') ||
      path.length > 2048 || /[\\?#%\u0000-\u001f\u007f]/.test(path) || !/^\/[A-Za-z0-9._~\/-]*$/.test(path)) badPath();
  for (const segment of path.split('/').slice(1)) if (segment === '.' || segment === '..') badPath();
  return path;
}
function endpoint(site, path, rootRelative = false) {
  const canonical = normalizeSite(site), safe = safePath(path);
  const base = new URL(canonical), prefix = rootRelative ? '' : (base.pathname === '/' ? '' : base.pathname);
  const full = rootRelative ? new URL(safe, base.origin) : new URL(canonical + safe);
  if (full.origin !== base.origin || full.pathname !== (rootRelative ? safe : prefix + safe) || full.search || full.hash) badPath();
  return { url: full, base, prefix };
}

export function normalizeEndpointPath(site, value) {
  const base = new URL(normalizeSite(site));
  if (typeof value !== 'string') badPath();
  const raw = value.trim();
  if (!raw || raw.length > 2048 || /[?#\\\\%\u0000-\u001f\u007f]/.test(raw)) badPath();
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
    const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?$/.exec(raw);
    if (!match) badPath();
    const path = safePath(match[1] || '/');
    let url;
    try { url = new URL(raw); } catch { badPath(); }
    if (url.origin !== base.origin || url.username || url.password || url.search || url.hash || url.pathname !== path) badPath();
    return path;
  }
  return safePath(raw);
}

function configuredEndpoint(auth, site, pathField, urlField, fallback) {
  const direct = authField(auth, pathField), url = authField(auth, urlField);
  const value = nonEmpty(direct) ? direct : nonEmpty(url) ? url : undefined;
  return value === undefined
    ? { path: fallback, rootRelative: false }
    : { path: normalizeEndpointPath(site, value), rootRelative: true };
}
// Check-in may live on a dedicated site instead of the API origin.
function checkinSiteOf(auth, site) {
  const override = meta(auth, 'checkinSite');
  return nonEmpty(override) ? normalizeSite(override) : site;
}
// A dedicated check-in site may authenticate with its own session cookie. The
// cookie is only attached to check-in requests, never to API or model calls.
function checkinCookieOf(auth) {
  const value = meta(auth, 'checkinCookie');
  if (!nonEmpty(value)) return '';
  const cookie = value.trim();
  if (!cookie) return '';
  if (cookie.length > 4096 || !/^[\u0020-\u007e]+$/.test(cookie)) throw new ApiError('invalid_cookie', 'The check-in cookie is invalid.', { reason: 'invalid_cookie' });
  return cookie;
}
function checkinClaimBodyOf(auth) {
  const value = meta(auth, 'checkinClaimBody');
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new ApiError('invalid_input', 'The check-in claim body is invalid.', { reason: 'invalid_input' });
  const entries = Object.entries(value);
  if (!entries.length || entries.length > 16) throw new ApiError('invalid_input', 'The check-in claim body is invalid.', { reason: 'invalid_input' });
  const body = {};
  for (const [key, item] of entries) {
    const primitive = (typeof item === 'string' && item.length <= 200 && !/[\u0000-\u001f\u007f]/.test(item))
      || (typeof item === 'number' && Number.isFinite(item)) || typeof item === 'boolean';
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) || !primitive) throw new ApiError('invalid_input', 'The check-in claim body is invalid.', { reason: 'invalid_input' });
    body[key] = item;
  }
  return body;
}
function responseInScope(response, base, prefix) {
  if (!nonEmpty(response.url)) return true;
  try {
    const url = new URL(response.url);
    return url.origin === base.origin && (!prefix || url.pathname === prefix || url.pathname.startsWith(prefix + '/'));
  } catch { return false; }
}
function querySuffix(query) {
  if (query === undefined) return '';
  if (!isObject(query)) throw new ApiError('invalid_query', 'The request query is invalid.', { reason: 'invalid_query' });
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    const numeric = typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
    const textual = typeof value === 'string' && value.length <= 80 && /^[A-Za-z0-9._:-]+$/.test(value);
    const modelList = key === 'models' && typeof value === 'string' && value.length <= 64 * 161 &&
      value.split(',').length <= 64 && value.split(',').every((model) =>
        model.length > 0 && model.length <= 160 && /^[A-Za-z0-9._:/@+-]+$/.test(model));
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) || (!numeric && !textual && !modelList)) {
      throw new ApiError('invalid_query', 'The request query is invalid.', { reason: 'invalid_query' });
    }
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

const HTTP_REASONS = { 400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'unsupported', 405: 'unsupported', 409: 'conflict', 429: 'rate_limit' };
const httpReason = (status) => HTTP_REASONS[status] ?? (status >= 500 ? 'server_error' : undefined);
function httpMessage(status, reason) {
  if (status === 401 || reason === 'credentials') return 'Authentication was rejected.';
  if (status === 403 || reason === 'forbidden') return 'Access was denied.';
  if (status === 404 || status === 405 || reason === 'unsupported') return 'The requested endpoint is not supported.';
  if (status === 409 || reason === 'already_done') return 'The request conflicts with the current account state.';
  if (status === 429 || reason === 'rate_limit') return 'Too many requests; try again later.';
  if (status >= 500 || reason === 'server_error') return 'The server returned an error.';
  return 'The server rejected the request.';
}
const SERVER_REASONS = new Map([
  ['DAILY_CHECKIN_ALREADY_DONE', 'already_done'], ['DAILY_CHECKIN_DISABLED', 'disabled'], ['DAILY_CHECKIN_ROLE_FORBIDDEN', 'forbidden'],
  ['CAPTCHA', 'captcha'], ['CAPTCHA_REQUIRED', 'captcha'], ['INVALID_CAPTCHA', 'captcha'], ['CAPTCHA_INVALID', 'captcha'], ['CAPTCHA_FAILED', 'captcha'],
  ['TWO_FACTOR_REQUIRED', 'two_factor'], ['2FA_REQUIRED', 'two_factor'], ['TOTP_REQUIRED', 'two_factor'],
  ['RATE_LIMITED', 'rate_limit'], ['RATE_LIMIT_EXCEEDED', 'rate_limit'], ['TOO_MANY_REQUESTS', 'rate_limit'], ['TOO_MANY_ATTEMPTS', 'rate_limit'],
  ['INVALID_CREDENTIALS', 'credentials'], ['INVALID_CREDENTIAL', 'credentials'], ['INVALID_PASSWORD', 'credentials'], ['UNAUTHORIZED', 'credentials'],
  ['LOGIN_FAILED', 'credentials'], ['INVALID_REFRESH_TOKEN', 'credentials'], ['REFRESH_TOKEN_INVALID', 'credentials'], ['REFRESH_TOKEN_EXPIRED', 'credentials'],
  ['TOKEN_EXPIRED', 'credentials'], ['INVALID_TOKEN', 'credentials'],
  ['ACCOUNT_DISABLED', 'disabled'], ['USER_DISABLED', 'disabled'], ['DISABLED', 'disabled'],
  ['FORBIDDEN', 'forbidden'], ['PERMISSION_DENIED', 'forbidden'], ['NOT_ALLOWED', 'forbidden'],
  ['NOT_FOUND', 'unsupported'], ['METHOD_NOT_ALLOWED', 'unsupported'], ['UNSUPPORTED', 'unsupported'], ['NOT_IMPLEMENTED', 'unsupported'],
  ['INTERNAL_ERROR', 'server_error'], ['SERVER_ERROR', 'server_error']
]);

function classifyServerText(value) {
  if (typeof value !== 'string' || !value || value.length > 256) return undefined;
  const text = value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return SERVER_REASONS.get(text);
}
function serverReason(body) {
  if (!isObject(body)) return undefined;
  const data = isObject(body.data) ? body.data : {};
  for (const candidate of [body.reason, body.error, body.message, body.msg, body.code, data.reason, data.error, data.message, data.msg, data.code]) {
    const reason = classifyServerText(candidate);
    if (reason) return reason;
  }
  return undefined;
}
function parseJson(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try { const value = JSON.parse(text); return isObject(value) ? value : null; } catch { return null; }
}
function transportError(error, timedOut, callerAborted) {
  if (error instanceof ApiError) return error;
  const name = error && typeof error.name === 'string' ? error.name : '';
  const message = error && typeof error.message === 'string' ? error.message.toLowerCase() : '';
  if (timedOut || name === 'TimeoutError') return new ApiError('timeout', 'The request timed out.', { reason: 'timeout' });
  if (callerAborted || name === 'AbortError') return new ApiError('aborted', 'The request was cancelled.', { reason: 'aborted' });
  if (message.includes('redirect')) return new ApiError('redirect', 'The server attempted an unexpected redirect.', { reason: 'redirect' });
  return new ApiError('network', 'The network request failed.', { reason: 'network' });
}
const tooLarge = () => new ApiError('body_too_large', 'The server response was too large.', { reason: 'body_too_large' });

function withBudget(signal, ms) {
  if (typeof AbortSignal?.timeout === 'function' && typeof AbortSignal?.any === 'function') {
    const timeout = AbortSignal.timeout(ms);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, ms); timer.unref?.();
  return controller.signal;
}
async function readBoundedBody(response, onError, controller) {
  const headerLength = response.headers?.get?.('content-length');
  if (headerLength && Number(headerLength) > MAX_BODY) { controller.abort(); throw tooLarge(); }
  const contentType = String(response.headers?.get?.('content-type') || '');
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader(), chunks = []; let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        const chunk = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value || []);
        total += chunk.byteLength;
        if (total > MAX_BODY) { try { await reader.cancel(); } catch {} throw tooLarge(); }
        chunks.push(chunk);
      }
    } catch (error) {
      throw error instanceof ApiError ? error : onError(error);
    } finally { try { reader.releaseLock?.(); } catch {} }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return { text: new TextDecoder().decode(bytes), contentType };
  }
  if (typeof response.text === 'function') {
    let text; try { text = await response.text(); } catch (error) { throw onError(error); }
    if (typeof text === 'string' && new TextEncoder().encode(text).byteLength > MAX_BODY) throw tooLarge();
    return { text: typeof text === 'string' ? text : '', contentType };
  }
  return { text: '', contentType };
}
export async function request(site, path, opts = {}) {
  const { url, base, prefix } = endpoint(site, path, opts.rootRelative === true);
  if (opts.format !== undefined && opts.format !== 'openai') throw new ApiError('invalid_format', 'The response format is not supported.', { reason: 'invalid_format' });
  url.search = querySuffix(opts.query);
  const method = String(opts.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new ApiError('invalid_method', 'The request method is not supported.', { reason: 'invalid_method' });
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ApiError('internal_error', 'The network client is unavailable.');
  const headers = { accept: 'application/json' };
  if (opts.token !== undefined && opts.token !== null) {
    if (!nonEmpty(opts.token)) throw new ApiError('invalid_token', 'The access token is invalid.', { reason: 'invalid_token' });
    headers.authorization = `Bearer ${opts.token}`;
  }
  if (typeof opts.cookie === 'string' && opts.cookie.length > 0) {
    if (opts.cookie.length > 4096 || !/^[\u0020-\u007e]+$/.test(opts.cookie)) throw new ApiError('invalid_cookie', 'The check-in cookie is invalid.', { reason: 'invalid_cookie' });
    headers.cookie = opts.cookie;
  }
  let body;
  const extraHeaders = isObject(opts.headers) ? opts.headers : {};
  for (const [name, value] of Object.entries(extraHeaders)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /^(authorization|cookie|host|content-length|proxy-authorization|x-api-key)$/i.test(name)) continue;
    if (typeof value === 'string' && !/[\r\n\u0000]/.test(value)) headers[name.toLowerCase()] = value;
  }
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    try { body = JSON.stringify(opts.body); } catch { throw new ApiError('invalid_input', 'The request body is invalid.', { reason: 'invalid_input' }); }
  }
  const controller = new AbortController();
  let timedOut = false, callerAborted = Boolean(opts.signal?.aborted);
  const onAbort = () => { callerAborted = true; controller.abort(); };
  if (opts.signal && !opts.signal.aborted) opts.signal.addEventListener('abort', onAbort, { once: true });
  const timeout = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  const cleanup = () => { clearTimeout(timer); if (opts.signal) opts.signal.removeEventListener('abort', onAbort); };
  try {
    if (callerAborted) throw new ApiError('aborted', 'The request was cancelled.', { reason: 'aborted' });
    let response;
    try { response = await fetchImpl(url.href, { method, headers, body, redirect: 'error', signal: controller.signal }); }
    catch (error) { throw transportError(error, timedOut, callerAborted); }
    if (!response || typeof response !== 'object') throw new ApiError('invalid_response', 'The server returned an invalid response.', { reason: 'malformed' });
    if (response.redirected === true || response.type === 'opaqueredirect' || !responseInScope(response, base, prefix)) {
      throw new ApiError('redirect', 'The server attempted an unexpected redirect.', { reason: 'redirect' });
    }
    const { text, contentType } = await readBoundedBody(response, (error) => transportError(error, timedOut, callerAborted), controller);
    const status = Number.isInteger(response.status) ? response.status : 0;
    if (status < 200 || status >= 300) {
      const parsed = parseJson(text), reason = (parsed && serverReason(parsed)) || httpReason(status);
      const serverCode = Number.isInteger(parsed?.code) ? parsed.code : undefined;
      throw new ApiError('http_error', httpMessage(status, reason), { status, reason, serverCode });
    }
    if (opts.allowEmpty === true && (status === 204 || !text.trim())) return null;
    if (/html/i.test(contentType)) throw new ApiError('invalid_response', 'The server returned an unsupported response.', { status, reason: 'unsupported' });
    const parsed = parseJson(text);
    if (!parsed) throw new ApiError('invalid_response', 'The server returned an invalid response.', { status, reason: 'malformed' });
    const serverCode = Number.isInteger(parsed.code) ? parsed.code : undefined;
    if (opts.format === 'openai') {
      if (parsed.success === false || parsed.error !== undefined && parsed.error !== null ||
          Object.hasOwn(parsed, 'code') && parsed.code !== 0) {
        throw new ApiError('api_error', 'The server rejected the request.', { status, serverCode, reason: serverReason(parsed) || 'rejected' });
      }
      if (!Array.isArray(parsed.data)) {
        throw new ApiError('invalid_response', 'The server returned an invalid model list.', { status, reason: 'malformed' });
      }
      return parsed.data;
    }
    if (parsed.code === undefined && opts.allowBare === true) return parsed;
    if (parsed.code !== 0) throw new ApiError('api_error', 'The server rejected the request.', { status, serverCode, reason: serverReason(parsed) || 'rejected' });
    return parsed.data;
  } finally { cleanup(); }
}
function authFailure(error) {
  const err = error instanceof ApiError ? error : new ApiError('transient', 'Sign-in could not be completed.', { reason: 'unknown' });
  let reason = err.reason;
  if (!reason && err.status === 401) reason = 'credentials';
  if (!reason && err.status === 403) reason = 'forbidden';
  if (!reason && err.status === 429) reason = 'rate_limit';
  if (!reason && err.status >= 500) reason = 'server_error';
  if (reason === 'unauthorized') reason = 'credentials';
  const map = {
    credentials: ['credentials', 'Email or password was rejected.'], captcha: ['captcha_required', 'Sign-in requires a captcha; complete it in a browser and retry.'],
    two_factor: ['two_factor_required', 'Sign-in requires two-factor authentication, which is not supported here.'], rate_limit: ['rate_limited', 'Too many requests; try again later.'],
    disabled: ['disabled', 'This account is disabled on the server.'], forbidden: ['sign_in_rejected', 'The server rejected sign-in for this account.'],
    unsupported: ['unsupported', 'The server does not support this endpoint.'], server_error: ['transient', 'The server is temporarily unavailable; try again later.'],
    bad_request: ['sign_in_rejected', 'The server rejected the sign-in request.']
  };
  if (map[reason]) return new ApiError(map[reason][0], map[reason][1], { status: err.status, reason });
  if (err.status >= 500 || ['network', 'timeout', 'aborted', 'redirect'].includes(err.code)) return new ApiError('transient', 'Sign-in failed due to a temporary server or network problem.', { status: err.status, reason: 'transient' });
  return new ApiError('sign_in_rejected', 'The server rejected sign-in.', { status: err.status, reason: 'rejected' });
}
function parseTokenData(data) {
  if (!isObject(data)) badToken();
  if (data.requires_2fa || data.requires_totp || data.two_factor_required) throw new ApiError('two_factor_required', 'Sign-in requires two-factor authentication, which is not supported here.', { status: 200, reason: 'two_factor' });
  if (data.requires_captcha || data.captcha_required) throw new ApiError('captcha_required', 'Sign-in requires a captcha; complete it in a browser and retry.', { status: 200, reason: 'captcha' });
  if (!nonEmpty(data.access_token)) badToken('missing_token');
  if (data.token_type != null && (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer')) badToken('token_type');
  let expiresAt;
  if (typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0) expiresAt = Date.now() + Math.round(data.expires_in * 1000);
  return { accessToken: data.access_token, refreshToken: nonEmpty(data.refresh_token) ? data.refresh_token : undefined, expiresAt };
}
export async function login(site, email, password, opts = {}) {
  const canonical = normalizeSite(site);
  if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || password.length === 0) throw new ApiError('invalid_input', 'Email and password are required.', { reason: 'invalid_input' });
  let data;
  try { data = await request(canonical, LOGIN_PATH, { fetchImpl: opts.fetchImpl, signal: opts.signal, timeoutMs: opts.timeoutMs, method: 'POST', body: { email, password } }); }
  catch (error) { throw authFailure(error); }
  const tokens = parseTokenData(data), user = isObject(data?.user) ? data.user : {};
  return { type: 'api', key: '', metadata: { site: canonical, email, ...(user.id !== undefined && user.id !== null ? { userId: user.id } : {}), ...(nonEmpty(user.username) ? { username: user.username } : {}), password, accessToken: tokens.accessToken,
    ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}), ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}) } };
}
export function authField(auth, key) {
  const source = isObject(auth) ? auth : {}, metadata = isObject(source.metadata) ? source.metadata : {};
  return own(metadata, key) && metadata[key] !== undefined && metadata[key] !== null ? metadata[key] : source[key];
}

function credentials(auth) {
  const loginEmail = authField(auth, 'loginEmail');
  const fallbackEmail = authField(auth, 'email');
  const siteField = authField(auth, 'site') || authField(auth, 'baseURL') || authField(auth, 'baseUrl') || authField(auth, 'url');
  return { site: siteField, email: nonEmpty(loginEmail) ? loginEmail : fallbackEmail,
    username: authField(auth, 'username'), password: authField(auth, 'password'),
    accessToken: authField(auth, 'accessToken'), refreshToken: authField(auth, 'refreshToken'), expiresAt: authField(auth, 'expiresAt') };
}
function mergeAuth(auth, updates) {
  const source = isObject(auth) ? auth : {}, result = { ...source }, nested = isObject(source.metadata);
  const flat = !nested || CRED_FIELDS.some((key) => own(source, key));
  if (nested) result.metadata = { ...source.metadata };
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) { if (nested) delete result.metadata[key]; if (flat) delete result[key]; }
    else { if (nested) result.metadata[key] = value; if (flat) result[key] = value; }
  }
  return result;
}
function timestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value);
  return Date.parse(value);
}
function usableToken(creds, now) {
  if (!nonEmpty(creds.accessToken)) return false;
  if (creds.expiresAt === undefined || creds.expiresAt === null) return true;
  const expiry = timestamp(creds.expiresAt);
  return Number.isFinite(expiry) && expiry > now;
}
function explicitlyInvalidRefresh(error) {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 429 || error.status >= 500) return false;
  if (['captcha', 'two_factor', 'rate_limit', 'disabled', 'forbidden', 'server_error'].includes(error.reason)) return false;
  return error.status === 401 || error.reason === 'credentials';
}
async function refreshTokens(site, refreshToken, opts) {
  const data = await request(site, REFRESH_PATH, { fetchImpl: opts.fetchImpl, signal: opts.signal, timeoutMs: opts.timeoutMs, method: 'POST', body: { refresh_token: refreshToken } });
  return parseTokenData(data);
}
async function loginInto(auth, creds, site, opts) {
  const record = await login(site, creds.email, creds.password, opts), metadata = record.metadata;
  const previousEmail = authField(auth, 'email');
  const updates = { site: metadata.site, email: nonEmpty(previousEmail) ? previousEmail : metadata.email, loginEmail: metadata.email,
    password: metadata.password, accessToken: metadata.accessToken, refreshToken: metadata.refreshToken, expiresAt: metadata.expiresAt };
  if (metadata.username !== undefined) updates.username = metadata.username;
  return mergeAuth(auth, updates);
}
async function renewSession(auth, opts, force) {
  const creds = credentials(auth);
  if (!force && usableToken(creds, Date.now())) return auth;
  const site = normalizeSite(creds.site);
  if (nonEmpty(creds.refreshToken)) {
    try {
      const tokens = await refreshTokens(site, creds.refreshToken, opts);
      return mergeAuth(auth, { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt, ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}) });
    } catch (error) {
      if (explicitlyInvalidRefresh(error)) {
        if (nonEmpty(creds.email) && typeof creds.password === 'string' && creds.password.length > 0) return loginInto(auth, creds, site, opts);
        throw new ApiError('session_expired', 'Sign-in is required.', { status: error.status, reason: 'refresh_invalid' });
      }
      throw authFailure(error);
    }
  }
  if (nonEmpty(creds.email) && typeof creds.password === 'string' && creds.password.length > 0) return loginInto(auth, creds, site, opts);
  throw new ApiError('session_expired', 'Sign-in is required.', { reason: 'no_credentials' });
}
async function persist(save, auth, base) {
  if (typeof save !== 'function') return;
  try { await save(auth, base); } catch {}
}
async function withLockedAccount(opts, fn) {
  if (typeof opts.lock !== 'function') return fn(undefined, false);
  let ran = false, result;
  await opts.lock(async stored => {
    ran = true;
    result = await fn(stored, true);
    return result;
  });
  if (ran) return result;
  return fn(undefined, false);
}
export function sessionState(auth) {
  const c = credentials(auth);
  return JSON.stringify([c.accessToken ?? null, c.refreshToken ?? null, c.expiresAt ?? null]);
}
export async function ensureSession(auth, opts = {}) {
  if (usableToken(credentials(auth), Date.now())) return auth;
  opts.signal?.throwIfAborted?.();
  return withLockedAccount(opts, async (stored, locked) => {
    opts.signal?.throwIfAborted?.();
    if (locked && stored === undefined) return auth;
    const current = stored ?? auth;
    if (usableToken(credentials(current), Date.now())) return current;
    const updated = await renewSession(current, opts, false);
    if (updated !== current) await persist(opts.save, updated, current);
    return updated;
  });
}
function requestAuth(auth, path, opts) {
  const creds = credentials(auth);
  const metadata = isObject(auth?.metadata) ? auth.metadata : {};
  const headers = { ...(isObject(metadata.requestHeaders) ? metadata.requestHeaders : {}) };
  if (nonEmpty(metadata.userAgent)) headers['user-agent'] = metadata.userAgent;
  const site = nonEmpty(opts.site) ? opts.site : creds.site;
  const cookie = nonEmpty(opts.site) ? opts.cookie : undefined;
  return request(site, path, { token: creds.accessToken, headers, cookie, fetchImpl: opts.fetchImpl, signal: opts.signal, timeoutMs: opts.timeoutMs, method: opts.method, body: opts.body, query: opts.query, allowEmpty: opts.allowEmpty, allowBare: opts.allowBare, rootRelative: opts.rootRelative });
}
export async function authenticatedRequest(auth, path, opts = {}) {
  safePath(path);
  let current = await ensureSession(auth, opts);
  try { return { data: await requestAuth(current, path, opts), auth: current }; } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    // A 401 on a request that carries the dedicated check-in cookie is the
    // check-in site rejecting its own session, not the Sub2API session expiring.
    if (opts.cookie) throw new ApiError('checkin_cookie', 'Check-in site sign-in expired; update the check-in cookie.', { status: 401, reason: 'checkin_cookie' });
    if (opts.noReplay === true) {
      throw new ApiError('session_expired', 'Sign-in expired while changing API keys; sign in again.', { status: 401, reason: 'unauthorized' });
    }
    current = await withLockedAccount(opts, async (stored, locked) => {
      opts.signal?.throwIfAborted?.();
      if (locked && stored === undefined) throw new ApiError('session_expired', 'Sign-in is required.', { status: 401, reason: 'unauthorized' });
      const base = stored ?? current;
      // Another host renewed or re-signed this account while we waited: use
      // the stored credentials instead of spending the old refresh token.
      if (base !== current && sessionState(base) !== sessionState(current)) return base;
      let renewed;
      try { renewed = await renewSession(base, opts, true); } catch (renewError) {
        if (renewError instanceof ApiError && renewError.code === 'session_expired') throw renewError;
        throw authFailure(renewError);
      }
      await persist(opts.save, renewed, base);
      return renewed;
    });
    try { return { data: await requestAuth(current, path, opts), auth: current }; } catch (retryError) {
      if (retryError instanceof ApiError && retryError.status === 401) throw new ApiError('session_expired', 'Sign-in is required.', { status: 401, reason: 'unauthorized' });
      throw retryError;
    }
  }
}
function safeKeyId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(value) && value !== '.' && value !== '..') return value;
  return null;
}
function safeLabel(value, max = 80) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\b(?:sk|rk|pk|AIza|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9._-]{6,}/gi, '***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
function parseKeyItem(item) {
  if (!isObject(item)) return null;
  const id = safeKeyId(item.id);
  if (id === null) return null;
  const key = item.key;
  const rawKey = typeof key === 'string' && key === key.trim() && key && !/\s|[*<>]/.test(key) && !/\.{3,}|…/.test(key)
    ? key : null;
  const statusRaw = item.status;
  const status = typeof statusRaw === 'string' ? statusRaw.toLowerCase() : statusRaw;
  const statusKnown = statusRaw !== undefined && statusRaw !== null;
  const active = status === 'active' || status === 1;
  const quota = typeof item.quota === 'number' && Number.isFinite(item.quota) && item.quota >= 0 ? item.quota : undefined;
  const used = typeof item.quota_used === 'number' && Number.isFinite(item.quota_used) && item.quota_used >= 0 ? item.quota_used : undefined;
  const hasExpiry = item.expires_at !== undefined && item.expires_at !== null;
  const expiry = hasExpiry ? timestamp(item.expires_at) : undefined;
  const expired = hasExpiry && (!Number.isFinite(expiry) || expiry <= Date.now());
  const exhausted = quota !== undefined && quota > 0 && used !== undefined && used >= quota;
  const group = isObject(item.group) ? item.group : {};
  const groupId = safeKeyId(item.group_id) ?? safeKeyId(group.id);
  const groupName = safeLabel(nonEmpty(group.name) ? group.name : item.group_name, 80);
  const platform = nonEmpty(group.platform) ? safeLabel(group.platform, 40)
    : nonEmpty(item.platform) ? safeLabel(item.platform, 40) : undefined;
  const usable = Boolean(rawKey && active && !expired && !exhausted && quota !== undefined && used !== undefined);
  const result = {
    id, key: rawKey, name: safeLabel(item.name, 80), status, active, usable,
    unlimited: quota === 0,
    remaining: quota !== undefined && quota > 0 && used !== undefined ? quota - used : 0,
    ...(groupId !== null ? { groupId } : {}),
    ...(groupName ? { groupName } : {}),
    ...(platform ? { platform } : {}),
    ...(hasExpiry ? { expiresAt: item.expires_at } : {}),
  };
  // Why a parsed key is not usable, for callers that must tell an explicitly
  // disabled/expired/exhausted key list from one whose raw keys were masked.
  const unavailable = usable ? undefined
    : statusKnown && !active ? 'inactive'
    : expired ? 'expired'
    : exhausted ? 'exhausted'
    : !rawKey ? 'masked'
    : 'unknown';
  Object.defineProperty(result, 'unavailable', { value: unavailable, enumerable: false });
  return result;
}
function compareKeys(a, b) {
  if (a.unlimited !== b.unlimited) return a.unlimited ? -1 : 1;
  if (!a.unlimited && a.remaining !== b.remaining) return b.remaining - a.remaining;
  const an = Number(a.id), bn = Number(b.id);
  if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
  return String(a.id).localeCompare(String(b.id));
}
function compareKeyItems(a, b) {
  if (a.usable !== b.usable) return a.usable ? -1 : 1;
  return compareKeys(a, b);
}

function keysPage(data, expected) {
  if (!isObject(data) || !Array.isArray(data.items)) return null;
  const { total, page, page_size: pageSize, pages } = data;
  if (!Number.isInteger(total) || total < 0 || !Number.isInteger(page) || page !== expected || page > pages) return null;
  if (!Number.isInteger(pageSize) || pageSize < 1 || !Number.isInteger(pages) || pages < 1) return null;
  if (data.items.length > pageSize) return null;
  return { items: data.items, total, page, pageSize, pages };
}

function keysError(error) {
  if (error instanceof ApiError && (error.status === 404 || error.status === 405 || error.reason === 'unsupported')) {
    return new ApiError('keys_unsupported', 'Sub2API key listing is not supported by this server.', { status: error.status, reason: 'unsupported' });
  }
  if (error instanceof ApiError && (error.status === 401 || error.code === 'session_expired' || error.code === 'credentials')) {
    return new ApiError('keys_unavailable', 'Sub2API sign-in expired while reading model keys.', { status: 401, reason: 'credentials' });
  }
  return new ApiError('keys_unavailable', 'Sub2API model API keys could not be read.', { status: error?.status, reason: 'keys_unavailable' });
}

export async function readKeyList(auth, opts = {}) {
  const signal = withBudget(opts.signal, KEYS_BUDGET), scoped = { ...opts, signal };
  let current = auth, first = null;
  const items = [];
  try {
    for (let page = 1; page <= KEYS_MAX_PAGES; page++) {
      const result = await authenticatedRequest(current, KEYS_PATH, { ...scoped, query: { page, page_size: KEYS_PAGE_SIZE } });
      current = result.auth;
      const meta = keysPage(result.data, page);
      if (!meta) throw new ApiError('keys_unsupported', 'Sub2API returned an unsupported key list.', { reason: 'keys_unsupported' });
      if (!first) {
        first = meta;
        if (meta.pages > KEYS_MAX_PAGES) throw new ApiError('keys_incomplete', 'Sub2API has too many key pages to read safely.', { reason: 'keys_incomplete' });
      } else if (meta.total !== first.total || meta.pages !== first.pages || meta.pageSize !== first.pageSize) {
        throw new ApiError('keys_incomplete', 'Sub2API key listing changed while it was read.', { reason: 'keys_incomplete' });
      }
      items.push(...meta.items);
      if (page >= first.pages) break;
    }
  } catch (error) {
    if (error instanceof ApiError && ['keys_unsupported', 'keys_incomplete'].includes(error.code)) throw error;
    throw keysError(error);
  }
  if (!first || items.length !== first.total || first.pages > KEYS_MAX_PAGES) {
    throw new ApiError('keys_incomplete', 'Sub2API key listing was incomplete.', { reason: 'keys_incomplete' });
  }
  const parsed = items.map(parseKeyItem).filter(Boolean);
  const ids = new Set();
  let duplicate = false;
  for (const key of parsed) {
    const id = String(key.id);
    if (ids.has(id)) duplicate = true;
    ids.add(id);
  }
  const keys = parsed.sort(compareKeyItems);
  const result = { keys, auth: current, total: first.total };
  Object.defineProperty(result, 'valid', { value: parsed.length === items.length && !duplicate, enumerable: false });
  return result;
}

export async function readModelKey(auth, opts = {}) {
  const { keys } = await readKeyList(auth, opts);
  const valid = keys.filter((key) => key.usable);
  if (!valid.length) {
    throw new ApiError('no_valid_key', 'No usable Sub2API model API key was found; create or enable one on the site and try again.', { reason: 'no_valid_key' });
  }
  const selected = valid[0];
  return { key: selected.key, id: selected.id, name: selected.name, ...(selected.platform ? { platform: selected.platform } : {}) };
}

export function savedApiKeys(auth, limit = MAX_SAVED_KEYS) {
  const metadata = isObject(auth?.metadata) ? auth.metadata : {};
  const legacyGroups = isObject(metadata.groupKeys) ? metadata.groupKeys : {};
  const source = authField(auth, 'apiKeys') ?? (Object.keys(legacyGroups).length
    ? Object.entries(legacyGroups).map(([groupId, key], index) => ({
      id: /^\d+$/.test(String(groupId)) ? Number(groupId) : index + 1,
      key,
      usable: true,
      unlimited: true,
      remaining: 0,
      groupId: /^\d+$/.test(String(groupId)) ? Number(groupId) : groupId,
      platform: metadata.apiPlatform ?? 'openai',
    }))
    : undefined);
  const activeKey = typeof auth?.key === 'string' ? auth.key.trim() : '';
  const validActiveKey = activeKey && !/\s|[*<>]/.test(activeKey) && !/\.{3,}|…/.test(activeKey);
  const activeId = safeKeyId(authField(auth, 'apiKeyId'));
  const activePlatform = authField(auth, 'apiPlatform');
  const records = [];
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!isObject(item)) continue;
      if (item.usable === false) continue;
      const id = safeKeyId(item.id);
      const key = typeof item.key === 'string' ? item.key.trim() : '';
      if (id === null || !key || key !== item.key || /\s|[*<>]/.test(key) || /\.{3,}|…/.test(key)) continue;
      if (item.expiresAt !== undefined && item.expiresAt !== null) {
        const expiry = timestamp(item.expiresAt);
        if (!Number.isFinite(expiry) || expiry <= Date.now()) continue;
      }
      if (item.unlimited === false && item.remaining === 0) continue;
      const record = {
        id, key,
        usable: true,
        active: activeId !== null && String(activeId) === String(id),
        unlimited: item.unlimited === true,
        remaining: typeof item.remaining === 'number' && Number.isFinite(item.remaining) && item.remaining > 0 ? item.remaining : 0,
        ...(nonEmpty(item.platform) ? { platform: safeLabel(item.platform, 40) } : {}),
        ...(safeKeyId(item.groupId) !== null ? { groupId: safeKeyId(item.groupId) } : {}),
        ...(nonEmpty(item.groupName) ? { groupName: safeLabel(item.groupName, 80) } : {}),
        ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
      };
      records.push(record);
    }
  }
  if (!Array.isArray(source) && validActiveKey && !records.some((record) => record.key === activeKey)) {
    records.unshift({
      id: activeId ?? 'active', key: activeKey, name: '', active: true, usable: true, unlimited: true, remaining: 0,
      ...(nonEmpty(activePlatform) ? { platform: safeLabel(activePlatform, 40) } : {}),
    });
  }
  for (const record of records) if (record.key === activeKey) record.active = true;
  const seen = new Set(), unique = [];
  for (const record of records) {
    const idKey = String(record.id), keyKey = record.key;
    if (seen.has(`id:${idKey}`) || seen.has(`key:${keyKey}`)) continue;
    seen.add(`id:${idKey}`); seen.add(`key:${keyKey}`);
    unique.push(record);
    if (unique.length >= limit) break;
  }
  unique.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || compareKeys(a, b));
  return unique;
}

export function savedKeyRecords(keys, activeId) {
  const ordered = keys.slice().sort((a, b) => {
    const aa = activeId !== undefined && String(activeId) === String(a.id) ? 1 : 0;
    const bb = activeId !== undefined && String(activeId) === String(b.id) ? 1 : 0;
    return bb - aa;
  });
  return ordered.slice(0, MAX_SAVED_KEYS).map((key) => ({
    id: key.id, key: key.key,
    ...(key.platform ? { platform: key.platform } : {}),
    ...(key.groupId !== undefined ? { groupId: key.groupId } : {}),
    ...(key.groupName ? { groupName: key.groupName } : {}),
    unlimited: Boolean(key.unlimited), remaining: key.remaining,
    ...(key.expiresAt !== undefined ? { expiresAt: key.expiresAt } : {}),
    ...(activeId !== undefined && String(activeId) === String(key.id) ? { active: true } : {}),
  }));
}

function checkinStatus(data) {
  if (!isObject(data) || typeof data.enabled !== 'boolean' || typeof data.checked_in_today !== 'boolean') return null;
  const min = data.reward_min, max = data.reward_max;
  if (typeof min !== 'number' || !Number.isFinite(min) || min < 0) return null;
  if (typeof max !== 'number' || !Number.isFinite(max) || max < min) return null;
  return { ...data, doneFirst: false };
}
function configuredCheckinStatus(data, format) {
  if (!isObject(data)) return null;
  if (format === 'panel') {
    const status = isObject(data.status) ? data.status : data;
    if (typeof status.claimed_today !== 'boolean') return null;
    return {
      enabled: status.enabled !== false,
      checked_in_today: status.claimed_today,
      reward_amount: creditValue(status.amount),
      reward_min: 0, reward_max: Math.max(0, Number(status.amount) || 0),
      ...(Number.isFinite(Number(status.total_count)) ? { current_streak: Number(status.total_count) } : {}),
      doneFirst: true,
    };
  }
  if (format === 'redeem') {
    if (typeof data.checked_in !== 'boolean') return null;
    const reward = creditValue(data.reward);
    return { enabled: data.enabled !== false, checked_in_today: data.checked_in, reward_amount: reward,
      reward_min: 0, reward_max: reward ?? 0, current_streak: Number(data.consecutive_days) || 0, doneFirst: true };
  }
  if (format === 'signin') {
    if (typeof data.checked_in_today !== 'boolean') return null;
    const reward = creditValue(data.today_reward ?? data.reward_amount);
    return { enabled: data.enabled !== false, checked_in_today: data.checked_in_today, reward_amount: reward,
      reward_min: 0, reward_max: reward ?? 0, current_streak: Number(data.current_streak) || 0, doneFirst: true,
      ...(data.can_checkin === false ? { canCheckin: false } : {}) };
  }
  if (format === 'custom') {
    if (typeof data.claimed === 'boolean') {
      const reward = creditValue(data.reward ?? data.amount ?? data.min_reward);
      return { enabled: data.enabled !== false, checked_in_today: data.claimed === false, reward_amount: reward,
        reward_min: creditValue(data.min_reward) ?? 0, reward_max: creditValue(data.max_reward) ?? reward ?? 0,
        current_streak: Number(data.streak) || 0, doneFirst: true,
        canCheckin: data.claimed !== false,
        ...(typeof data.next_reset_at === 'string' ? { next_reset_at: data.next_reset_at } : {}) };
    }
    if (typeof data.checked_in !== 'boolean') return null;
    const reward = creditValue(data.amount ?? data.reward);
    return { enabled: data.enabled !== false, checked_in_today: data.checked_in, reward_amount: reward,
      reward_min: 0, reward_max: reward ?? 0, current_streak: Number(data.streak) || 0, doneFirst: true,
      ...(data.can_checkin === false ? { canCheckin: false } : {}),
      ...(typeof data.next_reset_at === 'string' ? { next_reset_at: data.next_reset_at } : {}) };
  }
  if (format === 'claim') {
    if (typeof data.claimed_today !== 'boolean') return null;
    const reward = creditValue(data.claimed_amount ?? data.available);
    return { enabled: data.enabled !== false, checked_in_today: data.claimed_today, reward_amount: reward,
      reward_min: 0, reward_max: reward ?? 0, current_streak: 0, doneFirst: true,
      ...(Number(data.available) < 0.01 ? { canCheckin: false } : {}) };
  }
  if (format === 'perks') {
    const status = isObject(data.checkin) ? data.checkin : data;
    if (typeof status.done !== 'boolean' || data.user?.banned === true) return null;
    const reward = creditValue(status.amount);
    return { enabled: true, checked_in_today: status.done, reward_amount: reward,
      reward_min: 0, reward_max: reward ?? 0, current_streak: Number(status.streak) || 0, doneFirst: true };
  }
  if (format === 'history') {
    if (data.ok !== true || !Array.isArray(data.records)) return null;
    const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const record = data.records.find((item) => isObject(item) && item.date === today);
    const reward = record ? creditValue(record.amount) : undefined;
    return { enabled: true, checked_in_today: Boolean(record), reward_amount: reward,
      reward_min: 0, reward_max: reward ?? 0, current_streak: 0, doneFirst: true };
  }
  return null;
}
function siteCheckinStatus(data) {
  if (!isObject(data) || typeof data.checked_in !== 'boolean') return null;
  const reward = data.reward;
  if (typeof reward !== 'number' || !Number.isFinite(reward) || reward < 0) return null;
  return {
    enabled: reward > 0,
    checked_in_today: data.checked_in,
    reward_amount: data.checked_in === true ? reward : undefined,
    doneFirst: true
  };
}
const creditValue = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const withCredit = (result, credit) => credit === undefined ? result : { ...result, credit };
const expiredSession = (error) => error instanceof ApiError &&
  (error.code === 'session_expired' || error.code === 'credentials' || error.status === 401);
function checkinFailure(error, phase) {
  const err = error instanceof ApiError ? error : new ApiError('transient', 'Check-in failed.', { reason: 'unknown' });
  if (err.code === 'checkin_cookie') return { outcome: 'failed', message: 'Check-in site sign-in expired; update the check-in cookie.' };
  if (err.code === 'invalid_cookie') return { outcome: 'failed', message: 'The check-in cookie is invalid.' };
  if (err.code === 'invalid_input') return { outcome: 'failed', message: 'The check-in configuration is invalid.' };
  if (expiredSession(err)) return { outcome: 'failed', message: 'Sign-in expired; update the account session.', signIn: 'expired' };
  if (err.code === 'captcha_required' || err.reason === 'captcha') return { outcome: 'captcha', message: 'Check-in requires a captcha, which is not supported here.' };
  if (err.code === 'two_factor_required' || err.reason === 'two_factor') return { outcome: 'failed', message: 'Two-factor authentication is required; update the account session.', signIn: 'expired' };
  if (err.reason === 'rate_limit' || err.status === 429) return { outcome: 'failed', message: 'Too many check-in requests; try again later.' };
  if (err.reason === 'disabled' || err.status === 403 || err.reason === 'forbidden') return { outcome: 'ineligible', message: 'Daily check-in is not available for this account.' };
  if (phase === 'status' && err.code === 'invalid_response') return { outcome: 'failed', message: 'Check-in status could not be read from this site.' };
  if (err.status === 404 || err.status === 405 || err.reason === 'unsupported') return { outcome: 'ineligible', message: 'Check-in is not supported by this site.' };
  if (['network', 'timeout', 'redirect', 'transient'].includes(err.code) || err.status >= 500) return { outcome: 'failed', message: 'Check-in could not be completed due to a server or network problem.' };
  return { outcome: 'failed', message: 'Check-in was not completed.' };
}
function ambiguousClaim(error) {
  return error instanceof ApiError && Boolean(error.status >= 500 || ['network', 'timeout', 'redirect'].includes(error.code) || ((error.code === 'invalid_response' || error.code === 'body_too_large') && error.status >= 200));
}
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function claimData(data) {
  if (!isObject(data)) return null;
  const reward = data.reward_amount;
  if (typeof reward !== 'number' || !Number.isFinite(reward) || reward < 0) return null;
  if (typeof data.new_balance !== 'number' || !Number.isFinite(data.new_balance)) return null;
  if (typeof data.checked_in_at !== 'string' || !RFC3339.test(data.checked_in_at) || !Number.isFinite(Date.parse(data.checked_in_at))) return null;
  if (typeof data.message !== 'string' || !data.message.trim()) return null;
  return { reward };
}
function siteClaimData(data) {
  if (!isObject(data) || typeof data.checked_in !== 'boolean' || data.checked_in !== true) return null;
  const reward = data.reward;
  if (typeof reward !== 'number' || !Number.isFinite(reward) || reward < 0) return null;
  return { reward };
}
function configuredCheckinClaim(data, format) {
  if (!isObject(data)) return null;
  if (format === 'panel') {
    const status = isObject(data.status) ? data.status : data;
    const reward = creditValue(data.amount ?? status.amount);
    return data.already_checked_in === true || status.claimed_today === true
      ? null
      : reward !== undefined ? { reward } : null;
  }
  if (format === 'redeem') {
    if (data.checked_in !== true) return null;
    const reward = creditValue(data.reward);
    return reward !== undefined ? { reward } : null;
  }
  if (format === 'signin') {
    if (data.already_checked_in === true) return null;
    const reward = creditValue(data.reward_amount ?? data.today_reward);
    return reward !== undefined ? { reward } : null;
  }
  if (format === 'custom') {
    if (data.claimed === false || data.already_checked_in === true || data.checked_in === false) return null;
    const reward = creditValue(data.amount ?? data.reward);
    if (data.claimed === true && reward !== undefined) return { reward };
    return reward !== undefined && data.checked_in === true ? { reward } : null;
  }
  if (format === 'claim') {
    const reward = creditValue(data.amount ?? data.claimed_amount);
    return reward !== undefined ? { reward } : null;
  }
  if (format === 'perks') {
    const reward = creditValue(data.amount ?? data.checkin?.amount);
    return reward !== undefined ? { reward } : null;
  }
  if (format === 'history') {
    if (data.ok !== true) return null;
    const reward = creditValue(data.amount);
    return reward !== undefined ? { reward } : null;
  }
  return null;
}
const PRO_CHECKIN = { path: CHECKIN_STATUS_PATH, rootRelative: false, parseStatus: checkinStatus, parseClaim: claimData };
const SITE_CHECKIN = { path: CHECKIN_PATH, rootRelative: false, parseStatus: siteCheckinStatus, parseClaim: siteClaimData };
const statusUnsupported = (error) => error instanceof ApiError && (error.status === 404 || error.status === 405);
async function readCheckinStatus(auth, opts, sources) {
  let current;
  try { current = await ensureSession(auth, opts); } catch (error) { return { failure: checkinFailure(error, 'status') }; }
  try {
    const result = await authenticatedRequest(current, sources.pro.path, { ...opts, query: sources.pro.query, rootRelative: sources.pro.rootRelative });
    const status = sources.pro.parseStatus(result.data);
    return status
      ? { source: sources.pro, status, auth: result.auth }
      : { failure: { outcome: 'failed', message: 'Check-in status was malformed.' } };
  } catch (error) {
    if (!statusUnsupported(error)) return { failure: checkinFailure(error, 'status') };
  }
  try {
    const result = await authenticatedRequest(current, sources.site.path, { ...opts, query: sources.site.query, rootRelative: sources.site.rootRelative });
    const status = sources.site.parseStatus(result.data);
    return status
      ? { source: sources.site, status, auth: result.auth }
      : { failure: { outcome: 'failed', message: 'Check-in status was malformed.' } };
  } catch (error) {
    return { failure: checkinFailure(error, 'status') };
  }
}
async function rereadCheckin(auth, opts, source) {
  let data;
  try { data = (await authenticatedRequest(auth, source.path, { ...opts, query: source.query, rootRelative: source.rootRelative })).data; } catch { return null; }
  const status = source.parseStatus(data);
  if (!status || status.checked_in_today !== true) return null;
  return withCredit({ outcome: 'done', message: 'Check-in completed; the server shows today as already signed in.' }, creditValue(status.reward_amount));
}
const doneFromStatus = (status) => withCredit({ outcome: 'done', message: 'Already checked in today.' }, creditValue(status.reward_amount));
export async function checkinOnce(auth, opts = {}) {
  if (isKeyOnlyAuth(auth)) return { outcome: 'inactive' };
  const site = credentials(auth).site;
  const format = meta(auth, 'checkinFormat');
  if (format === 'none') return { outcome: 'inactive', message: 'This site has no daily check-in activity.' };
  let checkinSite, cookie = '', claimBody;
  try {
    checkinSite = checkinSiteOf(auth, site);
    cookie = checkinCookieOf(auth);
    claimBody = checkinClaimBodyOf(auth);
  } catch (error) { return checkinFailure(error, 'status'); }
  let sources;
  try {
    if (['panel', 'redeem', 'signin', 'custom', 'claim', 'perks', 'history'].includes(format)) {
      const statusPath = configuredEndpoint(auth, checkinSite, 'checkinStatusPath', 'checkinStatusUrl', CHECKIN_STATUS_PATH);
      const claimPath = configuredEndpoint(auth, checkinSite, 'checkinClaimPath', 'checkinClaimUrl', CHECKIN_PATH);
      let query = meta(auth, 'checkinStatusQuery');
      if (format === 'redeem' && (!isObject(query) || !Object.hasOwn(query, 'month'))) {
        const shifted = new Date(Date.now() + 8 * 60 * 60 * 1000);
        query = { ...(isObject(query) ? query : {}), month: shifted.toISOString().slice(0, 7), page: 1, page_size: 1 };
      }
      const parseStatus = (data) => configuredCheckinStatus(data, format);
      const source = {
        path: statusPath.path, rootRelative: statusPath.rootRelative, query,
        parseStatus, parseClaim: (data) => configuredCheckinClaim(data, format),
      };
      sources = { pro: source, site: source, claim: claimPath };
    } else {
      const status = configuredEndpoint(auth, checkinSite, 'checkinStatusPath', 'checkinStatusUrl', CHECKIN_STATUS_PATH);
      const claim = configuredEndpoint(auth, checkinSite, 'checkinClaimPath', 'checkinClaimUrl', CHECKIN_PATH);
      sources = {
        pro: { ...PRO_CHECKIN, path: status.path, rootRelative: status.rootRelative },
        site: { ...SITE_CHECKIN, path: claim.path, rootRelative: claim.rootRelative },
        claim,
      };
    }
  } catch (error) { return checkinFailure(error, 'status'); }
  const signal = withBudget(opts.signal, CHECKIN_BUDGET);
  const scoped = { ...opts, signal, allowBare: true, site: checkinSite, ...(cookie ? { cookie } : {}) };
  const read = await readCheckinStatus(auth, scoped, sources);
  if (read.failure) return read.failure;
  const { source, status } = read, current = read.auth;
  if (status.checked_in_today === true && status.doneFirst === true) return doneFromStatus(status);
  if (status.enabled !== true) return { outcome: 'ineligible', message: 'Daily check-in is disabled for this account.' };
  if (status.checked_in_today === true) return doneFromStatus(status);
  let response;
  try { response = await authenticatedRequest(current, sources.claim.path, { ...scoped, rootRelative: sources.claim.rootRelative, method: 'POST', body: claimBody }); } catch (error) {
    if (error instanceof ApiError && error.status === 409 && error.serverCode === 409 && error.reason === 'already_done') {
      return { outcome: 'done', message: 'Already checked in today.' };
    }
    const failed = checkinFailure(error, 'claim');
    if (!ambiguousClaim(error) || failed.signIn) return failed;
    return await rereadCheckin(current, scoped, source) || { outcome: 'failed', message: 'Check-in could not be confirmed.' };
  }
  const claimed = source.parseClaim(response.data);
  if (claimed) return { outcome: 'claimed', credit: claimed.reward, message: 'Check-in claimed.' };
  return await rereadCheckin(response.auth, scoped, source) || { outcome: 'failed', message: 'Check-in was not confirmed by the server.' };
}
function usageError(error, plan = 'Sub2API') {
  const err = error instanceof ApiError ? error : null;
  if (!err) return { plan, error: 'The account request failed.', windows: [] };
  if (err.code === 'captcha_required') return { plan, error: 'Sign-in requires a captcha; update the account session.', windows: [] };
  if (err.code === 'two_factor_required') return { plan, error: 'Sign-in requires two-factor authentication; update the account session.', windows: [], signIn: 'expired' };
  if (err.code === 'session_expired' || err.code === 'credentials' || err.status === 401) return { plan, error: 'Sign-in is required.', windows: [], signIn: 'expired' };
  return { plan, error: err.message, windows: [] };
}
function usagePlan(auth, site) {
  const keys = savedApiKeys(auth);
  const activeId = authField(auth, 'apiKeyId');
  const selected = keys.find((key) => String(key.id) === String(activeId)) || keys.find((key) => key.active) || keys[0];
  if (nonEmpty(selected?.groupName)) return selected.groupName;
  const siteName = authField(auth, 'siteName');
  if (nonEmpty(siteName)) return siteName;
  try { return new URL(site).host; } catch { return 'Sub2API'; }
}
function modelWindow(provider) {
  if (!provider || !isObject(provider.models)) return null;
  const allIds = Object.keys(provider.models);
  const ids = allIds.filter((id) => {
    if (!id.includes('@sub2api:')) return true;
    const canonical = id.split('@sub2api:', 1)[0];
    return !allIds.includes(canonical);
  });
  if (!ids.length) return { name: '模型', display: '当前无可路由模型' };
  const sample = ids.slice(0, 3).map((id) => {
    const name = provider.models[id]?.name;
    return typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : id;
  }).join('、').slice(0, 100);
  return { name: '模型', display: ids.length + ' 个 · ' + sample + (ids.length > 3 ? '…' : '') };
}
// keyOnlyAuth is whether an account has no Sub2API panel session (no access
// token, no refresh token, no login email and password) but carries a model
// key: an "API Key 直连" account, or an older GPT account kept only by its
// key. Their usage and check-in are answered locally: the panel API would
// otherwise try to renew a session they never had and mark the sign-in
// expired.
export function isKeyOnlyAuth(auth) {
  const creds = credentials(auth);
  const session = nonEmpty(creds.accessToken) || nonEmpty(creds.refreshToken) ||
    (nonEmpty(creds.email) && typeof creds.password === 'string' && creds.password.length > 0);
  return !session && nonEmpty(authField(auth, 'key'));
}
function localUsageDisplay(tokens, requests) {
  return `${tokens} tokens · ${requests} 次（本机记录）`;
}
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const BEIJING_DAY_MS = 86_400_000;
const beijingDays = new Map();
export function beijingDate(value) {
  // Asia/Shanghai is a fixed UTC+8 offset (no DST since 1991). Compute the
  // day number, then memoize its YYYY-MM-DD string: usage logs have many rows
  // on the same day and the previous Intl formatter dominated a large scan.
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(ms)) return '';
  const day = Math.floor((ms + BEIJING_OFFSET_MS) / BEIJING_DAY_MS);
  const hit = beijingDays.get(day);
  if (hit !== undefined) return hit;
  let out;
  try { out = new Date(day * BEIJING_DAY_MS).toISOString().slice(0, 10); } catch { return ''; }
  if (beijingDays.size < 128) beijingDays.set(day, out);
  return out;
}
// keyOnlyUsageLabel is the providerAccount label Magpie records for a
// key-only account. The ledger filter and the same-label ambiguity guard use
// this one derivation so they cannot drift apart.
export function keyOnlyUsageLabel(auth) {
  const accountId = auth?.accountId;
  if (nonEmpty(accountId)) return accountId;
  const email = authField(auth, 'email');
  if (nonEmpty(email)) return email;
  const accountName = authField(auth, 'accountName');
  if (nonEmpty(accountName)) return accountName;
  const keyLabel = authField(auth, 'keyLabel');
  if (nonEmpty(keyLabel)) return keyLabel;
  return 'API Key 直连';
}
// Local ledger rows carry only the providerAccount label, never which key
// produced them. Identify distinct key-only accounts by their top-level
// credential first (metadata.key is only a fallback and must not mask two
// different direct keys), and keep any differing digest signal distinct so
// same-label accounts fail closed as ambiguous instead of being summed.
function directUsageIdentity(auth) {
  const source = isObject(auth) ? auth : {};
  const metadata = isObject(source.metadata) ? source.metadata : {};
  const key = nonEmpty(source.key) ? source.key : nonEmpty(metadata.key) ? metadata.key : '';
  const digest = nonEmpty(metadata.directKeyDigest) ? metadata.directKeyDigest
    : nonEmpty(source.directKeyDigest) ? source.directKeyDigest : '';
  if (!key && !digest) return '';
  return JSON.stringify([key, digest]);
}
// ambiguousKeyOnlyUsage reports whether more than one key-only account at
// this site shares the current account's usage label. Local rows only carry
// providerAccount, so summing them would merge those accounts.
export function ambiguousKeyOnlyUsage(auth, accounts) {
  if (!Array.isArray(accounts) || !isKeyOnlyAuth(auth)) return false;
  const label = keyOnlyUsageLabel(auth);
  const identities = new Set();
  let anonymous = 0;
  const tally = (account) => {
    if (!isKeyOnlyAuth(account) || keyOnlyUsageLabel(account) !== label) return;
    const identity = directUsageIdentity(account);
    if (identity) identities.add(identity); else anonymous += 1;
  };
  for (const account of accounts) tally(account);
  const current = directUsageIdentity(auth);
  if (!current || !identities.has(current)) tally(auth);
  return identities.size + anonymous > 1;
}
function rememberLocalUsage(key, entry) {
  LOCAL_USAGE_CACHE.delete(key);
  LOCAL_USAGE_CACHE.set(key, entry);
  while (LOCAL_USAGE_CACHE.size > LOCAL_USAGE_CACHE_LIMIT) {
    LOCAL_USAGE_CACHE.delete(LOCAL_USAGE_CACHE.keys().next().value);
  }
}
const emptyUsageCounters = () => ({ totalTokens: 0, totalRequests: 0, todayTokens: 0, todayRequests: 0 });
function localUsageMaxBytes(opts) {
  const value = opts?.usageMaxBytes;
  return Number.isSafeInteger(value) && value > 0 ? value : LOCAL_USAGE_MAX_BYTES;
}
// streamLocalUsage reads the ledger chunk by chunk, never retaining the whole
// file: the initial stat enforces the byte cap before any read, and the read
// loop enforces it again if the file grows meanwhile. Malformed rows and
// overlong lines are skipped. The scan aggregates every providerAccount of
// this provider (bounded) so another account's refresh can reuse the result
// while the path, mtime and size are unchanged.
async function streamLocalUsage(path, providerId, label, today, maxBytes) {
  let info;
  try { info = await stat(path); } catch { return null; }
  if (!info.isFile() || !Number.isFinite(info.size) || info.size > maxBytes) return null;
  const readCached = (entry) => {
    if (!entry) return null;
    const found = entry.counters.get(label);
    if (found) return { ...found };
    if (entry.overflow) return null;
    const blank = emptyUsageCounters();
    if (entry.counters.size < LOCAL_USAGE_CACHE_LABELS_LIMIT) entry.counters.set(label, blank);
    return { ...blank };
  };
  const keyFor = (mtimeMs, size) => `${path}\u0000${mtimeMs}\u0000${size}\u0000${providerId}\u0000${today}`;
  const earlyKey = keyFor(info.mtimeMs, info.size);
  const early = readCached(LOCAL_USAGE_CACHE.get(earlyKey));
  if (early) {
    rememberLocalUsage(earlyKey, LOCAL_USAGE_CACHE.get(earlyKey));
    return early;
  }
  let handle;
  try { handle = await open(path, 'r'); } catch { return null; }
  try {
    const onDisk = await handle.stat();
    if (!onDisk.isFile() || !Number.isFinite(onDisk.size) || onDisk.size > maxBytes) return null;
    const cacheKey = keyFor(onDisk.mtimeMs, onDisk.size);
    const cachedEntry = LOCAL_USAGE_CACHE.get(cacheKey);
    const cached = readCached(cachedEntry);
    if (cached) {
      rememberLocalUsage(cacheKey, cachedEntry);
      return cached;
    }
    const counters = new Map([[label, emptyUsageCounters()]]);
    const addCounters = (entry, row) => {
      const tokens = ['in', 'out', 'cache_read', 'cache_write'].reduce((sum, key) => {
        const value = Number(row?.[key]);
        return sum + (Number.isFinite(value) && value > 0 ? value : 0);
      }, 0);
      entry.totalTokens += tokens;
      entry.totalRequests += 1;
      if (today && beijingDate(row.t) === today) {
        entry.todayTokens += tokens;
        entry.todayRequests += 1;
      }
    };
    let overflow = false;
    const processLine = (line) => {
      if (!line) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let row;
      try { row = JSON.parse(trimmed); } catch { return; }
      if (!isObject(row) || row.provider !== providerId || typeof row.providerAccount !== 'string' ||
          !row.providerAccount || Number(row.status) !== 200 || row.handed_on === true) return;
      let entry = counters.get(row.providerAccount);
      if (!entry) {
        if (counters.size >= LOCAL_USAGE_CACHE_LABELS_LIMIT) {
          overflow = true;
          if (row.providerAccount !== label) return;
          entry = counters.get(label);
        } else {
          entry = emptyUsageCounters();
          counters.set(row.providerAccount, entry);
        }
      }
      addCounters(entry, row);
    };
    let pending = '', skipping = false;
    const feed = (text) => {
      let rest = text;
      if (skipping) {
        const nl = rest.indexOf('\n');
        if (nl === -1) return;
        skipping = false;
        rest = rest.slice(nl + 1);
      }
      let start = 0;
      for (;;) {
        const nl = rest.indexOf('\n', start);
        if (nl === -1) break;
        const line = pending + rest.slice(start, nl);
        pending = '';
        if (line.length <= LOCAL_USAGE_LINE_MAX_CHARS) processLine(line);
        start = nl + 1;
      }
      if (start < rest.length) {
        pending += rest.slice(start);
        if (pending.length > LOCAL_USAGE_LINE_MAX_CHARS) { pending = ''; skipping = true; }
      }
    };
    const decoder = new TextDecoder();
    const buffer = Buffer.allocUnsafe(LOCAL_USAGE_CHUNK_BYTES);
    let totalBytes = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return null;
      feed(decoder.decode(buffer.subarray(0, bytesRead), { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) feed(tail);
    if (pending && !skipping) processLine(pending);
    const entry = { counters, overflow };
    rememberLocalUsage(cacheKey, entry);
    return { ...counters.get(label) };
  } catch { return null; } finally { try { await handle.close(); } catch {} }
}
async function localUsageWindows(auth, opts) {
  const path = opts?.usagePath;
  const providerId = opts?.usageProviderId;
  if (!nonEmpty(path) || !nonEmpty(providerId)) return null;
  if (ambiguousKeyOnlyUsage(auth, opts?.usageAccounts)) {
    return [
      { name: '累计用量', display: LOCAL_USAGE_AMBIGUOUS },
      { name: '今日消费', display: LOCAL_USAGE_AMBIGUOUS },
    ];
  }
  const counters = await streamLocalUsage(path, providerId, keyOnlyUsageLabel(auth),
    beijingDate(Date.now()), localUsageMaxBytes(opts));
  if (!counters) return null;
  return [
    { name: '累计用量', display: localUsageDisplay(counters.totalTokens, counters.totalRequests) },
    { name: '今日消费', display: localUsageDisplay(counters.todayTokens, counters.todayRequests) },
  ];
}
async function keyOnlyUsage(auth, provider, opts) {
  const name = authField(auth, 'accountName');
  const windows = await localUsageWindows(auth, opts) || [
    { name: '累计用量', display: '本机用量记录不可用' },
    { name: '今日消费', display: '本机用量记录不可用' },
  ];
  const model = modelWindow(provider);
  if (model) windows.push(model);
  return { user: nonEmpty(name) ? name : 'API Key 直连', plan: 'API Key 直连', windows };
}
export async function usageOnce(auth, opts = {}) {
  if (isKeyOnlyAuth(auth)) return keyOnlyUsage(auth, opts.provider, opts);
  const site = credentials(auth).site;
  const plan = usagePlan(auth, site);
  let target;
  try { target = configuredEndpoint(auth, site, 'usagePath', 'usageUrl', ME_PATH); } catch (error) { return usageError(error, plan); }
  const signal = withBudget(opts.signal, USAGE_BUDGET), scoped = { ...opts, signal, rootRelative: target.rootRelative };
  let data;
  try { data = (await authenticatedRequest(auth, target.path, scoped)).data; } catch (error) { return usageError(error, plan); }
  if (!isObject(data)) return { plan, error: 'The account response was invalid.', windows: [] };
  const balance = data.balance;
  if (typeof balance !== 'number' || !Number.isFinite(balance)) return { plan, error: 'Wallet balance is unavailable.', windows: [] };
  const user = [data.username, data.email, authField(auth, 'loginEmail'), authField(auth, 'email')].find(nonEmpty);
  if (!user) return { plan, error: 'The account identity is unavailable.', windows: [] };
  const windows = [];
  const statsValue = authField(auth, 'usageStatsPath') ?? authField(auth, 'usageStatsUrl');
  if (nonEmpty(statsValue)) {
    try {
      const statsEndpoint = configuredEndpoint(auth, site, 'usageStatsPath', 'usageStatsUrl', statsValue);
      const stats = (await authenticatedRequest(auth, statsEndpoint.path, { ...scoped, rootRelative: statsEndpoint.rootRelative })).data;
      if (isObject(stats)) {
        const total = Number(stats.total_actual_cost ?? stats.total_cost);
        const today = Number(stats.today_actual_cost ?? stats.today_cost);
        const requests = Number(stats.today_requests ?? stats.requests);
        const tokens = Number(stats.today_tokens ?? stats.tokens);
        const unit = nonEmpty(authField(auth, 'usageUnit')) ? authField(auth, 'usageUnit') : 'USD';
        if (Number.isFinite(total)) windows.push({ name: '累计用量', display: `${total.toFixed(2)} ${unit}` });
        if (Number.isFinite(today)) windows.push({ name: '今日消费', display: `${today.toFixed(2)} ${unit}${Number.isFinite(requests) ? ` · ${requests} 次` : ''}${Number.isFinite(tokens) ? ` · ${tokens} tokens` : ''}` });
      }
    } catch {}
  }
  const dedicated = Number(data.dedicated_balance);
  if (Number.isFinite(dedicated)) windows.push({ name: '专属额度', display: `${dedicated.toFixed(2)} ${authField(auth, 'usageUnit') || 'USD'}` });
  const model = modelWindow(opts.provider);
  if (model) windows.push(model);
  const defaultUnit = nonEmpty(authField(auth, 'usageUnit')) ? authField(auth, 'usageUnit') : 'USD';
  const legacyFormat = !nonEmpty(authField(auth, 'usageUnit')) && !nonEmpty(authField(auth, 'usageStatsPath'));
  return { plan, user, balance: legacyFormat ? `$${balance.toFixed(2)}` : `${balance.toFixed(2)} ${defaultUnit}`, windows };
}
export function accountInfo(auth, name) {
  const creds = credentials(auth);
  const result = { id: ID, name: nonEmpty(name) ? name : (authField(auth, 'siteName') || creds.username || creds.email || creds.site || 'Sub2API') };
  if (creds.site) result.site = creds.site;
  if (creds.email) result.email = creds.email;
  if (creds.username) result.username = creds.username;
  return result;
}

export function meta(auth, key) {
  return key === undefined ? accountInfo(auth) : authField(auth, key);
}