import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { digest, parseRollout } from '../lib/rollout.mjs'
import { ledger, record } from '../lib/ledger.mjs'
import { scanner } from '../lib/scan.mjs'
import { modelPricer } from '../lib/price.mjs'
import { startService } from '../lib/service.mjs'
import { event, meta, record as usageRecord, sandbox, time } from './fixtures.mjs'

const t0 = Date.parse('2026-03-24T08:00:00.000Z')
const iso = ms => new Date(ms).toISOString()
const done = (type, start, end, extra = {}) => event('event_msg', {
  type: 'item_completed', turn_id: 'turn-1', started_at_ms: start, completed_at_ms: end,
  item: { type, ...extra },
})
const extra = model => event('response_item', { type: 'trae_extra_info', id: 'tei_1', extra_info: { model } })

test('times per model call from item_completed and token_usage_record, resolving served via endpoint', async () => {
  const t1 = t0 + 3000, t2 = t0 + 8000
  const lines = [
    meta(),
    event('event_msg', { type: 'task_started', turn_id: 'turn-1', started_at: Math.floor(t0 / 1000) }, iso(t0)),
    event('turn_context', { turn_id: 'turn-1', model: 'Seed-2.2-Turbo', model_provider: 'trae', model_backend_variant: 'max', effort: 'high' }, iso(t0 + 500)),
    usageRecord('resp_1', { model_identity: { model: 'Seed-2.2-Turbo', model_provider: 'trae', model_backend_variant: 'max' } }, iso(t1)),
    extra('ep-seed-a'),
    done('Reasoning', t0 + 2000, t0 + 2300, { content: [{ type: 'summary_text', text: 'x'.repeat(5000) }] }),
    done('AgentMessage', t0 + 2300, t1 - 10),
    done('CommandExecution', t1 + 50, t0 + 4600, { id: 'c1' }),
    usageRecord('resp_2', { model_identity: { model: 'Seed-2.2-Turbo', model_provider: 'trae', model_backend_variant: 'max' } }, iso(t2)),
    extra('ep-seed-a'),
    done('Reasoning', t0 + 5600, t0 + 6000),
    done('CommandExecution', t2 + 100, t2 + 300),
    event('event_msg', { type: 'task_complete', turn_id: 'turn-1', duration_ms: 9000, time_to_first_token_ms: 1500 }, iso(t0 + 9500)),
  ]
  const session = await parseRollout(lines)
  assert.equal(session.calls.length, 2)
  const [c1, c2] = session.calls
  assert.equal(c1.model, 'Seed-2.2-Turbo__max')
  assert.equal(c1.served, 'Seed-2.2-Turbo')
  assert.equal(c1.ms, t1 - (t0 + 500))
  assert.equal(c1.ttft_ms, (t0 + 2000) - (t0 + 500))
  assert.equal(c2.ms, t2 - (t0 + 4600))
  assert.equal(c2.ttft_ms, (t0 + 5600) - (t0 + 4600))
  assert.deepEqual(session.endpoints, { 'ep-seed-a': 'Seed-2.2-Turbo' })
  assert.ok(!JSON.stringify(session.calls).includes('summary_text'))

  // Pure tool-call reply: Reasoning block closes 2s before usage record.
  const lines2 = [
    meta(),
    event('event_msg', { type: 'task_started', turn_id: 'turn-1' }, iso(t0)),
    event('turn_context', { turn_id: 'turn-1', model: 'Kimi-K3.2-Flash' }, iso(t0 + 100)),
    usageRecord('resp_9', { model_identity: { model: 'Kimi-K3.2-Flash' } }, iso(t0 + 4300)),
    done('Reasoning', t0 + 2100, t0 + 2110),
  ]
  const [only] = (await parseRollout(lines2)).calls
  assert.equal(only.ms, 4200)
  assert.equal(only.ttft_ms, 2000)
  assert.equal(only.served, 'Kimi-K3.2-Flash')
})

test('scanner resolves served model across sessions for fallback deployments', async t => {
  const home = await mkdtemp(join(tmpdir(), 'magpie-enrich-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'sessions', '2026', '03', '24')
  await mkdir(dir, { recursive: true })
  const a = [meta(), usageRecord('r1', { model_identity: { model: 'Kimi-K3.2-Flash', modelProviderId: 'trae' } }), extra('ep-known')].join('\n')
  const b = [meta('thread-b'), event('turn_context', { turn_id: 'turn-b', model: 'Auto', model_provider: 'trae' }),
    event('token_usage_record', { thread_id: 'thread-b', turn_id: 'turn-b', response_id: 'rb', model_identity: { model: 'Auto', modelProviderId: 'trae' }, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }, time),
    event('response_item', { type: 'trae_extra_info', extra_info: { model: 'ep-known' } }, time)].join('\n')
  await writeFile(join(dir, 'rollout-a.jsonl'), a)
  await writeFile(join(dir, 'rollout-b.jsonl'), b)
  const { sessions } = await scanner(home)()
  const sa = sessions.find(s => s.id === 'thread-a'), sb = sessions.find(s => s.id === 'thread-b')
  assert.equal(sa.calls[0].served, 'Kimi-K3.2-Flash')
  assert.equal(sb.calls[0].served, 'Kimi-K3.2-Flash')
  assert.equal(sb.calls[0].baseModel, 'Auto')
  const row = record(sb.id, sb.calls[0])
  assert.equal(row.model, 'Auto')
  assert.equal(row.served, 'Kimi-K3.2-Flash')
  assert.ok(!('endpoint' in row))
})

test('ledger posts served, timing and cost, omits reasoning on timed wire rows, and matches legacy receipts', async t => {
  const sessions = [{
    id: 's1', calls: [
      { rid: 'r-new', t: time, turn: 't1', model: 'Seed-2.2-Turbo__max', baseModel: 'Seed-2.2-Turbo', served: 'Seed-2.2-Turbo', ms: 4200, ttft_ms: 1800, reasoning: 40, in: 100, out: 200, cache_read: undefined, cache_write: undefined, total: 300 },
      { rid: 'r-untimed', t: time, turn: 't1', model: 'Seed-2.2-Turbo', baseModel: 'Seed-2.2-Turbo', served: 'Seed-2.2-Turbo', ms: 0, ttft_ms: -5, reasoning: 10, in: 50, out: 20, total: 70 },
    ],
  }]
  let posted = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    posted = JSON.parse(body)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ records: posted.map((r, i) => ({ index: i, rid: r.rid, status: 'accepted' })) }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  t.after(() => server.close())

  const dir = await mkdtemp(join(tmpdir(), 'magpie-ledger-enrich-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const result = await ledger(dir, port, async call => call.rid === 'r-new' ? 0.012345 : undefined)(sessions)
  assert.equal(result.accepted, 2)
  assert.equal(posted[0].model, 'Seed-2.2-Turbo')
  assert.equal(posted[0].req, 'Seed-2.2-Turbo__max')
  assert.equal(posted[0].served, 'Seed-2.2-Turbo')
  assert.equal(posted[0].ms, 4200)
  assert.equal(posted[0].ttft_ms, 1800)
  assert.equal(posted[0].cost, 0.012345)
  assert.ok(!('reasoning' in posted[0]))
  assert.ok(!('first_text_ms' in posted[0]))
  assert.equal(posted[1].reasoning, 10)
  assert.ok(!('ms' in posted[1]) && !('ttft_ms' in posted[1]) && !('cost' in posted[1]))

  // Seed a legacy receipt (original field order and digest) for r-new: must not be flagged as changed or reposted.
  posted = []
  const legacy = { t: time, rid: 'legacy-1', agent: 'traecli', provider: 'trae', session: 's1',
    model: 'Seed-2.2-Turbo__max', req: 'Seed-2.2-Turbo__max', effort: undefined, in: 100, out: 200,
    reasoning: 40, cache_read: undefined, cache_write: undefined, status: 200 }
  await writeFile(join(dir, `receipts-${port}.json`), JSON.stringify({ 'legacy-1': digest(legacy) }))
  const s2 = [{ id: 's1', calls: [{ ...sessions[0].calls[0], rid: 'legacy-1' }] }]
  const again = await ledger(dir, port)(s2)
  assert.equal(again.confirmed, 1)
  assert.equal(again.changed, 0)
  assert.equal(again.pending, 0)
  assert.equal(posted.length, 0)
})

test('desktop records keep legacy shape without served or timings', () => {
  const row = record('s1', { rid: 'd1', t: time, model: 'GLM-5.4', ms: 1000, ttft_ms: 500, served: 'GLM-5.4', in: 10, out: 5, total: 15 }, true, 0.5)
  assert.equal(row.agent, 'trae-desktop')
  assert.equal(row.model, 'GLM-5.4')
  assert.ok(!('served' in row) && !('ms' in row) && !('ttft_ms' in row))
  assert.equal(row.cost, 0.5)
})

test('modelPricer matches maker list prices with date pins, tiers and cache rates without guessing other variants', async t => {
  const home = await mkdtemp(join(tmpdir(), 'magpie-price-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await writeFile(join(home, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'Seed-2.2-Turbo', config_name: 'doubao-seed-2.2-turbo' },
    { slug: 'GLM-5.3', config_name: 'glm-5.3' },
  ] }))
  const catalog = {
    volcengine: { models: {
      'doubao-seed-2-2-turbo-261215': { cost: { input: 0.4, output: 2, cache_read: 0.04, cache_write: 0.5 } },
      'doubao-seed-2-1-pro-260628': { cost: { input: 1, output: 5 } },
    } },
    moonshotai: { models: {
      'kimi-k3.2-flash': { cost: { input: 0.3, output: 1.2, cache_read: 0.006 } },
      'kimi-k3.2-flash-highspeed': { cost: { input: 3, output: 12 } },
    } },
    zai: { models: {
      'glm-5.3-flash': { cost: { input: 0.15, output: 0.5 } },
      'glm-5.3': { cost: { input: 1, output: 4, cache_read: 0.2, tiers: [{ tier: { type: 'context', size: 200000 }, input: 2, output: 8, cache_read: 0.4 }] } },
    } },
  }
  const priceOf = modelPricer(home, async () => catalog)
  const seedCost = await priceOf({ baseModel: 'Seed-2.2-Turbo', model: 'Seed-2.2-Turbo__max', in: 100_000, out: 10_000, cache_read: 50_000, cache_write: 20_000 })
  assert.ok(Math.abs(seedCost - (100000 * 0.4 + 10000 * 2 + 50000 * 0.04 + 20000 * 0.5) / 1e6) < 1e-9)
  const kimi = await priceOf({ baseModel: 'Kimi-K3.2-Flash', model: 'Kimi-K3.2-Flash__max', in: 100_000, out: 10_000, cache_read: 20_000 })
  assert.ok(Math.abs(kimi - (100000 * 0.3 + 10000 * 1.2 + 20000 * 0.006) / 1e6) < 1e-9)
  // glm-5.3 must not borrow glm-5.3-flash's price; base rate below 200k prompt, tier rate above.
  const glmBase = await priceOf({ baseModel: 'GLM-5.3', model: 'GLM-5.3', in: 10_000, out: 10_000 })
  assert.ok(Math.abs(glmBase - 50000 / 1e6) < 1e-9)
  const glmTier = await priceOf({ baseModel: 'GLM-5.3', model: 'GLM-5.3', in: 250_000, out: 10_000 })
  assert.ok(Math.abs(glmTier - (250000 * 2 + 10000 * 8) / 1e6) < 1e-9)
  const missing = await priceOf({ baseModel: 'Nonexistent-Model', model: 'Nonexistent-Model', in: 100, out: 100 })
  assert.equal(missing, undefined)
  const noCatalog = modelPricer(home, async () => undefined)
  assert.equal(await noCatalog({ baseModel: 'Kimi-K3.2-Flash', model: 'Kimi-K3.2-Flash', in: 1, out: 1 }), undefined)
})

test('syncCost option defaults to true and omits cost from service sync when disabled', async t => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.magpie.options.syncCost, true)
  const { home, cli } = await sandbox(t)
  const batches = []
  const gw = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const batch = JSON.parse(body)
    batches.push(batch)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ records: batch.map((r, i) => ({ index: i, rid: r.rid, status: 'accepted' })) }))
  }).listen(0, '127.0.0.1')
  await once(gw, 'listening')
  t.after(() => gw.close())
  const service = await startService(join(home, 'cfg-off'), {
    port: 0, gatewayPort: gw.address().port, cliHome: cli, sync: true, syncCost: false, intervalSeconds: 3600,
  })
  try {
    for (let i = 0; i < 100 && !batches.length; i++) await new Promise(r => setTimeout(r, 25))
    assert.ok(batches.length > 0)
    for (const row of batches.flat()) assert.equal('cost' in row, false)
  } finally {
    await service.close()
  }
})
