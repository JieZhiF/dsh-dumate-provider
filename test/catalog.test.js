/**
 * Tests for the 2.0.0 host additions: the live model catalog, the dynamic
 * model switches, the real daily grant, and the connection fence.
 *
 * No network and no DSH: the catalog fetch is injected, the store reads a
 * throwaway state file, and the fence is driven by plain request objects.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { fallbackCatalog, fetchCatalog, isInternalModel, toCatalogEntry } from '../src/catalog.js'
import { CatalogService } from '../src/catalog-service.js'
import { CheckinService } from '../src/checkin.js'
import { createRejection } from '../src/fence.js'
import { Store } from '../src/store.js'

// ── catalog projection ───────────────────────────────────────────────────────
test('toCatalogEntry takes limits, modalities and the thinking mode from the upstream row', () => {
  const entry = toCatalogEntry({
    id: 'bg-pro',
    modalities: { input: ['text', 'image', 'video'] },
    limit: { input: 262_144, output: 65_536 },
    thinking: { mode: 'switchable', levels: ['low', 'high'], default_effort: 'high' },
  })
  assert.equal(entry.id, 'bg-pro')
  assert.equal(entry.name, 'bg-pro')
  assert.equal(entry.context, 262_144)
  assert.equal(entry.maxOutput, 65_536)
  assert.equal(entry.vision, true)
  assert.equal(entry.video, true)
  assert.equal(entry.thinking, 'switchable')
  assert.deepEqual(entry.levels, ['low', 'high'])
  assert.equal(entry.defaultEffort, 'high')
  assert.equal(entry.inputs, 'text+image+video')
})

test('toCatalogEntry falls back to conservative defaults for missing fields', () => {
  const entry = toCatalogEntry({ id: 'plain' })
  assert.equal(entry.vision, false)
  assert.equal(entry.video, false)
  assert.equal(entry.context, 200_000)
  assert.equal(entry.maxOutput, 32_768)
  assert.equal(entry.thinking, 'never')
  assert.deepEqual(entry.levels, [])
  assert.equal(entry.defaultEffort, '')
})

test('isInternalModel filters routing helpers and non-chat entries, not chat models', () => {
  for (const id of ['llm-mock', 'model-routing', 'model-routing3', 'model-reason-summary', 'model-wiki', 'model-tm-abc',
    'model-artifact-validate', 'model-ppt-validate', 'model-meeting-notes', 'model-aiassist', 'model-gui-use',
    'dumate-image-1', 'qianfan-ocr', 'qwen3-embedding', 'qwen3-reranker', 'tmp12-x']) {
    assert.equal(isInternalModel(id), true, id)
  }
  for (const id of ['bg-pro', 'deepseek-v41-flash', 'kimi-k3', 'dm-auto-model/text.L1', 'model-text', 'qwen3.8-max']) {
    assert.equal(isInternalModel(id), false, id)
  }
})

test('the fallback catalog still carries the frozen list in the live shape', () => {
  const rows = fallbackCatalog()
  assert.equal(rows.length, 22)
  assert.equal(rows.every(row => row.thinking === 'never' && Array.isArray(row.levels) && typeof row.inputs === 'string'), true)
})

test('fetchCatalog reads the gateway list, filters internal ids, and reports HTTP or payload failures', async () => {
  const http = await import('node:http')
  let mode = 'ok'
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/gateway/apis/v1/models')
    assert.equal(req.headers.authorization, 'Bearer tok')
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [
        { id: 'bg-pro', modalities: { input: ['text', 'image'] }, limit: { input: 1000, output: 100 }, thinking: { mode: 'switchable', levels: ['low'] } },
        { id: 'model-routing', modalities: { input: ['text'] } },
      ] }))
    } else if (mode === 'bad') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ nope: true }))
    } else {
      res.writeHead(500)
      res.end('boom')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const ok = await fetchCatalog('tok', { base })
    assert.equal(ok.ok, true)
    assert.deepEqual(ok.models.map(m => m.id), ['bg-pro'])
    assert.equal(ok.models[0].vision, true)
    assert.equal(ok.models[0].thinking, 'switchable')

    mode = 'bad'
    const bad = await fetchCatalog('tok', { base })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /unexpected payload/)

    mode = '500'
    const http500 = await fetchCatalog('tok', { base })
    assert.equal(http500.ok, false)
    assert.match(http500.error, /HTTP 500/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

// ── CatalogService cache ─────────────────────────────────────────────────────
function fakeCatalog(models) {
  return { ok: true, models }
}

test('CatalogService fetches once, serves the cache, and force refetches', async () => {
  let calls = 0
  const rows = [{ id: 'm1' }, { id: 'm2' }]
  const service = new CatalogService({ fetchCatalog: async () => { calls += 1; return fakeCatalog(rows) } })
  assert.equal((await service.list('t')).length, 2)
  assert.equal(calls, 1)
  assert.equal(service.fetched, true)
  assert.equal((await service.list('t')).length, 2)
  assert.equal(calls, 1, 'a fresh catalog is not refetched')
  await service.list('t', { force: true })
  assert.equal(calls, 2)
})

test('CatalogService keeps the last good catalog on failure and does not retry within the backoff', async () => {
  let calls = 0
  let answer = fakeCatalog([{ id: 'm1' }])
  const service = new CatalogService({ fetchCatalog: async () => { calls += 1; return answer } })
  await service.list('t')
  answer = { ok: false, error: 'model catalog: HTTP 502' }
  const kept = await service.list('t', { force: true })
  assert.equal(kept[0].id, 'm1', 'a transient failure must not empty the picker')
  assert.equal(service.lastError, 'model catalog: HTTP 502')
  await service.list('t')
  assert.equal(calls, 2, 'a failure is not retried on every call')
})

test('CatalogService never adopts an empty catalog as the live one', async () => {
  let answer = fakeCatalog([{ id: 'm1' }])
  const service = new CatalogService({ fetchCatalog: async () => answer })
  await service.list('t')
  answer = { ok: true, models: [] }
  const kept = await service.list('t', { force: true })
  assert.equal(kept[0].id, 'm1')
  assert.equal(service.fetched, true)
})

test('CatalogService starts from the fallback and marks it unfetched', async () => {
  const service = new CatalogService({ fetchCatalog: async () => ({ ok: false, error: 'down' }) })
  assert.equal(service.models.length, 22)
  assert.equal(service.fetched, false)
  const rows = await service.list('t')
  assert.equal(rows.length, 22, 'a host that never reached the gateway still offers the fallback')
  assert.equal(service.fetched, false)
})

// ── dynamic model switches ───────────────────────────────────────────────────
test('Store keeps a switch for a model the frozen list never knew', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dumate-store-'))
  try {
    const file = path.join(dir, 'state.json')
    await writeFile(file, JSON.stringify({ models: { 'bg-pro': false, 'bg-other': true } }))
    const store = new Store({ file })
    await store.load()
    assert.equal(store.modelEnabled('bg-pro'), false)
    assert.equal(store.modelEnabled('bg-other'), true, 'true is the default and stays implicit')
    assert.deepEqual(store.enabledModels([{ id: 'bg-pro' }, { id: 'bg-other' }]), ['bg-other'])
    assert.equal(store.enabledModels().length, 22, 'no catalog falls back to the frozen ids')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── daily grant ──────────────────────────────────────────────────────────────
function checkinWith(status) {
  const account = { id: 'a1', name: 't', cookie: 'x', checkin: {} }
  const store = { state: { accounts: [account], runs: [] }, update(fn) { fn(this.state) } }
  const service = new CheckinService({ store, api: { checkinStatus: async () => status } })
  return { account, service }
}

test('inspect reads the total and the remaining grant from the upstream prose', async () => {
  const { account, service } = checkinWith({
    ok: true, todayDone: true, streak: 3, totalPoints: 900,
    entranceText: '每日签到双端领 500 积分',
    issuedToast: '今日已领取 200 积分，前往 PC 端可再领取 300 积分',
  })
  const result = await service.inspect(account)
  assert.equal(result.dailyGrant, 500)
  assert.equal(result.dailyRemaining, 300)
  assert.equal(account.checkin.dailyGrant, 500)
  assert.equal(account.checkin.dailyRemaining, 300)
})

test('inspect subtracts what this side took when the toast names no remaining clause', async () => {
  const { account, service } = checkinWith({
    ok: true, todayDone: true, streak: 1, totalPoints: 500,
    entranceText: '每日签到双端领 500 积分',
    issuedToast: '今日已领取 200 积分',
  })
  const result = await service.inspect(account)
  assert.equal(result.dailyGrant, 500)
  assert.equal(result.dailyRemaining, 300)
})

test('inspect reports zero remaining once the PC side also claimed its share', async () => {
  const { account, service } = checkinWith({
    ok: true, todayDone: true, streak: 1, totalPoints: 1000,
    entranceText: '每日签到双端领 500 积分',
    issuedToast: '今日已领取 500 积分，可再领取 0 积分',
  })
  const result = await service.inspect(account)
  assert.equal(result.dailyRemaining, 0)
})

// ── connection fence ─────────────────────────────────────────────────────────
const loopback = { headers: { host: '127.0.0.1:53035', origin: 'http://127.0.0.1:53035' }, url: '/api/dumate-provider/state', method: 'GET', socket: { fake: true } }

test('the fence hands connection.admit a ConnectionTrustRequest, not the raw request', () => {
  let seen
  const rejection = createRejection(() => ({
    admit(request) {
      seen = request
      return {}
    },
  }))
  assert.equal(rejection(loopback), undefined)
  assert.equal(seen.url instanceof URL, true)
  assert.equal(seen.url.href, 'http://127.0.0.1:53035/api/dumate-provider/state')
  assert.equal(seen.method, 'GET')
  assert.equal(seen.transport, 'http')
  assert.equal(seen.socket, loopback.socket)
  assert.equal(seen.headers, loopback.headers)
})

test('a host verdict is returned whole with its status and reason', () => {
  const rejection = createRejection(() => ({ admit: () => ({ rejection: 401 }) }))
  assert.deepEqual(rejection(loopback), { status: 401, source: 'connection', reason: 'host-rejected' })
})

test('a throwing admit falls back to the structural fence instead of refusing everything', () => {
  const events = []
  const rejection = createRejection(() => ({
    admit() {
      throw new Error('cannot get property "connection.authentication" without inject')
    },
  }), event => events.push(event))
  assert.equal(rejection(loopback), undefined, 'a same-origin loopback request still passes')
  const crossSite = { ...loopback, headers: { ...loopback.headers, 'sec-fetch-site': 'cross-site' } }
  const refused = rejection(crossSite)
  assert.equal(refused.status, 403)
  assert.equal(refused.source, 'structural')
  assert.equal(refused.reason, 'cross-site')
  assert.equal(events.some(event => event.reason === 'host-unavailable'), true)
})
