import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { emptyTurns } from '../lib/credits.mjs'
import { desktopRow, desktopSource, parseCompletion, readDesktopLogs } from '../lib/desktop.mjs'
import { record } from '../lib/ledger.mjs'
import { sandbox } from './fixtures.mjs'

const id = 'a'.repeat(24), message = 'b'.repeat(24)
const turn = { id, message, t: '2026-03-24T00:00:00.000Z' }
const log = `2026-03-24T08:00:00.000+08:00 [info] [trae-chat-core] [stream-diagnostics][done] done finalized stream ${JSON.stringify({ sessionId: id, userMessageId: message, transformedStatus: 'canceled' })}`
const bill = { session_id: message, user_input_preview: 'PRIVATE', model_name: 'Seed-2.2-Turbo', credits_float: 5.54,
  extra_info: { input_token: 496697, output_token: 968, cache_read_token: 0, cache_write_token: 0 } }

test('units match Magpie for K/M/B and simplified and traditional Chinese', async () => {
  const source = await readFile(new URL('../ui/format.js', import.meta.url), 'utf8')
  const fmt = runInNewContext(source + '\nformatToken')
  assert.deepEqual([999, 1000, 99999, 100000, 1000000, 10000000, 353880299, 1e9].map(x => fmt(x, false, 'zh')), ['999', '1.0K', '100.0K', '100K', '1.0M', '10M', '354M', '1.00B'])
  assert.equal(fmt(353880299, true, 'zh'), '3.54 亿')
  assert.equal(fmt(8091446, true, 'zh-CN'), '809.1 万')
  assert.equal(fmt(3988296, true, 'zh-TW'), '398.8 萬')
  assert.equal(fmt(100000000, true, 'zh-Hant'), '1 億')
  assert.equal(fmt(100000000, true, 'en'), '100M')
  assert.equal(fmt(undefined, false, 'en'), '未知')
})

test('only exclude completed empty tasks with an exact reference count', () => {
  const session = { calls: [{ turn: 'a' }, { turn: 'a' }], turns: ['a','b','c'].map(id => ({ id, complete: true })) }
  assert.deepEqual(emptyTurns(session, 3), [1, 2])
  assert.deepEqual(emptyTurns(session, 4), [])
  assert.deepEqual(emptyTurns({ ...session, incomplete: true }, 3), [])
  assert.deepEqual(emptyTurns({ ...session, calls: [{ turn: 'missing' }] }, 3), [])
  session.turns[2].complete = false
  assert.deepEqual(emptyTurns(session, 3), [])
})

test('reads only terminal desktop events and deduplicates across windows', async t => {
  const { home } = await sandbox(t)
  for (const window of ['window1', 'window2']) {
    const path = join(home, '20260324T080000', window)
    await mkdir(path, { recursive: true })
    const extra = `2026-03-24T07:50:00.000+08:00 [info] [trae-chat-core] [stream-diagnostics][metadata] metadata received ${JSON.stringify({sessionType: 'assistant_chat', replyToMessageId: message})}`
    await writeFile(join(path, 'renderer.log'), ['not a log', extra, log, log.replace('done finalized stream', 'done received'), log.slice(0,-5)].join('\n'))
  }
  assert.equal(parseCompletion(log.replace(message, 'temp-message')), undefined)
  const data = await readDesktopLogs(home)
  assert.deepEqual(data.turns, [{ ...turn, assistant: true }])
  assert.equal(data.duplicates, 1)
})

test('requires a matching billing ID and preserves unknown caches and unpriced turns', () => {
  const row = desktopRow(turn, { user_usage_group_by_session: bill })
  assert.equal(row.credits, 554)
  assert.equal(row.total, 497665)
  assert.equal(row.cache_read, undefined)
  assert.equal(record(id, row, true).agent, 'trae-desktop')
  assert.equal(JSON.stringify(row).includes('PRIVATE'), false)
  assert.equal(desktopRow(turn, { user_usage_group_by_session: { session_id: '' } }), null)
  assert.throws(() => desktopRow(turn, { user_usage_group_by_session: { ...bill, session_id: id } }), /不匹配/)
  const cache = desktopRow(turn, { data: { user_usage_group_by_session: { ...bill, credits_float: null, extra_info: { ...bill.extra_info, cache_read_token: 900 } } } })
  assert.equal(cache.in, 495797)
  assert.equal(cache.credits, undefined)
})

test('desktop queries are opt-in, reuse paid turns, retry missing bills and isolate accounts', async t => {
  const { home } = await sandbox(t)
  let uid = 'original', calls = 0
  const client = { auth: { async lock({ path }, cb) { assert.equal(path.id, 'trae-cn'); return cb({ uid, access: 'synthetic' }) } } }
  const source = desktopSource(home, {}, client, {
    scan: async () => ({ turns: [turn, { ...turn, message: 'c'.repeat(24) }], files: 1 }),
    query: async item => { calls++; return item.message === message ? desktopRow(item, { user_usage_group_by_session: bill }) : null },
  })
  t.after(() => source.close())
  const params = new URLSearchParams({ session: id, period: 'all' })
  assert.equal(source.view(params).total.count, 0)
  await Promise.all([source.run(), source.run()])
  assert.equal(calls, 2)
  const stats = source.view(params)
  assert.equal(stats.total.credits, 554)
  assert.equal(stats.total.total, 497665)
  assert.equal(stats.total.paidTurns, 1)
  assert.equal(stats.status.failures.length, 1)
  assert.equal(stats.detail.rows[0].credits, 554)
  assert.ok(!JSON.stringify(stats).includes('synthetic'))
  const reloaded = desktopSource(home, {}, client)
  await reloaded.init()
  assert.equal(reloaded.view(params).total.credits, 554)
  assert.equal(reloaded.view(params).status.failures.length, 1)
  await reloaded.close()
  await source.run()
  assert.equal(calls, 3)
  uid = 'other'
  await source.run()
  assert.equal(calls, 5)
})
