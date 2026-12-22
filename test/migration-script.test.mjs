import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const script = new URL('../scripts/migrate-gpt-auth.mjs', import.meta.url)

async function fixtureDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'sub2api-gpt-migration-'))
  const auth = {
    xingchi: {
      type: 'api', key: 'xingchi-primary',
      metadata: {
        site: 'xingchi', accessToken: 'xingchi-at', refreshToken: 'xingchi-rt',
        groupKeys: { 3: 'xingchi-primary' }, modelGroups: { 'gpt-6.1-sol': 3 },
      },
    },
    omniai: {
      type: 'api', key: 'omniai-primary',
      metadata: {
        site: 'omniai', accessToken: 'omniai-at', refreshToken: 'omniai-rt',
        groupKeys: { 4: 'omniai-primary' }, modelGroups: { 'gpt-6.1-sol': 4 },
      },
    },
  }
  const providers = {
    groups: [{ id: 'auto-gpt-6-1-sol', members: ['xingchi/gpt-6.1-sol', 'omniai/gpt-6.1-sol'] }],
    providers: [],
  }
  const settings = { usageOrder: ['xingchi', 'omniai'], pluginCheckins: { xingchi: true, omniai: true } }
  await writeFile(join(directory, 'plugin-auth.json'), JSON.stringify(auth))
  await writeFile(join(directory, 'providers.json'), JSON.stringify(providers))
  await writeFile(join(directory, 'settings.json'), JSON.stringify(settings))
  return { directory, auth, providers, settings }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

test('GPT migration dry-run reports blocked OmniAI and does not modify production files', async () => {
  const { directory, auth } = await fixtureDirectory()
  try {
    const result = await run('node', [script.pathname, '--config-dir', directory])
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.migratedRecords, 1)
    assert.deepEqual(summary.sites, ['xingchi'])
    assert.equal(summary.skippedRecords.length, 1)
    assert.equal(summary.skippedRecords[0].site, 'omniai')
    assert.deepEqual(await readJson(join(directory, 'plugin-auth.json')), auth)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('GPT migration apply rewrites only the approved site and its active routes', async () => {
  const { directory } = await fixtureDirectory()
  try {
    const result = await run('node', [script.pathname, '--config-dir', directory, '--apply'])
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.apply, true)
    const auth = await readJson(join(directory, 'plugin-auth.json'))
    assert.equal(auth.xingchi, undefined)
    assert.equal(auth['sub2api-xingchi'].metadata.site, 'https://api.xingchiapi.com')
    assert.equal(auth.omniai.metadata.site, 'omniai')
    assert.equal(auth['sub2api-xingchi'].metadata.checkinFormat, 'panel')
    assert.equal(auth['sub2api-xingchi'].metadata.usagePath, '/api/v1/user/profile')
    assert.equal(auth['sub2api-xingchi'].metadata.usageStatsPath, '/api/v1/usage/dashboard/stats')
    assert.equal(auth['sub2api-xingchi'].metadata.apiKeys[0].groupId, 3)

    const providers = await readJson(join(directory, 'providers.json'))
    assert.deepEqual(providers.groups[0].members, ['sub2api-xingchi/gpt-6.1-sol', 'omniai/gpt-6.1-sol'])
    const settings = await readJson(join(directory, 'settings.json'))
    assert.deepEqual(settings.usageOrder, ['sub2api-xingchi', 'omniai'])
    assert.deepEqual(settings.pluginCheckins, { 'sub2api-xingchi': true, omniai: true })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
