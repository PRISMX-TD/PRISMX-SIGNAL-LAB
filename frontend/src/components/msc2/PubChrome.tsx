// 2.0 公开页的外壳（样稿 03 页面样稿/assets/pub.js）：轻页头（标志、语言、登录、免费注册）和页脚
// （常见问题、三份条款、版权）。说明与条款、常见问题都套它；首页有自己的一套（HomePage）。
// 语言菜单首页也用。渲染时不碰 window / useAuth，预渲染（seo/entry-server.tsx）照样能出 HTML。
//
// 2.0 public chrome (sample pub.js): a light header (brand, language, sign in, sign up) and a
// footer (FAQ, the three legal docs, copyright). Legal and FAQ pages use it; the home page has
// its own. The language menu is shared with the home page. Render touches neither window nor
// useAuth, so the prerender (seo/entry-server.tsx) produces the same HTML.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import Logo from '../ui/Logo'
import Ic from '../dash2/Ic'
import { setLanguage } from '../../i18n'
import { counterpartPath, langFromPath, localePath, type PublicLang } from '../../seo/meta'
import { usePopoverEscape } from '../../utils/hooks/usePopoverEscape'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import { GlassMenuBody, useGlassMenu } from './GlassMenu'

// 当前公开页的语言（从 URL 推导）。放这里而不是 seo/meta.ts：要用 react-router 的 hook / current public page language from the URL; here, not in seo/meta.ts, because it needs a router hook
export function usePublicLang(): PublicLang {
  return langFromPath(useLocation().pathname) ?? 'zh'
}

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')

// 公开页只有中、英两套地址，所以菜单只给这两种 / public pages only have zh and en URLs
const LANGS: { code: PublicLang; label: string }[] = [
  { code: 'zh', label: '简体中文' },
  { code: 'en', label: 'English' },
]

export function GlobeIcon() {
  return (
    <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.4 2.5 3.5 5.3 3.5 8.5s-1.1 6-3.5 8.5c-2.4-2.5-3.5-5.3-3.5-8.5s1.1-6 3.5-8.5Z" />
    </svg>
  )
}

/** 切语言 = 换到对应语言的地址，同时记住偏好（同 PublicLanguageToggle）/ switching = go to the other-language URL and remember it */
export function useSwitchLang() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  return (next: PublicLang) => {
    setLanguage(next)
    navigate(counterpartPath(pathname, next), { replace: true })
  }
}

/** 点外面、按 Esc 关掉的小浮层 / a popover closed by outside click and Esc */
export function usePop() {
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLDivElement>(null)
  usePopoverEscape(open, () => setOpen(false), btn, box)
  // 手机返回键先关菜单，不离开页面（12-21）/ the phone back button closes the menu instead of leaving the page
  useBackToClose(open, () => setOpen(false))
  useEffect(() => {
    if (!open) return
    const onDown = (e: Event) => {
      const n = e.target as Node
      if (box.current?.contains(n) || btn.current?.contains(n)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('touchstart', onDown)
    }
  }, [open])
  return { open, setOpen, btn, box }
}

/** 地球钮 + 语言菜单 / globe button with the language menu */
// 样稿 langPop：LQ.pop（radius 26、宽 220、靠右上、不带遮罩），地球钮自己长成菜单；选好先收回，再换语言（340ms）
// the sample's langPop: the globe button grows into the menu; it shrinks back first, then the language changes
export function PubLangMenu({ className }: { className?: string }) {
  const { t } = useTranslation()
  const lang = usePublicLang()
  const go = useSwitchLang()
  const m = useGlassMenu({ label: t('msc2.pub.pb.lang'), radius: 26, width: 220, anchor: 'tr' })
  return (
    <div className={cls('dsh-pbm-wrap', className)}>
      <button ref={m.btn} type="button" className="v2-gbtn gl" aria-haspopup="dialog" aria-expanded={m.open} aria-label={t('msc2.pub.pb.lang')} onClick={m.toggle}>
        <GlobeIcon />
      </button>
      <GlassMenuBody menu={m}>
        {/* 面板挂在 body 下：data-guest-allow 让游客预览的门不拦这几颗钮（别的页面没有门，这个属性不起作用）
            the panel lives under body: data-guest-allow keeps the guest preview's gate off these rows (no-op elsewhere) */}
        <div className="dsh-gmn-pp" data-guest-allow>
          <ul>
            {LANGS.map((l) => (
              <li key={l.code}>
                <button
                  type="button"
                  lang={l.code}
                  aria-pressed={l.code === lang}
                  className="dsh-gmn-row"
                  onClick={() => {
                    m.close()
                    if (l.code === lang) return
                    if (calmNow()) go(l.code)
                    else window.setTimeout(() => go(l.code), 340)
                  }}
                >
                  <b>{l.label}</b>
                  <Ic n="check" className="dsh-gmn-ck" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      </GlassMenuBody>
    </div>
  )
}

/** 动效是否关着（产品里的「减少动效」）/ is motion off (the in-app "reduce motion") */
export const calmNow = () => typeof document !== 'undefined' && document.documentElement.classList.contains('lq-calm')

/** 滚下去一点，页头后面衬一层暗 / darken behind the header once scrolled */
export function useScrolled(px: number) {
  const [on, setOn] = useState(false)
  useEffect(() => {
    const read = () => setOn(window.pageYOffset > px)
    read()
    window.addEventListener('scroll', read, { passive: true })
    return () => window.removeEventListener('scroll', read)
  }, [px])
  return on
}

export function PubHeader({ authed }: { authed: boolean }) {
  const { t } = useTranslation()
  const lang = usePublicLang()
  const on = useScrolled(12)
  return (
    <header className={cls('dsh-pb-top', on && 'dsh-on')}>
      <div className="dsh-pb-ti">
        <Link className="v2-brand dsh-pb-brand" to={localePath(lang, '/')} aria-label={t('msc2.pub.pb.home')}>
          <Logo size={36} />
          <span>Signal Lab</span>
        </Link>
        <div className="dsh-pb-tr">
          <PubLangMenu />
          {authed ? (
            <Link className="dsh-hm-b" data-lq="pill" data-lq-tone="violet" data-lq-live="" to="/dashboard">{t('msc2.pub.pb.enter')}</Link>
          ) : (
            <>
              <Link className="dsh-hm-in" to="/login">{t('msc2.pub.pb.login')}</Link>
              <Link className="dsh-hm-b" data-lq="pill" data-lq-tone="violet" data-lq-live="" to="/login?mode=register">{t('msc2.pub.pb.reg')}</Link>
            </>
          )}
        </div>
      </div>
    </header>
  )
}

export function PubFooter() {
  const { t } = useTranslation()
  const lang = usePublicLang()
  const docs: [string, string][] = [
    ['/faq', t('msc2.pub.hm.nav.faq')],
    ['/terms', t('legal.terms.title')],
    ['/privacy', t('legal.privacy.title')],
    ['/risk', t('legal.risk.title')],
  ]
  return (
    <footer className="dsh-pb-foot">
      <div className="dsh-pb-fi">
        <nav aria-label={t('msc2.pub.pb.footer')}>
          {docs.map(([p, label]) => <Link key={p} to={localePath(lang, p)}>{label}</Link>)}
        </nav>
        <p>© {new Date().getFullYear()} PRISMX</p>
      </div>
    </footer>
  )
}

/** 公开页框：dsh 令牌 + 页头 + 内容 + 页脚 / public page frame */
export function PublicFrame({ authed, children }: { authed: boolean; children: ReactNode }) {
  return (
    <div className="dsh dsh-pb">
      <PubHeader authed={authed} />
      {children}
      <PubFooter />
    </div>
  )
}
