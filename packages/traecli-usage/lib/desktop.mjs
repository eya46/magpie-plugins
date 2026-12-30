import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { digest } from './rollout.mjs'
import { ledger, writeJSON } from './ledger.mjs'
import { summarize } from './stats.mjs'

const url = 'https://api5-normal.mchost.guru/api/v1/commercial/get_session_usage'
const completed = '[trae-chat-core] [stream-diagnostics][done] done finalized stream '
const metadata = '[trae-chat-core] [stream-diagnostics][metadata] metadata received '
const isID = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)
class DesktopError extends Error {}

function logRoot() {
  const appData = process.platform === 'win32' ? process.env.APPDATA : process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(appData, 'Trae CN', 'logs')
}

// Only finalized events have stable userMessageIds. A stream start may
// contain a provisional ID, and a chat's sessionId is not its billing ID.
export function parseCompletion(line) {
  const marker = line.indexOf(completed)
  if (marker < 0 || marker > 100 || !/^\S+ \[info\] $/.test(line.slice(0, marker))) return
  const at = Date.parse(line.slice(0, line.indexOf(' ')))
  if (!Number.isFinite(at)) return
  let data
  try { data = JSON.parse(line.slice(marker + completed.length)) } catch { return }
  if (!isID(data?.sessionId) || !isID(data?.userMessageId)) return
  return { id: data.sessionId, message: data.userMessageId, t: new Date(at).toISOString() }
}

export async function readDesktopLogs(dir = logRoot()) {
  const turns = new Map(), assistant = new Set()
  let unreadable = 0, files = 0, duplicates = 0
  const folders = async (path, pattern) => {
    try {
      return (await readdir(path, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && pattern.test(entry.name)).map(entry => join(path, entry.name)).sort()
    } catch (error) { if (error.code !== 'ENOENT') unreadable++; return [] }
  }
  for (const launch of await folders(dir, /^\d{8}T\d{6}$/)) {
    for (const window of await folders(launch, /^window\d+$/)) {
      const file = join(window, 'renderer.log')
      try {
        if (!(await lstat(file)).isFile()) continue
        files++
        const stream = createReadStream(file, { encoding: 'utf8' })
        try {
          for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
            if (line.includes(metadata)) {
              const at = line.indexOf(metadata)
              if (at > 100 || !/^\S+ \[info\] $/.test(line.slice(0, at))) continue
              try {
                const event = JSON.parse(line.slice(at + metadata.length))
                if (event.sessionType === 'assistant_chat' && isID(event.replyToMessageId)) assistant.add(event.replyToMessageId)
              } catch { /* a log still being written */ }
              continue
            }
            const item = parseCompletion(line)
            if (!item) continue
            if (turns.has(item.message)) { duplicates++; continue }
            turns.set(item.message, item)
          }
        } finally { stream.destroy() }
      } catch (error) { if (error.code !== 'ENOENT') unreadable++ }
    }
  }
  for (const id of assistant) if (turns.has(id)) turns.get(id).assistant = true
  return { turns: [...turns.values()], files, duplicates, unreadable }
}

const count = n => Number.isSafeInteger(n) && n >= 0
const text = value => typeof value === 'string' && /^[\p{L}\d /_.()\-+]{1,150}$/u.test(value) && value.trim() !== '-' ? value.trim() : ''

export function desktopRow(turn, payload) {
  const data = payload?.data ?? payload
  const bill = data?.user_usage_group_by_session
  if (Number(data?.code ?? payload?.code ?? 0) !== 0) throw new DesktopError('TRAE 拒绝查询该轮账单')
  if (!bill) throw new DesktopError('账单响应格式异常')
  if (!bill.session_id) return null
  if (bill.session_id !== turn.message) throw new DesktopError('账单与消息 ID 不匹配')
  const info = bill.extra_info
  const input = info?.input_token, output = info?.output_token
  if (!count(input) || !count(output)) throw new DesktopError('账单缺少完整的 Token 数')
  if (input + output === 0) return null
  const details = bill.usage_group_details ?? []
  const label = details.length > 1 ? '混合模型' : text(bill.model_name) || text(details[0]?.model_display_name) || '未知模型'
  const model = bill.use_max_mode && !/__max$/i.test(label) ? `${label}__max` : label
  const charge = bill.credits_float
  const credits = typeof charge === 'number' || (typeof charge === 'string' && /^\d+(\.\d+)?$/.test(charge))
    ? Math.round(Number(charge) * 100) : undefined
  // TRAE can return all-zero cache counters even for cache-priced work.
  const read = info.cache_read_token, write = info.cache_write_token
  const known = count(read) && count(write) && read + write > 0 && read + write <= input
  const rid = 'trae-desktop:' + digest([turn.id, turn.message])
  return { id: turn.id, rid, t: turn.t, model, total: input + output,
    in: known ? input - read - write : input, out: output,
    cache_read: known ? read : undefined, cache_write: known ? write : undefined,
    credits: count(credits) ? credits : undefined }
}

async function lookup(turn, access, signal) {
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
    headers: { 'Content-Type': 'application/json', Authorization: ['Cloud', 'IDE', 'JWT'].join('-') + ' ' + access },
    body: JSON.stringify({ session_id: turn.message }),
  })
  if ([401, 403].includes(response.status)) throw new DesktopError('请在 Magpie 重新登录 TRAE CN')
  if (response.status === 429) throw new DesktopError('TRAE 查询过于频繁，请稍后重试')
  if (!response.ok) throw new DesktopError(`账单服务返回 HTTP ${response.status}`)
  return desktopRow(turn, await response.json())
}

// The identity and the access token stay in the host process. No credential
// is read from a file or passed to the UI. Release the host lock before I/O.
export async function desktopAccount(client) {
  let account
  await client?.auth?.lock?.({ path: { id: 'trae-cn' } }, stored => {
    if (stored?.access && stored.uid) account = { uid: String(stored.uid), access: stored.access }
  })
  if (!account) throw new DesktopError('请先在 Magpie 登录 TRAE CN 主账号')
  return account
}

export function desktopSource(directory, options, client, { scan = readDesktopLogs, query = lookup } = {}) {
  const dir = join(directory, 'traecli-usage')
  const sync = options.sync !== false && options.syncDesktop === true
    ? ledger(join(dir, 'desktop'), Number(options.gatewayPort ?? 3425)) : null
  const controller = new AbortController()
  let rows = {}, job, restored = false, status = { sync: !!sync, desktop: true, failures: [] }
  const cacheFile = uid => join(dir, `desktop-${digest(uid)}.json`)
  async function restore(uid) {
    try {
      const saved = JSON.parse(await readFile(cacheFile(uid), 'utf8'))
      rows = saved.rows ?? saved
      if (saved.summary) Object.assign(status, saved.summary)
    } catch (error) { if (error.code !== 'ENOENT') throw new DesktopError('桌面端账单缓存读取失败') }
  }
  async function refresh() {
    restored = true
    rows = {}
    const { uid, access } = await desktopAccount(client)
    await restore(uid)
    status = { sync: !!sync, desktop: true, processed: 0, failures: [] }
    const { turns, ...report } = await scan()
    status.report = report
    status.requested = turns.length
    await mkdir(dir, { recursive: true, mode: 0o700 })
    for (const turn of turns) {
      if (controller.signal.aborted) return
      const key = digest([turn.id, turn.message])
      if (!rows[key] || rows[key].credits == null || !rows[key].settled) {
        if (status.processed > 0) await new Promise(resolve => setTimeout(resolve, 120))
        let record, error
        try { record = await query(turn, access, controller.signal) }
        catch (e) {
          error = e instanceof DesktopError ? e.message : '账单请求失败，请稍后重试'
          if (/登录|过于频繁/.test(error)) { status.error = error; break }
        }
        if (record) rows[key] = { ...record, settled: Date.now() - Date.parse(turn.t) > 120_000 }
        if (!record || record.credits == null) status.failures.push({ id: turn.id, last: turn.t,
          reason: error || (turn.assistant ? '助手主会话暂无独立账单' : 'TRAE 暂未返回该轮账单'), message: turn.message })
      }
      status.processed++
    }
    status.at = new Date().toISOString()
    const { at, requested, processed, failures } = status
    await writeJSON(cacheFile(uid), { rows, summary: { report, at, requested, processed, failures } })
    if (sync) status.ledger = await sync(groupDesktop(Object.values(rows).filter(row => row.settled)))
  }
  return {
    // Restoring a previously authorized local view needs only the account ID.
    // No billing network request is made on page open or on polling.
    async init() {
      if (restored || job) return
      restored = true
      try {
        if (!(await readdir(dir)).some(f => f.startsWith('desktop-'))) return
        const uid = await client?.auth?.lock?.({ path: { id: 'trae-cn' } }, a => a?.uid && String(a.uid))
        if (uid && !job) await restore(uid)
      } catch (error) { if (error instanceof DesktopError) status.error = error.message }
    },
    run() {
      job ??= refresh().catch(error => {
        status.error = error instanceof DesktopError ? error.message : '读取桌面端日志或账单失败'
      }).finally(() => { job = undefined })
      return job
    },
    view(params) {
      return { ...summarize(groupDesktop(Object.values(rows)), params),
        status: { ...status, running: !!job, billing: { running: false, failures: [] } } }
    },
    async close() { controller.abort(); await job },
  }
}

function groupDesktop(rows) {
  const sessions = new Map()
  for (const { id, ...row } of rows) {
    if (!sessions.has(id)) sessions.set(id, { id, origin: 'TRAE 桌面端', desktop: true, calls: [] })
    sessions.get(id).calls.push({ ...row, turn: row.rid })
  }
  for (const session of sessions.values()) session.calls.sort((a, b) => a.t.localeCompare(b.t))
  return [...sessions.values()]
}
