(async () => {
  const status = document.querySelector('#status')
  const retry = document.querySelector('button')
  retry.onclick = () => location.reload()
  const failed = () => {
    status.textContent = '无法连接 TRAE CLI 统计服务，请检查插件状态和页面端口。'
    retry.hidden = false
  }
  setTimeout(failed, 8000)
  try {
    const theme = await magpie.ready
    const options = await magpie.options.get()
    const port = Number(options?.port ?? 3547)
    const local = /^(?:.*\.)?localhost$|^127\.|^\[::1\]$|^$/.test(location.hostname)
    if (!magpie.service && !local) return failed()
    const target = new URL(magpie.service || `http://127.0.0.1:${port}/`, location.href)
    target.searchParams.set('theme', theme.dark ? 'dark' : 'light')
    if (theme.lang) target.searchParams.set('lang', theme.lang)
    location.replace(target.href)
  } catch { failed() }
})()
