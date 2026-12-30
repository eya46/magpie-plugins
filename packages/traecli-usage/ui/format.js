'use strict'

// Magpie 0.1.8045's page bridge does not export the window's fmtN. Keep the
// breakpoints in sync with internal/gui/assets/app.js and test the boundaries.
function formatToken(value, chineseUnits, locale) {
  if (value == null) return '未知'
  const lang = (locale || '').toLowerCase()
  if (chineseUnits && (lang === 'zh' || lang.startsWith('zh-'))) {
    const traditional = /^zh-(tw|hk|mo|hant)/.test(lang)
    const names = traditional ? ['萬', '億'] : ['万', '亿']
    if (value >= 10000) {
      const order = value >= 100000000 ? 1 : 0
      return `${Number((value / (order ? 1e8 : 1e4)).toFixed(order + 1))} ${names[order]}`
    }
  } else {
    if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
    if (value >= 1000) {
      const [size, suffix, roundAt] = value >= 1e6 ? [1e6, 'M', 1e7] : [1e3, 'K', 1e5]
      const scaled = value / size
      return (value >= roundAt ? Math.round(scaled) : scaled.toFixed(1)) + suffix
    }
  }
  return String(value)
}
