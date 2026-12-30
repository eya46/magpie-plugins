import { startService } from './lib/service.mjs'

let instance, active, retry, queue = Promise.resolve()

async function configure(directory, options, key, deadline, client) {
  clearTimeout(retry)
  await instance?.close()
  instance = undefined
  active = key
  try {
    instance = await startService(directory, options, client)
  } catch (error) {
    // During a plugin update Magpie drains the previous Bun process for up
    // to ten minutes. Do not block unrelated plugins while it owns the port.
    if (error.code !== 'EADDRINUSE' || Date.now() > deadline) {
      active = undefined
      throw error
    }
    retry = setTimeout(() => {
      queue = queue.then(() => active === key && configure(directory, options, key, deadline, client))
        .catch(() => console.error('TRAE CLI 统计服务启动失败，请检查端口'))
    }, 5000)
  }
}

export default {
  id: 'traecli-usage',
  async server(input, options = {}) {
    if (!input?.directory) throw new Error('请通过 Magpie 插件宿主加载 TRAE CLI 统计')
    const key = JSON.stringify([input.directory, options])
    const ready = queue.then(() => {
      if (key !== active) return configure(input.directory, options || {}, key, Date.now() + 660_000, input.client)
    })
    queue = ready.catch(() => {})
    await ready
    return {}
  },
}
