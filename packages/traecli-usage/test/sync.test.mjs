import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { join } from 'node:path'
import { ledger } from '../lib/ledger.mjs'
import { scanner } from '../lib/scan.mjs'
import { startService } from '../lib/service.mjs'
import { navigation, sandbox } from './fixtures.mjs'

async function gateway(t, handler) {
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/magpie/usage/requests')
    assert.equal(req.method, 'POST')
    let text = ''
    for await (const chunk of req) text += chunk
    const batch = JSON.parse(text)
    const records = batch.map(({ rid }, index) => ({ rid, index, status: 'accepted' }))
    const response = handler(batch, records)
    res.writeHead(response?.status ?? 200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(response?.body ?? { records }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return server.address().port
}

test('validates individual acknowledgements, retries safely, saves receipts and flags changed rows', async t => {
  const { home, cli } = await sandbox(t)
  const { sessions } = await scanner(cli)()
  let attempts = 0
  const port = await gateway(t, (batch, records) => {
    attempts++
    assert.equal(batch.length, 3)
    assert.equal(batch[0].session, 'thread-a')
    assert.equal(batch[0].agent, 'traecli')
    assert.equal(batch[0].cache_read, undefined)
    assert.ok(!JSON.stringify(batch).includes('private'))
    if (attempts === 1) return { status: 503 }
    if (attempts === 2) records[0].rid = 'unrelated'
    if (attempts === 3) records[0].status = 'skipped'
  })
  const sync = ledger(home, port)
  assert.equal((await sync(sessions)).pending, 3)
  assert.match((await sync(sessions)).error, /回执/)
  assert.deepEqual(await sync(sessions), { accepted: 2, confirmed: 3, pending: 0, changed: 0, rejected: 0 })
  const restart = ledger(home, port)
  assert.equal((await restart(sessions)).confirmed, 3)
  sessions[0].calls[0].out++
  assert.equal((await restart(sessions)).changed, 1)
  assert.equal(attempts, 3)
})

test('HTTP 400 isolates a bad row and sends the rest of the batch', async t => {
  const { home, cli } = await sandbox(t)
  const { sessions } = await scanner(cli)()
  const sizes = []
  const port = await gateway(t, batch => {
    sizes.push(batch.length)
    if (sizes.length === 1) return { status: 400, body: { error: { index: 1 } } }
  })
  const sync = ledger(home, port)
  const result = await sync(sessions)
  assert.equal(result.rejected, 1)
  assert.equal(result.confirmed, 2)
  assert.equal((await sync(sessions)).confirmed, 3)
  assert.deepEqual(sizes, [3, 2, 1])
})

test('loopback page protects stats, requires a nonce and works without a gateway', async t => {
  const { home, cli } = await sandbox(t)
  const service = await startService(join(home, 'config'), { port: 0, sync: false, cliHome: cli })
  t.after(() => service.close())
  const base = `http://127.0.0.1:${service.port}`
  assert.equal((await fetch(base + '/api/stats')).status, 403)
  assert.equal((await fetch(base + '/', { headers: { origin: 'https://example.com' } })).status, 403)
  // Node fetch sets Sec-Fetch-Mode to cors even when one is supplied.
  assert.equal((await fetch(base + '/')).status, 403)
  const token = await navigation(base)
  assert.ok(token)
  const headers = { 'X-Traecli-Token': token, Origin: 'null' }
  assert.equal((await fetch(base + '/api/refresh', { method: 'POST', headers })).status, 202)
  let data
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await fetch(base + '/api/stats?period=all', { headers })
    assert.equal(response.headers.get('access-control-allow-origin'), 'null')
    data = await response.json()
    if (!data.status.running) break
    await sleep(10)
  }
  assert.equal(data.status.running, false)
  assert.equal(data.total.total, 300)
  assert.equal(data.status.sync, false)
  assert.equal(data.status.ledger, undefined)
  assert.equal(JSON.stringify(data).includes('private'), false)
  assert.equal((await fetch(base + '/api/credits', { method: 'POST' })).status, 403)
})
