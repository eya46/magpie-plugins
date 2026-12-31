import { request } from 'node:http'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { digest } from './rollout.mjs'

const text = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
const wholeMs = n => Number.isInteger(n) && n > 0 && n <= 86_400_000

// Whitelist the public ingestion schema. In particular no project, turn text,
// account, credit amount or inferred cache hit enters the ledger.
export function record(session, call, desktop = false, cost) {
  const { t, rid, model, effort, out, reasoning, cache_read, cache_write } = call
  const row = { t, rid, agent: desktop ? 'trae-desktop' : 'traecli', provider: 'trae', session,
    model: desktop ? model : (call.baseModel || model), req: model,
    effort, in: call.in, out, reasoning, cache_read, cache_write, status: 200 }
  if (!desktop) {
    if (text(call.served)) row.served = call.served
    if (wholeMs(call.ms)) row.ms = call.ms
    if (wholeMs(call.ttft_ms) && row.ms && call.ttft_ms <= row.ms) row.ttft_ms = call.ttft_ms
  }
  if (Number.isFinite(cost) && cost >= 0 && cost <= 10000) row.cost = cost
  return row
}

// Hash only the fields the original receipt hashed, with model restored to its
// former value, so upgraded code doesn't mark already-reported rows as changed.
function receiptDigest(row) {
  return digest({ t: row.t, rid: row.rid, agent: row.agent, provider: row.provider, session: row.session,
    model: row.req, req: row.req, effort: row.effort, in: row.in, out: row.out, reasoning: row.reasoning,
    cache_read: row.cache_read, cache_write: row.cache_write, status: row.status })
}

// node:http talks directly to loopback, without following redirects or adding
// the browser headers Magpie's local, keyless POST explicitly refuses.
function post(port, batch) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, method: 'POST', path: '/v1/magpie/usage/requests',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', chunk => {
        text += chunk
        if (text.length > 1024 * 1024) res.destroy(new Error('上报响应过大'))
      })
      res.on('end', () => {
        if (res.statusCode !== 200 && res.statusCode !== 400) {
          reject(new Error(`Magpie 上报失败 HTTP ${res.statusCode}`))
          return
        }
        try { resolve({ status: res.statusCode, data: JSON.parse(text) }) }
        catch { reject(new Error('Magpie 上报响应格式错误')) }
      })
    })
    req.on('error', reject)
    // Ingest has no first_reasoning_ms field; omitting reasoning on timed rows
    // lets Magpie time speed as all output tokens over the decode window.
    req.end(JSON.stringify(batch.map(row => row.agent === 'traecli' && row.ttft_ms > 0 ? { ...row, reasoning: undefined } : row)))
  })
}

export async function writeJSON(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true })
  }
}

export function ledger(dir, gatewayPort, priceOf) {
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1 || gatewayPort > 65535) throw new Error('Magpie 网关端口无效')
  const file = join(dir, `receipts-${gatewayPort}.json`)
  let receipts
  return async function sync(sessions) {
    const result = { confirmed: 0, pending: 0, changed: 0, rejected: 0, accepted: 0 }
    const pending = []
    let dirty = false
    try {
      if (!receipts) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        try { receipts = JSON.parse(await readFile(file, 'utf8')) }
        catch (error) {
          if (error.code !== 'ENOENT') throw error
          receipts = {}
        }
      }
      for (const { id, calls, desktop } of sessions) {
        for (const call of calls) {
          let cost
          if (priceOf && !desktop) cost = await priceOf(call)
          const row = record(id, call, desktop, cost)
          const fingerprint = receiptDigest(row)
          const previous = receipts[row.rid]
          if (!previous) pending.push(row)
          else if (previous !== fingerprint) result.changed++
          else result.confirmed++
        }
      }
      result.pending = pending.length
      for (let start = 0; start < pending.length; start += 500) {
        const batch = pending.slice(start, start + 500)
        while (batch.length) {
          const { status, data } = await post(gatewayPort, batch)
          // Magpie rejects a bad batch atomically and names the offending row.
          if (status === 400) {
            const i = data?.error?.index
            if (!Number.isInteger(i) || i < 0 || i >= batch.length) throw new Error('Magpie 拒绝了上报数据')
            result.rejected++
            batch.splice(i, 1)
            continue
          }
          const acks = data?.records
          if (!Array.isArray(acks) || acks.length !== batch.length || batch.some((row, i) =>
            acks[i]?.index !== i || acks[i].rid !== row.rid || !['accepted', 'skipped'].includes(acks[i].status))) {
            throw new Error('Magpie 回执与请求不匹配')
          }
          for (const ack of acks) {
            receipts[ack.rid] = receiptDigest(batch[ack.index])
            if (ack.status === 'accepted') result.accepted++
          }
          result.confirmed += batch.length
          result.pending -= batch.length
          dirty = true
          break
        }
      }
    } catch (error) {
      result.error = error.message.startsWith('Magpie ') ? error.message :
        error.code === 'ECONNREFUSED' ? `无法连接本机 Magpie 端口 ${gatewayPort}` : '同步失败，请检查网关和插件数据目录'
    }
    if (dirty) {
      try { await writeJSON(file, receipts) }
      catch { receipts = undefined; result.error = '无法保存回执，下轮将按原请求 ID 重试' }
    }
    return result
  }
}
