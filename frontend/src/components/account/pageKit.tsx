// 账户页的小件：倒计时、设备名、时间框、密码框和强度条 / account page helpers: countdown, device name, time box, password field and meter
import { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { userApi } from '../../api/client'
import { parseTime } from '../../api/utils'
import { currentLang } from '../../i18n'
import { EMPTY } from '../../utils/format'
import { hhmm, toMin } from '../acc2/WinTrack'
import Ic from '../dash2/Ic'
import LQ from '../../lib/liquid/liquid.js'

export type AccountInfo = Awaited<ReturnType<typeof userApi.me>>
export type Say = { text: string; warn?: boolean } | null
export const DAY = 86400000
export const SECS = ["profile", "security", "notifications", "festival"] as const
export type Sec = (typeof SECS)[number]
const pad = (n: number) => (n < 10 ? "0" : "") + n
// 卡上的日期：2026/09/20 / card dates
export const dayOf = (iso: string | null | undefined) => { const d = parseTime(iso ?? null); return d ? `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}` : EMPTY }

// ── 页内小部件 / page-local helpers ──

// 「你看到的 / 别人看到的」的透镜：照样稿用 growX 5 / growY 5 / barGrow 3（比全站 .dsh-sgm 的默认小一档）。
// 回调 ref 在提交时就跑，抢在引擎的 autoLens 扫描之前认领。
// The card-side lens with the sample's options (one notch smaller than the site default for .dsh-sgm);
// a callback ref runs at commit, before the engine's coalesced autoLens scan claims it.
export function segLens(el: HTMLDivElement | null) {
  const host = el as (HTMLDivElement & { _lqLens?: unknown }) | null
  if (host && !host._lqLens) host._lqLens = LQ.lens(host, { items: "button", growX: 5, growY: 5, barGrow: 3 })
}

// 弹窗里的邮箱打码：li***@example.com / masked email in dialogs, as in the sample
export function maskMail(m: string) { const i = m.indexOf("@"); return i > 0 ? m.slice(0, Math.min(2, i)) + "***" + m.slice(i) : m }

export function ymdToday() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }

// 这台设备叫什么：系统 · 浏览器 / this device: OS · browser
export function deviceName() {
  const u = navigator.userAgent
  const os = /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Mac/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : /Linux/.test(u) ? "Linux" : ""
  const br = /Edg\//.test(u) ? "Edge" : /Firefox/.test(u) ? "Firefox" : /Chrome/.test(u) ? "Chrome" : /Safari/.test(u) ? "Safari" : ""
  return [os, br].filter(Boolean).join(" · ")
}

// 时间输入：08:00、8、0800、8.30 都认；读不懂就退回原值 / lenient HH:MM input, reverts when unreadable
function readT(v: string): number | null {
  const m = /^\s*(\d{1,2})\s*[:：.]?\s*(\d{2})?\s*$/.exec(v)
  if (!m) return null
  const h = +m[1], n = +(m[2] || 0)
  return h > 24 || n > 59 || (h === 24 && n) ? null : (h % 24) * 60 + n
}
export function TimeBox({ id, label, value, onSet }: { id: string; label: string; value: string; onSet: (v: string) => void }) {
  const [txt, setTxt] = useState(value)
  const [focus, setFocus] = useState(false)
  useEffect(() => { if (!focus) setTxt(value) }, [value, focus])
  const done = () => {
    const m = readT(txt)
    if (m == null) { setTxt(value); return }
    const v = hhmm(m)
    setTxt(v)
    if (v !== value) onSet(v)
  }
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <input id={id} className="num" type="text" inputMode="numeric" maxLength={5} autoComplete="off" value={txt}
        onChange={(e) => setTxt(e.target.value)}
        onFocus={(e) => { setFocus(true); e.currentTarget.select() }}
        onBlur={() => { setFocus(false); done() }}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); done() }
          else if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); const v = hhmm((toMin(value) + (e.key === "ArrowUp" ? 15 : -15) + 1440) % 1440); setTxt(v); onSet(v) }
        }} />
    </>
  )
}

// 密码框：右边一颗眼睛切换显示 / password field with a show/hide eye
export function PwField({ id, label, value, onChange, ac, bad }: { id: string; label: string; value: string; onChange: (v: string) => void; ac: string; bad?: boolean }) {
  const { t } = useTranslation()
  const [show, setShow] = useState(false)
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <div className={"dsh-ac-i" + (bad ? " dsh-is-bad" : "")}>
        <input id={id} type={show ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={ac} spellCheck={false} />
        <button type="button" className="dsh-ac-eye" aria-label={show ? t("auth.hidePassword") : t("auth.showPassword")} aria-pressed={show} onClick={() => setShow((v) => !v)}>
          <Ic n={show ? "eyeoff" : "eye"} />
        </button>
      </div>
    </>
  )
}

// 密码强度：纯视觉反馈，不是校验——校验仍是 handlePassword 的「至少 8 位」和后端。
// 不足 8 位一律记「弱」，之后按长度 ≥12、字母+数字、含符号各加一档。
// Password strength: visual feedback only, not validation. Under 8 is "weak"; then ≥12 chars,
// letters+digits and a symbol each add a step.
function pwStrength(pw: string): 0 | 1 | 2 | 3 | 4 {
  if (!pw) return 0
  if (pw.length < 8) return 1
  let s = 1
  if (pw.length >= 12) s++
  if (/[A-Za-z]/.test(pw) && /\d/.test(pw)) s++
  if (/[^A-Za-z0-9]/.test(pw)) s++
  return Math.min(4, s) as 1 | 2 | 3 | 4
}
export function PwMeter({ pw }: { pw: string }) {
  const { t } = useTranslation()
  const k = pwStrength(pw)
  // 不到 8 位一格不亮，只说还差几位；够了以后说强度，再给一句怎么更强（和样稿一样）
  // Under 8 nothing lights and we say how many are missing; then the strength plus one tip, as in the sample.
  const tip = k >= 4 ? "" : !(/[A-Za-z]/.test(pw) && /\d/.test(pw)) ? t("acc2.pw.tipMix") : !/[^A-Za-z0-9]/.test(pw) ? t("acc2.pw.tipSym") : t("acc2.pw.tipLen")
  const txt = !pw ? t("acc2.pw.min") : pw.length < 8 ? t("acc2.pw.short", { n: 8 - pw.length }) : t(`account.pwStrength.${k}`) + (tip ? (/^(zh|ja)/.test(currentLang()) ? "，" : ", ") + tip : "")
  return (
    <div className="dsh-ac-pw" data-p={pw.length < 8 ? 0 : k}>
      <i /><i /><i /><i /><span>{txt}</span>
    </div>
  )
}
