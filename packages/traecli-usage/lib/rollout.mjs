import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const whole = n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000
const label = value => typeof value === 'string' && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
  ? value.trim() : ''

// TRAE uses inclusive input and output. Magpie keeps cache reads/writes out of
// `in`, and reasoning inside `out`. Never infer a cached count from context size.
function tokens(u) {
  if (!u) return null
  const read = u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cachedInputTokens
  const write = u.cache_creation_input_tokens ?? u.cacheCreationInputTokens
  const input = u.input_tokens ?? u.inputTokens
  const output = u.output_tokens ?? u.outputTokens
  const reasoning = u.reasoning_output_tokens ?? u.reasoningOutputTokens ?? 0
  if (![input, output, reasoning, read ?? 0, write ?? 0].every(whole)) return null
  const total = u.total_tokens ?? u.totalTokens ?? input + output
  const cache = (read ?? 0) + (write ?? 0)
  if (!total || total !== input + output || reasoning > output || cache > input) return null
  return { total, in: input - cache, out: output, reasoning, cache_read: read, cache_write: write }
}

function identity(source, fallback) {
  source = source && typeof source === 'object' ? source : undefined
  const provider = label(source?.modelProviderId ?? source?.model_provider) || fallback?.provider
  const model = label(source?.model) || fallback?.model
  const variant = source && ('modelBackendVariant' in source || 'model_backend_variant' in source)
    ? label(source.modelBackendVariant ?? source.model_backend_variant)
    : model === fallback?.model ? fallback?.variant : ''
  return { provider, model, variant }
}

function time(value) {
  const n = typeof value === 'string' ? Date.parse(value) : NaN
  return n >= Date.UTC(2000, 0, 1) ? new Date(n).toISOString() : ''
}

const modelItem = /"item"\s*:\s*\{\s*"type"\s*:\s*"(Reasoning|AgentMessage)"/
const toolItem = /"item"\s*:\s*\{\s*"type"\s*:\s*"(CommandExecution|FileChange|McpToolCall|WebSearch|TerminalInteraction)"/

export async function parseRollout(lines) {
  let id, project, origin, started, turn, context, effort, turnCtxMs = 0, turnStartMs = 0
  let lastCall = null
  let counted = 0, invalid = 0, excluded = 0
  const seen = new Set(), calls = [], starts = new Set(), completed = new Set(), meta = new Map()
  const endpoints = {}
  for await (const line of lines) {
    // Tool results, images and prompts can be megabytes long. Inspect only
    // the envelope before deciding to parse a line, including _trae_batch.
    const head = line.slice(0, 256)
    const kind = head.match(/"type"\s*:\s*"([^"]+)"/)
    const payloadAt = head.indexOf('"payload"')
    if (kind && (payloadAt < 0 || kind.index < payloadAt)) {
      if (kind[1] === 'response_item') {
        if (!head.includes('"type":"trae_extra_info"')) continue
      } else {
        if (!['session_meta', 'turn_context', 'token_usage_record', 'event_msg'].includes(kind[1])) continue
        if (kind[1] === 'event_msg') {
          if (head.includes('"type":"item_completed"')) {
            if (!modelItem.test(line.slice(0, 1024)) && !toolItem.test(line.slice(0, 1024))) continue
          } else if (/"payload"\s*:\s*\{\s*"type"\s*:\s*"(?!token_count"|task_started"|task_complete")[^"]+"/.test(head)) continue
        }
      }
    }
    if (!head.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { invalid++; continue }
    const p = event?.payload
    if (!p || typeof p !== 'object') continue
    if (event.type === 'session_meta') {
      const thread = label(p.id) || label(p.session_id)
      if (id && thread && id !== thread) { invalid++; continue }
      id ||= thread
      started ||= time(p.timestamp) || time(event.timestamp)
      project ||= label(p.cwd?.split?.(/[\\/]/).filter(Boolean).at(-1))
      origin ||= label(p.source) || label(p.originator)
      context ||= identity(p)
      continue
    }
    if (event.type === 'response_item' && p.type === 'trae_extra_info') {
      const ep = label(p.extra_info?.model)
      if (lastCall && ep) meta.get(lastCall).ep = ep
      continue
    }
    if (event.type === 'event_msg' && p.type === 'item_completed') {
      const it = label(p.item?.type)
      const s = p.started_at_ms, e = p.completed_at_ms
      const itemTurn = label(p.turn_id)
      if (lastCall && Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e >= s && (!itemTurn || itemTurn === lastCall.turn)) {
        const m = meta.get(lastCall)
        if (it === 'Reasoning' || it === 'AgentMessage') m.mi.push({ t: it, s, e })
        else m.toolsEnd = Math.max(m.toolsEnd, e)
      }
      continue
    }
    if (event.type === 'event_msg' && p.type === 'task_started') {
      turn = label(p.turn_id)
      if (turn) starts.add(turn)
      effort = ''
      turnStartMs = Date.parse(event.timestamp) || 0
      turnCtxMs = 0
      lastCall = null
      continue
    }
    if (event.type === 'event_msg' && (p.type === 'task_complete' || p.type === 'turn_aborted')) {
      completed.add(label(p.turn_id))
      lastCall = null
      continue
    }
    if (event.type === 'turn_context') {
      turn = label(p.turn_id) || turn
      context = identity(p, context)
      effort = label(p.effort)
      turnCtxMs = Date.parse(event.timestamp) || turnCtxMs
      lastCall = null
      continue
    }
    const snapshot = event.type === 'event_msg' && p.type === 'token_count'
    if (!snapshot && event.type !== 'token_usage_record') continue
    lastCall = null
    const u = snapshot ? p.info?.last_token_usage : p.usage
    const total = snapshot ? p.info?.total_token_usage?.total_tokens : p.thread_token_usage?.total_tokens
    if (snapshot && (!u || total <= counted)) continue
    const usage = tokens(u)
    if (!usage) { invalid++; continue }
    const sample = snapshot ? p.context?.contextUsage : undefined
    const session = label(p.thread_id) || label(sample?.threadId) || id || label(p.session_id)
    // Forks may contain their parent's history. Never reattribute it to the fork.
    if (id && session !== id) { excluded++; continue }
    id ||= session
    const turnId = label(p.turn_id) || turn || ''
    const response = label(p.response_id) || label(sample?.responseId)
    // resp_2 can recur in the same file after a restart, even for one model.
    const key = response && turnId ? [session, turnId, response]
      : [session, turnId, response, total ?? event.ordinal ?? event.timestamp]
    const rid = 'traecli:' + digest(key)
    if (seen.has(rid)) continue
    // token_count is a cumulative snapshot, sometimes repeated on a settings
    // change. It can be the ONLY record on an interrupted or length-limited call.
    if (snapshot && total !== counted + usage.total) continue
    seen.add(rid)
    counted += usage.total
    const { provider, model, variant } = identity(snapshot ? p.context : p.model_identity, context)
    if ((provider && provider.toLowerCase() !== 'trae') || /^(magpie[:/]|group\/)/i.test(model)) {
      excluded++
      continue
    }
    const t = time(event.timestamp)
    const name = variant && !model?.toLowerCase().endsWith('__' + variant.toLowerCase()) ? `${model}__${variant}` : model
    if (!session || !t || !model || !label(name)) { invalid++; continue }
    const call = { rid, t, turn: turnId, model: name, baseModel: model, effort: effort || undefined, snapshot, ...usage }
    calls.push(call)
    meta.set(call, { mi: [], toolsEnd: 0, ep: '', baseMs: turnCtxMs || turnStartMs })
    lastCall = call
  }
  let prevTurn, prevBoundary
  const votes = new Map()
  for (const call of calls) {
    const m = meta.get(call), tsMs = Date.parse(call.t)
    const base = call.turn !== prevTurn ? m.baseMs : prevBoundary
    prevTurn = call.turn
    const ms = Math.round(tsMs - base)
    if (ms > 0 && ms <= 86400000) {
      call.ms = ms
      if (m.mi.length) {
        const start = Math.min(...m.mi.map(x => x.s))
        const ttft = Math.round(start - base)
        if (ttft > 0 && ttft <= ms) call.ttft_ms = ttft
      }
    }
    prevBoundary = Math.max(m.toolsEnd, base, Number.isFinite(tsMs) ? tsMs : 0)
    if (m.ep && call.baseModel) {
      if (!votes.has(m.ep)) votes.set(m.ep, new Map())
      const v = votes.get(m.ep)
      v.set(call.baseModel, (v.get(call.baseModel) || 0) + 1)
    }
  }
  for (const [ep, v] of votes) {
    endpoints[ep] = [...v].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]
  }
  for (const call of calls) {
    const m = meta.get(call)
    if (m.ep) call.endpoint = m.ep
    call.served = (m.ep && endpoints[m.ep]) || call.baseModel
  }
  const turns = [...starts].map(id => ({ id, complete: completed.has(id) }))
  return { id, project, origin, started, calls, turns, endpoints, invalid, excluded }
}
