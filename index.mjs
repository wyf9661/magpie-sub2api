import { createHash } from "node:crypto"
import {
  ApiError, ID, MAX_SAVED_KEYS, apiBase, authenticatedRequest, checkinOnce, createApiKey, deleteApiKey,
  isAmbiguousMutation, login, meta, normalizeSite, readAvailableGroups, readKeyList,
  request, savedApiKeys, savedKeyRecords, usageOnce,
} from "./internal.mjs"
import { MODEL_DEFAULTS, catalogFromSources } from "./models.mjs"

const LABEL = "Sub2API"
const MARKER = "@sub2api:"
const OPERATION_OPTIONS = [
  { label: "使用现有 Key（默认）", value: "use" },
  { label: "新增 API Key", value: "add" },
  { label: "删除 API Key", value: "delete" },
]
const OPERATIONS = new Set(["use", "add", "delete"])
const DELETE_CONFIRM_OPTIONS = [
  { label: "取消，不删除", value: "no" },
  { label: "确认在站点删除", value: "yes" },
]
const PROTOCOL_OPTIONS = [
  { label: "自动（按站点分组）", value: "auto" },
  { label: "OpenAI Responses", value: "responses" },
  { label: "Anthropic Messages", value: "messages" },
  { label: "OpenAI Chat Completions", value: "chat" },
]
const PROTOCOLS = new Set(["auto", "responses", "messages", "chat"])
const ROUTE_CACHE_LIMIT = 32
const routeCache = new Map()
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const nonEmpty = (value) => typeof value === "string" && value.length > 0

function protocolChoice(value) {
  return PROTOCOLS.has(value) ? value : "auto"
}

function operationChoice(value) {
  return OPERATIONS.has(value) ? value : "use"
}

function autoNpm(platform) {
  const name = String(platform ?? "").toLowerCase()
  if (name.includes("anthropic") || name.includes("claude")) return "@ai-sdk/anthropic"
  if (name.includes("openai") || name.includes("grok")) return "@ai-sdk/openai"
  return "@ai-sdk/openai-compatible"
}

function protocolNpm(choice, platform) {
  if (choice === "messages") return "@ai-sdk/anthropic"
  if (choice === "responses") return "@ai-sdk/openai"
  if (choice === "chat") return "@ai-sdk/openai-compatible"
  return autoNpm(platform)
}

function protocolForAuth(auth) {
  return protocolNpm(protocolChoice(meta(auth, "protocol")), meta(auth, "apiPlatform"))
}

function safeMessage(error) {
  return error instanceof ApiError ? error.message : "Sub2API 操作失败"
}

function askMessage(error) {
  return new Error(safeMessage(error))
}

function errorBody(status, code, message) {
  return Response.json({ error: { type: "invalid_request_error", code, message } }, { status })
}

function badTarget(code = "sub2api_model_host_rejected", message = "模型请求目标不属于已配置的 Sub2API 站点") {
  return errorBody(403, code, message)
}

function protocolFromUrl(raw) {
  try {
    const path = new URL(raw instanceof Request ? raw.url : String(raw)).pathname.toLowerCase()
    if (/\/messages\/?$/.test(path)) return "@ai-sdk/anthropic"
    if (/\/responses\/?$/.test(path)) return "@ai-sdk/openai"
    if (/\/chat\/completions\/?$/.test(path)) return "@ai-sdk/openai-compatible"
  } catch {}
  return undefined
}

function parseNamespacedApiId(value) {
  if (typeof value !== "string") return null
  const at = value.lastIndexOf(MARKER)
  if (at <= 0 || at + MARKER.length >= value.length) return null
  const raw = value.slice(0, at), token = value.slice(at + MARKER.length)
  const match = /^([gk])([A-Za-z0-9._~%-]{1,200})(?::k([A-Za-z0-9._~%-]{1,200}))?$/.exec(token)
  if (!match) return null
  let id, keyId
  try {
    id = decodeURIComponent(match[2])
    keyId = match[3] ? decodeURIComponent(match[3]) : match[1] === "k" ? id : undefined
  } catch { return null }
  if (!id || id.length > 200 || (keyId && keyId.length > 200)) return null
  return { apiId: value, raw, kind: match[1], id, ...(keyId ? { keyId } : {}) }
}

function selectableKeyId(id) {
  if (typeof id === "number") return Number.isSafeInteger(id) && id >= 0
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(id) && id !== "." && id !== ".."
}

function sameId(a, b) {
  return String(a) === String(b)
}

function keyOptionLabel(key) {
  const platform = key.platform ? ` · ${key.platform}` : ""
  const group = key.groupName ? ` · ${key.groupName}` : key.groupId !== undefined ? ` · 分组 ${key.groupId}` : ""
  const name = key.name ? ` · ${key.name}` : ""
  const state = key.usable ? "" : " · 不可用"
  return (`#${key.id}${group}${platform}${name}${state}`).slice(0, 180)
}

function groupOptionLabel(group) {
  const platform = group.platform ? ` · ${group.platform}` : ""
  return `#${group.id} · ${group.name}${platform}`.slice(0, 180)
}

function accountFingerprint(auth) {
  const site = siteOf(auth)
  const email = meta(auth, "loginEmail") || meta(auth, "email")
  const protocol = protocolChoice(meta(auth, "protocol"))
  const ids = savedApiKeys(auth)
    .map((key) => `${key.id}:${key.platform ?? ""}:${key.groupId ?? ""}`)
    .sort().join(",")
  return `${site ?? ""}\n${email ?? ""}\n${protocol}\n${ids}`
}

function authRoutes(auth) {
  const cached = routeCache.get(accountFingerprint(auth))
  if (cached) return cached
  const stored = meta(auth, "modelRoutes")
  return isObject(stored) ? stored : {}
}

function rememberRoutes(auth, routes) {
  if (!isObject(routes) || !Object.keys(routes).length) return
  const fingerprint = accountFingerprint(auth)
  routeCache.delete(fingerprint)
  routeCache.set(fingerprint, routes)
  while (routeCache.size > ROUTE_CACHE_LIMIT) routeCache.delete(routeCache.keys().next().value)
}

function selectBestKey(keys, preferId) {
  const usable = keys.filter((key) => key.usable)
  if (!usable.length) return null
  if (preferId !== undefined) {
    const preferred = usable.find((key) => sameId(key.id, preferId))
    if (preferred) return preferred
  }
  return usable[0]
}

function hasPanelAuth(auth) {
  return nonEmpty(meta(auth, "accessToken")) || nonEmpty(meta(auth, "refreshToken"))
}

function hasId(value) {
  return value !== undefined && value !== null && value !== ""
}

function authIdentity(auth) {
  const site = siteOf(auth) ?? ""
  const email = meta(auth, "loginEmail") || meta(auth, "email") || ""
  const account = typeof auth?.accountId === "string" ? auth.accountId : ""
  return `${site}\n${email}\n${account}`
}

function secretDigest(value) {
  return nonEmpty(value) ? createHash("sha256").update(value).digest("hex") : ""
}

function keyStateSignature(keys, activeId, activeKey) {
  const normalized = keys
    .filter((key) => key.usable)
    .map((key) => [
      String(key.id), secretDigest(key.key), key.platform ?? "",
      hasId(key.groupId) ? String(key.groupId) : "", key.groupName ?? "",
      key.unlimited === true ? 1 : 0,
      typeof key.remaining === "number" && Number.isFinite(key.remaining) ? key.remaining : 0,
      key.expiresAt ?? null,
    ])
  const active = hasId(activeId) ? String(activeId) : secretDigest(activeKey)
  return JSON.stringify({ keys: normalized, active })
}

function routeKeySignature(keys) {
  return keys
    .filter((key) => key.usable)
    .map((key) => `${String(key.id)}:${secretDigest(key.key)}:${key.platform ?? ""}:${hasId(key.groupId) ? String(key.groupId) : ""}`)
    .sort().join("\n")
}

function cappedKeys(keys, activeId) {
  const usable = keys.filter((key) => key.usable)
  const ordered = usable.slice().sort((a, b) => {
    const aa = hasId(activeId) && sameId(activeId, a.id) ? 1 : 0
    const bb = hasId(activeId) && sameId(activeId, b.id) ? 1 : 0
    return bb - aa
  })
  return ordered.slice(0, MAX_SAVED_KEYS)
}

const explicitlyUnusable = (key) => ["inactive", "expired", "exhausted"].includes(key.unavailable)

function selectSyncedKey(keys, auth) {
  const usable = keys.filter((key) => key.usable)
  if (!usable.length) return null
  const activeId = meta(auth, "apiKeyId")
  if (hasId(activeId)) {
    const active = usable.find((key) => sameId(key.id, activeId))
    if (active) return active
  }
  const current = typeof auth?.key === "string" ? auth.key.trim() : ""
  if (current) {
    const matching = usable.find((key) => key.key === current)
    if (matching) return matching
  }
  return selectBestKey(usable)
}

function syncedAuth(auth, keys, selected, invalidateRoutes) {
  const source = isObject(auth) ? auth : {}
  const next = { ...source }
  const nested = isObject(source.metadata)
  const target = nested ? { ...source.metadata } : next
  if (nested) next.metadata = target
  target.apiKeys = savedKeyRecords(keys.filter((key) => key.usable), selected?.id)
  if (selected) {
    target.apiKeyId = selected.id
    if (selected.platform) target.apiPlatform = selected.platform
    else delete target.apiPlatform
  } else {
    delete target.apiKeyId
    delete target.apiPlatform
  }
  if (invalidateRoutes) delete target.modelRoutes
  next.key = selected?.key ?? ""
  return next
}

function authSyncChanged(before, after) {
  for (const field of ["apiKeys", "apiKeyId", "apiPlatform", "modelRoutes", "accessToken", "refreshToken", "expiresAt"]) {
    if (JSON.stringify(meta(before, field)) !== JSON.stringify(meta(after, field))) return true
  }
  const beforeKey = typeof before?.key === "string" ? before.key : ""
  const afterKey = typeof after?.key === "string" ? after.key : ""
  return beforeKey !== afterKey
}

function credentialUpdate(auth, source) {
  const next = { ...(isObject(auth) ? auth : {}) }
  const nested = isObject(next.metadata)
  const target = nested ? { ...next.metadata } : next
  if (nested) next.metadata = target
  for (const field of ["accessToken", "refreshToken", "expiresAt"]) {
    const value = meta(source, field)
    if (value === undefined) delete target[field]
    else target[field] = value
  }
  return next
}

function credentialsChanged(before, after) {
  return ["accessToken", "refreshToken", "expiresAt"]
    .some((field) => JSON.stringify(meta(before, field)) !== JSON.stringify(meta(after, field)))
}

async function saveRotatedCredentials(auth, source, save) {
  if (!source) return auth
  const updated = credentialUpdate(auth, source)
  if (credentialsChanged(auth, updated)) {
    try { await save?.(updated) } catch {}
  }
  return updated
}

async function runPanelSync(auth, opts) {
  let rotated = null, list
  try {
    list = await readKeyList(auth, {
      signal: opts.signal,
      save: async (updated) => { rotated = updated },
    })
  } catch (error) {
    await saveRotatedCredentials(auth, rotated, opts.save)
    throw error
  }
  const keys = Array.isArray(list.keys) ? list.keys : []
  const partial = list.valid !== true || keys.some((key) => !key.usable && !explicitlyUnusable(key))
  if (partial) {
    // Invalid IDs, duplicate IDs, a masked row or any unreadable usable row: the
    // list is not proof of what the account has, so only rotate credentials.
    const kept = await saveRotatedCredentials(auth, list.auth, opts.save)
    return { keys: savedApiKeys(kept), auth: kept, authoritative: false }
  }
  const usable = keys.filter((key) => key.usable)
  const selected = selectSyncedKey(usable, auth)
  const effective = cappedKeys(usable, selected?.id)
  const invalidateRoutes = routeKeySignature(savedApiKeys(auth)) !== routeKeySignature(effective)
  const updated = syncedAuth(list.auth ?? auth, effective, selected, invalidateRoutes)
  if (invalidateRoutes) routeCache.delete(accountFingerprint(auth))
  if (authSyncChanged(auth, updated)) {
    try { await opts.save?.(updated) } catch {}
  }
  return { keys: effective, auth: updated, authoritative: true, selected }
}

async function syncPanelKeys(auth, opts) {
  const identity = authIdentity(auth)
  const signature = keyStateSignature(savedApiKeys(auth), meta(auth, "apiKeyId"), auth?.key)
  const flights = opts.flights
  const held = flights.get(identity)
  if (held) {
    let result
    try { result = await held.promise } catch {}
    if (result && (held.signature === signature ||
      keyStateSignature(result.keys, result.selected?.id, result.selected?.key) === signature)) {
      return result
    }
  }
  const promise = (async () => {
    try {
      return await runPanelSync(auth, opts)
    } catch {
      return { keys: savedApiKeys(auth), auth, authoritative: false }
    }
  })()
  flights.set(identity, { signature, promise })
  try {
    return await promise
  } finally {
    if (flights.get(identity)?.promise === promise) flights.delete(identity)
  }
}

function resolveRouteKeys(auth, ids) {
  if (!Array.isArray(ids)) return []
  const keys = savedApiKeys(auth)
  const byId = new Map(keys.map((key) => [String(key.id), key]))
  return ids.map((id) => byId.get(String(id))).filter(Boolean)
}

function selectRouteForRequest(auth, apiId, npm) {
  const keys = savedApiKeys(auth)
  if (!keys.length) return { error: errorBody(401, "sub2api_model_key_missing", "Sub2API 模型 Key 缺失，请重新登录") }
  const routes = authRoutes(auth)
  const route = apiId && own(routes, apiId) && isObject(routes[apiId]) ? routes[apiId] : null
  if (route) {
    if (npm && route.npm && route.npm !== npm) {
      return { error: errorBody(404, "sub2api_model_protocol_mismatch", "该模型的 API 协议与账户中的分组不匹配") }
    }
    const candidates = resolveRouteKeys(auth, route.keys)
      .filter((key) => !npm || protocolNpm(protocolChoice(meta(auth, "protocol")), key.platform) === npm)
    if (candidates.length) return { key: candidates[0], apiId, raw: typeof route.id === "string" ? route.id : apiId }
  }
  const parsed = parseNamespacedApiId(apiId)
  if (parsed) {
    let candidates = parsed.kind === "g"
      ? keys.filter((key) => key.groupId !== undefined && sameId(key.groupId, parsed.id))
      : keys.filter((key) => sameId(key.id, parsed.id))
    if (parsed.keyId) {
      const preferred = candidates.find((key) => sameId(key.id, parsed.keyId))
      if (preferred) candidates = [preferred, ...candidates.filter((key) => !sameId(key.id, parsed.keyId))]
    }
    const matching = npm ? candidates.filter((key) => protocolNpm(protocolChoice(meta(auth, "protocol")), key.platform) === npm) : candidates
    if (matching.length) return { key: matching[0], apiId, raw: parsed.raw }
    return { error: errorBody(404, "sub2api_model_protocol_mismatch", "该模型的 API 协议与账户中的分组不匹配") }
  }
  if (npm) {
    const candidates = keys.filter((key) => protocolNpm(protocolChoice(meta(auth, "protocol")), key.platform) === npm)
    if (candidates.length) return { key: candidates[0], apiId, raw: route && typeof route.id === "string" ? route.id : apiId }
    return { error: errorBody(404, "sub2api_model_protocol_mismatch", "该模型的 API 协议与账户中的分组不匹配") }
  }
  return { key: keys[0], apiId, raw: apiId }
}

function bodyText(body) {
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return body.get("model") ? JSON.stringify({ model: body.get("model") }) : undefined
  if (body && typeof body === "object" && typeof body.text === "function") return body.text()
  return undefined
}

async function requestModelId(input, init) {
  let text
  try {
    if (init && own(init, "body")) text = await bodyText(init.body)
    else if (input instanceof Request && input.body) text = await input.clone().text()
  } catch { return undefined }
  if (typeof text !== "string" || !text) return undefined
  if (text.length > 2 * 1024 * 1024) {
    const match = /"model"\s*:\s*"([^"\\]{1,512})"/.exec(text)
    return match ? match[1] : undefined
  }
  try {
    const parsed = JSON.parse(text)
    return isObject(parsed) && typeof parsed.model === "string" ? parsed.model : undefined
  } catch { return undefined }
}

async function rewriteModelBody(request, apiId, rawId) {
  if (!apiId || !rawId || apiId === rawId) return request
  let text
  try { text = await request.clone().text() } catch { return request }
  let parsed
  try { parsed = JSON.parse(text) } catch { return request }
  if (!isObject(parsed) || parsed.model !== apiId) return request
  parsed.model = rawId
  const headers = new Headers(request.headers)
  headers.delete("content-length")
  return new Request(request, { body: JSON.stringify(parsed), headers })
}

function modelRequest(input, init = {}, site, key) {
  const raw = input instanceof Request ? input.url : String(input)
  if (raw.includes("#") || raw.includes("\\") || /%2e/i.test(raw) || /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(raw)) {
    return { error: errorBody(400, "sub2api_model_url_invalid", "模型请求地址无效") }
  }
  let url, base
  try {
    url = new URL(raw)
    base = new URL(apiBase(site))
  } catch {
    return { error: errorBody(400, "sub2api_model_url_invalid", "模型请求地址无效") }
  }
  if (url.username || url.password || url.hash) return { error: errorBody(400, "sub2api_model_url_invalid", "模型请求地址无效") }
  if (url.origin !== base.origin || !(url.pathname === base.pathname || url.pathname.startsWith(base.pathname + "/"))) {
    return { error: badTarget() }
  }
  let request
  try {
    request = input instanceof Request
      ? (Object.keys(init).length ? new Request(input, init) : new Request(input))
      : new Request(url, init)
    const headers = new Headers(request.headers)
    for (const name of ["cookie", "x-api-key", "x-goog-api-key", "api-key", "proxy-authorization"]) headers.delete(name)
    headers.set("authorization", `Bearer ${key}`)
    request = new Request(request, { headers, redirect: "error" })
  } catch {
    return { error: errorBody(400, "sub2api_model_request_invalid", "模型请求构造失败") }
  }
  return { request }
}

async function runModelRequest({ input, init, site, auth }) {
  const apiId = await requestModelId(input, init)
  const npm = protocolFromUrl(input)
  const selected = selectRouteForRequest(auth, apiId, npm)
  if (selected.error) return selected.error
  const built = modelRequest(input, init, site, selected.key.key)
  if (built.error) return built.error
  let request = built.request
  try {
    request = await rewriteModelBody(request, selected.apiId, selected.raw)
  } catch {
    return errorBody(400, "sub2api_model_request_invalid", "模型请求构造失败")
  }
  try {
    return await fetch(request)
  } catch (error) {
    if (request.signal?.aborted || error?.name === "AbortError") throw error
    return errorBody(502, "sub2api_model_upstream_error", "请求 Sub2API 模型接口失败")
  }
}

async function discoverModelSources(site, keys, protocol, opts = {}) {
  const usable = keys.filter((key) => key.usable).slice(0, MAX_SAVED_KEYS)
  const timeout = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(15_000) : undefined
  const signal = timeout && opts.signal ? AbortSignal.any([opts.signal, timeout]) : opts.signal ?? timeout
  const sources = []
  let index = 0
  const worker = async () => {
    for (;;) {
      const current = index++
      if (current >= usable.length) return
      const key = usable[current]
      try {
        const items = await request(site, "/v1/models", {
          token: key.key, format: "openai", signal, timeoutMs: 8_000,
        })
        sources.push({
          items,
          npm: protocolNpm(protocol, key.platform),
          keyId: key.id,
          ...(key.groupId !== undefined ? { groupId: key.groupId } : {}),
          ...(key.groupName ? { groupName: key.groupName } : {}),
        })
      } catch (error) {
        if (opts.signal?.aborted) throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, usable.length) }, worker))
  return sources
}

async function buildModelRoutes(site, keys, protocol, opts = {}) {
  if (keys.filter((key) => key.usable).length < 2) return {}
  try {
    const sources = await discoverModelSources(site, keys, protocol, opts)
    if (!sources.length) return {}
    return catalogFromSources(sources, { apiUrl: apiBase(site) }).routes
  } catch {
    return {}
  }
}

function successResult(auth, keys, selected, { protocol, routes } = {}) {
  const usable = keys.filter((key) => key.usable)
  const rawEmail = auth?.metadata?.email ?? auth?.email
  const identitySite = auth?.metadata?.site ?? auth?.site
  const metadata = {
    ...(isObject(auth?.metadata) ? auth.metadata : {}),
    email: `${rawEmail} · ${identitySite}`,
    loginEmail: rawEmail,
    protocol,
    apiKeyId: selected.id,
    ...(selected.platform ? { apiPlatform: selected.platform } : {}),
    apiKeys: savedKeyRecords(usable, selected.id),
    ...(isObject(routes) && Object.keys(routes).length ? { modelRoutes: routes } : {}),
  }
  if (!selected.platform) delete metadata.apiPlatform
  auth.key = selected.key
  auth.metadata = metadata
  return { type: "success", key: selected.key, metadata }
}

async function authorizeUse(site, auth, protocol, opts) {
  const list = await readKeyList(auth, opts)
  const selected = selectBestKey(list.keys)
  if (!selected) throw new ApiError("no_valid_key", "No usable Sub2API model API key was found; create or enable one on the site and try again.", { reason: "no_valid_key" })
  const routes = await buildModelRoutes(site, list.keys, protocol, opts)
  return successResult(list.auth, list.keys, selected, { protocol, routes })
}

function createdKey(keys, beforeIds, name, groupId) {
  const added = keys.filter((key) => !beforeIds.has(String(key.id)))
  const matching = added.filter((key) => key.name === name &&
    (groupId === undefined || (key.groupId !== undefined && sameId(key.groupId, groupId))))
  if (matching.length === 1) return matching[0]
  if (added.length === 1 && groupId !== undefined && added[0].groupId !== undefined && sameId(added[0].groupId, groupId)) {
    return added[0]
  }
  return null
}

async function authorizeAdd(site, auth, inputs, protocol, opts) {
  if (inputs?.groupId === undefined || inputs?.groupId === null || !nonEmpty(inputs?.keyName)) {
    throw new ApiError("interactive_required", "Interactive group and key-name questions are required for adding a key.", { reason: "interactive_required" })
  }
  const current = await readKeyList(auth, opts)
  let groupsResult
  try { groupsResult = await readAvailableGroups(current.auth, opts); } catch (error) { throw error; }
  const groupId = String(inputs.groupId)
  const group = groupsResult.groups.find((item) => sameId(item.id, groupId))
  if (!group) throw new ApiError("group_unavailable", "The selected Sub2API group is no longer available.", { reason: "group_unavailable" })
  const beforeIds = new Set(current.keys.map((key) => String(key.id)))
  let after, created
  try {
    const result = await createApiKey(groupsResult.auth, { name: inputs.keyName, groupId: group.id }, opts)
    after = await readKeyList(result.auth, opts)
    created = createdKey(after.keys, beforeIds, result.name, group.id)
  } catch (error) {
    if (!isAmbiguousMutation(error)) throw error
    try { after = await readKeyList(current.auth, opts) } catch { after = null }
    created = after ? createdKey(after.keys, beforeIds, String(inputs.keyName).trim(), group.id) : null
    if (!created) throw new ApiError("key_create_ambiguous", "The API key may have been created, but the result could not be confirmed; refresh the site before retrying.", { status: error?.status, reason: "key_create_ambiguous" })
  }
  if (!created) throw new ApiError("key_create_missing", "The new API key was not found in the account key list.", { reason: "key_create_missing" })
  for (const key of after.keys) {
    if (key.groupId !== undefined && sameId(key.groupId, group.id)) {
      if (!key.platform && group.platform) key.platform = group.platform
      if (!key.groupName && group.name) key.groupName = group.name
    }
  }
  const selected = selectBestKey(after.keys, created.id) || selectBestKey(after.keys)
  if (!selected) throw new ApiError("no_valid_key", "The new key is not usable yet; enable it on the site and try again.", { reason: "no_valid_key" })
  const routes = await buildModelRoutes(site, after.keys, protocol, opts)
  return successResult(after.auth, after.keys, selected, { protocol, routes })
}

async function authorizeDelete(site, auth, inputs, protocol, opts) {
  if (inputs?.deleteConfirm !== "yes") {
    throw new ApiError("delete_not_confirmed", "API key deletion was not confirmed.", { reason: "delete_not_confirmed" })
  }
  if (inputs?.deleteKeyId === undefined || inputs?.deleteKeyId === null || !nonEmpty(String(inputs.deleteKeyId))) {
    throw new ApiError("interactive_required", "An interactive API-key selection is required for deleting a key.", { reason: "interactive_required" })
  }
  const current = await readKeyList(auth, opts)
  const target = current.keys.find((key) => sameId(key.id, inputs.deleteKeyId))
  if (!target) throw new ApiError("key_missing", "The selected API key is no longer in the account key list.", { reason: "key_missing" })
  if (!selectableKeyId(target.id)) throw new ApiError("invalid_key_id", "The selected API key cannot be deleted safely.", { reason: "invalid_key_id" })
  const remaining = current.keys.filter((key) => !sameId(key.id, target.id) && key.usable)
  if (!remaining.length) {
    throw new ApiError("last_key", "Deleting this key would leave no usable model key; add another key first.", { reason: "last_key" })
  }
  let after
  try {
    const result = await deleteApiKey(current.auth, target.id, opts)
    after = await readKeyList(result.auth, opts)
  } catch (error) {
    if (!isAmbiguousMutation(error) && !(error instanceof ApiError && error.status === 404)) throw error
    try { after = await readKeyList(current.auth, opts) } catch { after = null }
    if (!after || after.keys.some((key) => sameId(key.id, target.id))) {
      throw new ApiError("key_delete_ambiguous", "The API key may not have been deleted; refresh the site before retrying.", { status: error?.status, reason: "key_delete_ambiguous" })
    }
  }
  if (after.keys.some((key) => sameId(key.id, target.id))) {
    throw new ApiError("key_delete_ambiguous", "The API key is still present after deletion.", { reason: "key_delete_ambiguous" })
  }
  const selected = selectBestKey(after.keys)
  if (!selected) throw new ApiError("no_valid_key", "No usable Sub2API model API key remains.", { reason: "no_valid_key" })
  const routes = await buildModelRoutes(site, after.keys, protocol, opts)
  return successResult(after.auth, after.keys, selected, { protocol, routes })
}

async function listsForAsk(inputs) {
  const site = normalizeSite(inputs?.site)
  const auth = await login(site, inputs?.email, inputs?.password, {})
  let keys, groups, keyError, groupError, current = auth
  try {
    const result = await readKeyList(current)
    keys = result.keys
    current = result.auth
  } catch (error) { keyError = error }
  try {
    const result = await readAvailableGroups(current)
    groups = result.groups
  } catch (error) { groupError = error }
  return { keys, groups, keyError, groupError }
}

const PROMPTS = [
  {
    type: "text", key: "site", message: "Sub2API 站点地址（根地址，不含 /api/v1 或 /v1）",
    placeholder: "https://sub2api.example.com",
    validate(value) {
      try { normalizeSite(value); return undefined } catch { return "请输入有效的 HTTPS 站点根地址（本机回环测试可使用 HTTP）" }
    },
  },
  {
    type: "text", key: "email", message: "Sub2API 登录邮箱",
    validate: (value) => String(value ?? "").includes("@") ? undefined : "请输入登录邮箱",
  },
  {
    type: "password", key: "password", message: "Sub2API 登录密码（仅用于站点登录，不会发送给模型接口）",
    validate: (value) => String(value ?? "") ? undefined : "请输入登录密码",
  },
  {
    type: "select", key: "operation",
    message: "API Key 操作（use 保持现有行为；add/delete 会重新登录并替换该账户的插件凭据）",
    options: OPERATION_OPTIONS,
  },
  {
    type: "select", key: "protocol",
    message: "模型接口协议（auto：Anthropic→Messages，OpenAI/Grok→Responses，其他→Chat）",
    options: PROTOCOL_OPTIONS,
  },
]
const PROMPT_BY_KEY = Object.fromEntries(PROMPTS.map((prompt) => [prompt.key, prompt]))

function siteOf(auth) {
  const direct = meta(auth, "site")
  if (direct) return direct
  const legacy = meta(auth, "baseURL") ?? meta(auth, "baseUrl") ?? meta(auth, "url")
  if (!legacy) return ""
  try { return normalizeSite(legacy) } catch { return "" }
}

const AT_PROMPTS = [
  {
    type: "text", key: "site", message: "Sub2API 站点地址（根地址，不含 /api/v1 或 /v1）",
    placeholder: "https://sub2api.example.com",
    validate(value) {
      try { normalizeSite(value); return undefined } catch { return "请输入有效的 HTTPS 站点根地址（本机回环测试可使用 HTTP）" }
    },
  },
  {
    type: "text", key: "accessToken", message: "Sub2API 访问令牌（AT / JWT，站点登录后 Local Storage 的 access_token）",
    validate: (value) => String(value ?? "").trim() ? undefined : "请输入访问令牌",
  },
  {
    type: "text", key: "refreshToken", message: "Sub2API 刷新令牌（可选，推荐填写，用于自动续期）",
  },
  {
    type: "select", key: "protocol",
    message: "模型接口协议（auto：Anthropic→Messages，OpenAI/Grok→Responses，其他→Chat）",
    options: PROTOCOL_OPTIONS,
  },
]
const AT_PROMPT_BY_KEY = Object.fromEntries(AT_PROMPTS.map((prompt) => [prompt.key, prompt]))

export default async function Sub2APIPlugin(input) {
  const syncFlights = new Map()
  return {
    config(config) {
      config.provider ??= {}
      config.provider[ID] ??= {
        name: LABEL,
        npm: "@ai-sdk/openai-compatible",
        api: "https://sub2api.invalid/v1",
        models: {},
      }
    },

    auth: {
      provider: ID,
      methods: [
        {
          type: "api",
          keyless: true,
          label: "Sub2API 站点账号",
          prompts: PROMPTS,
          async ask(inputs) {
            const answers = isObject(inputs) ? inputs : {}
            if (!nonEmpty(answers.site)) return PROMPT_BY_KEY.site
            if (!nonEmpty(answers.email) || !String(answers.email).includes("@")) return PROMPT_BY_KEY.email
            if (!nonEmpty(answers.password)) return PROMPT_BY_KEY.password
            if (!OPERATIONS.has(answers.operation)) return PROMPT_BY_KEY.operation
            if (!PROTOCOLS.has(answers.protocol)) return PROMPT_BY_KEY.protocol
            const operation = operationChoice(answers.operation)
            if (operation === "use") return null
            try {
              if (operation === "add") {
                if (answers.groupId === undefined || answers.groupId === null || !nonEmpty(String(answers.groupId))) {
                  const { groups, groupError } = await listsForAsk(answers)
                  if (groupError) throw groupError
                  if (!groups?.length) throw new ApiError("no_group", "This account has no available Sub2API groups.", { reason: "no_group" })
                  return {
                    type: "select", key: "groupId", message: "选择新 API Key 所属分组",
                    options: groups.map((group) => ({ label: groupOptionLabel(group), value: String(group.id) })),
                  }
                }
                if (!nonEmpty(answers.keyName)) {
                  return {
                    type: "text", key: "keyName", message: "新 API Key 名称（仅用于区分，不会显示 Key 明文）",
                    placeholder: "magpie",
                    validate: (value) => {
                      const text = String(value ?? "").trim()
                      if (!text || text.length > 120) return "请输入 1–120 个字符的名称"
                      if (/[\u0000-\u001f\u007f]/.test(text)) return "名称不能包含控制字符"
                      return undefined
                    },
                  }
                }
                return null
              }
              if (operation === "delete") {
                if (answers.deleteKeyId === undefined || answers.deleteKeyId === null || !nonEmpty(String(answers.deleteKeyId))) {
                  const { keys, keyError } = await listsForAsk(answers)
                  if (keyError) throw keyError
                  const selectable = (keys ?? []).filter((key) => selectableKeyId(key.id))
                  if (!selectable.length) throw new ApiError("no_key", "This account has no API keys that can be deleted here.", { reason: "no_key" })
                  return {
                    type: "select", key: "deleteKeyId", message: "选择要删除的 API Key（只显示名称、分组和编号，不显示 Key 明文）",
                    options: selectable.map((key) => ({ label: keyOptionLabel(key), value: String(key.id) })),
                  }
                }
                if (answers.deleteConfirm !== "yes" && answers.deleteConfirm !== "no") {
                  return {
                    type: "select", key: "deleteConfirm",
                    message: "确认删除？这会在 Sub2API 站点上立即删除该 API Key，可能影响使用同一 Key 的其他应用。",
                    options: DELETE_CONFIRM_OPTIONS,
                  }
                }
                return null
              }
            } catch (error) {
              throw askMessage(error)
            }
            return null
          },
          async authorize(inputs, { signal } = {}) {
            try {
              const site = normalizeSite(inputs?.site)
              const operation = operationChoice(inputs?.operation)
              const protocol = protocolChoice(inputs?.protocol)
              if (operation === "delete" && inputs?.deleteConfirm !== "yes") {
                return { type: "failed", error: "API key deletion was not confirmed." }
              }
              const auth = await login(site, inputs?.email, inputs?.password, { signal })
              if (operation === "use") return await authorizeUse(site, auth, protocol, { signal })
              if (operation === "add") return await authorizeAdd(site, auth, inputs, protocol, { signal })
              if (operation === "delete") return await authorizeDelete(site, auth, inputs, protocol, { signal })
              return { type: "failed", error: "Unsupported API key operation." }
            } catch (error) {
              return { type: "failed", error: safeMessage(error) }
            }
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Sub2API 访问令牌（AT）",
          prompts: AT_PROMPTS,
          async ask(inputs) {
            const answers = isObject(inputs) ? inputs : {}
            if (!nonEmpty(answers.site)) return AT_PROMPT_BY_KEY.site
            if (!nonEmpty(answers.accessToken)) return AT_PROMPT_BY_KEY.accessToken
            if (answers.refreshToken === undefined) return AT_PROMPT_BY_KEY.refreshToken
            if (!PROTOCOLS.has(answers.protocol)) return AT_PROMPT_BY_KEY.protocol
            return null
          },
          async authorize(inputs, { signal } = {}) {
            try {
              const site = normalizeSite(inputs?.site)
              const accessToken = String(inputs?.accessToken ?? "").trim()
              if (!accessToken) throw new ApiError("invalid_input", "Access token is required.", { reason: "invalid_input" })
              const refreshToken = String(inputs?.refreshToken ?? "").trim()
              const auth = {
                type: "api",
                key: "",
                metadata: { site, accessToken, ...(refreshToken ? { refreshToken } : {}) },
              }
              const me = await authenticatedRequest(auth, "/api/v1/auth/me", { signal })
              const user = isObject(me?.data) ? me.data : {}
              const email = nonEmpty(user.email) ? user.email : (nonEmpty(user.username) ? user.username : site)
              auth.metadata.email = email
              if (nonEmpty(user.username)) auth.metadata.username = user.username
              return await authorizeUse(site, auth, protocolChoice(inputs?.protocol), { signal })
            } catch (error) {
              return { type: "failed", error: safeMessage(error) }
            }
          },
        },
      ],

      async loader(getAuth) {
        const initial = await getAuth()
        let baseURL = ""
        try { baseURL = apiBase(siteOf(initial)) } catch {}
        const initialKey = savedApiKeys(initial)[0]?.key ?? ""
        return {
          baseURL,
          apiKey: initialKey,
          async fetch(input, init = {}) {
            const auth = await getAuth()
            const site = siteOf(auth)
            if (!site) return badTarget("sub2api_site_missing", "Sub2API 站点缺失，请重新登录")
            return runModelRequest({ input, init, site, auth })
          },
        }
      },

      async usage(getAuth, _provider, { signal } = {}) {
        const auth = await getAuth()
        return usageOnce(auth, {
          signal,
          save: async (updated) => {
            try { await input?.client?.auth?.set?.({ path: { id: ID }, body: updated }) } catch {}
          },
        })
      },

      async checkin(getAuth, _provider, { signal } = {}) {
        const auth = await getAuth()
        return checkinOnce(auth, {
          signal,
          save: async (updated) => {
            try { await input?.client?.auth?.set?.({ path: { id: ID }, body: updated }) } catch {}
          },
        })
      },
    },

    provider: {
      id: ID,
      async models(provider, { auth, signal } = {}) {
        if (!auth) return {}
        const site = siteOf(auth), protocol = protocolChoice(meta(auth, "protocol"))
        if (!site) throw new Error("Sub2API 站点缺失，请重新登录")
        let keys = savedApiKeys(auth), effectiveAuth = auth
        if (hasPanelAuth(auth)) {
          const save = async (updated) => {
            try { await input?.client?.auth?.set?.({ path: { id: ID }, body: updated }) } catch {}
          }
          const synced = await syncPanelKeys(auth, { signal, save, flights: syncFlights })
          keys = synced.keys
          effectiveAuth = synced.auth
          if (!keys.some((key) => key.usable)) {
            if (synced.authoritative) return {}
            throw new Error("Sub2API 模型 Key 缺失，请重新登录")
          }
        } else if (!keys.length) {
          throw new Error("Sub2API 模型 Key 缺失，请重新登录")
        }
        try {
          const sources = await discoverModelSources(site, keys, protocol, { signal })
          if (!sources.length) throw new Error("no model source")
          const catalog = catalogFromSources(sources, { apiUrl: apiBase(site) })
          if (!catalog.models) throw new Error("no models")
          rememberRoutes(effectiveAuth, catalog.routes)
          return catalog.models
        } catch {
          throw new Error("Sub2API 模型列表读取失败")
        }
      },
    },
  }
}

export const _internal = {
  protocolChoice, operationChoice, protocolNpm, protocolForAuth, protocolFromUrl,
  modelRequest, runModelRequest, selectRouteForRequest, parseNamespacedApiId,
  keyOptionLabel, groupOptionLabel, savedApiKeys, catalogFromSources,
  safeMessage, MODEL_DEFAULTS,
}
