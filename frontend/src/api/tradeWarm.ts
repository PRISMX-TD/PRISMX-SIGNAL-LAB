// 下单预热：网页与接口不同域名，浏览器在每个地址的第一次 POST 之前要先发一次「问路」请求
// （CORS 预检），多跑一趟网络；连接闲久了还要重新握手。用户打开下单弹窗、看着持仓的时候，
// 先对要用的地址发一个空的 OPTIONS（后端直接回 204，什么都不做），把问路结果和连接都备好，
// 真正按下去时就只剩那一个请求。
// 问路结果 Safari 最多记 10 分钟、Chrome 2 小时，所以每 9 分钟补一次；连接闲置约一分钟会断，
// 所以碰到屏幕时若已超过 50 秒没发过，也补一次。全部静默失败：预热没成，下单照常能下。
//
// Trade warm-up: the site and API are on different origins, so a browser's first POST to each URL
// costs an extra CORS preflight round trip, and an idle connection has to be set up again. While
// the order sheet is open or positions are on screen, send an empty OPTIONS (the backend answers
// 204 and does nothing) so both are ready and the real tap is a single request.
// Safari keeps a preflight answer for at most 10 minutes (Chrome 2 hours), hence every 9 minutes;
// idle connections close after about a minute, hence also on touch after 50 idle seconds.
// Failures are silent: trading works the same without it.
import { useEffect } from 'react'
import { isAppHidden, onForeground } from '../utils/appVisibility'
import { API_BASE } from './apiBase'
import { getToken } from './client/http'

export type TradePath = '/orders' | '/orders/close' | '/orders/modify'

export const PREFLIGHT_TTL_MS = 540_000
export const CONNECTION_IDLE_MS = 50_000

const warmedAt = new Map<string, number>()
let lastAt = -Infinity

export function resetTradeWarm() {
  warmedAt.clear()
  lastAt = -Infinity
}

function send(url: string, token: string, now: number) {
  warmedAt.set(url, now)
  lastAt = now
  // 带上与真实请求相同的两个头，浏览器记下的问路结果才对得上。
  // The same two headers as the real request, so the cached preflight answer covers it.
  fetch(url, {
    method: 'OPTIONS',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }).then(
    (r) => { if (!r.ok) warmedAt.delete(url) },
    () => { warmedAt.delete(url) },
  )
}

export function warmTrade(paths: readonly TradePath[], now = Date.now()) {
  const token = getToken()
  if (!token || isAppHidden() || paths.length === 0) return
  const urls = paths.map((p) => `${API_BASE}/api${p}`)
  const due = urls.filter((u) => now - (warmedAt.get(u) ?? -Infinity) >= PREFLIGHT_TTL_MS)
  if (due.length > 0) due.forEach((u) => send(u, token, now))
  else if (now - lastAt >= CONNECTION_IDLE_MS) send(urls[0], token, now)
}

/** 组件在屏幕上且 enabled 时保持预热。/ Keep the given trade URLs warm while mounted and enabled. */
export function useTradeWarm(paths: readonly TradePath[], enabled = true) {
  const key = paths.join(' ')
  useEffect(() => {
    if (!enabled) return
    const list = key.split(' ') as TradePath[]
    // 失败的那次会把记录清掉；不在这里立刻重试，等下一次触碰或定时。
    // A failed warm-up clears its record; the next touch or tick retries, never a tight loop.
    const run = () => warmTrade(list)
    run()
    const timer = window.setInterval(run, PREFLIGHT_TTL_MS)
    document.addEventListener('pointerdown', run, { passive: true, capture: true })
    const off = onForeground(run)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('pointerdown', run, { capture: true })
      off()
    }
  }, [key, enabled])
}
