// Calendar days use the timezone of the machine running TRAE, even if the
// Magpie web UI is open on a machine in another timezone.
export function day(date) {
  const d = new Date(date)
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}

function group(key) {
  return { key, count: 0, input: 0, output: 0, reasoning: 0, read: 0, write: 0, known: 0, total: 0 }
}

function add(stats, call) {
  stats.count++
  stats.input += call.total - call.out
  stats.output += call.out
  stats.reasoning += call.reasoning ?? 0
  stats.read += call.cache_read ?? 0
  stats.write += call.cache_write ?? 0
  if (call.cache_read != null) stats.known++
  stats.total += call.total
}

function bucket(map, key) {
  if (!map.has(key)) map.set(key, group(key))
  return map.get(key)
}

function paginate(rows, page, size) {
  const pages = Math.ceil(rows.length / size) || 1
  const current = Math.min(pages, Math.max(1, Number.parseInt(page, 10) || 1))
  return { rows: rows.slice((current - 1) * size, current * size), pages, page: current }
}

export function summarize(sessions, params, now = new Date()) {
  const today = day(now)
  const end = params.get('to') || today
  const period = params.get('period')
  const since = new Date(now)
  since.setDate(since.getDate() - ({ today: 0, '7d': 6, '30d': 29 }[period] ?? 0))
  const start = params.get('from') || (['today', '7d', '30d'].includes(period) ? day(since) : '')
  const selected = params.get('model'), session = params.get('session')
  const search = params.get('q')?.trim().toLowerCase()
  const total = group('all'), dates = new Map(), models = new Map(), available = new Set()
  const rows = [], detail = []
  let first, last, turns = 0, credits = 0, priced = 0, pricedTokens = 0, paidTurns = 0
  for (const { id, calls, project, origin, started, credits: amount, billingIssue, billingNote, desktop } of sessions) {
    const row = { ...group(id), project, origin, started, billingIssue, billingNote }
    const names = new Set(), turnIds = new Set()
    const matches = !search || [id, project, origin].some(x => x?.toLowerCase().includes(search))
    for (const call of calls) {
      const date = call.date || day(call.t)
      available.add(call.model)
      if (!first || date < first) first = date
      if (!last || date > last) last = date
      if (!matches || date < start || date > end || (selected && call.model !== selected)) continue
      names.add(call.model)
      if (call.turn) turnIds.add(call.turn)
      row.first ||= call.t
      row.last = call.t
      add(row, call)
      add(total, call)
      const model = bucket(models, call.model)
      add(model, call)
      if (desktop && call.credits != null) {
        row.credits = (row.credits ?? 0) + call.credits
        model.credits = (model.credits ?? 0) + call.credits
        model.pricedTokens = (model.pricedTokens ?? 0) + call.total
        credits += call.credits
        pricedTokens += call.total
        paidTurns++
      }
      add(bucket(dates, date), call)
      if (session === id) {
        detail.push({ t: call.t, model: call.model, input: call.total - call.out, output: call.out,
          reasoning: call.reasoning, read: call.cache_read, write: call.cache_write, total: call.total,
          effort: call.effort, snapshot: call.snapshot, credits: call.credits })
      }
    }
    if (!row.count) continue
    // The CLI reports one charge per whole thread. Never prorate a mixed
    // session across models or days, or include it in a partial selection.
    row.partial = !desktop && row.count !== calls.length
    if (desktop && row.credits != null) priced++
    if (!desktop && amount != null && !row.partial) {
      row.credits = amount
      credits += amount
      priced++
      pricedTokens += row.total
      if (names.size === 1) {
        const model = models.get(calls[0].model)
        model.credits = (model.credits ?? 0) + amount
        model.pricedTokens = (model.pricedTokens ?? 0) + row.total
      }
    }
    row.models = [...names]
    row.turns = turnIds.size
    turns += row.turns
    rows.push(row)
  }
  rows.sort(params.get('sort') === 'total' ? (a, b) => b.total - a.total : (a, b) => b.last.localeCompare(a.last))
  return {
    today, first, last, start, end, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    available: [...available].sort(),
    total: { ...total, sessions: rows.length, turns, credits, priced, pricedTokens, paidTurns },
    models: [...models.values()].sort((a, b) => b.total - a.total),
    daily: [...dates.values()].sort((a, b) => a.key.localeCompare(b.key)),
    ...paginate(rows, params.get('page'), 15),
    detail: session ? { session: rows.find(row => row.key === session), ...paginate(detail.reverse(), params.get('part'), 40) } : undefined,
  }
}
