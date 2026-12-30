import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, copyFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseRollout } from '../lib/rollout.mjs'
import { record as report } from '../lib/ledger.mjs'
import { scanner } from '../lib/scan.mjs'
import { day, summarize } from '../lib/stats.mjs'
import { sandbox, meta, context, usage, record, snapshot, event, time } from './fixtures.mjs'

test('normal calls, replayed snapshots and a missing 201874-token completion', async () => {
  const lost = usage(137874, 64000)
  const session = await parseRollout([meta(), context(), meta(), record(), snapshot(100),
    snapshot(100, { info: { last_token_usage: { ...usage(0, 0), total_tokens: 100 }, total_token_usage: { total_tokens: 100 } } }),
    snapshot(201974, { info: { last_token_usage: lost, total_token_usage: { total_tokens: 201974 } } }),
    record('resp_5', { thread_token_usage: { total_tokens: 200 } }), snapshot(202074), snapshot(202074), snapshot(202200)])
  assert.deepEqual(session.calls.map(r => [r.total, r.snapshot]), [[100, false], [201874, true], [100, false]])
  assert.equal(session.invalid, 0)
  assert.equal(session.project, 'repo')
  assert.equal(session.calls[0].model, 'Kimi-K3.2-Flash__max')
  assert.equal(session.calls[1].effort, 'high')
  assert.equal(JSON.stringify(session).includes('DO NOT COPY'), false)
})

test('response numbers restart across turns and file paths are not request identities', async () => {
  const lines = [meta(), context(), record(), record(), context('second'), record('resp_2', { turn_id: 'second' })]
  const first = await parseRollout(lines)
  const second = await parseRollout(['', 'broken', ...lines])
  assert.equal(new Set(first.calls.map(r => r.rid)).size, 2)
  assert.deepEqual(first.calls, second.calls)
  assert.equal(second.invalid, 1)
})

test('batched context, cache accounting, reasoning and non-Max identity', async () => {
  const session = await parseRollout([meta(), '{"_trae_batch":{"index":0},' + context().slice(1),
    record('resp_1', { usage: { ...usage(), cached_input_tokens: 45, cache_creation_input_tokens: 15 },
      model_identity: { model: 'Kimi-K3.2-Flash', modelBackendVariant: null, modelProviderId: 'trae' } })])
  const row = report(session.id, session.calls[0])
  assert.equal(row.model, 'Kimi-K3.2-Flash')
  assert.equal(row.in, 30)
  assert.equal(row.effort, 'high')
  assert.equal(row.in + row.cache_read + row.cache_write + row.out, 100)
  assert.equal(row.reasoning, 4)
  assert.ok(!('cost' in row || 'project' in row || 'turn' in row))
})

test('malformed events, foreign providers and fork parent calls do not enter the ledger', async () => {
  const session = await parseRollout([meta(), context(), record('a', { thread_id: 'parent' }),
    record('b', { model_identity: { modelProviderId: 'magpie', model: 'other' } }), snapshot(100),
    record('c', { usage: { ...usage(), cached_input_tokens: 200 } }), record('d', {}, 'bad-time'),
    event('response_item', { type: 'message', content: [record()] }), '{}', 'bad', record('e')])
  assert.equal(session.calls.length, 1)
  assert.equal(session.invalid, 3)
  assert.equal(session.excluded, 2)
})

test('file refresh handles partial JSONL, archives, duplicate copies and exclusions', async t => {
  const { cli, path, folder } = await sandbox(t)
  const scan = scanner(cli)
  const first = await scan()
  assert.equal(first.sessions[0].calls.length, 3)
  assert.equal(first.report.recovered, 1)
  assert.deepEqual(await scan(), first)
  const next = record('resp_4')
  await appendFile(path, next.slice(0, -8))
  assert.equal((await scan()).report.invalid, 1)
  await appendFile(path, next.slice(-8) + '\n')
  await mkdir(join(cli, 'archived_sessions'))
  const archived = join(cli, 'archived_sessions', 'rollout-sample.jsonl')
  await copyFile(path, archived)
  await mkdir(join(folder, 'x.artifacts'))
  await copyFile(path, join(folder, 'x.artifacts', 'rollout-tool.jsonl'))
  const both = await scan()
  assert.equal(both.report.files, 2)
  assert.equal(both.report.duplicates, 4)
  assert.equal(both.sessions[0].calls.length, 4)
  await rename(path, path + '.lock')
  assert.deepEqual((await scan()).sessions[0].calls, both.sessions[0].calls)
  assert.equal((await scanner(cli, ['thread-a'])()).sessions.length, 0)
  await writeFile(archived, '')
  assert.deepEqual((await scan()).sessions, [])
})

test('filters by call date, model and project without splitting whole-session credits', async () => {
  const other = '2026-03-26T08:00:00Z'
  const session = await parseRollout([meta(), context(), record(), record('resp_5', {
    model_identity: { model: 'Seed-2.2-Turbo', modelProviderId: 'trae' } }, other)])
  session.credits = 9746
  const view = query => summarize([session], new URLSearchParams(query), new Date(other))
  assert.equal(view('period=today').total.count, 1)
  assert.equal(view('period=today').total.priced, 0)
  assert.equal(view('period=all').total.credits, 9746)
  assert.equal(view('period=all').total.pricedTokens, 200)
  assert.ok(view('period=all').models.every(m => m.credits == null))
  session.calls[1].model = session.calls[0].model
  assert.equal(view('period=all').models[0].credits, 9746)
  assert.equal(view('period=all').models[0].pricedTokens, 200)
  session.calls[1].model = 'Seed-2.2-Turbo'
  assert.equal(view('period=all').total.turns, 1)
  assert.equal(view('period=7d').total.total, 200)
  assert.equal(view('model=Seed-2.2-Turbo').rows[0].partial, true)
  assert.equal(view('q=missing').total.sessions, 0)
  assert.equal(view(`from=${day(time)}&to=${day(time)}&q=REPO`).total.sessions, 1)
  assert.equal(view('session=thread-a').detail.rows[0].model, 'Seed-2.2-Turbo')
  assert.equal(view('session=thread-a').detail.rows[0].read, undefined)
  assert.equal(view('page=300').page, 1)
})
