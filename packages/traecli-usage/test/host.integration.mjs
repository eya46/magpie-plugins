import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { event, navigation, sandbox } from './fixtures.mjs'

async function port() {
  const s = createServer().listen(0, '127.0.0.1')
  await once(s, 'listening')
  const port = s.address().port
  await new Promise(resolve => s.close(resolve))
  return port
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    const result = await check().catch(() => null)
    if (result) return result
    await sleep(100)
  }
  throw new Error('Timed out waiting for isolated Magpie')
}

// This process emulates the official app-server protocol. It can only return
// a charge after checking the passed copy, account and sandbox arguments.
const fake = `#!/usr/bin/env node
const { createInterface } = require('node:readline')
const { DatabaseSync } = require('node:sqlite')
const { join } = require('node:path')
const { appendFileSync } = require('node:fs')
const root = JSON.parse(process.argv.find(a => a.startsWith('sqlite_home=')).slice(12))
if (root !== process.cwd() || !process.argv.includes('features.hooks=false')) process.exit(2)
const db = new DatabaseSync(join(root, 'state_5.sqlite'), {readOnly:true})
const path = db.prepare('SELECT rollout_path FROM threads').get().rollout_path
if (path !== join(root, 'rollout-sample.jsonl')) process.exit(3)
const thread = {id:'thread-a',path,status:{type:'idle'}}
let resumed = false
createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line)
  if (!id) return
  let result = {}
  if (method==='account/read') result={account:{type:'trae',userId:'fixture',accountKind:'personal'}}
  if (method==='thread/read') result={thread}
  if (method==='thread/resume' && params.path===path && params.sandbox==='read-only' && params.config.features.hooks===false) {
    appendFileSync(path,'private mutation'); resumed=true;result={thread}
  }
  if (method==='thread/creditsUsed' && resumed) {
    const refs=db.prepare('SELECT session_id FROM trae_thread_credit_sessions ORDER BY rowid').all()
    result={creditsUsed:refs.length===1 && refs[0].session_id==='s'?'97.46':null}
  }
  console.log(JSON.stringify({id,result}))
})
`

test('Magpie installs and starts the plugin, collects once, and queries an isolated CLI copy',
  { timeout: 45000 }, async t => {
    const bin = process.env.MAGPIE_BINARY
    assert.ok(bin, 'Set MAGPIE_BINARY to an absolute Magpie executable path')
    const { home, cli, path } = await sandbox(t)
    const original = [event('event_msg', {type:'task_started', turn_id:'turn-1'}), await readFile(path, 'utf8'),
      event('event_msg', {type:'task_started', turn_id:'blank'}), event('event_msg', {type:'task_complete', turn_id:'blank'})].join('\n')
    await writeFile(path, original)
    const directory = join(home, '.config', 'magpie')
    const gatewayPort = await port(), web = await port(), service = await port()
    const base = `http://127.0.0.1:${service}`
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'),
      MAGPIE_ADDR: `127.0.0.1:${gatewayPort}`, MAGPIE_BUN: process.env.MAGPIE_BUN }
    const plugin = fileURLToPath(new URL('../', import.meta.url)).replace(/[/\\]$/, '')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ port: gatewayPort }))
    const exe = join(home, 'test-cli')
    // Withhold even synthetic records until the test gateway port is set.
    await rename(cli, cli + '-staged')
    const command = args => execFileSync(bin, args, { env, timeout: 12000, stdio: 'pipe' })
    command(['plugin', 'add', '--yes', plugin])
    command(['plugin', 'options', plugin, JSON.stringify({ gatewayPort, port: service, traeExecutable: exe })])
    await rename(cli + '-staged', cli)
    let db
    if (process.platform !== 'win32') {
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(join(cli, 'state_5.sqlite'))
      db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE threads(id TEXT, rollout_path TEXT, tokens_used INTEGER);
        CREATE TABLE trae_thread_credit_sessions(thread_id TEXT, account_id TEXT, session_id TEXT);
        INSERT INTO trae_thread_credit_sessions VALUES ('thread-a','fixture','s'),('thread-a','fixture','empty')`)
      db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run('thread-a', path, 299)
      t.after(() => db.close())
      await writeFile(exe, fake, { mode: 0o700 })
    }
    const child = spawn(bin, ['serve', `--web=127.0.0.1:${web}`], { env, stdio: 'ignore' })
    t.after(async () => {
      if (child.exitCode == null && child.signalCode == null) {
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
      }
    })
    const token = await waitFor(() => navigation(base))
    const headers = { 'X-Traecli-Token': token }
    const get = async () => (await fetch(base + '/api/stats?period=all', { headers })).json()
    const post = method => fetch(base + '/api/' + method, { method: 'POST', headers })
    const settled = async () => {
      const data = await get()
      return data.status.ledger?.confirmed === 3 && !data.status.running && data
    }
    const data = await waitFor(settled)
    assert.equal(data.total.total, 300)
    assert.equal((await post('refresh')).status, 202)
    assert.equal((await waitFor(settled)).status.ledger.accepted, 0)
    const usageURL = `http://127.0.0.1:${gatewayPort}/v1/magpie/usage/requests?period=all&agent=traecli`
    const usage = await (await fetch(usageURL)).json()
    assert.equal(usage.total, 3)
    assert.equal(usage.input + usage.output, 300)
    assert.equal(usage.rows[0].session, 'thread-a')
    assert.equal(usage.rows[0].source, 'reported')
    assert.equal((await post('desktop')).status, 202)
    const missingAccount = await waitFor(async () => {
      const data = await (await fetch(base + '/api/stats?source=desktop', { headers })).json()
      return !data.status.running && data.status.error
    })
    assert.match(missingAccount, /登录 TRAE CN/)
    if (process.platform !== 'win32') {
      assert.equal((await post('credits')).status, 202)
      const finished = async () => { const view = await get(); return !view.status.billing.running && view }
      const failed = await waitFor(finished)
      assert.equal(failed.status.billing.failures[0].id, 'thread-a')
      assert.match(failed.rows[0].billingIssue, /未对齐/)
      db.exec('UPDATE threads SET tokens_used = 300')
      assert.equal((await post('credits?session=thread-a')).status, 202)
      const billed = await waitFor(finished)
      assert.deepEqual(billed.status.billing.failures, [])
      assert.match(billed.rows[0].billingNote, /1 个/)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trae_thread_credit_sessions').get().n, 2)
      assert.equal(billed.total.credits, 9746, JSON.stringify(billed.status.billing))
      assert.equal(billed.total.priced, 1)
      assert.equal(await readFile(path, 'utf8'), original)
    }
  })
