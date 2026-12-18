// 账户菜单（2.0，样稿 v4.js 的「账户」面板）：头像那颗圆钮里长出来。
//   已连接的 MT5 账户（点一个就切过去，全站记住）、隐藏金额开关、语言、连接或解绑账户、账户与安全、退出登录。
// 原来菜单里的低频入口（自定义策略、下载 App、客服、公告、财经日历、基本面、升级、推荐官、客服后台、管理）
// 挪进了顶栏导航胶囊里的「其他」（见 Layout.tsx），手机上在底栏「其他」里。
//
// Account menu (2.0, the sample's "Account" panel), grown out of the avatar button: MT5 accounts
// (pick one to switch, remembered site-wide), hide-amounts switch, language, bind, account &
// security, log out. The other low-frequency links moved to the nav capsule's "More" (Layout.tsx).
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import { FestivalTopper } from "../festival/FestivalDecor"
import { useAccountAdj, useAccountFunds, useLive } from "../store/live"
import { liveEquity } from "../store/accountsStatus"
import { pickDefaultAccount, useLastAccount } from "../utils/useLastAccount"
import { usePrefs } from "../store/prefs"
import { APP_LANGS, currentLang, setLanguage, type AppLang } from "../i18n"
import { PpHead, ShellIc, usePpMenu } from "./dash2/Shell"

const MASK = "••••"
// 这两个和仪表盘（dash2/AcctStrip、dash2/data）同一份逻辑；不直接 import，免得把仪表盘的模块拖进外壳的首包。
// Same logic as the dashboard's (dash2/AcctStrip, dash2/data); not imported so the shell's core bundle
// doesn't pull in the dashboard modules.
function fmtMoney(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "—"
  return (v < 0 ? "−" : "") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export default function UserMenu({
  email,
  gamificationVisible,
  gamificationLevel,
  gamificationTitle,
  onLogout,
}: {
  email: string | undefined
  gamificationVisible: boolean
  // 等级/称号：随 /auth/me 一起下发，两者都有值时才显示 / shown only when both are present
  gamificationLevel?: number | null
  gamificationTitle?: string | null
  onLogout: () => void
}) {
  const { t } = useTranslation()
  const m = usePpMenu()
  const close = () => m.setOpen(false)
  const { accounts } = useLive()
  const funds = useAccountFunds()
  const adj = useAccountAdj()
  const { lastLogin, rememberAccount } = useLastAccount()
  const cur = pickDefaultAccount(accounts, lastLogin)
  const { getPref, setPref } = usePrefs()
  // 隐藏金额：和仪表盘眼睛那颗钮同一个偏好 / hide amounts: the same pref as the dashboard eye
  const hidden = getPref<boolean>("dash", "hideAmounts", false)
  const toggle = () => setPref("dash", "hideAmounts", !hidden)
  const [langOpen, setLangOpen] = useState(false)
  const lang = currentLang()
  const langLabel = (APP_LANGS.find((l) => l.code === lang) ?? APP_LANGS[0]).label
  const chooseLang = (next: AppLang) => {
    setLangOpen(false)
    if (next === lang) return
    // 时间戳与语言一起进云端（同 LanguageToggle）/ timestamp goes up with the language (as LanguageToggle)
    const at = Date.now()
    setLanguage(next, at)
    setPref("lang", "lang", next)
    setPref("lang", "at", at)
  }
  const kindOf = (mode: number | null | undefined) =>
    mode === 2 ? t("dash2.acct.real") : mode === 0 ? t("dash2.acct.demo") : mode === 1 ? t("dash2.acct.contest") : ""

  return (
    <div ref={m.rootRef} className="relative">
      <button
        ref={m.btnRef}
        type="button"
        onClick={() => m.setOpen(!m.open)}
        aria-label={t("nav.account")}
        aria-haspopup="dialog"
        aria-expanded={m.open}
        className="v2-gbtn gl"
      >
        <ShellIc n="user" />
        <FestivalTopper kind="avatar" />
      </button>

      {m.shown && (
        <div ref={m.panelRef} tabIndex={-1} role="dialog" aria-label={t("nav.account")} className={`v2-pp-pop gl${m.closing ? " is-closing" : ""}`}>
          <PpHead title={t("nav.account")} onClose={close} closeLabel={t("common.close")} />
          {(email || (gamificationVisible && gamificationLevel != null)) && (
            <p className="v2-pp-mail">
              {email}
              {gamificationVisible && gamificationLevel != null && (
                <Link to="/achievements" onClick={close}>
                  L{gamificationLevel}
                  {gamificationTitle ? ` · ${t(`gamification.titles.${gamificationTitle}`)}` : ""}
                </Link>
              )}
            </p>
          )}
          {accounts.length === 0 ? (
            <p className="v2-pp-none">{t("shell.noAcct")}</p>
          ) : (
            <div className="v2-pp-list" role="radiogroup" aria-label={t("dash2.acct.switch")}>
              {accounts.map((a) => (
                <button
                  key={a.login}
                  type="button"
                  role="radio"
                  aria-checked={a.login === cur}
                  className="v2-pp-row"
                  onClick={() => { rememberAccount(a.login); close() }}
                >
                  <span className="v2-pp-ic"><i className={`v2-lamp${a.online ? "" : " is-out"}`} /></span>
                  <span className="v2-pp-t">
                    <b className="num">{a.login}</b>
                    <small>{a.online ? [a.company || a.server, kindOf(a.tradeMode)].filter(Boolean).join(" · ") : t("shell.offline")}</small>
                  </span>
                  <span className="v2-pp-v num">{hidden ? MASK : fmtMoney(liveEquity(a, funds[a.login] ?? 0, adj[a.login]))}</span>
                  <ShellIc n="check" className="v2-pp-check" />
                </button>
              ))}
            </div>
          )}
          <div className="v2-pp-sec">
            <div className="v2-pp-sw">
              <span className="v2-pp-t">
                <b id="v2-sw-hide">{t("dash2.acct.hide")}</b>
                <small>{t("shell.hideSub")}</small>
              </span>
              <button type="button" role="switch" className="v2-sw" aria-checked={hidden} aria-labelledby="v2-sw-hide" onClick={toggle} />
            </div>
            <button type="button" className="v2-pp-row" aria-expanded={langOpen} onClick={() => setLangOpen((v) => !v)}>
              <span className="v2-pp-ic"><ShellIc n="globe" /></span>
              <span className="v2-pp-t"><b>{t("netSignal.language")}</b></span>
              <span className="v2-pp-v is-dim">{langLabel}</span>
              <ShellIc n="right" className="v2-pp-go" />
            </button>
            {langOpen && (
              <div className="v2-pp-sub" role="radiogroup" aria-label="Language / 语言">
                {APP_LANGS.map((l) => (
                  <button key={l.code} type="button" role="radio" lang={l.code} aria-checked={l.code === lang} className="v2-pp-row" onClick={() => chooseLang(l.code)}>
                    <span className="v2-pp-t">{l.label}</span>
                    <ShellIc n="check" className="v2-pp-check" />
                  </button>
                ))}
              </div>
            )}
            <Link to="/bind" onClick={close} className="v2-pp-row">
              <span className="v2-pp-ic"><ShellIc n="link" /></span>
              <span className="v2-pp-t"><b>{t("shell.bindRow")}</b></span>
              <ShellIc n="right" className="v2-pp-go" />
            </Link>
            <Link to="/account" onClick={close} className="v2-pp-row">
              <span className="v2-pp-ic"><ShellIc n="layers" /></span>
              <span className="v2-pp-t"><b>{t("shell.security")}</b></span>
              <ShellIc n="right" className="v2-pp-go" />
            </Link>
            <button type="button" className="v2-pp-row v2-pp-bye" onClick={() => { close(); onLogout() }}>
              <span className="v2-pp-ic"><ShellIc n="bye" /></span>
              <span className="v2-pp-t"><b>{t("nav.logout")}</b></span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
