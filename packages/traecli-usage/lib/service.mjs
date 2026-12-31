import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { cliHome, scanner } from './scan.mjs'
import { ledger } from './ledger.mjs'
import { creditBook } from './credits.mjs'
import { desktopSource } from './desktop.mjs'
import { modelPricer } from './price.mjs'
import { day, summarize } from './stats.mjs'

const publicFiles = new Map([
  ['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']],
  ['/format.js', ['format.js', 'text/javascript']],
])

async function displaySettings(directory) {
  try {
    const { chineseUnits, lang } = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'))
    return { chineseUnits: chineseUnits === true, lang: typeof lang === 'string' && lang !== 'system' ? lang : undefined }
  } catch { return { chineseUnits: false } }
}

function collector(directory, options) {
  const home = cliHome(options.cliHome)
  const scan = scanner(home, options.excludedThreadIds)
  const book = creditBook(directory, home, options)
  const priceOf = options.syncCost === false ? undefined : modelPricer(home)
  const sync = options.sync === false ? null : ledger(join(directory, 'traecli-usage'), Number(options.gatewayPort ?? 3425), priceOf)
  let sessions = [], status = { sync: !!sync }, running
  async function update() {
    await book.init()
    const { sessions: next, report } = await scan()
    book.attach(next)
    for (const session of next) for (const call of session.calls) call.date = day(call.t)
    sessions = next
    status = { sync: !!sync, report, at: new Date().toISOString() }
    if (sync) status.ledger = await sync(next)
  }
  function refresh() {
    running ??= update().catch(() => { status.error = '读取会话失败，请检查 cliHome 和目录权限' })
      .finally(() => { running = undefined })
    return running
  }
  return {
    refresh,
    credits: id => book.query(sessions, id),
    close: () => Promise.all([book.close(), running]),
    view(params) {
      book.attach(sessions)
      return { ...summarize(sessions, params),
        status: { ...status, running: !!running, billing: book.view(sessions) } }
    },
  }
}

export async function startService(directory, options = {}, client) {
  const port = Number(options.port ?? 3547), interval = Number(options.intervalSeconds ?? 120)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('页面服务端口无效')
  if (!Number.isInteger(interval) || interval < 30 || interval > 86400) throw new Error('刷新间隔应在 30 到 86400 秒之间')
  const data = collector(directory, options)
  const desktop = desktopSource(directory, options, client)
  const token = randomBytes(32).toString('hex')
  const server = createServer(async (req, res) => {
    const end = (code, body = '', type = 'text/plain') => {
      res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
      res.end(body)
    }
    try {
      const { host, origin } = req.headers
      if (![`127.0.0.1:${bound}`, `localhost:${bound}`].includes(host)) return end(403)
      if (origin && origin !== 'null' && origin !== `http://${host}`) return end(403)
      const url = new URL(req.url, `http://${host}`)
      if (url.pathname.startsWith('/api/')) {
        // Magpie's sandboxed frame has an opaque origin. CORS alone is not
        // authentication. Only the service navigation receives this nonce.
        res.setHeader('Access-Control-Allow-Origin', origin || `http://${host}`)
        res.setHeader('Vary', 'Origin')
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST')
          res.setHeader('Access-Control-Allow-Headers', 'X-Traecli-Token')
          return end(204)
        }
        if (req.headers['x-traecli-token'] !== token) return end(403)
        if (url.pathname === '/api/desktop' && req.method === 'POST') {
          void desktop.run()
          return end(202)
        }
        if (url.pathname === '/api/credits' && req.method === 'POST') {
          data.credits(url.searchParams.get('session'))
          return end(202)
        }
        if (url.pathname === '/api/refresh' && req.method === 'POST') {
          void data.refresh()
          return end(202)
        }
        if (url.pathname === '/api/stats' && req.method === 'GET') {
          const display = await displaySettings(directory)
          const source = url.searchParams.get('source') === 'desktop' ? desktop : data
          if (source === desktop) await desktop.init()
          return end(200, JSON.stringify({ ...source.view(url.searchParams), yuanPerCredit: Number(options.yuanPerCredit) || 0, display }), 'application/json')
        }
        return end(404)
      }
      const entry = publicFiles.get(url.pathname)
      if (!entry || req.method !== 'GET') return end(404)
      const mode = req.headers['sec-fetch-mode']
      if (url.pathname === '/' && mode && mode !== 'navigate') return end(403)
      const self = `'self' http://${host}`
      res.setHeader('Content-Security-Policy', `default-src 'none'; script-src ${self}; style-src ${self}; connect-src ${self}; base-uri 'none'; form-action 'none'`)
      const text = await readFile(new URL('../ui/' + entry[0], import.meta.url), 'utf8')
      return end(200, url.pathname === '/' ? text.replace('__TOKEN__', token) : text, entry[1])
    } catch { return end(500, '页面服务出错') }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const bound = server.address().port
  const timer = setInterval(data.refresh, interval * 1000)
  void data.refresh()
  return {
    port: bound,
    async close() {
      clearInterval(timer)
      const stopped = new Promise(resolve => server.close(resolve))
      server.closeAllConnections?.()
      await Promise.all([stopped, data.close(), desktop.close()])
    },
  }
}
