import { createReadStream } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseRollout } from './rollout.mjs'

export function cliHome(option) {
  const path = option || join(process.env.TRAE_HOME || join(homedir(), '.trae'), 'cli')
  if (!isAbsolute(path)) throw new Error('cliHome 需要是 TRAE CLI 数据目录的绝对路径')
  return path
}

async function* rollouts(dir, report, depth = 0) {
  let children
  try {
    if ((await lstat(dir)).isSymbolicLink()) return
    children = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code !== 'ENOENT') report.unreadable++
    return
  }
  for (const child of children) {
    const path = join(dir, child.name)
    if (child.isFile() && /^rollout-.*\.jsonl$/i.test(child.name)) yield path
    if (child.isDirectory() && depth < 3 && /^\d{1,4}$/.test(child.name)) {
      yield* rollouts(path, report, depth + 1)
    }
  }
}

async function readRollout(path, size) {
  const input = createReadStream(path, { encoding: 'utf8', end: size - 1 })
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    return await parseRollout(lines)
  } finally {
    lines.close()
    input.destroy()
  }
}

// Retain only parsed metering fields. Closed threads cost a stat on each poll.
// Re-read a changed file from the beginning to handle rewrites and torn tails.
export function scanner(home, excludedThreadIds = []) {
  let cache = new Map()
  const excluded = new Set(excludedThreadIds)
  return async function scan() {
    const report = { files: 0, unreadable: 0, invalid: 0, excluded: 0, duplicates: 0, recovered: 0 }
    const next = new Map(), sessions = new Map(), ids = new Set(), epModels = {}
    for (const folder of ['sessions', 'archived_sessions']) {
      for await (const path of rollouts(join(home, folder), report)) {
        report.files++
        let file = cache.get(path)
        try {
          const stat = await lstat(path)
          if (!stat.isFile() || !stat.size) continue
          const version = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
          if (file?.version !== version) file = { version, data: await readRollout(path, stat.size) }
        } catch {
          report.unreadable++
          continue
        }
        next.set(path, file)
        for (const [ep, model] of Object.entries(file.data.endpoints || {})) epModels[ep] ??= model
        const { calls, id, project, origin, started, invalid } = file.data
        report.invalid += invalid
        report.excluded += file.data.excluded
        if (!id || excluded.has(id)) { report.excluded += calls.length; continue }
        if (!calls.length) continue
        const session = sessions.get(id) || { id, project, origin, started, path, calls: [],
          turns: file.data.turns, incomplete: !!(invalid || file.data.excluded) }
        for (const call of calls) {
          if (ids.has(call.rid)) { report.duplicates++; continue }
          ids.add(call.rid)
          if (call.snapshot) report.recovered++
          session.calls.push(call)
        }
        sessions.set(id, session)
      }
    }
    cache = next
    for (const session of sessions.values()) {
      session.calls.sort((a, b) => a.t.localeCompare(b.t))
      for (const call of session.calls) if (call.endpoint && epModels[call.endpoint]) call.served = epModels[call.endpoint]
    }
    return { sessions: [...sessions.values()], report }
  }
}
