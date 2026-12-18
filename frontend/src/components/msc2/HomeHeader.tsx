// 2.0 首页顶栏（样稿 home.js 的 top_ / onScroll / vMenu）：左边品牌，中间一颗玻璃胶囊放五个锚点
// （讲到哪一段就点亮哪一项），右边语言、登录、免费注册；手机上收成「免费注册 + 菜单」。
// 节日问候条照旧挂在最上面（FestivalRibbon，没有节日时不渲染）。
// 2.0 home header (sample home.js top_/onScroll/vMenu): brand, a glass capsule with five anchors
// (the section being read lights up), language / sign in / sign up; on phones it folds into
// "sign up + menu". The festival ribbon still sits on top (renders nothing outside festivals).
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import Logo from '../Logo'
import FestivalRibbon from '../../festival/FestivalRibbon'
import { PubLangMenu, usePop, usePublicLang, useScrolled, useSwitchLang } from './PubChrome'
import { jumpTo } from './HomeFilm'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
export const HOME_NAV = ['film', 'all', 'arena', 'pro', 'faq'] as const

/** 锚点链接：平滑滚过去，「怎么运作」跳过首屏 / anchor link with smooth scroll */
export function Anchor({ id, className, children, onGo, current }: { id: string; className?: string; children: React.ReactNode; onGo?: () => void; current?: boolean }) {
  return (
    <a className={className} href={`#${id}`} aria-current={current ? 'true' : undefined} onClick={(e) => { e.preventDefault(); onGo?.(); jumpTo(id) }}>
      {children}
    </a>
  )
}

export default function HomeHeader({ regTo }: { regTo: string }) {
  const { t } = useTranslation()
  const lang = usePublicLang()
  const switchLang = useSwitchLang()
  const on = useScrolled(40)
  const menu = usePop()
  const [cur, setCur] = useState('')

  // 讲到哪一段就点亮哪一项（屏幕 45% 那条线落在哪一段）/ light up the section crossing 45% of the viewport
  useEffect(() => {
    const read = () => {
      const m = window.innerHeight * 0.45
      let id = ''
      HOME_NAV.forEach((n) => {
        const r = document.getElementById(n)?.getBoundingClientRect()
        if (r && r.top < m && r.bottom > m) id = n
      })
      if (id === 'film' && window.pageYOffset < window.innerHeight * 0.9) id = ''
      setCur(id)
    }
    read()
    window.addEventListener('scroll', read, { passive: true })
    return () => window.removeEventListener('scroll', read)
  }, [])

  return (
    <header className={cls('dsh-hm-top', on && 'dsh-on')}>
      <FestivalRibbon />
      <div className="dsh-hm-g dsh-hm-ti">
        <Anchor id="top" className="v2-brand dsh-hm-brand"><Logo size={36} /><span>Signal Lab</span></Anchor>
        <div className="dsh-hm-nav gl">
          <nav aria-label={t('msc2.pub.hm.menu')}>
            {HOME_NAV.map((n) => <Anchor key={n} id={n} current={cur === n}>{t(`msc2.pub.hm.nav.${n}`)}</Anchor>)}
          </nav>
        </div>
        <div className="dsh-hm-tr">
          <PubLangMenu className="dsh-hm-lang" />
          <Link className="dsh-hm-in" to="/login">{t('msc2.pub.pb.login')}</Link>
          <Link className="dsh-hm-b dsh-violet" to={regTo}>{t('msc2.pub.pb.reg')}</Link>
          <div className="dsh-pbm-wrap dsh-hm-menu">
            <button ref={menu.btn} type="button" className="v2-gbtn gl" aria-haspopup="dialog" aria-expanded={menu.open} aria-label={t('msc2.pub.hm.menu')} onClick={() => menu.setOpen((v) => !v)}>
              <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M5 9h14M5 15h14" /></svg>
            </button>
            {menu.open && (
              <div ref={menu.box} className="dsh-pbm dsh-hm-mn gl" role="dialog" aria-label={t('msc2.pub.hm.menu')}>
                <nav aria-label={t('msc2.pub.hm.menu')}>
                  {HOME_NAV.map((n) => <Anchor key={n} id={n} className="dsh-pbm-row" onGo={() => menu.setOpen(false)}>{t(`msc2.pub.hm.nav.${n}`)}</Anchor>)}
                  <Link className="dsh-pbm-row" to="/login">{t('msc2.pub.pb.login')}</Link>
                </nav>
                <div className="dsh-hm-ml" role="group" aria-label={t('msc2.pub.pb.lang')}>
                  {(['zh', 'en'] as const).map((l) => (
                    <button key={l} type="button" lang={l} aria-pressed={l === lang} onClick={() => { menu.setOpen(false); if (l !== lang) switchLang(l) }}>
                      {l === 'zh' ? '简体中文' : 'English'}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  )
}
