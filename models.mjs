export const MODEL_DEFAULTS = {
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

function preferenceText(entry) {
  if (typeof entry === "number" && Number.isFinite(entry)) return String(entry)
  return typeof entry === "string" ? entry.trim() : ""
}

function normalizedPreference(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const text = preferenceText(entry)
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

function preferenceRank(entry, preference) {
  if (!preference.length) return -1
  const names = [entry.groupName, entry.groupId === undefined || entry.groupId === null ? "" : String(entry.groupId)]
    .filter((name) => typeof name === "string" && name)
  for (let index = 0; index < preference.length; index++) {
    if (names.includes(preference[index])) return index
  }
  return -1
}

function buildCatalog(sources, options = {}) {
  const namespaced = options.namespace !== false
  const preference = normalizedPreference(options.groupPreference)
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
  const legacyIds = new Set(
    Array.isArray(options.legacyIds) ? options.legacyIds
      : options.legacyIds instanceof Set ? [...options.legacyIds] : []
  )
  const models = Object.create(null)
  const routes = Object.create(null)

  const addModel = (exposedId, apiId, upstreamId, item, npm, keyIds, displayName) => {
    if (used.has(exposedId) || BLOCKED_IDS.has(exposedId)) return
    used.add(exposedId)
    const limit = {}
    if (positive(item.context)) limit.context = item.context
    if (positive(item.output)) limit.output = item.output
    const model = {
      id: exposedId,
      name: displayName,
      ...(Object.keys(limit).length ? { limit } : {}),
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
      model.api = { id: apiId, url: options.apiUrl, npm }
    }
    Object.defineProperty(models, exposedId, { value: model, enumerable: true, configurable: true, writable: true })
    Object.defineProperty(routes, apiId, {
      value: { id: upstreamId, npm, keys: keyIds },
      enumerable: true, configurable: true, writable: true,
    })
  }

  for (const upstreamId of upstreamIds) {
    const entries = [...groups.get(upstreamId).entries()]
      .map(([token, entry]) => ({ token, ...entry, keyIds: [...entry.keyIds].sort() }))
      .map((entry) => ({ ...entry, rank: preferenceRank(entry, preference) }))
      .sort((a, b) => {
        const ar = a.rank < 0 ? Number.MAX_SAFE_INTEGER : a.rank
        const br = b.rank < 0 ? Number.MAX_SAFE_INTEGER : b.rank
        return ar - br || a.token.localeCompare(b.token)
      })
    // Same-protocol groups merge into one clean model id: the request router
    // walks every key in group preference order and falls back on failure.
    // Groups serving different protocols keep the per-group namespace so each
    // route keeps a unique id and its own protocol.
    const mergeGroups = !namespaced || new Set(entries.map((entry) => entry.npm)).size === 1
    if (mergeGroups) {
      let item = null
      const keyIds = []
      const items = []
      for (const entry of entries) {
        if (!entry.item) continue
        items.push(entry.item)
        item = mergeItem(item, entry.item)
        for (const id of entry.keyIds) if (!keyIds.includes(id)) keyIds.push(id)
      }
      if (!item) continue
      // Keep the smallest window any candidate group reports: a request too
      // large for the preferred group would fail there before failing over.
      // Groups that report no window stay unknown so Magpie can fall back to
      // models.dev instead of pinning them to an invented default.
      const knownContexts = items.map((entryItem) => entryItem.context).filter(positive)
      const knownOutputs = items.map((entryItem) => entryItem.output).filter(positive)
      item = { ...item }
      if (knownContexts.length) item.context = Math.min(...knownContexts)
      else delete item.context
      if (knownOutputs.length) item.output = Math.min(...knownOutputs)
      else delete item.output
      addModel(upstreamId, upstreamId, upstreamId, item, entries[0].npm, keyIds, item.name)
      const legacyPrefix = `${upstreamId}${MARKER}`
      for (const legacyId of legacyIds) {
        if (typeof legacyId !== "string" || !legacyId.startsWith(legacyPrefix)) continue
        const token = legacyId.slice(legacyPrefix.length)
        if (!/^(?:g[A-Za-z0-9._-]+:k[A-Za-z0-9._-]+|k[A-Za-z0-9._-]+)$/.test(token)) continue
        const matchingEntry = entries.find((entry) => {
          const tokens = entry.token.startsWith("g")
            ? entry.keyIds.map((keyId) => `${entry.token}:k${encodeId(keyId)}`)
            : [entry.token, ...entry.keyIds.map((keyId) => `k${encodeId(keyId)}`)]
          return tokens.includes(token)
        })
        if (!matchingEntry) continue
        const displayName = `${matchingEntry.item.name} · ${groupLabel(matchingEntry)}`
        addModel(legacyId, legacyId, upstreamId, matchingEntry.item, matchingEntry.npm, keyIds, displayName)
      }
      continue
    }
    for (const entry of entries) {
      const group = entry.token
      const chosenKey = entry.keyIds[0]
      const apiToken = group.startsWith("g") && chosenKey ? `${group}:k${encodeId(chosenKey)}` : group
      const apiId = `${upstreamId}${MARKER}${apiToken}`
      const item = entry.item
      const displayName = `${item.name} \u00b7 ${groupLabel(entry)}`
      addModel(apiId, apiId, upstreamId, item, entry.npm, entry.keyIds, displayName)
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
