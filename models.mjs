export const MODEL_DEFAULTS = {
  limit: { context: 200000, output: 8192 },
  tool_call: true,
  reasoning: true,
}

const BLOCKED_IDS = new Set(["__proto__", "constructor", "prototype"])
const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0
const MARKER = "@sub2api:"

function encodeId(value) {
  return encodeURIComponent(String(value))
}

function groupToken(source) {
  if (source.groupId !== undefined && source.groupId !== null) return `g${encodeId(source.groupId)}`
  return `k${encodeId(source.keyId ?? "active")}`
}

function labelText(value) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
    : ""
}

function groupLabel(entry) {
  if (entry.groupName) return `分组 ${entry.groupName}`
  if (entry.groupId !== undefined && entry.groupId !== null) return `分组 ${entry.groupId}`
  if (entry.keyIds.length) return `Key ${entry.keyIds[0]}`
  return "分组"
}

function itemValue(item) {
  if (!item || typeof item !== "object" || typeof item.id !== "string") return null
  const id = item.id.trim()
  if (!id || BLOCKED_IDS.has(id)) return null
  const context = [item.context_length, item.context_window].find(positive)
  const output = [item.max_output_tokens, item.max_tokens].find(positive)
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id
  return { id, name, context, output }
}

function mergeItem(current, next) {
  if (!current) return next
  const realNames = [current.name, next.name]
    .filter((name) => typeof name === "string" && name && name !== current.id && name !== next.id)
    .sort()
  return {
    id: current.id,
    name: realNames[0] ?? current.id,
    context: positive(current.context) && positive(next.context)
      ? Math.max(current.context, next.context)
      : positive(current.context) ? current.context : next.context,
    output: positive(current.output) && positive(next.output)
      ? Math.max(current.output, next.output)
      : positive(current.output) ? current.output : next.output,
  }
}

function buildCatalog(sources, options = {}) {
  const namespaced = options.namespace !== false
  const groups = new Map()
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || !Array.isArray(source.items) || typeof source.npm !== "string") continue
    const token = groupToken(source)
    for (const raw of source.items) {
      const item = itemValue(raw)
      if (!item) continue
      if (!groups.has(item.id)) groups.set(item.id, new Map())
      const byGroup = groups.get(item.id)
      if (!byGroup.has(token)) {
        byGroup.set(token, {
          groupId: source.groupId,
          groupName: labelText(source.groupName),
          npm: source.npm,
          item: null,
          keyIds: new Set(),
        })
      }
      const entry = byGroup.get(token)
      if (!entry.groupName) entry.groupName = labelText(source.groupName)
      entry.item = mergeItem(entry.item, item)
      if (typeof source.keyId === "number" || typeof source.keyId === "string") entry.keyIds.add(String(source.keyId))
    }
  }

  const upstreamIds = [...groups.keys()].sort()
  const used = new Set()
  const models = Object.create(null)
  const routes = Object.create(null)

  for (const upstreamId of upstreamIds) {
    const entries = [...groups.get(upstreamId).entries()]
      .map(([token, entry]) => ({ token, ...entry, keyIds: [...entry.keyIds].sort() }))
      .sort((a, b) => a.token.localeCompare(b.token))
    for (const entry of entries) {
      const group = entry.token
      const chosenKey = entry.keyIds[0]
      const apiToken = group.startsWith("g") && chosenKey ? `${group}:k${encodeId(chosenKey)}` : group
      const apiId = namespaced ? `${upstreamId}${MARKER}${apiToken}` : upstreamId
      const exposedId = entries.length === 1 ? upstreamId : apiId
      if (used.has(exposedId) || BLOCKED_IDS.has(exposedId)) continue
      used.add(exposedId)
      const item = entry.item
      const displayName = entries.length > 1 ? `${item.name} \u00b7 ${groupLabel(entry)}` : item.name
      const model = {
        id: exposedId,
        name: displayName,
        limit: {
          context: positive(item.context) ? item.context : MODEL_DEFAULTS.limit.context,
          output: positive(item.output) ? item.output : MODEL_DEFAULTS.limit.output,
        },
        capabilities: {
          temperature: true,
          toolcall: true,
          reasoning: true,
          input: { text: true },
          output: { text: true },
        },
        tool_call: true,
        reasoning: true,
      }
      if (typeof options.apiUrl === "string" && options.apiUrl) {
        model.api = { id: apiId, url: options.apiUrl, npm: entry.npm }
      }
      Object.defineProperty(models, exposedId, { value: model, enumerable: true, configurable: true, writable: true })
      const route = {
        id: upstreamId,
        npm: entry.npm,
        keys: entry.keyIds,
      }
      Object.defineProperty(routes, apiId, { value: route, enumerable: true, configurable: true, writable: true })
    }
  }

  return {
    models: Object.keys(models).length ? models : null,
    routes,
  }
}

export function catalogFromSources(sources, options = {}) {
  return buildCatalog(sources, options)
}

export function modelsFromSources(sources, options = {}) {
  return buildCatalog(sources, options).models
}

export function modelsFromList(payload, options = {}) {
  const data = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : null
  if (!data) return null
  return modelsFromSources([{
    items: data,
    npm: options.npm || "@ai-sdk/openai-compatible",
    keyId: options.keyId,
  }], { ...options, namespace: false })
}
