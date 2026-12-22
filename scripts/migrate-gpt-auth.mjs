#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 只迁移已经拿到完整控制面证据的站点。没有可验证 Key/余额/签到契约的站点
// 必须继续留在 GPT 插件，不能因为“看起来像 Sub2API”就自动转换。
const SITE_SPECS = {
  xingchi: {
    root: 'https://api.xingchiapi.com', provider: 'sub2api-xingchi',
    userAgent: 'codex_cli_rs/0.177.4 (Linux; x86_64)',
    checkinFormat: 'panel', status: '/api/v1/user/checkin', claim: '/api/v1/user/checkin',
  },
  openminds: {
    root: 'https://openminds.one', provider: 'sub2api-openminds',
    userAgent: 'opencode/2.5.0',
    checkinFormat: 'claim', status: '/claim/api/status', claim: '/claim/api/daily',
  },
  jarvisai: {
    root: 'https://jarvisai.to', provider: 'sub2api-jarvisai',
    userAgent: 'opencode/2.5.0',
    checkinFormat: 'perks', status: '/perks/api/status', claim: '/perks/api/checkin',
  },
  agi: {
    root: 'https://api.duduplus.cv', provider: 'sub2api-agi',
    userAgent: 'opencode/2.5.0', checkinFormat: 'none',
  },
  keyruo: {
    root: 'https://api.keyruo.com', provider: 'sub2api-keyruo',
    userAgent: 'codex_cli_rs/0.177.4 (Linux; x86_64)', checkinFormat: 'none',
  },
  'apikey-casa': {
    root: 'https://apikey.casa', provider: 'sub2api-apikey-casa',
    userAgent: 'opencode/2.5.0',
    checkinFormat: 'redeem', status: '/api/v1/redeem/checkin', claim: '/api/v1/redeem/checkin',
  },
}

const BLOCKED_SITES = Object.freeze({
  omniai: '只读核对时模型、余额和签到接口均返回 403，暂未确认可迁移契约。',
})
const args = process.argv.slice(2)
const argValue = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const configDir = argValue('--config-dir') ?? process.env.MAGPIE_CONFIG_DIR ?? '/data/magpie/config'
const apply = args.includes('--apply')
const inputPath = argValue('--input') ?? join(configDir, 'plugin-auth.json')
const outputPath = argValue('--output') ?? inputPath
const providersPath = argValue('--providers') ?? join(configDir, 'providers.json')
const settingsPath = argValue('--settings') ?? join(configDir, 'settings.json')

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {} }
function candidateSiteFor(key, record) {
  const metadataSite = record?.metadata?.site
  if (typeof metadataSite === 'string' && (SITE_SPECS[metadataSite] || BLOCKED_SITES[metadataSite])) return metadataSite
  if (SITE_SPECS[key] || BLOCKED_SITES[key]) return key
  const base = key.split('#', 1)[0]
  return SITE_SPECS[base] || BLOCKED_SITES[base] ? base : ''
}
function siteFor(key, record) {
  const site = candidateSiteFor(key, record)
  return SITE_SPECS[site] ? site : ''
}
function numberId(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}
function safeHeaderMap(value) {
  const out = {}
  for (const [name, raw] of Object.entries(object(value))) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue
    if (/^(authorization|cookie|host|content-length|proxy-authorization|x-api-key)$/i.test(name)) continue
    if (typeof raw !== 'string' || /[\r\n\u0000]/.test(raw) || raw.length > 512) continue
    out[name] = raw
  }
  return out
}
function keyRecords(metadata, primaryKey) {
  const groups = object(metadata.groupKeys)
  const records = []
  for (const [group, key] of Object.entries(groups)) {
    if (typeof key !== 'string' || !key || /\s/.test(key)) continue
    const id = numberId(group)
    if (id === null) continue
    records.push({
      id, key, usable: true, unlimited: true, remaining: 0,
      groupId: id, platform: 'openai', ...(key === primaryKey ? { active: true } : {}),
    })
  }
  if (!records.length && typeof primaryKey === 'string' && primaryKey) {
    records.push({ id: 'active', key: primaryKey, usable: true, unlimited: true, remaining: 0, platform: 'openai', active: true })
  }
  return records
}
function modelRoutes(metadata, records) {
  const groups = object(metadata.modelGroups)
  const keyIds = new Set(records.map((record) => String(record.id)))
  const routes = {}
  for (const [model, group] of Object.entries(groups)) {
    const groupId = numberId(group)
    if (!groupId || !keyIds.has(String(groupId))) continue
    routes[model] = { id: model, npm: '@ai-sdk/openai', keys: [String(groupId)] }
  }
  return routes
}
function convert(sourceKey, source) {
  const site = siteFor(sourceKey, source)
  const spec = SITE_SPECS[site]
  if (!spec) return null
  const oldMetadata = object(source.metadata)
  const panelMetadata = {
    ...oldMetadata,
    ...(typeof source.panelToken === 'string' && source.panelToken ? { accessToken: source.panelToken } : {}),
    ...(typeof source.refresh === 'string' && source.refresh ? { refreshToken: source.refresh } : {}),
  }
  const primaryKey = typeof source.key === 'string' && source.key
    ? source.key
    : typeof source.access === 'string' && source.access ? source.access : ''
  const records = keyRecords(panelMetadata, primaryKey)
  const primary = records.find((record) => record.key === primaryKey) ?? records[0]
  const routes = modelRoutes(panelMetadata, records)
  const suffix = sourceKey.startsWith(`${site}#`) ? sourceKey.slice(site.length) : ''
  const targetKey = `${spec.provider}${suffix}`
  const metadata = {
    ...panelMetadata,
    site: spec.root,
    providerId: spec.provider,
    protocol: 'responses',
    apiPlatform: 'openai',
    userAgent: spec.userAgent,
    usagePath: '/api/v1/user/profile',
    usageStatsPath: '/api/v1/usage/dashboard/stats',
    usageUnit: 'USD',
    checkinFormat: spec.checkinFormat,
    ...(spec.status ? { checkinStatusPath: spec.status } : {}),
    ...(spec.claim ? { checkinClaimPath: spec.claim } : {}),
    ...(records.length ? { apiKeys: records } : {}),
    ...(primary ? { apiKeyId: primary.id } : {}),
    ...(Object.keys(routes).length ? { modelRoutes: routes } : {}),
  }
  delete metadata.baseURL
  delete metadata.baseUrl
  delete metadata.url
  const requestHeaders = safeHeaderMap(oldMetadata.requestHeaders)
  if (Object.keys(requestHeaders).length) metadata.requestHeaders = requestHeaders
  else delete metadata.requestHeaders
  return {
    targetKey,
    value: { ...source, type: 'api', key: primaryKey || primary?.key || '', metadata },
    site, provider: spec.provider, modelRouteCount: Object.keys(routes).length, keyCount: records.length,
  }
}

const all = JSON.parse(await readFile(inputPath, 'utf8'))
const converted = []
const skipped = []
const migratedSourceKeys = new Set()
for (const [key, record] of Object.entries(all)) {
  const candidate = candidateSiteFor(key, record)
  const result = convert(key, record)
  if (result) {
    converted.push({ sourceKey: key, ...result })
    migratedSourceKeys.add(key)
    continue
  }
  if (candidate && BLOCKED_SITES[candidate]) {
    skipped.push({ sourceKey: key, site: candidate, reason: BLOCKED_SITES[candidate] })
  }
}
const next = { ...all }
for (const item of converted) {
  next[item.targetKey] = item.value
  delete next[item.sourceKey]
}
const sites = [...new Set(converted.map((item) => item.site))].sort()
const providerMap = Object.fromEntries([...new Set(converted.map((item) => item.site))].map((site) => [site, SITE_SPECS[site].provider]))
function rewriteTree(value) {
  if (typeof value === 'string') {
    for (const [site, provider] of Object.entries(providerMap)) {
      if (value.startsWith(`${site}/`)) return `${provider}/${value.slice(site.length + 1)}`
    }
    return value
  }
  if (Array.isArray(value)) return value.map(rewriteTree)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteTree(item)]))
  return value
}
async function readJsonIfPresent(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null }
}
const providers = await readJsonIfPresent(providersPath)
const settings = await readJsonIfPresent(settingsPath)
const rewrittenProviders = providers ? rewriteTree(providers) : null
const rewrittenSettings = settings ? { ...settings } : null
if (rewrittenSettings) {
  if (Array.isArray(rewrittenSettings.usageOrder)) rewrittenSettings.usageOrder = rewrittenSettings.usageOrder.map((value) => SITE_SPECS[value] ? SITE_SPECS[value].provider : rewriteTree(value))
  if (rewrittenSettings.pluginCheckins && typeof rewrittenSettings.pluginCheckins === 'object') {
    rewrittenSettings.pluginCheckins = Object.fromEntries(Object.entries(rewrittenSettings.pluginCheckins).map(([key, value]) => [
      SITE_SPECS[key] ? SITE_SPECS[key].provider : key, value,
    ]))
  }
  if (Array.isArray(rewrittenSettings.checkinOff)) rewrittenSettings.checkinOff = rewrittenSettings.checkinOff.map((value) => {
    if (typeof value !== 'string') return value
    return value.split('|').map((part) => SITE_SPECS[part] ? SITE_SPECS[part].provider : part).join('|')
  })
}
async function writeAtomic(path, value) {
  const temporary = `${path}.migrate-tmp-${process.pid}`
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  const { rename } = await import('node:fs/promises')
  await rename(temporary, path)
}
const summary = {
  apply, inputPath, outputPath, providersPath, settingsPath, migratedRecords: converted.length, sites,
  providers: [...new Set(converted.map((item) => item.provider))].sort(),
  skippedRecords: skipped,
  routeFiles: { providers: Boolean(rewrittenProviders), settings: Boolean(rewrittenSettings) },
  records: converted.map(({ sourceKey, targetKey, site, provider, keyCount, modelRouteCount }) => ({ sourceKey, targetKey, site, provider, keyCount, modelRouteCount })),
}
process.stdout.write(JSON.stringify(summary) + '\n')
if (apply) {
  await writeAtomic(outputPath, next)
  if (rewrittenProviders) await writeAtomic(providersPath, rewrittenProviders)
  if (rewrittenSettings) await writeAtomic(settingsPath, rewrittenSettings)
}
