// 连接 MT5 页：合作券商 MT5 直连（无需本地 Bridge）。桥接程序的部分在 /bind/bridge，桥接停用时整页隐藏，
// 旧的桥接账户在本页底部删除。
//
// 2.0（样稿 03 页面样稿/连接MT5.html，样式在 styles/v2-connect.css）：左边是一张空白的账户卡，账号和密码
// 直接写在卡面上，填一位数字卡上就长出一圈线纹；右边每个已连的账户也是一张卡（线纹由账号算出来，
// 实盘紫、模拟灰、要重新验证的琥珀色并从中间错开）。改过密码的账户就在它自己那张卡上重填。
// 还没有账户时右边是开户福利和「连上以后」；桥接程序仍是默认收起的 <details>。
// 数据流、校验、错误处理沿用原来那一套（gatewayApi.verify / remove、比赛报名意图、邮箱未验证）。
//
// Connect MT5 page: partner-broker MT5 direct connect (no local Bridge needed).
// 2.0: a blank account card takes the login and password; each bound account is a card whose guilloché is
// derived from its login (violet real, grey demo, amber and split when it needs re-verifying, re-verified in
// place). With no accounts the right side shows the partner offer and "after you connect". The bridge stays
// a closed <details>. Data flow, validation and error handling are the existing ones.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import { accountApi, bridgeVersionApi, gatewayApi } from '../api/client'
import { BRIDGE_DOWNLOAD_URL, BRIDGE_FILENAME, BRIDGE_OPEN } from '../api/bridgeDownload'
import type { MT5Account } from '../api/types'
import { useAccountAdj, useAccountFunds, useLive, usePositions } from '../store/live'
import { liveEquity } from '../store/accountsStatus'
import { localizeApiError, parseTime } from '../api/utils'
import { usePartnerBroker } from '../components/notices/PartnerBrokerCard'
import { EmailVerifyInline } from '../components/notices/EmailVerifyNotice'
import { useAuth } from '../store/auth'
import { readCompIntent, resumeCompIntent } from '../utils/competition/compIntent'
import { EMPTY } from '../utils/format'
import BindArt, { type ArtTone } from '../components/acc2/BindArt'
import Dlg from '../components/acc2/Dlg'
import Ic from '../components/dash2/Ic'
import LQ from '../lib/liquid/liquid.js'
import { toneOf } from '../components/dash2/data'

// 金额两位小数带千分位，与订单页的账本条同一种写法。
// Money with two decimals and thousands separators, as on the orders ledger.
const money2 = (n: number | null | undefined): string =>
  n == null ? EMPTY : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const pad = (n: number) => (n < 10 ? '0' : '') + n
const hm = (d: Date) => pad(d.getHours()) + ':' + pad(d.getMinutes())

// 券商字母标：英文名取每个词的首字母（最多两个），中文名取前两个字。
// Broker monogram: initials of up to two words for Latin names, first two characters otherwise.
function brokerInitials(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return 'MT'
  if (/^[A-Za-z]/.test(trimmed)) return trimmed.split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || 'MT'
  return trimmed.slice(0, 2)
}
/* 券商标：合作券商是 Make Capital 时用它的图标（照原图描的），别的券商用字母标
   Broker mark: Make Capital's own logo when that is the partner broker, a monogram otherwise */
function Mark({ name }: { name: string }) {
  if (/make\s*capital/i.test(name)) {
    return (
      <svg className="dsh-bd-mk" viewBox="154 106 694 674" aria-hidden="true" focusable="false">
        <path fill="#EDB700" d="M154.1 227.2C155.9 250.2 158.4 272.9 163.2 295.5C187.1 407.4 258.9 501.2 365.5 545.1C419.1 567.1 472.3 578.2 530.5 573.3C576.2 569.3 619 555.6 659.5 534.5C777.1 473.2 849.9 364.9 847.3 231.2H727.7C704.8 348.2 638.8 444.3 510.5 448.3C373.8 452.6 298.1 353.3 277.2 227.2ZM500.8 106.7 614 219.9 500.8 333.1 387.6 219.9ZM158 390.9 281.8 539.4V779.3H158ZM442 598.2H564.5V779.3H442ZM847.5 390.9V779.3H723.7V539.4Z" />
      </svg>
    )
  }
  return <span className="dsh-bd-mk dsh-is-mono num" aria-hidden="true">{brokerInitials(name)}</span>
}

// 账户种类：tradeMode 2 实盘、1 竞赛、0 模拟；拿不到就不写 / account kind from tradeMode
type Kind = 'real' | 'contest' | 'demo' | null
const kindOf = (a: Pick<MT5Account, 'tradeMode'>): Kind => (a.tradeMode === 2 ? 'real' : a.tradeMode === 1 ? 'contest' : a.tradeMode === 0 ? 'demo' : null)
// 券商那边已经没有这个账号（过期 / 被删），不是改了密码 / the broker no longer has the login
const isGone = (a: MT5Account) => a.revokedReason === 'account_not_found'
const toneFor = (a: MT5Account): ArtTone => (a.needsReverify ? 'dead' : kindOf(a) === 'real' ? 'real' : 'demo')
const cardCls = (tone: ArtTone) => 'dsh-bd-card dsh-is-' + tone

export default function BindPage() {
  const { t, i18n } = useTranslation()
  const { accounts, accountLimit, refreshAll } = useLive()
  // 浮盈、净值、持仓笔数与订单页同一口径：浮盈走随持仓同拍推送的值，净值 = 余额 + 浮盈 + 修正项
  // Floating P/L, equity and position counts on the Orders page's basis (pushed with positions).
  const funds = useAccountFunds()
  const adjMap = useAccountAdj()
  const positions = usePositions()
  // 没验证邮箱的新账号不能绑定（后端 /gateway/verify 也会 403）：表单上直接说明，
  // 而不是让人填完账号密码再撞一句错误。
  // Unverified accounts can't bind (the backend 403s too); say so up front.
  const { user } = useAuth()
  const emailUnverified = user?.emailVerified === false
  const { name: brokerName, url: brokerUrl } = usePartnerBroker()
  const navigate = useNavigate()
  // 带着比赛报名意图来的人要开的是本场比赛指定的户；合作券商的开户福利在这里是岔路，藏起来。
  // Visitors with a competition intent need the competition's own account; hide the partner offer.
  const [hasLocalCompIntent] = useState(() => readCompIntent() !== null)
  const competing = hasLocalCompIntent || !!user?.pendingCompetition

  // 桥接程序版本徽标：拿不到就不显示，宁缺毋错 / bridge version badge, omitted when unavailable
  const [bridgeVersion, setBridgeVersion] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    if (BRIDGE_OPEN) bridgeVersionApi.status().then((r) => { if (alive && r.latest) setBridgeVersion(r.latest) }).catch(() => {})
    return () => { alive = false }
  }, [])

  // ---------- 直连绑定 / gateway binding ----------
  const [gwLogin, setGwLogin] = useState('')
  const [gwPassword, setGwPassword] = useState('')
  const [showGwPassword, setShowGwPassword] = useState(false)
  const [gwVerifying, setGwVerifying] = useState(false)
  // 失败时只给固定的「账号或密码不正确」：后端不再回 MT5 返回码。
  // A failure shows one fixed message: the backend no longer returns the MT5 retcode.
  const [gwResult, setGwResult] = useState<{ valid: boolean; name: string; balance: number; login: string } | null>(null)
  const [gwError, setGwError] = useState('')
  const [focus, setFocus] = useState<'login' | 'pw' | null>(null)
  const [sec, setSec] = useState(0)
  const pwRef = useRef<HTMLInputElement>(null)
  const loginRef = useRef<HTMLInputElement>(null)
  const [shake, setShake] = useState(0)
  // 没连上时卡片左右晃一下 / the card shakes when binding fails
  const cardRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = cardRef.current
    if (!shake || !el || !el.animate || LQ.calm) return
    el.animate([0, -9, 8, -6, 5, -2, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 420, easing: 'ease-out' })
  }, [shake])

  // 核对中每秒报一次等了多久（一次请求，没有中间进度可报，不编百分比）
  // While verifying, say how long we've waited (one request, no real progress to report).
  useEffect(() => {
    if (!gwVerifying) { setSec(0); return }
    const t0 = Date.now()
    const id = window.setInterval(() => setSec(Math.floor((Date.now() - t0) / 1000)), 500)
    return () => window.clearInterval(id)
  }, [gwVerifying])

  const handleGatewayVerify = async () => {
    const loginNum = parseInt(gwLogin, 10)
    if (!loginNum || loginNum <= 0) {
      setGwError(t('bind.gw.errLogin'))
      setShake((n) => n + 1)
      loginRef.current?.focus()
      return
    }
    if (!gwPassword) {
      setGwError(t('bind.gw.errPassword'))
      setShake((n) => n + 1)
      pwRef.current?.focus()
      return
    }
    setGwVerifying(true)
    setGwError('')
    setGwResult(null)
    try {
      const res = await gatewayApi.verify(loginNum, gwPassword)
      setGwResult({ valid: res.valid, name: res.name, balance: res.balance, login: String(loginNum) })
      if (res.valid) {
        setGwPassword('') // 验证通过后清空密码 / clear the password once verified
        refreshAll()
        // 为比赛而来的：绑定成功就回比赛页继续报名；没有意图则留在本页。
        // Came for a competition: go back to it to finish entering; otherwise stay.
        resumeCompIntent(navigate, user)
      } else {
        setShake((n) => n + 1)
      }
    } catch (e) {
      setGwError(e instanceof Error ? localizeApiError(e.message) : t('bind.gw.errFailed'))
      setShake((n) => n + 1)
    } finally {
      setGwVerifying(false)
    }
  }

  // 用真正的 <form>：回车提交、浏览器密码管理器都能识别。
  // A real <form>: Enter submits and password managers recognise it.
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (!gwVerifying) void handleGatewayVerify()
  }

  // 连上以后：卡面亮出真的内容停一会儿，再把表单还原成空白卡，并点亮右边那张新卡
  // After a successful bind the form card shows the real face for a moment, then resets; the new card pulses.
  const [pulse, setPulse] = useState<string | null>(null)
  useEffect(() => {
    if (!gwResult?.valid) return
    const login = gwResult.login
    const id = window.setTimeout(() => {
      setGwResult(null)
      setGwLogin('')
      setPulse(login)
      document.querySelector(`[data-bd-login="${login}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }, 2600)
    return () => window.clearTimeout(id)
  }, [gwResult])
  useEffect(() => {
    if (!pulse) return
    const id = window.setTimeout(() => setPulse(null), 1400)
    return () => window.clearTimeout(id)
  }, [pulse])

  // 解绑：先问一句（弹窗说清楚会发生什么），失败必须说话。
  // Unbind: confirm first (the dialog says what happens); a failure has to say so.
  const [unb, setUnb] = useState<{ a: MT5Account; from: HTMLElement } | null>(null)
  const [unbBusy, setUnbBusy] = useState(false)
  const [unbErr, setUnbErr] = useState('')
  const handleGatewayRemove = async (login: string) => {
    setGwError('')
    setUnbErr('')
    setUnbBusy(true)
    try {
      await gatewayApi.remove(login)
      refreshAll()
      setUnb(null)
    } catch (e) {
      setUnbErr(e instanceof Error ? localizeApiError(e.message) : t('bind.gw.unbindFailed'))
    } finally {
      setUnbBusy(false)
    }
  }

  // 旧的桥接账户：桥接停用后只剩删除这一件事，不然它们会一直占着账户名额
  // Leftover bridge accounts: with the bridge off, deleting is all that's left (they'd hold account slots otherwise).
  const oldBridge = BRIDGE_OPEN ? [] : accounts.filter((a) => a.source !== 'gateway')
  const [old, setOld] = useState<{ a: MT5Account; from: HTMLElement } | null>(null)
  const [oldBusy, setOldBusy] = useState(false)
  const [oldErr, setOldErr] = useState('')
  const handleOldRemove = async (a: MT5Account) => {
    setOldErr('')
    setOldBusy(true)
    try {
      await accountApi.remove(a.login, a.server)
      refreshAll()
      setOld(null)
    } catch (e) {
      setOldErr(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
    } finally {
      setOldBusy(false)
    }
  }

  // 「账号和主密码在哪里」/ "where are my login and master password"
  const [where, setWhere] = useState<HTMLElement | null>(null)

  // 改过密码的账户：在它自己那张卡上重填 / revoked accounts re-verify on their own card
  const [re, setRe] = useState<Record<string, { pw: string; show: boolean; busy: boolean; err: string }>>({})
  const reOf = (login: string) => re[login] ?? { pw: '', show: false, busy: false, err: '' }
  const setReOf = (login: string, p: Partial<{ pw: string; show: boolean; busy: boolean; err: string }>) =>
    setRe((m) => ({ ...m, [login]: { ...(m[login] ?? { pw: '', show: false, busy: false, err: '' }), ...p } }))
  const handleReverify = async (login: string) => {
    const r = reOf(login)
    if (r.busy) return
    if (!r.pw) { setReOf(login, { err: t('bind.gw.errPassword') }); return }
    setReOf(login, { busy: true, err: '' })
    try {
      const res = await gatewayApi.verify(parseInt(login, 10), r.pw)
      if (res.valid) { setReOf(login, { pw: '', busy: false }); refreshAll(); setPulse(login) }
      else setReOf(login, { busy: false, err: t('bind.gw.verifyFailed') })
    } catch (e) {
      setReOf(login, { busy: false, err: e instanceof Error ? localizeApiError(e.message) : t('bind.gw.errFailed') })
    }
  }

  // Gateway 绑定的账号（过滤 source === "gateway"）；要重新验证的排前面
  // Direct-connect accounts; the ones needing re-verification first.
  const gatewayAccounts = accounts.filter((a) => a.source === 'gateway').sort((a, b) => Number(!!b.needsReverify) - Number(!!a.needsReverify))
  const revokedAccounts = gatewayAccounts.filter((a) => a.needsReverify)
  const has = gatewayAccounts.length > 0

  // 手机和平板上已经有账户时，表单先收成一行「再连一个账户」/ on narrow screens the form folds once you have accounts
  const [open, setOpen] = useState(false)

  const dup = gatewayAccounts.find((a) => a.login === gwLogin.trim())
  const done = !!gwResult?.valid
  const way = done ? 3 : gwVerifying ? 2 : focus === 'pw' && !gwError ? 1 : 0
  const kindWord = (k: Kind) => (k ? t(`acc2.bd.kind.${k}`) : '')
  const tag = t('bind.gw.tag')

  // 卡片下面那一行：光标在哪一栏就说那一栏的事；出错了说错在哪
  // The line under the card: speaks to the focused field, or says what went wrong.
  let msg: ReactNode
  if (gwVerifying) msg = <p>{sec < 8 ? t('acc2.bd.waiting', { name: brokerName }) : t('acc2.bd.slow', { name: brokerName })}<span className="num dsh-bd-sec">{t('acc2.bd.sec', { n: sec })}</span></p>
  else if (done && gwResult) msg = (
    <div className="dsh-bd-ok">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
      <p><b>{t('acc2.bd.okT')}</b>{t('bind.gw.verified', { name: gwResult.name, balance: gwResult.balance.toFixed(2) })}</p>
    </div>
  )
  else if (gwResult && !gwResult.valid) msg = (
    <div className="dsh-is-warn">
      <b>{t('bind.gw.verifyFailed')}</b>
      <ul><li>{t('acc2.bd.c1')}</li><li>{t('acc2.bd.c2')}</li><li>{t('acc2.bd.c3', { name: brokerName })}</li></ul>
      <p>{t('acc2.bd.stillNo')} <Link className="dsh-bd-lk" to="/support">{t('partner.claimCta')}</Link></p>
    </div>
  )
  else if (gwError) msg = <p className="dsh-is-warn">{gwError}</p>
  else if (dup && !dup.needsReverify) msg = <p>{t('acc2.bd.dupOn')}</p>
  else if (dup) msg = <p>{t(isGone(dup) ? 'acc2.bd.dupGone' : 'acc2.bd.dupRe')}</p>
  else if (emailUnverified) msg = <p>{t('acc2.bd.mailFirst')}</p>
  else if (focus === 'pw') msg = <p>{t('acc2.bd.pwHint')}</p>
  else msg = <p>{t('acc2.bd.whereQ')}<button type="button" className="dsh-bd-lk" onClick={(e) => setWhere(e.currentTarget)}>{t('acc2.bd.whereBtn')}</button></p>

  const face = (login: string, name: string, kind: Kind, company: string) => (
    <div className="dsh-bd-face">
      <Mark name={company} />
      <span className="dsh-bd-bk">{company}</span>
      <span className="dsh-bd-kd">{kind && <b>{kindWord(kind)}</b>}{tag}</span>
      <b className="dsh-bd-no num">{login}</b>
      <span className="dsh-bd-nm">{name || EMPTY}</span>
    </div>
  )

  const row = (a: MT5Account) => {
    const dead = !!a.needsReverify
    const off = !dead && !a.online
    const tone = toneFor(a)
    const company = a.company || brokerName
    const fl = funds[a.login] ?? 0
    const eq = liveEquity(a, fl, adjMap[a.login])
    const nPos = positions.filter((p) => p.login === a.login).length
    const beat = parseTime(a.lastHeartbeat ?? null)
    const r = reOf(a.login)
    return (
      <article key={a.login} data-bd-login={a.login} className={'dsh-tile dsh-bd-a' + (dead ? ' dsh-is-dead' : off ? ' dsh-is-off' : '') + (pulse === a.login ? ' dsh-is-pt' : '')}>
        <div className={cardCls(tone)}>
          <BindArt login={a.login} tone={tone} cut={dead} dim={off ? 0.45 : 1} spin={r.busy} />
          {face(a.login, a.accountName || '', kindOf(a), company)}
        </div>
        <div className="dsh-bd-d">
          {dead ? (
            <>
              <h3>{t(isGone(a) ? 'acc2.bd.goneT' : 'acc2.bd.deadT')}</h3>
              <p>{t(isGone(a) ? 'acc2.bd.goneD' : 'acc2.bd.deadD')}</p>
              <form className="dsh-bd-re" noValidate onSubmit={(e) => { e.preventDefault(); void handleReverify(a.login) }}>
                <input className="sr-only" type="text" autoComplete="username" value={a.login} tabIndex={-1} aria-hidden="true" readOnly />
                <div className={'dsh-bd-i' + (r.err ? ' dsh-is-bad' : '')}>
                  <input type={r.show ? 'text' : 'password'} autoComplete="current-password" placeholder={t(isGone(a) ? 'acc2.bd.gonePw' : 'acc2.bd.newPw')}
                    aria-label={isGone(a) ? `${t('acc2.bd.gonePw')} ${a.login}` : t('acc2.bd.newPwAria', { login: a.login })}
                    value={r.pw} readOnly={r.busy} onChange={(e) => setReOf(a.login, { pw: e.target.value, err: '' })} />
                  <button type="button" className="dsh-bd-eye" aria-label={r.show ? t('auth.hidePassword') : t('auth.showPassword')} aria-pressed={r.show} onClick={() => setReOf(a.login, { show: !r.show })}>
                    <Ic n={r.show ? 'eyeoff' : 'eye'} />
                  </button>
                </div>
                <button type="submit" className="dsh-btn dsh-primary" disabled={r.busy || emailUnverified}>
                  {r.busy && <i className="dsh-a2-spin" aria-hidden="true" />}{r.busy ? t('bind.gw.verifying') : t('acc2.bd.reconnect')}
                </button>
              </form>
              <div className="dsh-bd-msg" aria-live="polite">{r.busy ? <p>{t('acc2.bd.waiting', { name: brokerName })}</p> : r.err ? <p className="dsh-is-warn">{r.err}</p> : null}</div>
              <footer>
                <button type="button" className="dsh-bd-un" aria-haspopup="dialog" onClick={(e) => { setUnbErr(''); setUnb({ a, from: e.currentTarget }) }}>{t('bind.gw.unbind')}</button>
              </footer>
            </>
          ) : (
            <>
              <div className="dsh-bd-eq"><span>{t('bind.equity')}</span><b className="num">{money2(eq)}</b><small>{a.accountCurrency || 'USD'}</small></div>
              <dl>
                <div><dt>{t('bind.balance')}</dt><dd className="num">{money2(a.balance)}</dd></div>
                <div><dt>{t('acc2.bd.float')}</dt><dd className={'num ' + toneOf(fl)}>{(fl > 0 ? '+' : '') + money2(fl)}</dd></div>
                <div><dt>{t('bind.leverage')}</dt><dd className="num">{a.leverage ? `1:${a.leverage}` : EMPTY}</dd></div>
                <div><dt>{t('acc2.bd.pos')}</dt><dd className="num">{t('acc2.bd.posN', { count: nPos })}</dd></div>
              </dl>
              <footer>
                <span className="dsh-bd-st"><i />{off ? (beat ? t('acc2.bd.offAt', { t: hm(beat) }) : t('common.offline')) : t('common.online')}</span>
                <Link className="dsh-bd-go" to="/orders">{t('acc2.bd.positions')}<Ic n="right" /></Link>
                <button type="button" className="dsh-bd-un" aria-haspopup="dialog" onClick={(e) => { setUnbErr(''); setUnb({ a, from: e.currentTarget }) }}>{t('bind.gw.unbind')}</button>
              </footer>
            </>
          )}
        </div>
      </article>
    )
  }

  const nOn = gatewayAccounts.length - revokedAccounts.length
  const list = (xs: string[]) => xs.join(/^(zh|ja)/.test(i18n.language || '') ? '、' : ', ')

  return (
    <div className="dsh dsh-bd">
      <header className="dsh-bd-head">
        <div>
          <h1>{t('bind.title')}</h1>
          <p><span>{t('acc2.bd.sub')}</span> <span>{t('acc2.bd.only', { name: brokerName })}</span></p>
        </div>
        {has && (
          <p className="dsh-bd-q">
            <Trans i18nKey="acc2.bd.count" values={{ n: nOn }} components={{ b: <b className="num" /> }} />
            <span className="dsh-bd-lim">{accountLimit == null ? t('acc2.bd.noLimit') : t('acc2.bd.limit', { n: accountLimit })}</span>
            {revokedAccounts.length > 0 && <em>{t('acc2.bd.countRe', { n: revokedAccounts.length, logins: list(revokedAccounts.map((a) => a.login)) })}</em>}
          </p>
        )}
      </header>

      {competing && (
        <div className="dsh-tile dsh-bd-note" role="status">
          <span className="dsh-bd-ni" aria-hidden="true"><Ic n="target" /></span>
          <p>
            <b>{user?.pendingCompetition ? t('acc2.bd.compT', { name: user.pendingCompetition.name }) : t('acc2.bd.compT0')}</b>
            {t('acc2.bd.compD')}
          </p>
        </div>
      )}

      <div className={'dsh-bd-g' + (has ? '' : ' dsh-is-first')}>
        {/* 左：一张空白卡用来填账号 / left: a blank card to fill in */}
        <div className={'dsh-bd-fw' + (has ? ' dsh-has-l' : '') + (has && !open ? ' dsh-is-fold' : '')}>
          <button type="button" className="dsh-tile dsh-bd-add" aria-expanded={open} onClick={() => { setOpen(true); window.setTimeout(() => loginRef.current?.focus(), 60) }}>
            <span className="dsh-bd-plus" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg></span>
            <span><b>{t('acc2.bd.addMore')}</b></span>
          </button>
          <section className="dsh-tile dsh-bd-f">
            <form noValidate autoComplete="on" onSubmit={onSubmit}>
              <div ref={cardRef} className={'dsh-bd-card' + (done ? ' dsh-is-real dsh-is-done' : ' dsh-is-blank') + (gwVerifying ? ' dsh-is-busy' : '') + (emailUnverified ? ' dsh-is-off' : '')}>
                <BindArt login={done && gwResult ? gwResult.login : gwLogin} tone={done ? 'real' : 'blank'} spin={gwVerifying} />
                <i className="dsh-bd-edge" aria-hidden="true" />
                <div className="dsh-bd-fs">
                  <header><Mark name={brokerName} /><b>{brokerName}</b><span>{t('acc2.bd.anyKind')}</span></header>
                  <label htmlFor="gw-login">{t('acc2.bd.login')}</label>
                  <div className={'dsh-bd-i' + (gwError === t('bind.gw.errLogin') ? ' dsh-is-bad' : '')}>
                    <input
                      ref={loginRef}
                      id="gw-login"
                      className="num dsh-bd-login"
                      type="text"
                      inputMode="numeric"
                      autoComplete="username"
                      maxLength={12}
                      placeholder={t('acc2.bd.loginPh')}
                      spellCheck={false}
                      value={gwLogin}
                      disabled={emailUnverified}
                      readOnly={gwVerifying}
                      onFocus={() => setFocus('login')}
                      onBlur={() => setFocus(null)}
                      onChange={(e) => { setGwLogin(e.target.value.replace(/\D/g, '')); setGwError(''); setGwResult(null) }}
                    />
                  </div>
                  <label htmlFor="gw-password">{t('bind.gw.passwordPlaceholder')}</label>
                  {/* 显示/隐藏密码切换（与登录页同一套文案）/ show/hide toggle (same copy as login) */}
                  <div className={'dsh-bd-i' + (gwError === t('bind.gw.errPassword') || (gwResult && !gwResult.valid) ? ' dsh-is-bad' : '')}>
                    <input
                      ref={pwRef}
                      id="gw-password"
                      type={showGwPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      placeholder={t('acc2.bd.pwPh')}
                      spellCheck={false}
                      value={gwPassword}
                      disabled={emailUnverified}
                      readOnly={gwVerifying}
                      onFocus={() => setFocus('pw')}
                      onBlur={() => setFocus(null)}
                      onChange={(e) => { setGwPassword(e.target.value); setGwError(''); setGwResult(null) }}
                    />
                    <button type="button" className="dsh-bd-eye" onClick={() => setShowGwPassword((v) => !v)}
                      title={showGwPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                      aria-label={showGwPassword ? t('auth.hidePassword') : t('auth.showPassword')} aria-pressed={showGwPassword}>
                      <Ic n={showGwPassword ? 'eyeoff' : 'eye'} />
                    </button>
                  </div>
                </div>
                {done && gwResult && face(gwResult.login, gwResult.name, null, brokerName)}
              </div>
              {emailUnverified && <EmailVerifyInline reason="bind" className="dsh-bd-verify" />}
              <div className="dsh-bd-msg" aria-live="polite">{msg}</div>
              {!done && (
                <button type="submit" className="dsh-btn dsh-primary" disabled={emailUnverified || gwVerifying}>
                  {gwVerifying && <i className="dsh-a2-spin" aria-hidden="true" />}
                  {gwVerifying ? t('bind.gw.verifying') : t('acc2.bd.connect')}
                </button>
              )}
            </form>
            <ol className="dsh-bd-way" data-way={way} aria-label={t('acc2.bd.wayAria')}>
              <li><i /><span>{t('acc2.bd.w1')}</span></li>
              <li><i /><span>{t('acc2.bd.w2')}</span></li>
              <li><i /><span>{t('acc2.bd.w3')}</span></li>
            </ol>
          </section>
        </div>

        {/* 右：已连的账户；一个都没有时是开户福利和「连上以后」/ right: bound accounts, or the offer and next steps */}
        <div className="dsh-bd-side">
          {has ? (
            <>
              <h2 className="sr-only">{t('bind.gw.boundTitle')}</h2>
              <div className="dsh-bd-l">{gatewayAccounts.map(row)}</div>
            </>
          ) : (
            <>
              {/* 开户福利：只在还没有直连账号、也不是为比赛而来时出现 / partner offer, only with no account and no competition intent */}
              {!competing && brokerUrl && (
                <section className="dsh-tile dsh-bd-of">
                  <h2>{t('partner.compactTitle', { name: brokerName })}</h2>
                  <p>{t('partner.compactDesc')}</p>
                  <a className="dsh-tbtn" href={brokerUrl} target="_blank" rel="noopener noreferrer nofollow sponsored">
                    {t('partner.cta')}
                    <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6H6.5A1.5 1.5 0 0 0 5 7.5v10A1.5 1.5 0 0 0 6.5 19h10a1.5 1.5 0 0 0 1.5-1.5V15M13 5h6v6M19 5l-8.5 8.5" /></svg>
                  </a>
                  <small>{t('partner.claimNote')} <Link className="dsh-bd-lk" to="/support">{t('partner.claimCta')}</Link></small>
                </section>
              )}
              <section className="dsh-tile dsh-bd-af">
                <h2>{t('acc2.bd.afterT')}</h2>
                <ul>
                  {([
                    ['/app', 'signal', 'a1'],
                    ['/charts', 'layers', 'a2'],
                    ['/orders', 'swap', 'a3'],
                    ...(user?.leaderboardVisible ? [['/leaderboard', 'target', 'a4']] : []),
                  ] as [string, string, string][]).map(([to, ic, k]) => (
                    <li key={k}>
                      <Link to={to}>
                        <span className="dsh-bd-ic" aria-hidden="true"><Ic n={ic} /></span>
                        <span><b>{t(`acc2.bd.${k}T`)}</b><small>{t(`acc2.bd.${k}D`)}</small></span>
                        <Ic n="right" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          )}
        </div>
      </div>

      {/* 桥接程序入口（默认折叠）。原生 <details>：键盘可达与「点标题展开」浏览器已经给全了。
          Bridge entry, collapsed by default; native <details> gives keyboard access and semantics. */}
      {BRIDGE_OPEN && (
        <details className="dsh-tile dsh-bd-br">
          <summary>
            <span><b>{t('bind.bridgeEntry.collapsedTitle')}</b><small>{t('bind.bridgeEntry.collapsedHint')}</small></span>
            <Ic n="chevd" />
          </summary>
          <div>
            <p><b>{t('bind.bridgeEntry.title')}</b> {t('bind.bridgeEntry.desc', { name: brokerName })}</p>
            <ul>
              <li>{t('bind.bridgeEntry.f1')}</li><li>{t('bind.bridgeEntry.f2')}</li><li>{t('bind.bridgeEntry.f3')}</li><li>{t('bind.bridgeEntry.f4')}</li>
            </ul>
            <div>
              <a href={BRIDGE_DOWNLOAD_URL} download={BRIDGE_FILENAME} className="dsh-tbtn">
                {t('bind.bridgeEntry.downloadCta')}
                {bridgeVersion && <small className="num">v{bridgeVersion}</small>}
              </a>
              <Link to="/bind/bridge" className="dsh-tbtn dsh-bd-line">{t('bind.bridgeEntry.openCta')}</Link>
              <Link to="/download" className="dsh-bd-lk">{t('bind.bridgeEntry.guideLink')}</Link>
            </div>
            <small>{t('download.platform')}</small>
          </div>
        </details>
      )}

      {/* 旧的桥接账户，只有名下还有的人看得到 / leftover bridge accounts, only for users who still have any */}
      {oldBridge.length > 0 && (
        <section className="dsh-tile dsh-bd-old">
          <h2>{t('acc2.bd.brT')}</h2>
          <p>{t('acc2.bd.brD')}</p>
          <ul>
            {oldBridge.map((a) => (
              <li key={a.login + '|' + (a.server ?? '')}>
                <span><b className="num">{a.login}</b><small>{[a.accountName, a.company].filter(Boolean).join(' · ') || EMPTY}</small></span>
                <button type="button" className="dsh-tbtn dsh-bd-line" aria-haspopup="dialog" aria-label={t('acc2.bd.brAria', { login: a.login })}
                  onClick={(e) => { setOldErr(''); setOld({ a, from: e.currentTarget }) }}>{t('common.delete')}</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 删旧桥接账户之前先问一句 / confirm before deleting a leftover bridge account */}
      <Dlg open={!!old} from={old?.from} onClose={() => setOld(null)} busy={oldBusy} label={old ? t('acc2.bd.brAria', { login: old.a.login }) : ''}>
        {old && (
          <div className="dsh-bd-ask">
            <h2><Trans i18nKey="acc2.bd.brAskT" values={{ login: old.a.login }} components={{ n: <span className="num" /> }} /></h2>
            <ul>
              <li><b>{t('acc2.bd.br1')}</b>{t('acc2.bd.br1d')}</li>
              <li><b>{t('acc2.bd.u1')}</b>{t('acc2.bd.u1d')}</li>
              <li><b>{t('acc2.bd.u4')}</b></li>
            </ul>
            {oldErr && <p className="dsh-is-warn" role="alert">{oldErr}</p>}
            <div>
              <button type="button" className="dsh-tbtn" onClick={() => setOld(null)} disabled={oldBusy}>{t('common.cancel')}</button>
              <button type="button" className="dsh-tbtn dsh-bd-danger" onClick={() => void handleOldRemove(old.a)} disabled={oldBusy}>
                {oldBusy && <i className="dsh-a2-spin" aria-hidden="true" />}{oldErr ? t('acc2.bd.again') : t('common.delete')}
              </button>
            </div>
          </div>
        )}
      </Dlg>

      {/* 解绑之前先说清楚会怎样 / say what unbinding does before doing it */}
      <Dlg open={!!unb} from={unb?.from} onClose={() => setUnb(null)} busy={unbBusy} label={unb ? t('acc2.bd.unAria', { login: unb.a.login }) : ''}>
        {unb && (
          <div className="dsh-bd-ask">
            <h2><Trans i18nKey="acc2.bd.unT" values={{ login: unb.a.login }} components={{ n: <span className="num" /> }} /></h2>
            <ul>
              {!unb.a.needsReverify && <li><b>{t('acc2.bd.u1')}</b>{t('acc2.bd.u1d')}</li>}
              {!unb.a.needsReverify && <li><b>{t('acc2.bd.u2')}</b>{t('acc2.bd.u2d')}</li>}
              <li><b>{t('acc2.bd.u3')}</b>{t('acc2.bd.u3d')}</li>
              <li><b>{t('acc2.bd.u4')}</b>{t('acc2.bd.u4d')}</li>
            </ul>
            {accounts.length === 1 && <p>{t('acc2.bd.uLast')}</p>}
            {unbErr && <p className="dsh-is-warn" role="alert">{unbErr}</p>}
            <div>
              <button type="button" className="dsh-tbtn" onClick={() => setUnb(null)} disabled={unbBusy}>{t('common.cancel')}</button>
              <button type="button" className="dsh-tbtn dsh-bd-danger" onClick={() => void handleGatewayRemove(unb.a.login)} disabled={unbBusy}>
                {unbBusy && <i className="dsh-a2-spin" aria-hidden="true" />}{unbErr ? t('acc2.bd.again') : t('bind.gw.unbind')}
              </button>
            </div>
          </div>
        )}
      </Dlg>

      {/* 账号和主密码在哪里 / where to find the login and master password */}
      <Dlg open={!!where} from={where} onClose={() => setWhere(null)} width={480} label={t('acc2.bd.whT')}>
        <div className="dsh-bd-wh">
          <header><h2>{t('acc2.bd.whT')}</h2><button type="button" className="dsh-a2-x" onClick={() => setWhere(null)} aria-label={t('common.close')}><Ic n="x" /></button></header>
          <section>
            <h3>{t('acc2.bd.wh1')}</h3>
            <div className="dsh-bd-win"><p className="num"><mark>52013847</mark>: {brokerName.replace(/\s+/g, '')}-Live - XAUUSD,H1</p><span><i /><i /><i /></span></div>
            <p>{t('acc2.bd.wh1d')}</p>
          </section>
          <section>
            <h3>{t('acc2.bd.wh2')}</h3>
            <div className="dsh-bd-ph"><Mark name={brokerName} /><p><b>{t('acc2.bd.whName')}</b><small className="num"><mark>52013847</mark> - {brokerName.replace(/\s+/g, '')}-Live</small></p><Ic n="right" /></div>
            <p>{t('acc2.bd.wh2d')}</p>
          </section>
          <section>
            <h3>{t('acc2.bd.wh3')}</h3>
            <p><Trans i18nKey="acc2.bd.wh3d" values={{ name: brokerName }} components={{ m: <mark />, e: <em /> }} /></p>
          </section>
        </div>
      </Dlg>
    </div>
  )
}
