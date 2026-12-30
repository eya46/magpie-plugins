import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { get } from 'node:http'

export function navigation(base) {
  return new Promise((resolve, reject) => {
    get(base + '/', { headers: { 'Sec-Fetch-Mode': 'navigate' } }, response => {
      let html = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { html += chunk })
      response.on('error', reject)
      response.on('end', () => resolve(html.match(/name="service-token" content="([a-f0-9]+)"/)?.[1]))
    }).on('error', reject)
  })
}

export const time = '2026-03-24T08:00:00.000Z'
export const event = (type, payload, timestamp = time) => JSON.stringify({ timestamp, type, payload })
export const meta = (id = 'thread-a') => event('session_meta', {
  id, source: 'acp', model_provider: 'trae', cwd: 'C:\\private\\repo', base_instructions: 'DO NOT COPY',
})
export const context = (id = 'turn-1') => event('turn_context', {
  turn_id: id, model: 'Kimi-K3.2-Flash', model_backend_variant: 'max', model_provider: 'trae', effort: 'high',
})
export const usage = (input = 90, output = 10) => ({ input_tokens: input, output_tokens: output,
  reasoning_output_tokens: 4, total_tokens: input + output })
export const record = (id = 'resp_2', extra = {}, timestamp = time) => event('token_usage_record', {
  thread_id: 'thread-a', turn_id: 'turn-1', response_id: id, usage: usage(), ...extra,
}, timestamp)
export const snapshot = (total, extra = {}, timestamp = time) => event('event_msg', {
  type: 'token_count', context: { model: 'Kimi-K3.2-Flash', modelProviderId: 'trae', modelBackendVariant: 'max' },
  info: { last_token_usage: usage(), total_token_usage: { total_tokens: total } }, ...extra,
}, timestamp)
export const fixture = [meta(), context(), record(), snapshot(100), snapshot(200), record('resp_3'), snapshot(300)].join('\n') + '\n'

export async function sandbox(t) {
  const home = await mkdtemp(join(tmpdir(), 'magpie-traecli-test-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }))
  const cli = join(home, '.trae', 'cli')
  const folder = join(cli, 'sessions', '2026', '03', '24')
  await mkdir(folder, { recursive: true })
  const path = join(folder, 'rollout-sample.jsonl')
  await writeFile(path, fixture)
  return { home, cli, path, folder }
}
