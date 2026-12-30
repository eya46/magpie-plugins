import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { digest } from './rollout.mjs'
import { writeJSON } from './ledger.mjs'

function executable(option) {
  if (option) {
    if (!isAbsolute(option)) throw new Error('traeExecutable 需要可执行文件的绝对路径')
    return option
  }
  if (process.platform !== 'win32') return 'traecli'
  return join(process.env.LOCALAPPDATA, 'Programs', 'TraeCLI', 'bin', 'traex.exe')
}

class BillingError extends Error {}
const reason = error => error instanceof BillingError ? error.message : '无法读取会话副本或状态库'

// A private stdio client. Never connect to a shared daemon or start a turn.
function appServer(bin, dir, signal) {
  const child = spawn(bin, ['app-server', '--stdio', '-c', 'features.hooks=false', '-c', 'mcp_servers={}',
    '-c', 'sqlite_home=' + JSON.stringify(dir.replaceAll('\\', '/'))],
  { cwd: dir, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  let id = 0, pending
  function fail(error) {
    pending?.reject(new BillingError(error?.code === 'ENOENT' ? '找不到 TRAE CLI 可执行文件' : 'TRAE CLI 连接中断'))
  }
  child.on('error', fail)
  child.stdin.on('error', fail)
  const stop = () => child.kill()
  signal.addEventListener('abort', stop, { once: true })
  const closed = new Promise(resolve => child.once('close', () => {
    signal.removeEventListener('abort', stop)
    fail()
    resolve()
  }))
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  reader.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (!pending || msg.id !== id || msg.method) return
    if (msg.error) {
      // RPC messages may contain paths or snippets. Only expose a known stage and numeric code.
      const code = Number.isInteger(msg.error.code) ? ` (${msg.error.code})` : ''
      const message = /thread-store conflict/i.test(msg.error.message) ? '会话正在使用或状态冲突' : `${pending.method} 请求失败`
      pending.reject(new BillingError(message + code))
    }
    else pending.resolve(msg.result)
  })
  async function call(method, params) {
    if (signal.aborted || !child.stdin.writable) throw new BillingError('TRAE CLI 不可用')
    let timer
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject, method }
        timer = setTimeout(() => reject(new BillingError(`${method} 查询超时`)), 12_000)
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
      })
    } finally {
      clearTimeout(timer)
      pending = undefined
    }
  }
  return {
    async account() {
      await call('initialize', { clientInfo: { name: 'magpie_traecli_usage', title: 'TRAE CLI usage', version: '0.2.0' },
        capabilities: { experimentalApi: true } })
      child.stdin.write('{"jsonrpc":"2.0","method":"initialized","params":{}}\n')
      return (await call('account/read', { refreshToken: false }))?.account
    },
    async query(threadId, path) {
      const verified = async t => t?.id === threadId && t.path && await realpath(t.path) === await realpath(path)
      const found = await call('thread/read', { threadId, includeTurns: false })
      if (!await verified(found?.thread)) throw new BillingError('无法确认会话副本路径')
      const result = await call('thread/resume', { threadId, path, excludeTurns: true,
        sandbox: 'read-only', approvalPolicy: 'never', config: { features: { hooks: false }, mcp_servers: {} } })
      if (!await verified(result?.thread) || result.thread.ephemeral) throw new BillingError('会话副本加载失败')
      if (result.thread.status?.type !== 'idle') throw new BillingError('会话尚未空闲')
      const amount = (await call('thread/creditsUsed', { threadId }))?.creditsUsed
      if (amount == null) return null
      if (typeof amount !== 'string' || !/^\d{1,10}\.\d\d$/.test(amount)) throw new BillingError('积分返回格式异常')
      return Number(amount.replace('.', ''))
    },
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500)
      await closed
      clearTimeout(timer)
      reader.close()
    },
  }
}

// The CLI can only resolve historical credits for loaded threads. Its
// ephemeral resume loses the billing session IDs. Give it an isolated copy
// of both the state DB and the selected rollouts, then verify every path.
// Blank, completed control turns can have a billing ID without a charge.
// TRAE 0.226 inserts one billing ID per task_started, in order. Allow a
// second request only if both lists reconcile and every call has a turn.
export function emptyTurns(session, references) {
  const { turns, calls, incomplete } = session
  if (incomplete || !turns?.length || references !== turns.length) return []
  const used = new Set(calls.map(row => row.turn))
  const blank = []
  for (const [index, turn] of turns.entries()) {
    if (used.delete(turn.id)) continue
    if (!turn.complete) return []
    blank.push(index)
  }
  return used.size ? [] : blank
}

async function queryBatch(home, bin, sessions, signal, finish, omitBlank = false) {
  const { Database } = await import('bun:sqlite')
  const dir = await mkdtemp(join(tmpdir(), 'magpie-traecli-'))
  let app
  try {
    const dbPath = join(dir, 'state_5.sqlite')
    const original = new Database(join(home, 'state_5.sqlite'), { readonly: true })
    try { await writeFile(dbPath, original.serialize(), { mode: 0o600 }) }
    finally { original.close() }
    const copy = new Database(dbPath)
    const jobs = []
    try {
      const credit = copy.query(`SELECT rowid AS ref, account_id FROM trae_thread_credit_sessions
        WHERE thread_id = ? ORDER BY rowid`)
      const count = copy.query('SELECT tokens_used FROM threads WHERE id = ?')
      const omit = copy.query('DELETE FROM trae_thread_credit_sessions WHERE thread_id = ? AND rowid = ?')
      copy.exec("UPDATE threads SET rollout_path = 'unavailable-' || id")
      for (const session of sessions) {
        if (signal.aborted) return
        try {
          const refs = credit.all(session.id)
          if (!refs.length) throw new BillingError('本地没有关联账单')
          if (new Set(refs.map(r => r.account_id)).size !== 1) throw new BillingError('会话涉及多个登录账号')
          if (count.get(session.id)?.tokens_used !== session.calls.reduce((n, r) => n + r.total, 0)) {
            throw new BillingError('会话与本地用量尚未对齐，请刷新后重试')
          }
          const blanks = emptyTurns(session, refs.length)
          if (omitBlank) {
            if (!blanks.length) throw new BillingError('账单关联已变化，请刷新后重试')
            // The database here is exclusively the temporary, serialized copy.
            for (const index of blanks) omit.run(session.id, refs[index].ref)
          }
          const source = session.path
          if (!(await lstat(source)).isFile()) throw new BillingError('本地会话文件不可用')
          const path = join(dir, basename(source))
          await copyFile(source, path)
          const assets = source.replace(/\.jsonl$/i, '.artifacts')
          try {
            if ((await lstat(assets)).isDirectory()) await cp(assets, path.replace(/\.jsonl$/i, '.artifacts'),
              { recursive: true, filter: async name => !(await lstat(name)).isSymbolicLink() })
          } catch (error) { if (error.code !== 'ENOENT') throw error }
          copy.query('UPDATE threads SET rollout_path = ? WHERE id = ?').run(path, session.id)
          jobs.push({ session, path, owner: refs[0].account_id, blanks: blanks.length })
        } catch (error) { finish(session, { issue: reason(error) }) }
      }
    } finally { copy.close() }
    if (!jobs.length || signal.aborted) return
    app = appServer(bin, dir, signal)
    const account = await app.account()
    if (account?.type !== 'trae') throw new BillingError('TRAE CLI 未登录个人账号')
    if (account.accountKind && account.accountKind !== 'personal') throw new BillingError('当前账号不支持个人积分')
    const retry = []
    for (const { session, path, owner, blanks } of jobs) {
      if (signal.aborted) break
      try {
        if (owner !== account.userId) throw new BillingError('当前登录账号与会话账单不匹配')
        const amount = await app.query(session.id, path)
        if (amount == null && blanks && !omitBlank) { retry.push(session); continue }
        if (amount == null) throw new BillingError('TRAE 未返回已结算积分')
        finish(session, { amount, note: omitBlank ? `已排除 ${blanks} 个没有模型调用的空轮次` : undefined })
      } catch (error) { finish(session, { issue: reason(error) }) }
    }
    return retry
  } finally {
    await app?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })
  }
}

export function creditBook(directory, home, options) {
  const file = join(directory, 'traecli-usage', 'credits.json')
  const abort = new AbortController()
  const detailsFile = join(directory, 'traecli-usage', 'billing-status.json')
  const status = { running: false, done: 0, requested: 0, failed: 0 }
  let cache, details, running
  async function stored(path) {
    try { return JSON.parse(await readFile(path, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      return {}
    }
  }
  async function load() {
    cache ??= await stored(file)
    details ??= await stored(detailsFile)
  }
  function attach(sessions) {
    for (const s of sessions) {
      const key = s.billingKey ??= digest([s.id, s.calls.map(c => [c.rid, c.total])])
      if (Number.isSafeInteger(cache?.[key]) && cache[key] >= 0) s.credits = cache[key]
      s.billingIssue = details?.[key]?.issue
      s.billingNote = details?.[key]?.note
    }
  }
  function view(sessions) {
    const failures = sessions.filter(s => s.billingIssue).map(s => ({
      id: s.id, project: s.project, last: s.calls.at(-1).t, models: [...new Set(s.calls.map(c => c.model))],
      reason: s.billingIssue, previous: s.credits,
    }))
    return { ...status, failures }
  }
  async function run(sessions) {
    const bin = executable(options.traeExecutable)
    await load()
    await mkdir(join(directory, 'traecli-usage'), { recursive: true, mode: 0o700 })
    for (let i = 0; i < sessions.length && !abort.signal.aborted; i += 5) {
      const batch = sessions.slice(i, i + 5)
      const remaining = new Set(batch)
      const finish = (session, { amount, issue, note }) => {
        if (!remaining.delete(session)) return
        const key = session.billingKey
        if (issue) status.failed++
        else { cache[key] = amount; status.done++ }
        if (issue || note) details[key] = { issue, note }
        else delete details[key]
      }
      try {
        const retry = await queryBatch(home, bin, batch, abort.signal, finish)
        if (retry?.length && !abort.signal.aborted) await queryBatch(home, bin, retry, abort.signal, finish, true)
      } catch (error) {
        for (const session of remaining) finish(session, { issue: reason(error) })
      }
      await writeJSON(file, cache)
      await writeJSON(detailsFile, details)
    }
  }
  return {
    view, attach,
    async init() {
      try { await load() } catch { status.error = '积分缓存无法读取' }
    },
    query(sessions, id) {
      if (running || abort.signal.aborted) return
      attach(sessions)
      const todo = sessions.filter(s => id ? s.id === id : s.credits == null || s.billingIssue)
      Object.assign(status, { running: true, requested: todo.length, done: 0, failed: 0, error: '' })
      running = run(todo).catch(() => { status.error = '积分查询失败，请检查 TRAE CLI 路径、登录状态和版本' })
        .finally(() => { status.running = false; running = undefined })
    },
    async close() { abort.abort(); await running },
  }
}
