import { createHash } from "node:crypto"
import { open, readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  ApiError, ID, MAX_SAVED_KEYS, apiBase, authenticatedRequest, checkinOnce, isKeyOnlyAuth, login, meta,
  normalizeEndpointPath, normalizeSite, readKeyList, request, savedApiKeys, savedKeyRecords, sessionState, usageOnce,
} from "./internal.mjs"
import { MODEL_DEFAULTS, catalogFromSources } from "./models.mjs"

const LABEL = "Sub2API"
const SUB2API_ICON = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20512%20512%22%20role%3D%22img%22%20aria-labelledby%3D%22title%20desc%22%3E%0A%20%20%3Ctitle%20id%3D%22title%22%3ESub2API%3C%2Ftitle%3E%0A%20%20%3Cdesc%20id%3D%22desc%22%3EAn%20interlocking%20S%20symbol%20representing%20subscription%20routing%20into%20APIs.%3C%2Fdesc%3E%0A%20%20%3Cdefs%3E%0A%20%20%20%20%3ClinearGradient%20id%3D%22s2a-bg%22%20x1%3D%2272%22%20y1%3D%2244%22%20x2%3D%22442%22%20y2%3D%22478%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%20%20%20%20%20%20%3Cstop%20stop-color%3D%22%23142B56%22%2F%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%22.52%22%20stop-color%3D%22%230A1A39%22%2F%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23061127%22%2F%3E%0A%20%20%20%20%3C%2FlinearGradient%3E%0A%20%20%20%20%3CradialGradient%20id%3D%22s2a-ambient%22%20cx%3D%220%22%20cy%3D%220%22%20r%3D%221%22%20gradientUnits%3D%22userSpaceOnUse%22%20gradientTransform%3D%22translate%28168%2092%29%20rotate%2851%29%20scale%28342%20382%29%22%3E%0A%20%20%20%20%20%20%3Cstop%20stop-color%3D%22%233E68B0%22%20stop-opacity%3D%22.28%22%2F%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%221%22%20stop-color%3D%22%233E68B0%22%20stop-opacity%3D%220%22%2F%3E%0A%20%20%20%20%3C%2FradialGradient%3E%0A%20%20%20%20%3ClinearGradient%20id%3D%22s2a-brand%22%20x1%3D%224%22%20y1%3D%224%22%20x2%3D%2220%22%20y2%3D%2220%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%20%20%20%20%20%20%3Cstop%20stop-color%3D%22%2379F4BD%22%2F%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%22.48%22%20stop-color%3D%22%2339D9E7%22%2F%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%221%22%20stop-color%3D%22%233875F6%22%2F%3E%0A%20%20%20%20%3C%2FlinearGradient%3E%0A%20%20%20%20%3Cfilter%20id%3D%22s2a-shadow%22%20x%3D%22-25%25%22%20y%3D%22-25%25%22%20width%3D%22150%25%22%20height%3D%22165%25%22%20color-interpolation-filters%3D%22sRGB%22%3E%0A%20%20%20%20%20%20%3CfeDropShadow%20dx%3D%220%22%20dy%3D%22.55%22%20stdDeviation%3D%22.65%22%20flood-color%3D%22%23020817%22%20flood-opacity%3D%22.34%22%2F%3E%0A%20%20%20%20%3C%2Ffilter%3E%0A%20%20%3C%2Fdefs%3E%0A%0A%20%20%3Crect%20x%3D%2216%22%20y%3D%2216%22%20width%3D%22480%22%20height%3D%22480%22%20rx%3D%22120%22%20fill%3D%22url%28%23s2a-bg%29%22%2F%3E%0A%20%20%3Crect%20x%3D%2216%22%20y%3D%2216%22%20width%3D%22480%22%20height%3D%22480%22%20rx%3D%22120%22%20fill%3D%22url%28%23s2a-ambient%29%22%2F%3E%0A%20%20%3Crect%20x%3D%2216.75%22%20y%3D%2216.75%22%20width%3D%22478.5%22%20height%3D%22478.5%22%20rx%3D%22119.25%22%20fill%3D%22none%22%20stroke%3D%22%23A5BFFF%22%20stroke-opacity%3D%22.16%22%20stroke-width%3D%221.5%22%2F%3E%0A%0A%20%20%3Cg%20transform%3D%22translate%2852%2052%29%20scale%2817%29%22%20fill%3D%22none%22%20stroke%3D%22url%28%23s2a-brand%29%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%20stroke-width%3D%222.7%22%20filter%3D%22url%28%23s2a-shadow%29%22%3E%0A%20%20%20%20%3Cpath%20d%3D%22m19.25%207.65-2.55-3.2a1.33%201.33%200%200%200-1.03-.5H8.58c-.34%200-.67.13-.91.37L4.15%207.65c-.93.88-.6%201.52.65%202.3l9.55%205.97%22%2F%3E%0A%20%20%20%20%3Cpath%20d%3D%22m4.75%2016.35%202.55%203.2c.25.31.63.5%201.03.5h7.09c.34%200%20.67-.13.91-.37l3.52-3.33c.93-.88.6-1.52-.65-2.3L9.65%208.08%22%2F%3E%0A%20%20%3C%2Fg%3E%0A%3C%2Fsvg%3E'
const SITE_NAME_PROMPT = {
  type: "text", key: "siteName", message: "站点显示名称（可留空，沿用当前名称或使用站点地址）",
  validate: (value) => {
    const text = String(value ?? "").trim()
    if (text.length > 120) return "站点名称不能超过 120 个字符"
    if (/[\u0000-\u001f\u007f]/.test(text)) return "站点名称不能包含控制字符"
    return undefined
  },
}
const MARKER = "@sub2api:"
const MIGRATION_JOURNAL = "sub2api-migrations.jsonl"
const OPERATION_OPTIONS = [{ label: "读取现有 Key（只读）", value: "read" }]
const PROTOCOL_OPTIONS = [
  { label: "自动（按站点分组）", value: "auto" },
  { label: "OpenAI Responses", value: "responses" },
  { label: "Anthropic Messages", value: "messages" },
  { label: "OpenAI Chat Completions", value: "chat" },
]
const PROTOCOLS = new Set(["auto", "responses", "messages", "chat"])
const DIRECT_PROMPTS = [
  {
    type: "text", key: "site", message: "Sub2API 站点地址（根地址，不含 /api/v1 或 /v1）",
    placeholder: "https://sub2api.example.com",
    validate(value) {
      try { normalizeSite(value); return undefined } catch { return "请输入有效的 HTTPS 站点根地址（本机回环测试可使用 HTTP）" }
    },
  },
  SITE_NAME_PROMPT,
  { type: "password", key: "apiKey", message: "Sub2API 模型 API Key（仅用于推理）" },
  { type: "text", key: "accountName", message: "账号显示名称（可留空）" },
  { type: "select", key: "protocol", message: "模型接口协议", options: PROTOCOL_OPTIONS },
  { type: "text", key: "modelsPath", message: "模型发现 URL/路径（可留空使用默认 /v1/models）" },
]
const ROUTE_CACHE_LIMIT = 32
const routeCache = new Map()
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const nonEmpty = (value) => typeof value === "string" && value.length > 0

function protocolChoice(value) {
  return PROTOCOLS.has(value) ? value : "auto"
}

function operationChoice(value) {
  return value === "read" || value === undefined ? "read" : ""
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

function sameId(a, b) {
  return String(a) === String(b)
}

function accountFingerprint(auth) {
  const site = siteOf(auth)
  const email = meta(auth, "loginEmail") || meta(auth, "email")
  const protocol = protocolChoice(meta(auth, "protocol"))
  const ids = savedApiKeys(auth)
    .map((key) => `${key.id}:${key.platform ?? ""}:${key.groupId ?? ""}`)
    .sort().join(",")
  const direct = meta(auth, "directKeyDigest") || (meta(auth, "authMode") === "api-key" ? secretDigest(auth?.key) : "")
  return `${site ?? ""}\n${email ?? ""}\n${protocol}\n${ids}\n${direct}`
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
  let rotated = null, rotatedBase = null, rotatedSaved = false, list
  const persistRotation = async (updated, base) => {
    rotated = updated
    rotatedBase = base ?? auth
    let saved
    try { saved = await opts.save?.(updated, base) } catch { saved = false }
    rotatedSaved = saved !== false
  }
  try {
    list = await readKeyList(auth, {
      ...opts,
      // Persist token rotation inside the account lock before the key list
      // request starts. The lock is released before /api/v1/keys completes, so
      // deferring the write would let a concurrent same-account hook spend the
      // stale refresh token and mark a valid sign-in expired.
      save: persistRotation,
    })
  } catch (error) {
    if (rotated && !rotatedSaved) { try { await opts.save?.(rotated, rotatedBase) } catch {} }
    throw error
  }
  const baseAuth = list.auth ?? rotated ?? auth
  const keys = Array.isArray(list.keys) ? list.keys : []
  const partial = list.valid !== true || keys.some((key) => !key.usable && !explicitlyUnusable(key))
  if (partial) {
    // Invalid IDs, duplicate IDs, a masked row or any unreadable usable row: the
    // list is not proof of what the account has, so only rotate credentials.
    const kept = baseAuth
    if (authSyncChanged(baseAuth, kept) || (rotated && !rotatedSaved)) {
      try { await opts.save?.(kept, rotated && !rotatedSaved ? rotatedBase : baseAuth) } catch {}
    }
    return { keys: savedApiKeys(kept), auth: kept, authoritative: false }
  }
  const usable = keys.filter((key) => key.usable)
  const selected = selectSyncedKey(usable, auth)
  const effective = cappedKeys(usable, selected?.id)
  const invalidateRoutes = routeKeySignature(savedApiKeys(auth)) !== routeKeySignature(effective)
  const updated = syncedAuth(baseAuth, effective, selected, invalidateRoutes)
  if (invalidateRoutes) routeCache.delete(accountFingerprint(auth))
  if (authSyncChanged(baseAuth, updated) || (rotated && !rotatedSaved)) {
    try { await opts.save?.(updated, rotated && !rotatedSaved ? rotatedBase : baseAuth) } catch {}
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

function preferredGroupsOf(auth) {
  const value = meta(auth, "preferredGroups")
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const text = typeof entry === "number" && Number.isFinite(entry) ? String(entry) : typeof entry === "string" ? entry.trim() : ""
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

function groupRank(key, preference) {
  if (!preference.length) return -1
  const names = [key.groupName, hasId(key.groupId) ? String(key.groupId) : ""].filter(Boolean).map(String)
  for (let index = 0; index < preference.length; index++) {
    if (names.includes(preference[index])) return index
  }
  return -1
}

// orderedByPreference puts the keys of the groups metadata.preferredGroups
// names first, in that order; other groups follow as they came.
function orderedByPreference(keys, auth) {
  const preference = preferredGroupsOf(auth)
  if (!preference.length) return keys
  return keys
    .map((key, index) => ({ key, index, rank: groupRank(key, preference) }))
    .sort((a, b) => {
      const ar = a.rank < 0 ? Number.MAX_SAFE_INTEGER : a.rank
      const br = b.rank < 0 ? Number.MAX_SAFE_INTEGER : b.rank
      return ar - br || a.index - b.index
    })
    .map((entry) => entry.key)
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
    if (candidates.length) {
      return { keys: orderedByPreference(candidates, auth), apiId, raw: typeof route.id === "string" ? route.id : apiId }
    }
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
    if (matching.length) return { keys: matching, apiId, raw: parsed.raw }
    return { error: errorBody(404, "sub2api_model_protocol_mismatch", "该模型的 API 协议与账户中的分组不匹配") }
  }
  const candidates = orderedByPreference(
    npm ? keys.filter((key) => protocolNpm(protocolChoice(meta(auth, "protocol")), key.platform) === npm) : keys,
    auth
  )
  if (!candidates.length) {
    return { error: errorBody(404, "sub2api_model_protocol_mismatch", "该模型的 API 协议与账户中的分组不匹配") }
  }
  return { keys: candidates, apiId, raw: apiId }
}

// Request and buffered response bytes must not carry metadata for a different entity.
const ENTITY_HEADERS = ['content-length', 'transfer-encoding', 'content-encoding',
  'content-md5', 'digest', 'content-digest', 'repr-digest', 'trailer']

function removeEntityHeaders(headers) {
  for (const name of ENTITY_HEADERS) headers.delete(name)
}

function parseModelBody(text) {
  try {
    const body = JSON.parse(text)
    return isObject(body) ? body : undefined
  } catch { return undefined }
}

function normalizeResponsesBody(body) {
  if (!Array.isArray(body?.input) || body.input.length === 0) return false
  const changed = body.store !== false || 'previous_response_id' in body
  const { instructions, input } = body
  delete body.previous_response_id
  body.store = false
  applyResponseRules(body)
  return changed || input !== body.input || instructions !== body.instructions
}

function applyResponseRules(body) {
    if (typeof body.model === 'string' && body.model.startsWith('claude-')) {
      const identity = "You are Claude Code, Anthropic's official CLI for Claude."
      if (!JSON.stringify(body.instructions ?? '').includes(identity)) {
        body.instructions = [identity, body.instructions].filter(Boolean).join('\\n\\n')
      }
    }
    if (Array.isArray(body.input)) {
      const kept = []
      const system = []
      for (const item of body.input) {
        if (item && typeof item === 'object' && (item.role === 'system' || item.role === 'developer')) {
          const value = typeof item.content === 'string' ? item.content : Array.isArray(item.content)
            ? item.content.map((part) => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').filter(Boolean).join('\n')
            : ''
          if (value) system.push(value)
        } else kept.push(item)
      }
      if (system.length) {
        body.input = kept
        body.instructions = [body.instructions, ...system].filter(Boolean).join('\n\n')
      }
    }
}

// Internal test seam for the existing normalization rules.
async function normalizeResponsesRequest(request) {
  if (!request.headers.get('content-type')?.includes('application/json')) return request
  const body = parseModelBody(await request.clone().text())
  if (!normalizeResponsesBody(body)) return request
  const headers = new Headers(request.headers)
  removeEntityHeaders(headers)
  return new Request(request, { body: JSON.stringify(body), headers })
}

function modelRequest(input, init = {}, site, key, auth) {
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
    if (key !== undefined) headers.set("authorization", `Bearer ${key}`)
    else headers.delete("authorization")
    const userAgent = meta(auth, "userAgent")
    if (nonEmpty(userAgent)) headers.set("user-agent", userAgent)
    const extraHeaders = meta(auth, "requestHeaders")
    if (isObject(extraHeaders)) {
      for (const [name, value] of Object.entries(extraHeaders)) {
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /^(authorization|cookie|host|content-length|proxy-authorization|x-api-key)$/i.test(name)) continue
        if (typeof value === "string" && !/[\r\n\u0000]/.test(value)) headers.set(name, value)
      }
    }
    request = new Request(request, { headers, redirect: "error" })
  } catch {
    return { error: errorBody(400, "sub2api_model_request_invalid", "模型请求构造失败") }
  }
  return { request }
}

// Failover across keys: a group's key that is rate limited, out of quota,
// gone, or missing the model falls through to the next preferred key.
const RETRYABLE_STATUSES = new Set([401, 402, 403, 404, 408, 429])

function retryableResponse(response) {
  return RETRYABLE_STATUSES.has(response.status) || response.status >= 500
}

const ERROR_BODY_LIMIT = 64 * 1024
const ERROR_BODY_TIMEOUT_MS = 2_000

function cancelBody(body, reason) {
  try { void body?.cancel(reason).catch(() => {}) } catch {}
}

async function readErrorResponse(response, signal, options = {}) {
  const headers = new Headers(response.headers)
  removeEntityHeaders(headers)
  if (options.keepSignIn === true && response.status === 401 && !headers.has('x-magpie-sign-in')) {
    headers.set('x-magpie-sign-in', 'kept')
  }
  const init = { status: response.status, statusText: response.statusText, headers }
  if (response.body === null) return { response: new Response(null, init), readable: true }
  let reader, timer, onAbort, completed = false
  let code = 'sub2api_model_error_body_unreadable'
  try {
    signal.throwIfAborted()
    reader = response.body.getReader()
    const stopped = new Promise(resolve => {
      onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => { code = 'sub2api_model_error_body_timeout'; resolve(null) }, ERROR_BODY_TIMEOUT_MS)
    })
    const read = async () => {
      let bytes, size = 0
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return bytes?.subarray(0, size) ?? new Uint8Array()
        if (value.byteLength > ERROR_BODY_LIMIT - size) {
          code = 'sub2api_model_error_body_limit'
          return null
        }
        bytes ??= new Uint8Array(ERROR_BODY_LIMIT)
        bytes.set(value, size)
        size += value.byteLength
      }
    }
    const bytes = await Promise.race([stopped, read()])
    signal.throwIfAborted()
    if (bytes !== null) {
      completed = true
      return { response: new Response(bytes, init), readable: true }
    }
  } catch (error) {
    signal.throwIfAborted()
    if (error?.name === 'AbortError') throw error
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
    if (!completed) cancelBody(reader ?? response.body, signal.reason)
    reader?.releaseLock()
  }
  headers.delete('content-type')
  return { response: Response.json({ error: { type: 'upstream_error', code,
    message: '无法读取完整的 Sub2API 错误响应' } }, init), readable: false }
}

async function runModelRequest({ input, init, site, auth }) {
  // Strings from the host are already immutable. Keep them off the Request
  // stream path so unchanged JSON isn't encoded and decoded merely to route it.
  const direct = typeof init?.body === 'string' && !(input instanceof Request)
  const requestInit = direct ? { ...init, body: null } : init
  const built = modelRequest(input, requestInit, site, undefined, auth)
  if (built.error) return built.error
  const template = built.request
  const signal = template.signal
  signal.throwIfAborted()
  let replay, parsed
  const form = init?.body instanceof URLSearchParams ? init.body : null
  try {
    if (direct) {
      if (/^(GET|HEAD)$/.test(template.method)) throw new TypeError('Unexpected request body')
      replay = init.body
      parsed = parseModelBody(replay)
    } else if (template.body) {
      replay = await template.arrayBuffer()
      if (!form) parsed = parseModelBody(new TextDecoder().decode(replay))
    }
  } catch {
    signal.throwIfAborted()
    return errorBody(400, 'sub2api_model_request_invalid', '模型请求构造失败')
  }
  signal.throwIfAborted()
  const apiId = form?.get('model') || (typeof parsed?.model === 'string' ? parsed.model : undefined)
  const selected = selectRouteForRequest(auth, apiId, protocolFromUrl(input))
  if (selected.error) return selected.error
  const candidates = selected.keys
  let changed = Boolean(parsed && selected.raw && selected.raw !== apiId && parsed.model === apiId)
  if (changed) parsed.model = selected.raw
  const headers = new Headers(template.headers)
  if (headers.get('content-type')?.includes('application/json') && normalizeResponsesBody(parsed)) changed = true
  if (changed) {
    replay = JSON.stringify(parsed)
    removeEntityHeaders(headers)
  }

  let lastReadable, lastFallback
  const transportFailure = () => errorBody(502, 'sub2api_model_upstream_error', '请求 Sub2API 模型接口失败')
  for (let i = 0; i < candidates.length; i++) {
    signal.throwIfAborted()
    headers.set('authorization', `Bearer ${candidates[i].key}`)
    const request = new Request(template, { headers, ...(replay !== undefined && { body: replay }) })
    let response
    try {
      response = await fetch(request)
    } catch (error) {
      signal.throwIfAborted()
      if (error?.name === 'AbortError') throw error
      continue
    }
    if (signal.aborted) {
      cancelBody(response.body, signal.reason)
      signal.throwIfAborted()
    }
    if (response.status < 400) return response
    const { response: retained, readable } = await readErrorResponse(response, signal, { keepSignIn: hasPanelAuth(auth) })
    if (!retryableResponse(response)) return retained
    if (readable) lastReadable = retained
    else lastFallback = retained
  }
  return lastReadable ?? lastFallback ?? transportFailure()
}

async function discoverModelSources(site, keys, protocol, opts = {}) {
  const usable = keys.filter((key) => key.usable).slice(0, MAX_SAVED_KEYS)
  const timeout = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(15_000) : undefined
  const signal = timeout && opts.signal ? AbortSignal.any([opts.signal, timeout]) : opts.signal ?? timeout
  const sources = []
  let failures = 0
  let index = 0
  const modelsPath = opts.modelsPath || "/v1/models"
  const rootRelative = opts.rootRelative === true
  const worker = async () => {
    for (;;) {
      const current = index++
      if (current >= usable.length) return
      const key = usable[current]
      try {
        const items = await request(site, modelsPath, {
          token: key.key, format: "openai", signal, timeoutMs: 8_000,
          headers: opts.headers, rootRelative,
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
        failures++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, usable.length) }, worker))
  return { sources, complete: failures === 0 }
}

async function buildModelRoutes(site, keys, protocol, opts = {}) {
  if (keys.filter((key) => key.usable).length < 2) return {}
  try {
    const discovery = await discoverModelSources(site, keys, protocol, opts)
    if (!discovery.complete || !discovery.sources.length) return {}
    return catalogFromSources(discovery.sources, { apiUrl: apiBase(site), groupPreference: opts.groupPreference }).routes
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
  const routes = await buildModelRoutes(site, list.keys, protocol, { ...opts, groupPreference: preferredGroupsOf(list.auth ?? auth) })
  return successResult(list.auth, list.keys, selected, { protocol, routes })
}

const PROMPTS = [
  {
    type: "text", key: "site", message: "Sub2API 站点地址（根地址，不含 /api/v1 或 /v1）",
    placeholder: "https://sub2api.example.com",
    validate(value) {
      try { normalizeSite(value); return undefined } catch { return "请输入有效的 HTTPS 站点根地址（本机回环测试可使用 HTTP）" }
    },
  },
  SITE_NAME_PROMPT,
  {
    type: "text", key: "email", message: "Sub2API 登录邮箱",
    validate: (value) => String(value ?? "").includes("@") ? undefined : "请输入登录邮箱",
  },
  {
    type: "password", key: "password", message: "Sub2API 登录密码（仅用于站点登录，不会发送给模型接口）",
    validate: (value) => String(value ?? "") ? undefined : "请输入登录密码",
  },
  {
    type: "select", key: "operation", message: "API Key 操作（仅同步现有 Key，不创建或删除）",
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

function loginEmailOf(auth) {
  const value = meta(auth, "loginEmail") || meta(auth, "email") || ""
  return typeof value === "string" ? value.replace(/\s+·\s+https?:\/\/\S+$/, "").trim() : ""
}

function endpointMetadata(site, inputs) {
  const rawCheckinSite = String(inputs?.checkinSite ?? "").trim()
  const checkinSite = rawCheckinSite ? normalizeSite(rawCheckinSite) : ""
  const fields = [
    ["usagePath", "usageUrl", site],
    ["usageStatsPath", "usageStatsUrl", site],
    ["checkinStatusPath", "checkinStatusUrl", checkinSite || site],
    ["checkinClaimPath", "checkinClaimUrl", checkinSite || site],
  ]
  const metadata = checkinSite ? { checkinSite } : {}
  for (const [pathField, urlField, base] of fields) {
    const value = nonEmpty(inputs?.[pathField]) ? inputs[pathField] : inputs?.[urlField]
    if (nonEmpty(value)) metadata[pathField] = normalizeEndpointPath(base, value)
  }
  return metadata
}

function safeSharedUserAgent(value) {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  if (!text || text.length > 512 || /[\u0000-\u001f\u007f]/.test(text)) return undefined
  return text
}

function safeSharedRequestHeaders(value) {
  if (!isObject(value)) return undefined
  const headers = {}
  for (const [name, raw] of Object.entries(value)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue
    if (/^(authorization|cookie|host|content-length|proxy-authorization|x-api-key|x-goog-api-key|api-key)$/i.test(name)) continue
    if (typeof raw !== "string" || /[\r\n\u0000]/.test(raw)) continue
    headers[name] = raw
  }
  return Object.keys(headers).length ? headers : undefined
}

function normalizedSharedGroups(value) {
  if (!Array.isArray(value)) return undefined
  const out = [], seen = new Set()
  for (const entry of value) {
    let item, text
    if (typeof entry === "number" && Number.isFinite(entry)) { item = entry; text = String(entry) }
    else if (typeof entry === "string") {
      const trimmed = entry.trim()
      if (!trimmed) continue
      item = trimmed; text = trimmed
    } else continue
    if (seen.has(text)) continue
    seen.add(text); out.push(item)
  }
  return out.length ? out : undefined
}

function clonePlainObject(value) {
  if (!isObject(value) || !Object.keys(value).length) return undefined
  try { return structuredClone(value) } catch { return undefined }
}

// Site-wide non-secret policy a new account of an existing site inherits.
// Credentials, cookies and per-account key material are deliberately absent.
function siteSharedPolicyFromRecords(records, site, providerId) {
  const policy = {}
  const all = Array.isArray(records) ? records : []
  const canonical = providerId ? all.filter((item) => isCanonicalRecord(item, providerId)) : []
  const list = canonical.length ? canonical : all
  const pick = (fields, accept = value => value !== undefined && value !== null && !(typeof value === "string" && value.length === 0)) => {
    for (const { record } of list) {
      for (const field of fields) {
        const value = meta(record, field)
        if (accept(value)) return value
      }
    }
    return undefined
  }
  const rawCheckinSite = pick(["checkinSite"], nonEmpty)
  if (rawCheckinSite) {
    try { policy.checkinSite = normalizeSite(rawCheckinSite) } catch {}
  }
  const paths = [
    ["usagePath", "usageUrl", site],
    ["usageStatsPath", "usageStatsUrl", site],
    ["checkinStatusPath", "checkinStatusUrl", policy.checkinSite || site],
    ["checkinClaimPath", "checkinClaimUrl", policy.checkinSite || site],
    ["modelsPath", null, site],
  ]
  for (const [pathField, urlField, baseSite] of paths) {
    const fields = urlField ? [pathField, urlField] : [pathField]
    const value = pick(fields, nonEmpty)
    if (typeof value !== "string") continue
    try { policy[pathField] = normalizeEndpointPath(baseSite, value) } catch {}
  }
  for (const field of ["usageUnit", "checkinFormat"]) {
    const value = pick([field], nonEmpty)
    if (typeof value === "string") policy[field] = value
  }
  const query = pick(["checkinStatusQuery"], value => isObject(value) && Object.keys(value).length > 0)
  if (isObject(query)) policy.checkinStatusQuery = structuredClone(query)
  const claimBody = pick(["checkinClaimBody"], value => isObject(value) && Object.keys(value).length > 0)
  if (isObject(claimBody)) policy.checkinClaimBody = structuredClone(claimBody)
  const groups = normalizedSharedGroups(pick(["preferredGroups"], value => Array.isArray(value) && value.length > 0))
  if (groups) policy.preferredGroups = groups
  const userAgent = safeSharedUserAgent(pick(["userAgent"], nonEmpty))
  if (userAgent) policy.userAgent = userAgent
  const headers = safeSharedRequestHeaders(pick(["requestHeaders"], value => isObject(value) && Object.keys(value).length > 0))
  if (headers) policy.requestHeaders = headers
  return policy
}

function siteSharedPolicyFromInputs(inputs, site) {
  const answers = isObject(inputs) ? inputs : {}
  const policy = endpointMetadata(site, answers)
  for (const field of ["usageUnit", "checkinFormat"]) {
    if (nonEmpty(answers[field])) policy[field] = answers[field]
  }
  const query = clonePlainObject(answers.checkinStatusQuery)
  if (query) policy.checkinStatusQuery = query
  const claimBody = clonePlainObject(answers.checkinClaimBody)
  if (claimBody) policy.checkinClaimBody = claimBody
  const groups = normalizedSharedGroups(answers.preferredGroups)
  if (groups) policy.preferredGroups = groups
  const userAgent = safeSharedUserAgent(answers.userAgent)
  if (userAgent) policy.userAgent = userAgent
  const headers = safeSharedRequestHeaders(answers.requestHeaders)
  if (headers) policy.requestHeaders = headers
  const cookie = typeof answers.checkinCookie === "string" ? answers.checkinCookie.trim() : ""
  if (cookie) policy.checkinCookie = cookie
  return policy
}

function applySiteSharedPolicy(metadata, start, inputs, site) {
  const inherited = isObject(start?.shared) ? start.shared : {}
  const explicit = siteSharedPolicyFromInputs(inputs, site)
  for (const [field, value] of Object.entries({ ...inherited, ...explicit })) {
    if (value !== undefined) metadata[field] = structuredClone(value)
  }
  return metadata
}

function modelHeadersOf(auth) {
  const metadata = isObject(auth?.metadata) ? auth.metadata : {}
  const headers = { ...(isObject(metadata.requestHeaders) ? metadata.requestHeaders : {}) }
  if (nonEmpty(metadata.userAgent)) headers["user-agent"] = metadata.userAgent
  return headers
}

const AT_PROMPTS = [
  {
    type: "text", key: "site", message: "Sub2API 站点地址（根地址，不含 /api/v1 或 /v1）",
    placeholder: "https://sub2api.example.com",
    validate(value) {
      try { normalizeSite(value); return undefined } catch { return "请输入有效的 HTTPS 站点根地址（本机回环测试可使用 HTTP）" }
    },
  },
  SITE_NAME_PROMPT,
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
  { type: "text", key: "usagePath", message: "余额查询 URL/路径（可留空使用默认路径）" },
  {
    type: "text", key: "checkinSite", message: "签到站点地址（可留空，默认与 API 站点相同）",
    placeholder: "https://checkin.example.com",
    validate(value) {
      const text = String(value ?? "").trim()
      if (!text) return undefined
      try { normalizeSite(text); return undefined } catch { return "请输入有效的 HTTPS 签到站点根地址（可留空）" }
    },
  },
  { type: "text", key: "checkinStatusPath", message: "签到状态 URL/路径（可留空使用默认路径）" },
  { type: "text", key: "checkinClaimPath", message: "签到领取 URL/路径（可留空使用默认路径）" },
]
const AT_PROMPT_BY_KEY = Object.fromEntries(AT_PROMPTS.map((prompt) => [prompt.key, prompt]))

const PROVIDER_RE = /^[a-z][a-z0-9-]{0,63}$/
const MAX_SITE_SLOTS = 100

function siteLabel(site, siteName) {
  try {
    const url = new URL(normalizeSite(site))
    const name = typeof siteName === "string" && siteName.trim() ? siteName.trim() : LABEL
    return `${name} · ${url.host}${url.pathname === "/" ? "" : url.pathname}`
  } catch {
    return LABEL
  }
}

function siteSlug(site) {
  try {
    const url = new URL(normalizeSite(site))
    const host = url.hostname.replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase()
    const path = url.pathname.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase()
    return (host + (path ? `-${path}` : "")).slice(0, 48) || "site"
  } catch {
    return "site"
  }
}

function derivedProviderId(site, used) {
  const base = `${ID}-${siteSlug(site)}`.slice(0, 64)
  const digest = createHash("sha256").update(normalizeSite(site)).digest("hex").slice(0, 8)
  let candidate = base
  if (used.has(candidate) || candidate === `${ID}-add` || candidate === ID) candidate = `${base.slice(0, 55)}-${digest}`
  for (let n = 2; used.has(candidate); n++) {
    const suffix = `-${digest}-${n}`
    candidate = base.slice(0, 64 - suffix.length) + suffix
  }
  return candidate
}

// The repository used to be named magpie-sub2api-at: plugin-providers.json
// entries from before the rename still carry that spec, so both names count
// as this plugin's own.
const OWN_PLUGIN_SPEC = /^github:wyf9661\/magpie-sub2api(?:-at)?(?:#[A-Za-z0-9._/-]+)?$/i
const ownPluginSpec = (spec) => OWN_PLUGIN_SPEC.test(String(spec ?? ""))

async function registryDocument(directory, name) {
  try {
    const doc = JSON.parse(await readFile(join(directory, name), 'utf8'))
    if (isObject(doc) || (name !== 'plugin-auth.json' && Array.isArray(doc))) return doc
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
  }
  throw new ApiError('invalid_registry', `Cannot read ${name} safely.`)
}

const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const validAccountKey = key => nonEmpty(key) && !/[\u0000-\u001f\u007f]/.test(key) && PROVIDER_RE.test(key.split('#', 1)[0])

function validMigrationIdentity(identity) {
  if (!isObject(identity) || (identity.kind !== 'panel' && identity.kind !== 'direct') ||
      typeof identity.site !== 'string' || !identity.site) return false
  try { if (normalizeSite(identity.site) !== identity.site) return false } catch { return false }
  if (identity.kind === 'direct') return Object.keys(identity).length === 3 && isDigest(identity.digest)
  const hasUid = identity.userIdDigest !== undefined
  const hasEmail = identity.emailDigest !== undefined
  return (hasUid || hasEmail) && Object.keys(identity).length === 2 + Number(hasUid) + Number(hasEmail) &&
    (!hasUid || isDigest(identity.userIdDigest)) && (!hasEmail || isDigest(identity.emailDigest))
}

function validMigrationEntry(sourceKey, entry) {
  if (!validAccountKey(sourceKey) || !isObject(entry) || Object.keys(entry).length !== 3 ||
      !nonEmpty(entry.providerId) || !PROVIDER_RE.test(entry.providerId) || sourceKey.split('#', 1)[0] === entry.providerId ||
      (entry.providerId !== ID && !entry.providerId.startsWith(`${ID}-`)) ||
      !validAccountKey(entry.targetKey) ||
      (entry.targetKey !== entry.providerId && !entry.targetKey.startsWith(`${entry.providerId}#`)) ||
      !validMigrationIdentity(entry.identity)) return false
  return true
}

async function readMigrationJournal(directory) {
  const empty = { version: 2, sources: {} }
  if (!nonEmpty(directory)) return empty
  let raw
  try { raw = await readFile(join(directory, MIGRATION_JOURNAL), 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT') return empty
    throw new ApiError('invalid_registry', `Cannot read ${MIGRATION_JOURNAL} safely.`)
  }
  if (!raw.endsWith("\n")) throw new ApiError('invalid_registry', `Cannot read ${MIGRATION_JOURNAL} safely.`)
  const sources = Object.create(null)
  try {
    for (const line of raw.slice(0, -1).split("\n")) {
      const doc = JSON.parse(line)
      if (!isObject(doc) || Object.keys(doc).length !== 3 || doc.version !== 2 || !validMigrationEntry(doc.sourceKey, doc.entry)) {
        throw new Error("invalid journal entry")
      }
      sources[doc.sourceKey] = doc.entry
    }
  } catch {
    throw new ApiError('invalid_registry', `Cannot read ${MIGRATION_JOURNAL} safely.`)
  }
  return { version: 2, sources }
}

// The private append-only journal records which
// rival-prefix source was migrated to which canonical account and its
// immutable identity, never tokens, passwords or cookies. Each record is a
// single O_APPEND write, so concurrent hosts do not need a stale lock that
// could be stolen after a process pause. A partial record fails closed.
async function updateMigrationJournal(directory, sourceKey, entry) {
  if (!nonEmpty(directory) || !validMigrationEntry(sourceKey, entry)) {
    throw new ApiError('invalid_registry', 'Invalid migration record.')
  }
  const line = Buffer.from(`${JSON.stringify({ version: 2, sourceKey, entry })}\n`)
  const handle = await open(join(directory, MIGRATION_JOURNAL), 'a', 0o600)
  try {
    await handle.chmod(0o600)
    const { bytesWritten } = await handle.write(line)
    if (bytesWritten !== line.length) throw new ApiError('invalid_registry', 'Incomplete migration record.')
    await handle.sync()
  } finally {
    await handle.close()
  }
  const parent = await open(directory, 'r')
  try { await parent.sync() } finally { await parent.close() }
}

function isMigratedSourceEntry(key, record, journalEntry) {
  if (!isObject(journalEntry)) return false
  const providerId = journalEntry.providerId
  if (typeof providerId !== "string" || !PROVIDER_RE.test(providerId) ||
      (providerId !== ID && !providerId.startsWith(`${ID}-`))) return false
  if (String(key).split("#", 1)[0] === providerId) return false
  if (typeof journalEntry.targetKey !== "string" ||
      (journalEntry.targetKey !== providerId && !journalEntry.targetKey.startsWith(`${providerId}#`))) return false
  return identityMatches(record, journalEntry.identity)
}

function isCanonicalRecord(item, providerId) {
  const declared = meta(item.record, "providerId")
  return nonEmpty(declared)
    ? declared === providerId
    : String(item.key).split("#", 1)[0] === providerId
}

function registryIds(records, consume) {
  if (!Array.isArray(records) && !isObject(records)) throw new ApiError('invalid_registry', 'Invalid provider registry.')
  for (const [mapKey, item] of Object.entries(records)) {
    const ids = [item?.id, item?.provider]
    if (!Array.isArray(records)) ids.push(mapKey)
    for (const id of ids) if (nonEmpty(id)) consume(id, item)
  }
}

function externalProviderIds(plugins, config) {
  const own = new Set([ID, `${ID}-add`])
  const foreign = new Set()
  const listed = new Set()
  registryIds(plugins.providers ?? plugins, (id, item) => {
    if (ownPluginSpec(item?.spec)) own.add(id)
    else foreign.add(id)
  })
  registryIds(config.providers ?? config, id => { if (!own.has(id)) listed.add(id) })
  registryIds(config.groups ?? [], id => listed.add(id))
  return { own, foreign, listed }
}

function authSite(record) {
  const value = meta(record, "site")
  if (!nonEmpty(value)) return ""
  try { return normalizeSite(value) } catch { return "" }
}

function normalizedLoginEmail(auth) {
  const raw = loginEmailOf(auth)
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  if (!email || email.length > 320 || !email.includes("@")) return ""
  const site = authSite(auth)
  if (site && email === site.toLowerCase()) return ""
  return email
}

function isDirectAuth(auth) {
  return meta(auth, "authMode") === "api-key" || nonEmpty(meta(auth, "directKeyDigest"))
}

function directKeyDigestOf(auth) {
  return meta(auth, "directKeyDigest") || secretDigest(auth?.key)
}

// Identity is the immutable panel or direct-key identity of an account at a
// site. Rotating tokens, cookies or passwords never changes it.
function authIdentityOf(auth) {
  const site = authSite(auth)
  if (!site) return null
  if (isDirectAuth(auth)) {
    const digest = directKeyDigestOf(auth)
    return digest ? { kind: "direct", site, digest } : null
  }
  const rawUid = meta(auth, "userId")
  const userId = rawUid !== undefined && rawUid !== null && String(rawUid) !== "" ? String(rawUid) : ""
  const email = normalizedLoginEmail(auth)
  if (!userId && !email) return null
  return {
    kind: "panel",
    site,
    ...(userId ? { userIdDigest: secretDigest(`panel\n${site}\nuid\n${userId}`) } : {}),
    ...(email ? { emailDigest: secretDigest(`panel\n${site}\nemail\n${email}`) } : {}),
  }
}

function sameAuthIdentity(a, b) {
  const left = authIdentityOf(a), right = authIdentityOf(b)
  if (!left || !right || left.kind !== right.kind || left.site !== right.site) return false
  if (left.kind === "direct") return left.digest === right.digest
  if (left.userIdDigest && right.userIdDigest) return left.userIdDigest === right.userIdDigest
  return Boolean(left.emailDigest && right.emailDigest && left.emailDigest === right.emailDigest)
}

function identityMatches(record, stored) {
  if (!isObject(stored)) return false
  const current = authIdentityOf(record)
  if (!current || current.kind !== stored.kind || current.site !== stored.site) return false
  if (current.kind === "direct") return Boolean(stored.digest) && current.digest === String(stored.digest)
  if (current.userIdDigest && stored.userIdDigest) return current.userIdDigest === String(stored.userIdDigest)
  return Boolean(current.emailDigest && stored.emailDigest && current.emailDigest === String(stored.emailDigest))
}

// A migrated source may be treated as an alias only when a canonical copy has
// the same immutable identity and site. Session credentials rotate normally
// and are never part of the alias identity.
function authAliasMatches(a, b) {
  return sameAuthIdentity(a, b)
}

function hasEquivalentCanonicalCopy(entry, item, providerId) {
  if (!authSite(item.record)) return false
  return entry.records.some(candidate => {
    if (candidate.key === item.key) return false
    const declared = meta(candidate.record, "providerId")
    const canonical = nonEmpty(declared)
      ? declared === providerId
      : candidate.key.split("#", 1)[0] === providerId
    return canonical && authAliasMatches(item.record, candidate.record)
  })
}

async function providerKeptModelIds(directory, providerId) {
  if (!directory || !providerId) return []
  try {
    const parsed = JSON.parse(await readFile(join(directory, "providers.json"), "utf8"))
    const rawProviders = parsed?.providers
    if (rawProviders === undefined || rawProviders === null) return []
    const providers = Array.isArray(rawProviders) ? rawProviders
      : isObject(rawProviders) ? Object.values(rawProviders) : null
    if (!providers) throw new Error("invalid providers registry")
    const record = providers.find((item) => item && item.id === providerId)
    if (!record) return []
    if (record.models !== undefined && record.models !== null && !Array.isArray(record.models)) {
      throw new Error("invalid provider model picks")
    }
    return (Array.isArray(record.models) ? record.models : [])
      .filter((id) => typeof id === "string" && id)
  } catch (error) {
    if (error?.code === "ENOENT") return []
    throw error
  }
}

function isSub2ApiAuthKey(key, record) {
  const providerId = meta(record, "providerId")
  const keyProvider = String(key).split("#", 1)[0]
  return keyProvider === ID || keyProvider.startsWith(`${ID}-`) ||
    (typeof providerId === "string" && (providerId === ID || providerId.startsWith(`${ID}-`)))
}

function preferredProviderId(group) {
  const candidates = [
    ...group.records.map(({ record }) => meta(record, "providerId")),
    ...group.records.map(({ key }) => String(key).split("#", 1)[0]),
  ]
  const valid = candidates.filter((value) => typeof value === "string" && PROVIDER_RE.test(value) &&
    value !== `${ID}-add` && (value === ID || value.startsWith(`${ID}-`)))
  return valid.find((value) => value === ID) ?? valid[0]
}

function nextSiteProviderId(used) {
  for (let slot = 1; slot < MAX_SITE_SLOTS; slot++) {
    const candidate = `${ID}-site-${String(slot).padStart(2, "0")}`
    if (!used.has(candidate)) return candidate
  }
  return ""
}

// Magpie creates one input per load and awaits each named export in turn.
// Scope by that object, never the directory: reloads must see the latest file.
const hostRegistrySnapshots = new WeakMap()
function siteRegistryForHost(input) {
  if (!hostRegistrySnapshots.has(input)) hostRegistrySnapshots.set(input, siteRegistry(input.directory))
  return hostRegistrySnapshots.get(input)
}

async function siteRegistry(directory) {
  const [all, plugins, config, journal] = await Promise.all([
    ...['plugin-auth.json', 'plugin-providers.json', 'providers.json'].map(name => registryDocument(directory, name)),
    readMigrationJournal(directory),
  ])
  const { foreign, listed } = externalProviderIds(plugins, config)
  const groups = new Map()
  const claimed = new Set()
  const extra = new Set()
  const hidden = new Set()
  for (const [key, record] of Object.entries(all)) {
    const site = authSite(record)
    const keyProvider = String(key).split('#', 1)[0]
    const declared = meta(record, 'providerId')
    // A provider id another plugin owns (plugin-providers.json) is never ours,
    // whatever its key looks like: a foreign account with a site field must
    // not be grouped into, served by or written over one of our providers.
    if (!site || !isSub2ApiAuthKey(key, record) || foreign.has(keyProvider) ||
        (nonEmpty(declared) && foreign.has(declared))) {
      extra.add(keyProvider)
      continue
    }
    // A migrated rival source stays in plugin-auth.json (the host has no
    // conditional delete or rename) but is hidden from grouping once the
    // journal records its migration. Signing out the canonical copy therefore
    // cannot resurrect it or promote it to a provider of its own.
    if (isMigratedSourceEntry(key, record, journal.sources[key])) {
      hidden.add(keyProvider)
      if (nonEmpty(declared)) hidden.add(declared)
      continue
    }
    if (keyProvider === ID || keyProvider.startsWith(`${ID}-`)) claimed.add(keyProvider)
    if (nonEmpty(declared) && (declared === ID || declared.startsWith(`${ID}-`))) claimed.add(declared)
    const group = groups.get(site) ?? { site, records: [] }
    group.records.push({ key, record })
    groups.set(site, group)
  }
  // An id our saved accounts already use is ours even when providers.json or
  // a route group names it before plugin-providers.json lists it.
  const used = new Set([...foreign, ...extra])
  for (const id of hidden) if (!claimed.has(id)) used.add(id)
  for (const id of listed) if (!claimed.has(id)) used.add(id)
  const ordered = [...groups.values()].sort((a, b) => {
    const aa = a.records.some((item) => item.key === ID) ? 0 : 1
    const bb = b.records.some((item) => item.key === ID) ? 0 : 1
    return aa - bb || a.site.localeCompare(b.site)
  })
  // Reserve established identities first. A new site can sort before a
  // persisted one and may share its slug, or even its hash suffix.
  const assigned = new Map()
  for (const group of ordered) {
    // A record saved under the temporary add key already belongs to the add
    // provider id by key prefix. Keep it there instead of moving the account
    // to a derived id: the host exposes no conditional rename, and leaving the
    // record associated avoids any delete race. A fresh add slot gets another
    // id below.
    const legacyAdd = group.records.length === 1 && group.records[0].key === `${ID}-add`
    if (legacyAdd && !used.has(`${ID}-add`)) {
      assigned.set(group, `${ID}-add`)
      used.add(`${ID}-add`)
      continue
    }
    const id = preferredProviderId(group)
    if (!id || used.has(id)) continue
    assigned.set(group, id)
    used.add(id)
  }
  const entries = ordered.map(group => {
    const providerId = assigned.get(group) ?? derivedProviderId(group.site, used)
    used.add(providerId)
    return { providerId, ...group }
  })
  const fixed = entries.slice()
  if (entries.length < MAX_SITE_SLOTS) {
    const preferred = !entries.length && !used.has(ID) ? ID : `${ID}-add`
    const providerId = used.has(preferred) ? nextSiteProviderId(used) : preferred
    if (providerId) {
      entries.push({ providerId, site: '', records: [], isAddSite: true })
      used.add(providerId)
    }
  }
  const result = entries.map(entry => ({ ...entry, all: fixed }))
  Object.defineProperty(result, 'used', { value: new Set(used), enumerable: false })
  return result
}

async function siteAtSlot(directory, slot) {
  if (typeof directory !== "string" || !directory) {
    return Number(slot) === 0 ? { providerId: ID, site: "", records: [], isAddSite: true, all: [] } : null
  }
  if (!Number.isInteger(Number(slot)) || Number(slot) < 0 || Number(slot) >= MAX_SITE_SLOTS) return null
  return (await siteRegistry(directory))[Number(slot)] ?? null
}

// Legacy accounts keyed under another provider prefix (for example
// sub2api#second after per-site derivation), or a bare rival id an older
// load derived for the same site, stay invisible to the host's provider id
// unless a copy exists under the chosen id. Copying under the account
// renewal lock is idempotent and readback-verified; the source is
// deliberately kept because the fixed host offers no conditional delete or
// rename (auth.remove is unconditional), so removing it could discard a
// concurrent sign-in. A nonsecret sidecar journal records the migration so
// a later canonical sign-out hides the source instead of resurrecting it.
function migrationTargets(providerId, sourceKey) {
  const prefix = String(sourceKey).split('#', 1)[0]
  const suffix = sourceKey.startsWith(`${prefix}#`) ? sourceKey.slice(prefix.length) : ''
  const targets = [suffix ? `${providerId}${suffix}` : providerId]
  const digest = createHash('sha256').update(sourceKey).digest('hex')
  targets.push(`${providerId}#${digest.slice(0, 8)}`)
  for (let n = 2; n < 100; n++) targets.push(`${providerId}#${digest.slice(0, 8)}-${n}`)
  return targets
}

async function migrateLegacySiteAuth(input, entry) {
  const client = input?.client?.auth
  if (!client || typeof client.lock !== 'function' || typeof client.set !== 'function') return
  if (!entry?.records?.length || !entry.providerId) return
  const rivals = entry.records.filter(({ key }) => String(key).split('#', 1)[0] !== entry.providerId)
  if (!rivals.length) return
  for (const { key: sourceKey, record } of rivals) {
    const identity = authIdentityOf(record)
    if (!identity) continue
    const targets = migrationTargets(entry.providerId, sourceKey)
    if (targets.includes(sourceKey)) continue
    try {
      await client.lock({ path: { id: sourceKey } }, async current => {
        if (!current || authSite(current) !== entry.site || !isSub2ApiAuthKey(sourceKey, current)) return
        if (JSON.stringify(current) !== JSON.stringify(record)) return
        if (!identityMatches(current, identity)) return
        // Another host may have migrated and signed out while this slot waited.
        const journal = await readMigrationJournal(input.directory)
        if (isMigratedSourceEntry(sourceKey, current, journal.sources[sourceKey])) return
        const body = { ...current, metadata: { ...(isObject(current.metadata) ? current.metadata : {}), providerId: entry.providerId } }
        for (const targetKey of targets) {
          const migration = { providerId: entry.providerId, targetKey, identity }
          if (!validMigrationEntry(sourceKey, migration)) throw new Error('Invalid migration record')
          let placed = false
          await client.lock({ path: { id: targetKey } }, async occupied => {
            if (occupied !== undefined) {
              const declared = meta(occupied, 'providerId')
              const canonical = nonEmpty(declared)
                ? declared === entry.providerId
                : String(targetKey).split('#', 1)[0] === entry.providerId
              if (canonical && sameAuthIdentity(occupied, current)) {
                placed = true
              }
              return
            }
            await client.set({ path: { id: targetKey }, body })
            await client.lock({ path: { id: targetKey } }, async saved => {
              if (JSON.stringify(saved) !== JSON.stringify(body)) return
              placed = true
            })
          })
          if (placed) {
            await updateMigrationJournal(input.directory, sourceKey, migration)
            return
          }
        }
      })
    } catch {
      throw new ApiError('invalid_registry', 'Cannot complete Sub2API migration safely.')
    }
  }
}

function entrySiteName(entry, providerId = entry?.providerId) {
  const records = Array.isArray(entry?.records) ? entry.records : []
  const canonical = records.filter((item) => isCanonicalRecord(item, providerId))
  const list = canonical.length ? canonical : records
  return list.map(({ record }) => meta(record, "siteName")).find(nonEmpty) || ""
}

function resolveSiteForSlot(value, fixedSite) {
  const site = fixedSite || normalizeSite(value)
  if (fixedSite && value !== undefined && value !== null && value !== "" && normalizeSite(value) !== fixedSite) {
    throw new ApiError("site_mismatch", "This provider is bound to a different Sub2API site.", { reason: "site_mismatch" })
  }
  return site
}

async function server(input, options = {}, slot = 0) {
  const directory = typeof input?.directory === "string" && input.directory ? input.directory : ""
  const registryEntries = directory ? await siteRegistryForHost(input) : [{ providerId: ID, site: "", records: [], isAddSite: true, all: [] }]
  const entry = registryEntries[Number(slot)]
  if (!entry) return {}
  await migrateLegacySiteAuth(input, entry)
  const syncFlights = new Map()
  const providerId = entry.providerId
  const fixedSite = entry.site
  const matchesSlot = auth => (!fixedSite || authSite(auth) === fixedSite) &&
    (!meta(auth, 'providerId') || meta(auth, 'providerId') === providerId)
  const fixedSiteName = entrySiteName(entry, providerId)
  let runtimeProvider = null
  const promptsForSite = (prompts) => fixedSite ? prompts.filter((prompt) => prompt.key !== "site") : prompts
  let signingIn = false
  const conflict = () => new ApiError('site_changed', 'Sub2API 站点或账号已更改，请重新加载后再试。')
  const authClient = input?.client?.auth
  const lockAccount = typeof authClient?.lock === 'function'
    ? (fn) => authClient.lock({ path: { id: providerId } }, fn)
    : undefined
  const saveAccount = async (updated, base) => {
    if (typeof authClient?.set !== 'function') return false
    const write = async () => {
      try { await authClient.set({ path: { id: providerId }, body: updated }); return true } catch { return false }
    }
    if (typeof authClient.lock !== 'function') return write()
    let ran = false, saved = false
    try {
      await authClient.lock({ path: { id: providerId } }, async stored => {
        ran = true
        if (!stored) return
        if (base && sessionState(stored) !== sessionState(base)) return
        try { await authClient.set({ path: { id: providerId }, body: updated }); saved = true } catch {}
      })
    } catch { return false }
    if (!ran) return write()
    return saved
  }
  // One provider per site: every account of a site — another panel user, a
  // key-only account, a second key — lands on the provider id that site
  // already has. The host saves an authorize result under result.provider
  // with a fresh account key, so joining never overwrites an account.
  const currentSlot = async (expectedSite = null) => {
    if (!directory) return { current: entry, latest: null }
    const latest = await siteRegistry(directory)
    const current = latest.find(item => item.providerId === providerId)
    const belongs = ({ key, record }) => {
      const declared = meta(record, 'providerId')
      if (nonEmpty(declared)) {
        if (declared === providerId) return true
        return hasEquivalentCanonicalCopy(current, { key, record }, providerId)
      }
      return key.split('#', 1)[0] === providerId || Boolean(fixedSite)
    }
    if (!current || !current.records.every(belongs)) throw conflict()
    if (fixedSite) {
      if (current.site !== fixedSite) throw conflict()
    } else {
      // The initial add slot (sub2api on an empty host) is bound to the first
      // site saved under its provider id during this host load. It may add
      // more accounts for that same site, but must not switch to another site
      // or accept records saved under its own id by a rival site group.
      if (current.site) {
        if (expectedSite !== null && expectedSite !== current.site) throw conflict()
      }
      if (latest.some(item => item !== current && item.records.some(({ key }) =>
        key.split('#', 1)[0] === providerId))) throw conflict()
    }
    return { current, latest }
  }
  const targetProviderFor = (latest, site, existing) => {
    if (fixedSite) return providerId
    if (existing) return existing.providerId
    if (providerId === ID) return providerId
    const used = latest?.used instanceof Set
      ? latest.used
      : new Set((latest ?? registryEntries).map(item => item.providerId))
    return derivedProviderId(site, used)
  }
  const beginSignIn = async value => {
    const site = resolveSiteForSlot(value, fixedSite)
    const { current, latest } = await currentSlot(site)
    const existing = latest?.find(item => item.site && item.site === site)
    const currentForSite = existing ?? current
    const target = targetProviderFor(latest, site, existing)
    return {
      site,
      before: currentForSite.records,
      name: entrySiteName(currentForSite, target),
      target,
      shared: siteSharedPolicyFromRecords(currentForSite.records, site, target),
    }
  }
  const unchangedStartRecords = (before, current) => before.every(item =>
    current.some(latest => latest.key === item.key && JSON.stringify(latest.record) === JSON.stringify(item.record)))
  const revalidateSignIn = async start => {
    const { latest } = await currentSlot(start.site)
    const existing = latest?.find(item => item.site && item.site === start.site)
    if (!unchangedStartRecords(start.before, existing?.records ?? [])) throw conflict()
    const target = targetProviderFor(latest, start.site, existing)
    if (target !== start.target) throw conflict()
    return target
  }
  const completeSignIn = async (start, auth, protocol, signal) => {
    const result = await authorizeUse(start.site, auth, protocol, { signal })
    const targetProvider = await revalidateSignIn(start)
    signal?.throwIfAborted?.()
    if (!fixedSite) result.provider = targetProvider
    result.metadata.providerId = targetProvider
    if (runtimeProvider && fixedSite) runtimeProvider.name = siteLabel(start.site, result.metadata.siteName)
    return result
  }
  return {
    config(config) {
      config.provider ??= {}
      const existing = config.provider[providerId]
      if (!existing) {
        config.provider[providerId] = {
          name: fixedSite ? siteLabel(fixedSite, fixedSiteName) : LABEL,
          npm: "@ai-sdk/openai-compatible",
          api: fixedSite ? `${apiBase(fixedSite)}` : "https://sub2api.invalid/v1",
          models: {},
        }
      } else if (fixedSite && existing.api === "https://sub2api.invalid/v1") {
        // The id used to be the add-only sentinel: give the real site its
        // name and API while keeping every other user-chosen field.
        existing.name = siteLabel(fixedSite, fixedSiteName)
        existing.api = apiBase(fixedSite)
      }
      runtimeProvider = config.provider[providerId]
    },

      auth: {
        provider: providerId,
        icon: SUB2API_ICON,
        single: false,
        same(a, b) {
          return sameAuthIdentity(a, b)
        },
      methods: [
        {
          type: "api",
          keyless: true,
          label: "Sub2API 站点账号",
          prompts: promptsForSite(PROMPTS),
          async ask(inputs) {
            const answers = isObject(inputs) ? inputs : {}
            if (!fixedSite && !nonEmpty(answers.site)) return PROMPT_BY_KEY.site
            if (answers.siteName === undefined) return SITE_NAME_PROMPT
            if (!nonEmpty(answers.email) || !String(answers.email).includes("@")) return PROMPT_BY_KEY.email
            if (!nonEmpty(answers.password)) return PROMPT_BY_KEY.password
            if (answers.operation !== undefined && operationChoice(answers.operation) !== "read") return PROMPT_BY_KEY.operation
            if (answers.operation === undefined) return PROMPT_BY_KEY.operation
            if (!PROTOCOLS.has(answers.protocol)) return PROMPT_BY_KEY.protocol
            return null
          },
          async authorize(inputs, { signal } = {}) {
            if (signingIn) return { type: 'failed', error: conflict().message }
            signingIn = true
            try {
              inputs = structuredClone(inputs)
              const start = await beginSignIn(inputs?.site)
              const { site } = start
              const siteName = String(inputs?.siteName ?? "").trim()
              if (siteName.length > 120 || /[\u0000-\u001f\u007f]/.test(siteName)) {
                throw new ApiError("invalid_input", "站点名称无效。", { reason: "invalid_input" })
              }
              if (operationChoice(inputs?.operation) !== "read") return { type: "failed", error: "Only read-only API key synchronization is supported." }
              const protocol = protocolChoice(inputs?.protocol)
              const auth = await login(site, inputs?.email, inputs?.password, { signal })
              applySiteSharedPolicy(auth.metadata, start, inputs, site)
              const chosenName = siteName || start.name
              if (chosenName) auth.metadata.siteName = chosenName
              else delete auth.metadata.siteName
              return await completeSignIn(start, auth, protocol, signal)
            } catch (error) {
              return { type: "failed", error: safeMessage(error) }
            } finally { signingIn = false }
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Sub2API 访问令牌（AT）",
          prompts: promptsForSite(AT_PROMPTS),
          async ask(inputs) {
            const answers = isObject(inputs) ? inputs : {}
            if (!fixedSite && !nonEmpty(answers.site)) return AT_PROMPT_BY_KEY.site
            if (answers.siteName === undefined) return SITE_NAME_PROMPT
            if (!nonEmpty(answers.accessToken)) return AT_PROMPT_BY_KEY.accessToken
            if (answers.refreshToken === undefined) return AT_PROMPT_BY_KEY.refreshToken
            if (!PROTOCOLS.has(answers.protocol)) return AT_PROMPT_BY_KEY.protocol
            if (answers.usagePath === undefined) return AT_PROMPT_BY_KEY.usagePath
            if (answers.checkinSite === undefined) return AT_PROMPT_BY_KEY.checkinSite
            if (answers.checkinStatusPath === undefined) return AT_PROMPT_BY_KEY.checkinStatusPath
            if (answers.checkinClaimPath === undefined) return AT_PROMPT_BY_KEY.checkinClaimPath
            return null
          },
          async authorize(inputs, { signal } = {}) {
            if (signingIn) return { type: 'failed', error: conflict().message }
            signingIn = true
            try {
              inputs = structuredClone(inputs)
              const start = await beginSignIn(inputs?.site)
              const { site } = start
              const accessToken = String(inputs?.accessToken ?? "").trim()
              if (!accessToken) throw new ApiError("invalid_input", "Access token is required.", { reason: "invalid_input" })
              const refreshToken = String(inputs?.refreshToken ?? "").trim()
              let auth = {
                type: "api",
                key: "",
                metadata: {
                  site, accessToken, ...(refreshToken ? { refreshToken } : {}),
                  ...(inputs?.legacyGptMigration === true ? { legacyGptMigration: true } : {}),
                },
              }
              applySiteSharedPolicy(auth.metadata, start, inputs, site)
              const me = await authenticatedRequest(auth, "/api/v1/auth/me", { signal })
              auth = me.auth
              const user = isObject(me?.data) ? me.data : {}
              const email = nonEmpty(user.email) ? user.email : (nonEmpty(user.username) ? user.username : site)
              auth.metadata.email = email
              if (user.id !== undefined && user.id !== null) auth.metadata.userId = user.id
              if (nonEmpty(user.username)) auth.metadata.username = user.username
              const siteName = String(inputs?.siteName ?? "").trim()
              if (siteName.length > 120 || /[\u0000-\u001f\u007f]/.test(siteName)) {
                throw new ApiError("invalid_input", "站点名称无效。", { reason: "invalid_input" })
              }
              const chosenName = siteName || start.name
              if (chosenName) auth.metadata.siteName = chosenName
              else delete auth.metadata.siteName
              return await completeSignIn(start, auth, protocolChoice(inputs?.protocol), signal)
            } catch (error) {
              return { type: "failed", error: safeMessage(error) }
            } finally { signingIn = false }
          },
        },
        {
          type: "api",
          // The key is one of the method's own prompts (apiKey), so magpie
          // must not ask for it again as a separate personal-key field: a
          // non-keyless api method's typed key never reaches authorize().
          keyless: true,
          label: "API Key 直连",
          prompts: promptsForSite(DIRECT_PROMPTS),
          async ask(inputs) {
            const answers = isObject(inputs) ? inputs : {}
            if (!fixedSite && !nonEmpty(answers.site)) return DIRECT_PROMPTS[0]
            if (answers.siteName === undefined) return SITE_NAME_PROMPT
            if (!nonEmpty(answers.apiKey)) return DIRECT_PROMPTS.find(prompt => prompt.key === "apiKey")
            if (answers.accountName === undefined) return DIRECT_PROMPTS.find(prompt => prompt.key === "accountName")
            if (!PROTOCOLS.has(answers.protocol)) return DIRECT_PROMPTS.find(prompt => prompt.key === "protocol")
            if (answers.modelsPath === undefined) return DIRECT_PROMPTS.find(prompt => prompt.key === "modelsPath")
            return null
          },
          async authorize(inputs, { signal } = {}) {
            if (signingIn) return { type: 'failed', error: conflict().message }
            signingIn = true
            try {
              inputs = structuredClone(inputs)
              const start = await beginSignIn(inputs?.site)
              const secret = typeof inputs?.apiKey === "string" ? inputs.apiKey.trim() : ""
              if (!secret || /\s|[*<>]/.test(secret) || /\.{3,}|…/.test(secret)) {
                throw new ApiError("invalid_input", "API Key 无效。", { reason: "invalid_input" })
              }
              const siteName = String(inputs?.siteName ?? "").trim()
              const accountName = String(inputs?.accountName ?? "").trim()
              if ([siteName, accountName].some(value => value.length > 120 || /[\u0000-\u001f\u007f]/.test(value))) {
                throw new ApiError("invalid_input", "显示名称无效。", { reason: "invalid_input" })
              }
              const customModels = String(inputs?.modelsPath ?? "").trim()
              const inheritedModels = nonEmpty(start.shared?.modelsPath) ? start.shared.modelsPath : ""
              let modelsPath = "/v1/models"
              let customModelsPath = ""
              if (customModels) {
                modelsPath = normalizeEndpointPath(start.site, customModels)
                customModelsPath = modelsPath
              } else if (inheritedModels) {
                modelsPath = inheritedModels
                customModelsPath = inheritedModels
              }
              const base = {
                site: start.site,
                protocol: protocolChoice(inputs?.protocol),
                authMode: "api-key",
                directKeyDigest: secretDigest(secret),
                apiKeyId: "active",
                keyLabel: nonEmpty(accountName) ? accountName : "API Key 直连",
                email: nonEmpty(accountName) ? accountName : "API Key 直连",
                ...(siteName || start.name ? { siteName: siteName || start.name } : {}),
                ...(accountName ? { accountName } : {}),
              }
              applySiteSharedPolicy(base, start, inputs, start.site)
              if (customModelsPath) base.modelsPath = modelsPath
              else delete base.modelsPath
              const auth = { type: "api", key: secret, metadata: base }
              const headers = modelHeadersOf(auth)
              const models = await request(start.site, modelsPath, { token: secret, format: "openai", signal, headers, rootRelative: Boolean(customModelsPath) })
              if (!Array.isArray(models)) throw new Error("invalid model list")
              const safeModels = models.map(item => ({ id: item?.id, name: item?.name })).filter(item => nonEmpty(item.id))
              if (!safeModels.length) throw new ApiError("no_valid_key", "该 Key 没有可用模型。", { reason: "no_valid_key" })
              const targetProvider = await revalidateSignIn(start)
              signal?.throwIfAborted?.()
              base.providerId = targetProvider
              const catalog = catalogFromSources([{ items: safeModels, npm: protocolNpm(base.protocol), keyId: "active" }], { apiUrl: apiBase(start.site) })
              rememberRoutes(auth, catalog.routes)
              return { type: "success", key: secret, ...(!fixedSite ? { provider: targetProvider } : {}), metadata: { ...base, modelRoutes: catalog.routes } }
            } catch (error) {
              return { type: "failed", error: safeMessage(error) }
            } finally { signingIn = false }
          },
        },
      ],

      async loader(getAuth) {
        const record = await getAuth()
        const initial = matchesSlot(record) ? record : null
        let baseURL = ""
        try { baseURL = apiBase(siteOf(initial)) } catch {}
        const initialKey = savedApiKeys(initial)[0]?.key ?? ""
        return {
          baseURL,
          apiKey: initialKey,
          async fetch(input, init = {}) {
            const auth = await getAuth()
            if (!matchesSlot(auth)) return badTarget()
            const site = siteOf(auth)
            if (!site) return badTarget("sub2api_site_missing", "Sub2API 站点缺失，请重新登录")
            return runModelRequest({ input, init, site, auth })
          },
        }
      },

      async usage(getAuth, provider, { signal } = {}) {
        const auth = await getAuth()
        if (!matchesSlot(auth)) return { error: conflict().message, windows: [] }
        let usageAccounts
        if (directory && isKeyOnlyAuth(auth)) {
          try {
            // Read the site's current records rather than the load-time
            // snapshot: an account added in this host process still shares
            // its providerAccount label in usage.jsonl.
            const latest = await siteRegistry(directory)
            const current = latest.find(item => item.providerId === providerId)
            if (current && (!fixedSite || current.site === fixedSite)) {
              usageAccounts = current.records.map(({ record }) => record)
            }
          } catch {}
          if (!usageAccounts) usageAccounts = entry.records.map(({ record }) => record)
        }
        return usageOnce(auth, {
          signal, provider, usagePath: directory ? join(directory, 'usage.jsonl') : '',
          usageProviderId: providerId, usageAccounts, lock: lockAccount, save: saveAccount,
        })
      },

      async checkin(getAuth, _provider, { signal } = {}) {
        const auth = await getAuth()
        if (!matchesSlot(auth)) return { outcome: 'failed', message: conflict().message }
        return checkinOnce(auth, {
          signal, lock: lockAccount, save: saveAccount,
        })
      },
    },

    provider: {
      id: providerId,
      async models(provider, { auth, signal } = {}) {
        if (!auth || !matchesSlot(auth)) return {}
        const site = siteOf(auth), protocol = protocolChoice(meta(auth, "protocol"))
        if (!site) throw new Error("Sub2API 站点缺失，请重新登录")
        let keys = savedApiKeys(auth), effectiveAuth = auth
        let authoritativeKeyCatalog = true
        if (hasPanelAuth(auth)) {
          const synced = await syncPanelKeys(auth, { signal, lock: lockAccount, save: saveAccount, flights: syncFlights })
          authoritativeKeyCatalog = synced.authoritative === true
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
          const metadata = isObject(auth?.metadata) ? auth.metadata : {}
          const headers = modelHeadersOf(auth)
          let modelsPath = "/v1/models", modelsRootRelative = false
          if (nonEmpty(metadata.modelsPath)) {
            try {
              modelsPath = normalizeEndpointPath(site, metadata.modelsPath)
              modelsRootRelative = true
            } catch {}
          }
          const discovery = await discoverModelSources(site, keys, protocol, {
            signal, headers, modelsPath, rootRelative: modelsRootRelative,
          })
          if (!discovery.complete || !discovery.sources.length) throw new Error("model discovery incomplete")
          const sources = discovery.sources
          const legacyIds = await providerKeptModelIds(directory, providerId)
          const catalog = catalogFromSources(sources, {
            apiUrl: apiBase(site), groupPreference: preferredGroupsOf(effectiveAuth), legacyIds,
          })
          // A successful, valid empty catalog is authoritative. A non-empty
          // source that yielded no valid model IDs is a schema failure, and a
          // partial key discovery is never allowed to clear the old catalog.
          const nonemptySource = sources.some(source => Array.isArray(source.items) && source.items.length > 0)
          if (!catalog.models) {
            if (nonemptySource || !authoritativeKeyCatalog) throw new Error("model catalog contained no valid models")
            return {}
          }
          rememberRoutes(effectiveAuth, catalog.routes)
          return catalog.models
        } catch {
          throw new Error("Sub2API 模型列表读取失败")
        }
      },
    },
  }
}

export default async function Sub2APIPlugin(input, options) {
  return server(input, options, 0)
}

export const _internal = {
  protocolChoice, operationChoice, protocolNpm, protocolForAuth, protocolFromUrl,
  modelRequest, runModelRequest, selectRouteForRequest, parseNamespacedApiId,
  savedApiKeys, catalogFromSources, safeMessage, MODEL_DEFAULTS,
  normalizeResponsesRequest, siteRegistry, siteAtSlot, ownPluginSpec, server,
  authAliasMatches, authIdentityOf, identityMatches, readMigrationJournal, updateMigrationJournal,
}
