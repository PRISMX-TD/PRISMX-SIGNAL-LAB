// 下载 App 页（2.0，样稿 03 页面样稿/下载App.html，样式在 styles/v2-account2.css）。
// 右边一台手机，点哪一步，屏幕就演哪一步。按打开的地方给不同的第一眼：电脑上先给二维码，安卓手机上
// 先给按钮，iPhone 默认切到「iPhone」教怎么加到主屏幕（没有 iPhone 版 App），微信里先说怎么跳出去，
// App 里（安装包带原生 SignalUpdate 插件，1.0.5 起）变成「下载并安装」，进度走在按钮里。
// 直链见 api/appDownload.ts；App 内更新见 utils/nativeApkUpdate.ts。
//
// App download page (2.0). A phone on the right acts out whichever step is selected. The first view depends
// on where the page is opened: QR on a computer, a button on Android, the iPhone tab (add to Home Screen; there
// is no iPhone app) on iOS, "open in a browser" inside WeChat, and an in-App "download and install" with the
// progress inside the button when the APK has the native SignalUpdate plugin (1.0.5+).
import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { Link } from 'react-router-dom'
import { QRCodeSVG } from 'qrcode.react'
import { Trans, useTranslation } from 'react-i18next'
import { APP_DOWNLOAD_URL, APP_FILENAME } from '../api/appDownload'
import { isNativeApp } from '../utils/inAppBrowser'
import {
  type ApkUpdateState, type ApkUpdater, downloadAndInstall, getApkUpdater, installDownloaded, probeApkUpdater,
} from '../utils/nativeApkUpdate'
import Ic from '../components/dash2/Ic'
import shotSig from '../components/acc2/shots/m-sig.webp'
import LQ from '../lib/liquid/liquid.js'
import shotDash from '../components/acc2/shots/m-dash.webp'

const UA = typeof navigator !== 'undefined' ? navigator.userAgent : ''
// iPhone 用户点下载只会拿到一个装不了的文件，所以默认就切到 iPhone 那一套。
// iPhone users would only get a file they can't install, so they start on the iPhone tab.
const isIOS = /iPhone|iPad|iPod/i.test(UA)
const isWeChat = /MicroMessenger/i.test(UA)
const isAndroid = /Android/i.test(UA)

type At = 'pc' | 'and' | 'wx' | 'app'
type Os = 'a' | 'i'

const DOWN = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" /></svg>
const LOCK = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><rect x="6" y="10.5" width="12" height="9" rx="2.5" /><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" /></svg>
const SHARE = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 14.5v-11M8.3 7 12 3.3 15.7 7M8 10.5H6.5v10h11v-10H16" /></svg>
const ADD = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4" /><path d="M12 8.5v7M8.5 12h7" /></svg>
const GLOBE = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.4 2.4 3.5 5.2 3.5 8.5s-1.1 6.1-3.5 8.5c-2.4-2.4-3.5-5.2-3.5-8.5s1.1-6.1 3.5-8.5Z" /></svg>
const GRID = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" /></svg>
const Mark = () => <span className="dsh-dl-mk"><img src="/logo-128.png" alt="" /></span>

/* 手机里的画面：每一步一屏，切换时重新挂载让动画从头演
   The phone's screens, one per step; remounted on change so the animation replays */
function Screen({ k, host }: { k: string; host: string }) {
  const { t } = useTranslation()
  const url = <div className="dsh-dl-url">{LOCK}{host}</div>
  const web = (bar: boolean) => (
    <div className="dsh-dl-web">
      {!bar && url}
      <div className="dsh-dl-pg">
        {bar ? <img className="dsh-dl-crop" src={shotSig} alt="" /> : (
          <>
            <Mark />
            <h3><Trans i18nKey="acc2.dl.title" components={{ br: <br /> }} /></h3>
            <span className="dsh-dl-sbtn">{DOWN}{t('acc2.dl.ph.dl')}</span>
            <p>{t('appDownload.platform')}</p>
          </>
        )}
      </div>
      {bar && (
        <div className="dsh-dl-bar">
          {url}
          <div className="dsh-dl-tb"><Ic n="left" /><Ic n="right" /><b className="dsh-dl-hot">{SHARE}</b><Ic n="layers" />{GRID}</div>
        </div>
      )}
    </div>
  )
  const home = (push: boolean) => (
    <>
      <div className="dsh-dl-home">
        {Array.from({ length: 11 }, (_, i) => <i key={i} />)}
        <span className="dsh-dl-app"><Mark /><em>Signal Lab</em></span>
      </div>
      <div className="dsh-dl-open"><img src={shotDash} alt="" /></div>
      {push && (
        <div className="dsh-dl-push"><Mark /><span><b>{t('acc2.dl.ph.pushT')}</b>{t('acc2.dl.ph.pushD')}</span><time>{t('acc2.dl.ph.now')}</time></div>
      )}
    </>
  )
  let body: JSX.Element
  if (k === 'a0') body = (
    <>
      {web(false)}
      <div className="dsh-dl-note">{DOWN}<span><b>{APP_FILENAME}</b><em className="dsh-t1">{t('acc2.dl.ph.dling')}</em><em className="dsh-t2">{t('acc2.dl.ph.dled')}</em><i><u /></i></span></div>
    </>
  )
  else if (k === 'a1') body = (
    <>
      <div className="dsh-dl-set">
        <p><Ic n="left" />{t('acc2.dl.ph.set')}</p>
        <h3>{t('acc2.dl.ph.unk')}</h3>
        <div className="dsh-dl-row"><span className="dsh-dl-chr">{GLOBE}</span><b>{t('acc2.dl.ph.br')}</b></div>
        <div className="dsh-dl-row"><span className="dsh-dl-grow"><b>{t('acc2.dl.ph.allow')}</b>{t('acc2.dl.ph.allowD')}</span><span className="dsh-dl-sw"><i /></span><span className="dsh-dl-tap" /></div>
      </div>
      <div className="dsh-dl-ask">
        <div><Mark /><b>Signal Lab</b></div>
        <p>{t('acc2.dl.ph.ask')}</p>
        <p className="dsh-dl-ok"><span>{t('acc2.dl.ph.cancel')}</span><span>{t('acc2.dl.ph.install')}</span></p>
      </div>
    </>
  )
  else if (k === 'a2') body = home(false)
  else if (k === 'i0') body = web(true)
  else if (k === 'i1') body = (
    <>
      {web(true)}
      <div className="dsh-dl-dim" />
      <div className="dsh-dl-sheet">
        <div className="dsh-dl-sh"><Mark /><span><b>Signal Lab</b>{host}</span></div>
        <ul><li>{t('acc2.dl.ph.copy')}</li><li>{t('acc2.dl.ph.mark')}</li><li className="dsh-dl-pick">{t('acc2.dl.i1')}{ADD}</li><li>{t('acc2.dl.ph.find')}</li></ul>
      </div>
    </>
  )
  else body = home(true)
  return (
    <div className={'dsh-dl-sc dsh-dl-sc-' + k}>
      {body}
      <p className="dsh-dl-st num">
        <span>9:41</span>
        <svg viewBox="0 0 46 14" aria-hidden="true"><rect x="0" y="8" width="3" height="5" rx="1" /><rect x="5" y="5" width="3" height="8" rx="1" /><rect x="10" y="2" width="3" height="11" rx="1" /><rect x="21" y="2" width="21" height="10.5" rx="3" fill="none" stroke="currentColor" /><rect x="23" y="4" width="14" height="6.5" rx="1.5" /></svg>
      </p>
    </div>
  )
}

// 安卓 / iPhone 的透镜：样稿用引擎默认值 LQ.lens(os, { items: 'button' })（growX 8 / growY 6 / barGrow 6），回调 ref 抢在 autoLens 之前认领
// The OS lens with the sample's engine defaults; a callback ref claims it before the coalesced autoLens scan.
function osLens(el: HTMLDivElement | null) {
  const host = el as (HTMLDivElement & { _lqLens?: unknown }) | null
  if (host && !host._lqLens) host._lqLens = LQ.lens(host, { items: 'button' })
}

export default function AppDownloadPage() {
  const { t } = useTranslation()
  const host = typeof location !== 'undefined' ? location.hostname.replace(/^www\./, '') : 'prismxsignallab.com'
  const site = typeof location !== 'undefined' ? location.origin : ''

  // 只有探针答上来才切到 App 内下载；探测期间与探测失败都保持原来的链接。
  // Switch to in-App download only once the probe answers; until then (or on failure) keep the link.
  const [updater, setUpdater] = useState<ApkUpdater | null>(null)
  const [currentVersion, setCurrentVersion] = useState<string | null>(null)
  const [update, setUpdate] = useState<ApkUpdateState>({ kind: 'idle' })
  useEffect(() => {
    if (!isNativeApp()) return
    const u = getApkUpdater()
    if (!u) return
    let alive = true
    probeApkUpdater(u).then((info) => {
      if (!alive || !info) return
      setUpdater(u)
      setCurrentVersion(info.versionName)
    })
    return () => { alive = false }
  }, [])
  const busy = update.kind === 'downloading' || update.kind === 'opening'
  // 包已经下好（安装界面被退出、或刚去设置里允许了安装）时，按钮只做「安装」。
  // When the package is already downloaded (installer dismissed, or permission just granted), the button only installs.
  const installOnly = update.kind === 'opened' || update.kind === 'needPermission'
  const onUpdate = () => {
    if (!updater || busy) return
    void (installOnly ? installDownloaded(updater, setUpdate) : downloadAndInstall(updater, APP_DOWNLOAD_URL, setUpdate))
  }
  // 旧安装包（没有原生插件）在 App 里也还是走链接 / older APKs keep the plain link
  const onDownload = updater ? (e: MouseEvent<HTMLAnchorElement>) => { e.preventDefault(); onUpdate() } : undefined
  const failed = update.kind === 'failed' ? update.reason : null
  const statusText =
    update.kind === 'opening' ? t('appDownload.inApp.opening')
      : update.kind === 'opened' ? t('appDownload.inApp.opened')
      : update.kind === 'upToDate' ? t('appDownload.inApp.upToDate', { version: update.version })
      : update.kind === 'needPermission' ? t('appDownload.inApp.needPermission')
      : failed === 'network' ? t('appDownload.inApp.failedNetwork')
      : failed === 'package' ? t('appDownload.inApp.failedPackage')
      : failed === 'install' ? t('appDownload.inApp.failedInstall')
      : null
  const upLabel =
    update.kind === 'downloading'
      ? update.percent === null ? t('appDownload.inApp.downloadingNoSize') : t('appDownload.inApp.downloading', { percent: update.percent })
      : update.kind === 'opening' ? t('acc2.dl.opening')
      : installOnly ? t('appDownload.inApp.installOnlyBtn')
      : update.kind === 'upToDate' ? t('acc2.dl.recheck')
      : failed ? t('acc2.dl.retry')
      : t('appDownload.inApp.installBtn')
  const fill = update.kind === 'downloading' ? (update.percent ?? 0) / 100 : update.kind === 'opening' ? 1 : 0

  const [narrow] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.('(max-width: 760px)').matches)
  const at: At = updater ? 'app' : isWeChat ? 'wx' : narrow || isAndroid || isIOS ? 'and' : 'pc'
  const [os, setOs] = useState<Os>(isIOS ? 'i' : 'a')
  const [step, setStep] = useState(0)
  const pickOs = (v: Os) => { if (v !== os) { setOs(v); setStep(0) } }

  // 微信里：复制链接去浏览器打开 / WeChat: copy the link to open in a browser
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  const copyTimer = useRef(0)
  useEffect(() => () => window.clearTimeout(copyTimer.current), [])
  const copy = () => {
    const done = (v: 'ok' | 'fail') => { setCopied(v); window.clearTimeout(copyTimer.current); copyTimer.current = window.setTimeout(() => setCopied(null), 3200) }
    if (navigator.clipboard) navigator.clipboard.writeText(site + '/app-download').then(() => done('ok'), () => done('fail'))
    else done('fail')
  }

  const a = os === 'a'
  const steps: [string, string][] = a
    ? [[t('acc2.dl.a0'), t(at === 'pc' ? 'acc2.dl.a0pc' : 'acc2.dl.a0m')], [t('acc2.dl.a1'), t('acc2.dl.a1d')], [t('acc2.dl.a2'), t('acc2.dl.a2d')]]
    : [[t('acc2.dl.i0'), t(at === 'pc' ? 'acc2.dl.i0pc' : 'acc2.dl.i0m', { host })], [t('acc2.dl.i1'), t('acc2.dl.i1d')], [t('acc2.dl.i2'), t('acc2.dl.i2d')]]
  const notes: [string, string][] = !a && at !== 'app' && at !== 'wx'
    ? [[t('acc2.dl.nI1'), t('acc2.dl.nI1d')], [t('acc2.dl.nI2'), t('acc2.dl.nI2d')], [t('acc2.dl.nI3'), t('acc2.dl.nI3d')]]
    : [[t('acc2.dl.nA1'), t('acc2.dl.nA1d')], [t('acc2.dl.nA2'), t('acc2.dl.nA2d')], [t('acc2.dl.nA3'), t('acc2.dl.nA3d')]]

  const mainBtn = a ? (
    <a href={APP_DOWNLOAD_URL} download={APP_FILENAME} onClick={onDownload} className={'dsh-dl-cta dsh-lq-go' + (at === 'pc' ? '' : ' dsh-is-full')}>
      {DOWN}{t('appDownload.downloadBtn')}
    </a>
  ) : (
    <Link to="/dashboard" className={'dsh-dl-cta dsh-lq-go' + (at === 'pc' ? '' : ' dsh-is-full')}>{t('acc2.dl.openWeb')}</Link>
  )

  const get = at === 'pc' ? (
    <div className="dsh-dl-q">
      <div className="dsh-dl-qr" role="img" aria-label={a ? t('acc2.dl.qrApk') : t('acc2.dl.qrWeb')}>
        <QRCodeSVG value={a ? APP_DOWNLOAD_URL : site} size={144} level="M" bgColor="#ffffff" fgColor="#0b0a10" />
      </div>
      <div>
        <b>{a ? t('appDownload.scanTitle') : t('acc2.dl.scanI')}</b>
        <p>{a ? t('appDownload.scanDesc') : t('acc2.dl.iosPc')}</p>
        {mainBtn}
        {a && <small>{t('appDownload.platform')}</small>}
      </div>
    </div>
  ) : (
    <div className="dsh-dl-b">
      {mainBtn}
      <small>{a ? t('appDownload.platform') : t('acc2.dl.iosM')}</small>
    </div>
  )

  return (
    <div className="dsh dsh-dl">
      <div className={'dsh-dl-g dsh-is-' + at}>
        <div className="dsh-dl-l">
          <h1>{at === 'app' ? t('acc2.dl.updT') : <Trans i18nKey="acc2.dl.title" components={{ br: <br /> }} />}</h1>
          <p className="dsh-dl-s">{at === 'app' ? t('acc2.dl.updS') : t('acc2.dl.sub')}</p>

          {at === 'wx' ? (
            <div className="dsh-tile dsh-dl-wx">
              <svg viewBox="0 0 90 70" aria-hidden="true"><path d="M8 62C10 34 34 14 76 10M62 3l16 7-11 14" /></svg>
              <b>{t('acc2.dl.wxT')}</b>
              <p>{t('acc2.dl.wxD')}</p>
              <button type="button" className="dsh-tbtn" onClick={copy}>{t('acc2.dl.copy')}</button>
              <p className={'dsh-dl-m' + (copied === 'fail' ? ' dsh-is-w' : '')} aria-live="polite">{copied === 'ok' ? t('acc2.dl.copied') : copied === 'fail' ? t('acc2.dl.copyFail') : ''}</p>
            </div>
          ) : at === 'app' ? (
            <div className="dsh-tile dsh-dl-up">
              <div className="dsh-dl-v"><Mark /><span><b>Signal Lab</b><small className="num">{currentVersion ? t('appDownload.inApp.current', { version: currentVersion }) : t('appDownload.platform')}</small></span></div>
              <button type="button" onClick={onUpdate} aria-disabled={busy || undefined}
                className={'dsh-dl-go' + (busy ? ' dsh-is-busy' : update.kind === 'upToDate' ? ' dsh-is-q' : '') + (update.kind === 'downloading' && update.percent === null ? ' dsh-is-ind' : '')}>
                <i style={{ transform: `scaleX(${fill})` }} />
                <span className="num">{upLabel}</span>
              </button>
              <p className={'dsh-dl-m' + (failed ? ' dsh-is-w' : '')} aria-live="polite">{statusText}</p>
              {(failed === 'network' || failed === 'install') && (
                // 不带 onClick：交给系统浏览器下载，与旧安装包同一条路。
                // No onClick: hands the link to the system browser, same path as older APKs.
                <a href={APP_DOWNLOAD_URL} download={APP_FILENAME} className="dsh-dl-lk">{t('appDownload.inApp.browserFallback')}</a>
              )}
            </div>
          ) : (
            <>
              <div className="dsh-sgm dsh-dl-os" role="group" aria-label={t('acc2.dl.osAria')} ref={osLens}>
                <button type="button" aria-pressed={a} onClick={() => pickOs('a')}>{t('acc2.dl.and')}</button>
                <button type="button" aria-pressed={!a} onClick={() => pickOs('i')}>{t('acc2.dl.ios')}</button>
              </div>
              {get}
              {/* 三步：点哪一步，右边的手机就演哪一步 / three steps; the phone acts out the selected one */}
              <ol className="dsh-dl-steps" aria-label={a ? t('acc2.dl.stepsA') : t('acc2.dl.stepsI')}>
                {steps.map(([title, desc], i) => (
                  <li key={os + i}>
                    <button type="button" aria-pressed={i === step} onClick={() => setStep(i)}>
                      <i className="num">{i + 1}</i>
                      <span><b>{title}</b><small>{desc}</small></span>
                    </button>
                  </li>
                ))}
              </ol>
            </>
          )}
        </div>
        {at !== 'wx' && at !== 'app' && (
          <div className="dsh-dl-r" aria-hidden="true">
            <div className="dsh-dl-ph"><div><div className="dsh-dl-scr"><Screen key={os + step} k={os + step} host={host} /></div></div></div>
          </div>
        )}
      </div>
      <ul className="dsh-dl-n">
        {notes.map(([b, p]) => <li key={b}><b>{b}</b><p>{p}</p></li>)}
      </ul>
    </div>
  )
}
