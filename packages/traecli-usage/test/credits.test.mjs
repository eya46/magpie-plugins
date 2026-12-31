import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { creditBook, creditChunks, effectiveCredits, emptyTurns } from '../lib/credits.mjs'
import { sandbox } from './fixtures.mjs'

test('creditChunks keeps settled full blocks stable as sessions grow', () => {
  const a = Array.from({ length: 20 }, (_, i) => 'u' + i)
  const c1 = creditChunks(a)
  assert.deepEqual(c1.map(x => x.length), [20])
  const b = [...a, ...Array.from({ length: 25 }, (_, i) => 'n' + i)]
  const c2 = creditChunks(b)
  assert.deepEqual(c2.map(x => x.length), [20, 20, 5])
  assert.deepEqual(c2[0], c1[0])
  assert.deepEqual(c2[1], creditChunks(b.slice(0, 40))[1])
})

test('effectiveCredits drops blank rows once and checks ownership and alignment', () => {
  const session = { turns: [{ id: 'a', complete: true }, { id: 'blank', complete: true }, { id: 'b', complete: true }],
    calls: [{ turn: 'a', total: 100 }, { turn: 'b', total: 100 }] }
  const refs = [
    { account_id: 'acc', session_id: 'u0' },
    { account_id: 'acc', session_id: 'blank-id' },
    { account_id: 'acc', session_id: 'u2' },
  ]
  const r = effectiveCredits(session, refs, 200)
  assert.deepEqual(r.ids, ['u0', 'u2'])
  assert.equal(r.note, '已排除 1 个没有模型调用的空轮次')
  assert.throws(() => effectiveCredits(session, refs, 199), /未对齐/)
  assert.throws(() => effectiveCredits(session, [], 200), /本地没有关联账单/)
  assert.throws(() => effectiveCredits(session, [{ ...refs[0] }, { ...refs[1], account_id: 'other' }], 200), /多个登录账号/)
  assert.deepEqual(emptyTurns({ ...session, incomplete: true }, 3), [])
})

function makeHarness(initialIds, priceOf, failOnSize) {
  const prices = priceOf || new Map()
  const refsByThread = new Map()
  const tokensByThread = new Map()
  const tempRows = new Map()
  const stats = { servers: 0, resumes: 0, creditCalls: 0, callsBySize: [], queriedIds: [] }
  let failedOnce = false

  function setSession(threadId, ids, tokens) {
    refsByThread.set(threadId, ids.map(session_id => ({ account_id: 'acc', session_id })))
    tokensByThread.set(threadId, tokens)
  }
  setSession('t1', initialIds, initialIds.length * 100)

  const deps = {
    liveRefs: async () => new Map([...refsByThread].map(([k, v]) => [k, v.map(r => r.session_id)])),
    openStore: async () => ({
      refs: id => (refsByThread.get(id) || []).map(x => ({ ...x })),
      tokensUsed: id => tokensByThread.get(id),
      setCreditIds(id, owner, uuids) { tempRows.set(id, uuids) },
      setPath() {},
      close() {},
    }),
    startServer: () => {
      stats.servers++
      return {
        async account() { return { type: 'trae', userId: 'acc', accountKind: 'personal' } },
        async resume() { stats.resumes++ },
        async creditsUsed(id) {
          stats.creditCalls++
          const uuids = tempRows.get(id) || []
          stats.callsBySize.push(uuids.length)
          if (!failedOnce && failOnSize && uuids.length === failOnSize) {
            failedOnce = true
            return null
          }
          let sum = 0
          for (const u of uuids) { sum += prices.get(u) ?? 100; stats.queriedIds.push(u) }
          return sum
        },
        async close() {},
      }
    },
  }
  return { deps, stats, setSession, prices }
}

function sessionFor(ids, path = '') {
  return { id: 't1', path, project: 'p', origin: 'o',
    turns: ids.map((_, i) => ({ id: 'k' + i, complete: true })),
    calls: ids.map((_, i) => ({ rid: 'r' + i, turn: 'k' + i, total: 100, t: '2026-03-24T08:00:00.000Z', model: 'Kimi' })) }
}

async function runBook(dir, sessions, deps, home) {
  const book = creditBook(dir, home, {}, deps)
  await book.init()
  book.query(sessions)
  for (let i = 0; i < 200 && book.view(sessions).running; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(book.view(sessions).running, false)
  return book
}

test('creditBook caches settled chunks, queries only the new tail, and starts nothing when unchanged', async t => {
  const { home, path } = await sandbox(t)
  const dir = join(home, 'plugin-data')
  const ids = Array.from({ length: 45 }, (_, i) => `bill-${i}`)
  const prices = new Map(ids.map((id, i) => [id, 10 + i]))
  const h = makeHarness(ids, prices)
  const session = sessionFor(ids, path)

  const b1 = await runBook(dir, [session], h.deps, home)
  b1.attach([session])
  assert.equal(session.credits, [...prices.values()].reduce((a, b) => a + b, 0))
  assert.equal(h.stats.servers, 1)
  assert.equal(h.stats.resumes, 1)
  assert.deepEqual(h.stats.callsBySize, [20, 20, 5])
  await b1.close()

  const b2 = await runBook(dir, [session], h.deps, home)
  b2.close()
  assert.equal(h.stats.servers, 1, 'unchanged session must not spawn app-server')

  session.turns.push({ id: 'k45', complete: true }, { id: 'k46', complete: true })
  session.calls.push({ rid: 'r45', turn: 'k45', total: 100 }, { rid: 'r46', turn: 'k46', total: 100 })
  ids.push('bill-45', 'bill-46')
  h.prices.set('bill-45', 500); h.prices.set('bill-46', 600)
  h.setSession('t1', ids, 4700)

  const b3 = await runBook(dir, [session], h.deps, home)
  b3.attach([session])
  assert.equal(session.credits, ids.reduce((s, id) => s + prices.get(id), 0))
  assert.equal(h.stats.servers, 2)
  assert.equal(h.stats.resumes, 2)
  assert.deepEqual(h.stats.callsBySize, [20, 20, 5, 7], 'only the new 7-ID tail block is re-queried')
  await b3.close()
})

test('creditBook retries only uncached chunks after a partial failure', async t => {
  const { home, path } = await sandbox(t)
  const dir = join(home, 'plugin-data')
  const ids = Array.from({ length: 25 }, (_, i) => `b${i}`)
  const h = makeHarness(ids, undefined, 5) // fail 5-item tail once after 20-item block succeeds
  const session = sessionFor(ids, path)

  const b1 = await runBook(dir, [session], h.deps, home)
  b1.attach([session])
  assert.equal(session.credits, undefined)
  assert.match(session.billingIssue, /未返回已结算积分/)
  assert.deepEqual(h.stats.callsBySize, [20, 5])
  await b1.close()

  const b2 = await runBook(dir, [session], h.deps, home)
  b2.attach([session])
  assert.equal(session.credits, 2500)
  assert.equal(session.billingIssue, undefined)
  assert.deepEqual(h.stats.callsBySize, [20, 5, 5], 'first 20-item block was cached and not queried again')
  await b2.close()
})
