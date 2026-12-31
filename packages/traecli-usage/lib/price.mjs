import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// USD reference estimate from models.dev maker list prices cached by Magpie,
// never converted from TRAE subscription credits. Never throws on missing files.
const norm = value => String(value || '').toLowerCase().trim().replace(/[._]/g, '-')

const makerLists = [
  [/^deepseek/, ['deepseek']],
  [/^kimi/, ['moonshotai']],
  [/^glm/, ['zai']],
  [/^minimax/, ['minimax']],
  [/^mimo/, ['xiaomi']],
  [/^qwen/, ['alibaba']],
  [/^step/, ['stepfun-ai', 'stepfun']],
  [/^(?:doubao-)?seed|^coze|^kuka/, ['volcengine']],
]

function scoreMatch(id, candidate) {
  const a = norm(id), b = norm(candidate)
  const names = [b]
  if (!b.startsWith('doubao-')) names.push(`doubao-${b}`)
  for (let i = 0; i < names.length; i++) {
    if (a === names[i]) return i * 10
    const m = a.match(/^(.*?)-(\d{6,8})$/)
    if (m && m[1] === names[i]) return i * 10 + 1 + m[1].length / 100000
  }
  return Infinity
}

function pickPrice(catalog, candidates) {
  for (const candidate of candidates) {
    const makers = makerLists.find(([re]) => re.test(norm(candidate)))?.[1] || []
    let best, bestScore = Infinity
    for (const pid of makers) {
      const models = catalog?.[pid]?.models
      if (!models) continue
      for (const [id, entry] of Object.entries(models)) {
        const cost = entry?.cost
        if (!cost || typeof cost.input !== 'number' || typeof cost.output !== 'number' || (cost.input <= 0 && cost.output <= 0)) continue
        if (cost.input < 0 || cost.output < 0 || cost.input > 10000 || cost.output > 10000) continue
        const score = scoreMatch(id, candidate)
        if (score < bestScore) { bestScore = score; best = cost }
      }
    }
    if (best) return best
  }
  return undefined
}

function costOf(cost, call) {
  const input = call.in, out = call.out
  const read = call.cache_read ?? 0, write = call.cache_write ?? 0
  if (!Number.isFinite(input) || !Number.isFinite(out)) return undefined
  const prompt = input + read + write
  let chosen = cost
  const tiers = Array.isArray(cost.tiers) ? cost.tiers
    .filter(t => Number.isFinite(t?.tier?.size ?? t?.above) && prompt > (t.tier?.size ?? t?.above))
    .sort((a, b) => (a.tier?.size ?? a.above) - (b.tier?.size ?? b.above)) : []
  if (tiers.length) chosen = { ...cost, ...tiers.at(-1) }
  const pIn = chosen.input, pOut = chosen.output
  const pRead = typeof chosen.cache_read === 'number' ? chosen.cache_read : pIn
  const pWrite = typeof chosen.cache_write === 'number' ? chosen.cache_write : pIn
  const usd = (input * pIn + out * pOut + read * pRead + write * pWrite) / 1e6
  if (!Number.isFinite(usd) || usd <= 0 || usd > 10000) return undefined
  const rounded = Math.round(usd * 1e6) / 1e6
  return rounded > 0 ? rounded : usd
}

async function readJSON(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return undefined }
}

async function defaultCatalog() {
  const dirs = [join(homedir(), '.cache', 'magpie')]
  if (process.platform === 'darwin') dirs.push(join(homedir(), 'Library', 'Caches', 'magpie'))
  if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'magpie'))
  for (const dir of dirs) {
    const data = await readJSON(join(dir, 'models.json'))
    if (data && typeof data === 'object') return data
  }
  return undefined
}

export function modelPricer(cliHome, catalogLoader = defaultCatalog) {
  let catalogPromise, slugToConfig
  return async function priceOf(call) {
    const slug = call.baseModel || call.served || String(call.model || '').replace(/__[^_]+$/, '')
    if (!slug) return undefined
    catalogPromise ??= catalogLoader()
    slugToConfig ??= readJSON(join(cliHome, 'models_cache.json')).then(data => {
      const map = new Map()
      for (const m of data?.models || []) if (m?.slug && m?.config_name) map.set(String(m.slug).toLowerCase(), String(m.config_name))
      return map
    })
    const [catalog, configMap] = await Promise.all([catalogPromise, slugToConfig])
    if (!catalog) return undefined
    const config = configMap.get(slug.toLowerCase())
    const cost = pickPrice(catalog, [...(config ? [config] : []), slug])
    return cost ? costOf(cost, call) : undefined
  }
}
