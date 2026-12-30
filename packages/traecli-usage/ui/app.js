'use strict'
const $ = id => document.getElementById(id)
const number = n => n == null ? '未知' : n.toLocaleString('zh-CN')
const clock = (t, full = false) => new Date(t).toLocaleString('sv-SE', { timeZone: latest.timeZone }).slice(full ? 0 : 5, full ? 19 : 16)
const modelName = model => model.replace(/__max$/i, ' Max')
const token = document.querySelector('meta[name="service-token"]').content
const paramsAtOpen = new URLSearchParams(location.search)
const theme = paramsAtOpen.get('theme')
const tokenText = n => formatToken(n, latest.display?.chineseUnits, latest.display?.lang || paramsAtOpen.get('lang') || navigator.language)
function tokenCell(value) {
  const cell = node('td', tokenText(value))
  cell.title = number(value)
  return cell
}
document.documentElement.classList.toggle('dark', theme === 'dark' || (!theme && matchMedia('(prefers-color-scheme:dark)').matches))

const state = { source: 'cli', period: '30d', page: 1, part: 1, session: '' }
const isDesktop = () => state.source === 'desktop'
const countText = n => `${number(n)} ${isDesktop() ? '轮账单' : '次调用'}`
let timer, sequence = 0, latest
function node(tag, text, className) {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (className) el.className = className
  return el
}
function button(text, onClick) {
  const el = node('button', text)
  el.onclick = onClick
  return el
}
function setPeriod(key) {
  state.period = key
  for (const el of document.querySelectorAll('[data-period]')) el.setAttribute('aria-pressed', String(el.dataset.period === key))
  $('range').hidden = key !== 'custom'
  if (key === 'custom' && latest) {
    $('from').value ||= latest.first || latest.today
    $('to').value ||= latest.last || latest.today
  }
  update()
}
function update() {
  state.page = 1
  load()
}
function pager(id, data, key) {
  const target = $(id)
  target.replaceChildren()
  state[key] = data.page
  if (data.pages <= 1) return
  const prev = button('上一页', () => { state[key]--; load() })
  const next = button('下一页', () => { state[key]++; load() })
  prev.disabled = data.page === 1
  next.disabled = data.page === data.pages
  target.append(prev, node('span', `${data.page} / ${data.pages}`), next)
}
function showNotice(text) {
  $('notice').textContent = text
  $('notice').hidden = !text
}
function charge(amount) {
  if (amount == null) return '待查询'
  return (amount / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
function rate({ credits, pricedTokens }, yuanPerCredit) {
  if (!pricedTokens) return ''
  const per100M = credits * 1_000_000 / pricedTokens
  return `每亿 ${number(Math.round(per100M))} 积分` + (yuanPerCredit > 0 ? ` ≈ ¥${(per100M * yuanPerCredit).toFixed(2)}` : '')
}
function showFailures(billing, busy) {
  const failures = billing.failures || []
  $('failures').hidden = !failures.length
  $('failure-count').textContent = isDesktop() ? `${failures.length} 轮未取得账单 · 查看原因` : `${failures.length} 个会话未取得新积分 · 全部时间`
  const list = $('failure-list')
  list.replaceChildren()
  for (const item of failures) {
    const entry = node('section')
    const text = node('div', [item.project, clock(item.last, true), item.models?.map(modelName).join(' / ')].filter(Boolean).join(' · '))
    if (isDesktop()) {
      text.append(node('small', `会话 ${item.id} · 消息 ${item.message}`), node('small', item.reason))
      entry.append(text)
      list.append(entry)
      continue
    }
    text.append(node('small', item.id), node('small', item.reason + (item.previous == null ? '' : '，保留上次结果')))
    const locate = button('查看会话', () => {
      $('model').value = ''
      $('search').value = item.id
      state.session = item.id
      state.part = 1
      setPeriod('all')
    })
    const retry = button('重试', () => confirmCredits(item.id))
    retry.disabled = busy
    entry.append(text, locate, retry)
    list.append(entry)
  }
}
function showStatus({ at, report, running, error, sync, ledger, billing, requested, processed, failures }) {
  $('refresh').disabled = running
  const syncText = !sync ? '仅在插件中查看' : ledger ? `已同步 ${countText(ledger.confirmed)}` : '等待同步'
  const busy = isDesktop() ? `正在查账 ${processed || 0} / ${requested || 0}` : '正在读取…'
  $('status').textContent = [running ? busy : at && `更新于 ${clock(at)}`, syncText].filter(Boolean).join('  ·  ')
  $('credits').disabled = $('recheck').disabled = running || billing.running
  const notes = [error, ledger?.error, billing.error]
  showFailures(isDesktop() ? { failures } : billing, running || billing.running)
  if (ledger?.pending) notes.push(`${number(ledger.pending)} 条待重试`)
  if (ledger?.rejected) notes.push(`网关拒绝 ${ledger.rejected} 条`)
  if (ledger?.changed) notes.push(`${ledger.changed} 条已同步记录有变化，账本保留原值`)
  if (report?.unreadable) notes.push(`${report.unreadable} 个文件或目录无法读取`)
  if (report?.invalid) notes.push(`已跳过 ${report.invalid} 条格式不完整的记录`)
  showNotice(notes.filter(Boolean).join('，'))
  $('audit').textContent = !report ? '' : isDesktop() ? `本机 ${report.files} 个日志文件含 ${requested} 轮已结束的对话，无法查询的轮次不计入合计。` :
    `本机共扫描 ${report.files} 个文件，排除 ${report.excluded} 条，去重 ${report.duplicates} 条，从累计快照补记 ${report.recovered} 条。`
}
function showTrend({ daily, start, end, first, last }) {
  const target = $('trend')
  target.replaceChildren()
  $('day-info').textContent = ''
  if (!daily.length) return target.append(node('p', '暂无用量', 'none'))
  const byDate = new Map(daily.map(d => [d.key, d]))
  const max = Math.max(...daily.map(d => d.total))
  // Keep the UI bounded even for dates typed outside the picker range.
  const range = state.period === 'custom'
  const from = Date.parse(range && start < first ? first : start || daily[0].key)
  const to = Date.parse(range && end > last ? last : end && start ? end : daily.at(-1).key)
  const days = (to - from) / 86400000 + 1
  const step = Math.ceil(days / Math.max(2, Math.floor(target.clientWidth / 50)))
  function describe(d) {
    return `${d.key}  ·  ${countText(d.count)}  ·  输入 ${tokenText(d.input)}  ·  输出 ${tokenText(d.output)}`
  }
  // Keep blank dates visible. Very long histories can scroll horizontally.
  const label = d => { $('day-info').textContent = describe(d) }
  label(daily.at(-1))
  for (let i = 0; i < days; i++) {
    const date = new Date(from + i * 86400000).toISOString().slice(0, 10)
    const d = byDate.get(date)
    const bar = button('', () => {
      $('from').value = $('to').value = date
      setPeriod('custom')
    })
    bar.setAttribute('aria-label', d ? describe(d) : `${date} 无调用`)
    if (d) {
      bar.title = `输入 ${number(d.input)} · 输出 ${number(d.output)} · 总计 ${number(d.total)}`
      bar.onmouseenter = bar.onfocus = () => label(d)
      const input = node('b'), output = node('b', null, 'out')
      input.style.height = `${100 * d.input / max}%`
      output.style.height = `${100 * d.output / max}%`
      if (d.output) bar.append(output)
      if (d.input) bar.append(input)
    } else bar.disabled = true
    if (i === 0 || i === days - 1 || (i % step === 0 && days - 1 - i >= step)) bar.append(node('span', date.slice(5)))
    target.append(bar)
  }
}
function showModels({ models, available, total }) {
  const select = $('model'), selected = select.value
  if (JSON.stringify(available) !== select.dataset.list) {
    select.dataset.list = JSON.stringify(available)
    select.replaceChildren(new Option('全部模型', ''), ...available.map(m => new Option(modelName(m), m)))
    if (available.includes(selected)) select.value = selected
  }
  $('models').replaceChildren()
  if (!models.length) $('models').append(node('p', '暂无模型调用', 'none'))
  for (const m of models) {
    const row = button('', () => { select.value = selected === m.key ? '' : m.key; update() })
    const progress = node('progress')
    progress.max = total.total
    progress.value = m.total
    row.title = `${modelName(m.key)} · ${(100 * m.total / total.total).toFixed(1)}% · 输入 ${number(m.input)} · 输出 ${number(m.output)} · 总计 ${number(m.total)}`
    row.append(node('span', modelName(m.key)), node('small', `${number(m.count)} / ${tokenText(m.total)}`), progress)
    if (m.pricedTokens) {
      const covered = (m.pricedTokens * 100 / m.total).toFixed(1)
      row.append(node('small', `${charge(m.credits)} 积分 · ${rate(m, latest.yuanPerCredit)} · 覆盖 ${covered}%`, 'rate'))
    }
    $('models').append(row)
  }
}
function showDetail(detail) {
  const s = detail.session
  if (!s) { $('detail').close(); return }
  $('identity').textContent = [s.project, s.origin, s.key].filter(Boolean).join('  ·  ')
  $('description').textContent = `${isDesktop() ? '' : number(s.turns) + ' 轮，'}${countText(s.count)}，${tokenText(s.total)} Token。仅包含当前筛选范围。`
  $('description').title = `${number(s.total)} Token`
  $('charge').textContent = latest.status.billing.running ? '正在查询…' : latest.status.billing.error ||
    [s.partial ? '仅显示部分调用，不分摊积分' : `实扣积分 ${charge(s.credits)}`, s.billingIssue || s.billingNote].filter(Boolean).join(' · ')
  $('calls').replaceChildren()
  for (const r of detail.rows) {
    const row = node('tr')
    const time = node('td', clock(r.t, true))
    if (r.snapshot) time.append(node('span', '快照补记'))
    row.append(time, node('td', modelName(r.model)), node('td', isDesktop() ? charge(r.credits) : r.effort || '—'))
    for (const k of ['input', 'read', 'output', 'reasoning', 'total']) {
      if (isDesktop() && k === 'reasoning') continue
      row.append(tokenCell(r[k]))
    }
    $('calls').append(row)
  }
  if (detail.page !== state.displayed) $('calls').closest('.scroll').scrollTop = 0
  state.displayed = detail.page
  pager('parts', detail, 'part')
  if (!$('detail').open) $('detail').showModal()
}
function showSessions(data) {
  $('session-count').textContent = number(data.total.sessions)
  $('rows').replaceChildren()
  for (const s of data.rows) {
    const tr = node('tr'), td = node('td')
    const open = () => { state.session = s.key; state.part = 1; load() }
    const link = node('button', s.project || s.origin || 'TRAE CLI')
    link.title = s.key
    td.append(link, node('span', s.key.slice(-12)))
    tr.onclick = open
    const model = node('td', modelName(s.models[0]))
    if (s.models.length > 1) model.append(node('span', `共 ${s.models.length} 个模型`))
    tr.append(td, model, node('td', clock(s.last)))
    const paid = node('td', s.partial ? '部分' : s.billingIssue && s.credits == null ? '查询失败' : charge(s.credits))
    paid.title = s.billingIssue || s.billingNote || ''
    if (s.billingIssue) tr.classList.add('issue')
    tr.append(node('td', number(s.turns)), node('td', number(s.count), 'cli-only'), tokenCell(s.input), tokenCell(s.output), paid, tokenCell(s.total))
    $('rows').append(tr)
  }
  $('empty').hidden = data.rows.length > 0
  $('empty').textContent = data.status.running ? '正在读取…' : data.status.report?.files ? '没有符合条件的调用，可切换到「全部」或清除筛选。' : '未找到 TRAE CLI 会话，请检查插件选项中的 cliHome。'
  if (isDesktop() && !data.status.running) {
    $('empty').textContent = !data.status.at ? '点击右上角「查询桌面端」读取本机 TRAE CN 的对话账单。' :
      !data.status.report?.files ? '未找到 TRAE CN 的 renderer.log 日志。' : '没有符合条件的已结算账单。'
  }
  pager('pager', data, 'page')
  if (data.detail && state.session) showDetail(data.detail)
}
function render(data) {
  latest = data
  showStatus(data.status)
  const t = data.total
  for (const k of ['total', 'input', 'output', 'sessions']) {
    $(k).textContent = k === 'sessions' ? number(t[k]) : tokenText(t[k])
    $(k).title = number(t[k])
  }
  $('count').textContent = countText(t.count)
  $('read').textContent = t.known && t.known === t.count ? `缓存读取 ${tokenText(t.read)}` : '缓存读取未知'
  $('read').title = t.known && t.known === t.count ? number(t.read) : ''
  $('reasoning').textContent = isDesktop() ? '推理明细未知' : `其中推理 ${tokenText(t.reasoning)}`
  $('reasoning').title = isDesktop() ? '' : number(t.reasoning)
  $('turns').textContent = `${number(t.turns)} 轮对话`
  const billing = data.status.billing
  const yuan = data.yuanPerCredit > 0 && t.priced ? ` · 约 ¥${(t.credits / 100 * data.yuanPerCredit).toFixed(2)}` : ''
  const coverage = isDesktop() ? `${t.paidTurns} / ${t.count} 轮` : `${t.priced} / ${t.sessions} 个会话`
  $('charges').textContent = billing.running ? `正在查询积分 ${billing.done + billing.failed} / ${billing.requested}` :
    t.priced ? `已查实扣 ${charge(t.credits)} 积分${yuan} · 覆盖 ${coverage} · ${rate(t, data.yuanPerCredit)}` :
      isDesktop() ? '仅统计已查到的桌面端账单' : '积分按完整会话结算，按需查询'
  for (const id of ['from', 'to']) {
    $(id).min = data.first || data.today
    $(id).max = data.last || data.today
  }
  showTrend(data)
  showModels(data)
  showSessions(data)
}
async function request(path, method = 'GET') {
  const r = await fetch(path, { method, headers: { 'X-Traecli-Token': token }, signal: AbortSignal.timeout(10000) })
  if (r.status === 403) location.reload()
  if (!r.ok) throw new Error('服务不可用')
  return r
}
async function load(refresh = false) {
  clearTimeout(timer)
  const current = ++sequence
  const params = new URLSearchParams({ source: state.source, period: state.period, model: $('model').value, q: $('search').value,
    page: state.page, sort: $('sort').value, session: state.session, part: state.part })
  if (state.period === 'custom') {
    const from = $('from').value, to = $('to').value
    if (!from || !to || from > to) return showNotice('请选择有效的起止日期')
    params.set('from', from)
    params.set('to', to)
  }
  try {
    if (refresh) await request('api/refresh', 'POST')
    const data = await (await request('api/stats?' + params)).json()
    if (current !== sequence) return
    render(data)
    timer = setTimeout(() => load(), data.status.running || data.status.billing.running ? 900 : 30000)
  } catch {
    if (current !== sequence) return
    $('refresh').disabled = false
    showNotice('连接中断，正在重试…')
    timer = setTimeout(() => load(), 5000)
  }
}
for (const el of document.querySelectorAll('[data-period]')) el.onclick = () => setPeriod(el.dataset.period)
for (const id of ['from', 'to', 'model', 'sort']) $(id).onchange = update
$('search').oninput = () => { clearTimeout(timer); timer = setTimeout(update, 200) }
const cliNote = $('scope-note').textContent, cliInfo = $('confirm-info').textContent
for (const tab of document.querySelectorAll('[data-source]')) tab.onclick = () => {
  if (state.source === tab.dataset.source) return
  state.source = tab.dataset.source
  const desktop = isDesktop()
  document.body.classList.toggle('desktop', desktop)
  for (const el of document.querySelectorAll('[data-source]')) el.setAttribute('aria-pressed', String(el === tab))
  $('desktop-info').hidden = !desktop
  $('failures').open = !desktop
  $('refresh-label').textContent = desktop ? '查询桌面端' : '刷新'
  $('model-unit').textContent = desktop ? '轮次 / Token' : '调用次数 / Token'
  $('last-label').textContent = desktop ? '最近结束' : '最近调用'
  $('call-time').textContent = desktop ? '结束时间' : '调用时间'
  $('effort-label').textContent = desktop ? '实扣积分' : '强度'
  $('scope-note').textContent = desktop ? '按每轮结束时间统计，包含有账单的已取消对话。覆盖范围取决于本机留存的日志。' : cliNote
  $('credits').hidden = $('recheck').hidden = desktop
  $('model').value = $('search').value = $('from').value = $('to').value = ''
  state.session = ''
  setPeriod('30d')
}
$('refresh').onclick = () => isDesktop() ? confirmCredits('') : load(true)
let billingTarget
function confirmCredits(id) {
  billingTarget = id
  $('billing-title').textContent = isDesktop() ? '查询 TRAE CN 桌面端账单' : '查询 TRAE 实扣积分'
  $('confirm-info').textContent = isDesktop() ? '使用 Magpie 已登录的 TRAE CN 主账号，把已完成对话的消息 ID 发给 TRAE 查询用量。不会发送对话正文。' : cliInfo
  $('scope').textContent = isDesktop() ? (latest.status.sync ? '桌面端同步已开启，每轮账单将单独写入 Magpie。' : '结果仅保存在本机插件中。') :
    id ? `重新查询会话 ${id}。` : '将查询本机所有缺少积分或上次失败的会话，包含当前筛选范围之外的记录。'
  $('confirm').showModal()
}
$('credits').onclick = $('recheck').onclick = () => confirmCredits(state.session)
$('cancel').onclick = () => $('confirm').close()
$('accept').onclick = async () => {
  $('confirm').close()
  try {
    await request(isDesktop() ? 'api/desktop' : 'api/credits?session=' + encodeURIComponent(billingTarget), 'POST')
    await load()
  } catch { showNotice('无法启动查询，请稍后再试') }
}
$('close').onclick = () => $('detail').close()
$('detail').onclose = () => { state.session = ''; state.displayed = 0 }
load()
