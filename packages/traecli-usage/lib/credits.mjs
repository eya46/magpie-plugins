import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { digest } from './rollout.mjs'
import { writeJSON } from './ledger.mjs'

const CHUNK_SIZE = 20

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
// Uses only TRAE CLI's own local login, never Magpie desktop credentials.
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
        timer = setTimeout(() => reject(new BillingError(`${method} 查询超时`)), 20_000)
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
    async resume(threadId, path) {
      const verified = async t => t?.id === threadId && t.path && await realpath(t.path) === await realpath(path)
      const found = await call('thread/read', { threadId, includeTurns: false })
      if (!await verified(found?.thread)) throw new BillingError('无法确认会话副本路径')
      const result = await call('thread/resume', { threadId, path, excludeTurns: true,
        sandbox: 'read-only', approvalPolicy: 'never', config: { features: { hooks: false }, mcp_servers: {} } })
      if (!await verified(result?.thread) || result.thread.ephemeral) throw new BillingError('会话副本加载失败')
      if (result.thread.status?.type !== 'idle') throw new BillingError('会话尚未空闲')
    },
    async creditsUsed(threadId) {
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
// TRAE 0.226 inserts one billing ID per task_started, in order.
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

// Split billing IDs into fixed-size settled blocks plus a tail block. A full
// block's ID list never changes when new turns arrive, so its cached charge is
// reused; only the tail (and newly filled blocks) are ever queried again.
export function creditChunks(ids, size = CHUNK_SIZE) {
  const out = []
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size))
  return out
}

const chunkKey = ids => digest(ids)
const sameIds = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i])

// A session's billing rows, excluding locally-identifiable blank turns.
export function effectiveCredits(session, refs, tokensUsed) {
  if (!refs?.length) throw new BillingError('本地没有关联账单')
  if (new Set(refs.map(r => r.account_id)).size !== 1) throw new BillingError('会话涉及多个登录账号')
  if (tokensUsed !== session.calls.reduce((n, r) => n + r.total, 0)) {
    throw new BillingError('会话与本地用量尚未对齐，请刷新后重试')
  }
  const blankIdx = emptyTurns(session, refs.length)
  const blanks = new Set(blankIdx)
  const ids = refs.filter((_, i) => !blanks.has(i)).map(r => r.session_id)
  const note = blankIdx.length ? `已排除 ${blankIdx.length} 个没有模型调用的空轮次` : undefined
  return { ids, blanks: blankIdx.length, note, owner: refs[0].account_id }
}

async function defaultOpenStore(home, dir) {
  const { Database } = await import('bun:sqlite')
  const dbPath = join(dir, 'state_5.sqlite')
  const original = new Database(join(home, 'state_5.sqlite'), { readonly: true })
  try { await writeFile(dbPath, original.serialize(), { mode: 0o600 }) }
  finally { original.close() }
  const copy = new Database(dbPath)
  const credit = copy.query('SELECT account_id, session_id FROM trae_thread_credit_sessions WHERE thread_id = ? ORDER BY rowid')
  const count = copy.query('SELECT tokens_used FROM threads WHERE id = ?')
  const del = copy.query('DELETE FROM trae_thread_credit_sessions WHERE thread_id = ?')
  const ins = copy.query('INSERT INTO trae_thread_credit_sessions (thread_id, account_id, session_id) VALUES (?, ?, ?)')
  const setPath = copy.query('UPDATE threads SET rollout_path = ? WHERE id = ?')
  return {
    refs: threadId => credit.all(threadId),
    tokensUsed: threadId => count.get(threadId)?.tokens_used,
    setCreditIds(threadId, owner, ids) {
      copy.transaction(() => {
        del.run(threadId)
        for (const id of ids) ins.run(threadId, owner, id)
      })()
    },
    setPath: (threadId, path) => setPath.run(path, threadId),
    close: () => copy.close(),
  }
}

async function defaultLiveRefs(home) {
  try {
    const { Database } = await import('bun:sqlite')
    const db = new Database(join(home, 'state_5.sqlite'), { readonly: true })
    try {
      const map = new Map()
      for (const row of db.query('SELECT thread_id, session_id FROM trae_thread_credit_sessions ORDER BY rowid').all()) {
        if (!map.has(row.thread_id)) map.set(row.thread_id, [])
        map.get(row.thread_id).push(row.session_id)
      }
      return map
    } finally { db.close() }
  } catch { return null }
}

async function copyRollout(dir, source) {
  if (!(await lstat(source)).isFile()) throw new BillingError('本地会话文件不可用')
  const path = join(dir, basename(source))
  await copyFile(source, path)
  const assets = source.replace(/\.jsonl$/i, '.artifacts')
  try {
    if ((await lstat(assets)).isDirectory()) {
      await cp(assets, path.replace(/\.jsonl$/i, '.artifacts'), { recursive: true,
        filter: async name => !(await lstat(name)).isSymbolicLink() })
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  return path
}

export function creditBook(directory, home, options, deps = {}) {
  const file = join(directory, 'traecli-usage', 'credits.json')
  const detailsFile = join(directory, 'traecli-usage', 'billing-status.json')
  const openStore = deps.openStore || defaultOpenStore
  const startServer = deps.startServer || appServer
  const liveRefsOf = deps.liveRefs || defaultLiveRefs
  const abort = new AbortController()
  const status = { running: false, done: 0, requested: 0, failed: 0 }
  let chunks, threads, legacy, details, liveRefs = null, running

  async function stored(path) {
    try { return JSON.parse(await readFile(path, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      return {}
    }
  }
  async function load() {
    if (chunks) return
    const saved = await stored(file)
    if (saved && typeof saved.chunks === 'object' && saved.chunks) {
      chunks = saved.chunks
      threads = saved.threads && typeof saved.threads === 'object' ? saved.threads : {}
    } else {
      legacy = saved && typeof saved === 'object' ? saved : {}
      chunks = {}
      threads = {}
    }
    details = await stored(detailsFile)
  }
  async function save() {
    await mkdir(join(directory, 'traecli-usage'), { recursive: true, mode: 0o700 })
    await writeJSON(file, { chunks, threads })
    await writeJSON(detailsFile, details)
  }
  async function refreshLiveRefs() {
    liveRefs = await liveRefsOf(home)
  }

  function liveIds(s) {
    const raw = liveRefs?.get(s.id)
    if (!raw) return null
    const blank = new Set(emptyTurns(s, raw.length))
    return raw.filter((_, i) => !blank.has(i))
  }

  function attach(sessions) {
    for (const s of sessions) {
      const known = threads?.[s.id]?.cents
      if (Number.isSafeInteger(known) && known >= 0) s.credits = known
      else if (!Number.isSafeInteger(s.credits) && legacy) {
        const key = digest([s.id, s.calls.map(c => [c.rid, c.total])])
        if (Number.isSafeInteger(legacy[key]) && legacy[key] >= 0) s.credits = legacy[key]
      }
      s.billingIssue = details?.[s.id]?.issue
      s.billingNote = details?.[s.id]?.note
    }
  }
  function view(sessions) {
    const failures = sessions.filter(s => s.billingIssue).map(s => ({
      id: s.id, project: s.project, last: s.calls.at(-1).t, models: [...new Set(s.calls.map(c => c.model))],
      reason: s.billingIssue, previous: s.credits,
    }))
    return { ...status, failures }
  }

  async function run(todo) {
    const bin = executable(options.traeExecutable)
    const dir = await mkdtemp(join(tmpdir(), 'magpie-traecli-'))
    let store, app
    try {
      store = await openStore(home, dir)
      const plans = []
      for (const session of todo) {
        if (abort.signal.aborted) return
        try {
          const { ids, note, owner } = effectiveCredits(session, store.refs(session.id), store.tokensUsed(session.id))
          const list = creditChunks(ids)
          const pending = list.filter(c => !Number.isSafeInteger(chunks[chunkKey(c)]))
          plans.push({ session, owner, ids, note, list, pending, path: undefined })
        } catch (error) { plans.push({ session, error }) }
      }
      const needsServer = plans.some(p => !p.error && p.ids.length && p.pending.length)
      const prepared = []
      for (const p of plans) {
        if (p.error) {
          finish(p.session, { issue: reason(p.error) })
          continue
        }
        if (p.pending.length && p.ids.length) {
          try { p.path = await copyRollout(dir, p.session.path); store.setPath(p.session.id, p.path) }
          catch (error) { finish(p.session, { issue: reason(error) }); continue }
        } else store.setPath(p.session.id, 'unavailable-' + p.session.id)
        store.setCreditIds(p.session.id, p.owner, p.ids)
        prepared.push(p)
      }
      if (prepared.length) app = startServer(bin, dir, abort.signal)
      let account
      try {
        account = app ? await app.account() : null
        if (app) {
          if (account?.type !== 'trae') throw new BillingError('TRAE CLI 未登录个人账号')
          if (account.accountKind && account.accountKind !== 'personal') throw new BillingError('当前账号不支持个人积分')
        }
      } catch (error) {
        for (const p of prepared) finish(p.session, { issue: reason(error) })
        return
      }
      const settledSum = p => {
        let sum = 0
        for (const c of p.list) {
          const v = chunks[chunkKey(c)]
          if (!Number.isSafeInteger(v)) return null
          sum += v
        }
        return sum
      }
      for (const p of prepared) {
        if (abort.signal.aborted) break
        try {
          let amount = settledSum(p)
          if (amount == null) {
            if (!p.path || !app) throw new BillingError('会话副本未准备好')
            if (p.owner !== account.userId) throw new BillingError('当前登录账号与会话账单不匹配')
            await app.resume(p.session.id, p.path)
            for (const c of p.pending) {
              store.setCreditIds(p.session.id, p.owner, c)
              const cents = await app.creditsUsed(p.session.id)
              if (cents == null) throw new BillingError('TRAE 未返回已结算积分')
              chunks[chunkKey(c)] = cents
            }
            amount = settledSum(p)
            if (amount == null) throw new BillingError('TRAE 未返回已结算积分')
          }
          threads[p.session.id] = { ids: p.ids, cents: amount }
          finish(p.session, { amount, note: p.note })
        } catch (error) {
          finish(p.session, { issue: reason(error) })
        }
        if ((status.done + status.failed) % 5 === 0) await save()
      }
    } finally {
      try { await app?.close() } catch {}
      try { store?.close() } catch {}
      try { await save() } catch { status.error = '积分缓存保存失败' }
      await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })
      await refreshLiveRefs().catch(() => {})
    }
  }

  function finish(session, { amount, issue, note }) {
    if (issue) status.failed++
    else { status.done++ }
    if (issue || note) details[session.id] = { issue, note }
    else delete details[session.id]
  }

  return {
    view, attach,
    async init() {
      try {
        await load()
        await refreshLiveRefs()
      } catch { status.error = '积分缓存无法读取' }
    },
    query(sessions, id) {
      if (running || abort.signal.aborted) return
      Object.assign(status, { running: true, requested: 0, done: 0, failed: 0, error: '' })
      running = (async () => {
        await load()
        await refreshLiveRefs()
        attach(sessions)
        const todo = sessions.filter(s => {
          if (id && s.id !== id) return false
          if (id) return true
          const ids = liveIds(s)
          const prev = threads[s.id]
          return details[s.id]?.issue || !prev || !sameIds(prev.ids, ids)
        })
        Object.assign(status, { requested: todo.length })
        if (todo.length) await run(todo)
      })().catch(() => { status.error = '积分查询失败，请检查 TRAE CLI 路径、登录状态和版本' })
        .finally(() => { status.running = false; running = undefined })
    },
    async close() { abort.abort(); await running },
  }
}
