// 2.0 说明与条款（样稿 03 页面样稿/说明与条款.html + assets/legal.js）：常见问题、服务条款、隐私政策、
// 风险披露四份共用一页的排版——上面一排页签切文档，左边目录跟着读到哪一节，手机上目录收成底下一颗
// 玻璃胶囊（第几节 / 共几节），点开能跳。正文全部展开（预渲染、搜索引擎和站内查找都要看得到，常见问题
// 还要和 FAQPage 结构化数据一字不差），不做折叠。文案还是产品原来那份（legal.* / landing.faq* / faqPage.*）。
//
// 2.0 legal and FAQ (sample legal.js): four documents share one layout — a tab row switches
// documents, a contents column follows the reading position, and on phones the contents fold
// into a glass pill at the bottom (section n of N) that opens a jump list. All text stays
// expanded (prerender, search engines, find-in-page, and the FAQ must match its JSON-LD
// verbatim). The copy is the product's existing legal.* / landing.faq* / faqPage.* keys.
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import Ic from '../dash2/Ic'
import { LEGAL_UPDATED, SUPPORT_EMAIL } from '../../config/site'
import { localePath } from '../../seo/meta'
import { FAQ_KEYS } from '../../seo/faqContent'
import { calmNow, usePublicLang } from './PubChrome'
import { GlassMenuBody, useGlassMenu } from './GlassMenu'

export type LegalKind = 'faq' | 'terms' | 'privacy' | 'risk'
const KINDS: LegalKind[] = ['faq', 'terms', 'privacy', 'risk']

interface Section { h: string; p: string[] }

// 常见问题按主题分四组（样稿的分法）；每组列的是 FAQ_KEYS 里的下标，全部 13 条都在、一条不少。
// The FAQ in four topic groups (as in the sample); indexes into FAQ_KEYS, all 13 entries kept.
const FAQ_GROUPS: { k: string; q: number[] }[] = [
  { k: 'funds', q: [0, 1, 7] },
  { k: 'connect', q: [3, 4, 9, 10, 12] },
  { k: 'record', q: [2, 5] },
  { k: 'sub', q: [6, 8, 11] },
]

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const calm = calmNow

export default function LegalDoc({ kind }: { kind: LegalKind }) {
  const { t, i18n } = useTranslation()
  const lang = usePublicLang()
  const isFaq = kind === 'faq'
  const title = isFaq ? t('faqPage.title') : t(`legal.${kind}.title`)

  const raw = isFaq ? [] : (t(`legal.${kind}.sections`, { returnObjects: true }) as Section[])
  const sections = Array.isArray(raw) ? raw : []
  const heads = isFaq ? FAQ_GROUPS.map((g) => t(`msc2.pub.lg.${g.k}`)) : sections.map((s) => s.h)

  const [at, setAt] = useState(0)
  const [pill, setPill] = useState(false)
  const hold = useRef(0)
  const art = useRef<HTMLElement>(null)
  const pop = useGlassMenu({ label: t('msc2.pub.lg.contents'), radius: 28, width: (vw) => Math.min(vw - 24, 360), anchor: 'bc', modal: true })
  useEffect(() => { setAt(0) }, [kind])
  // 窄屏上文档切换条会横向滚动：把当前这一页滚到中间（样稿 legal.js 同样做）
  // on narrow screens the doc switcher scrolls sideways: centre the current doc in it (as the sample does)
  const tb = useRef<HTMLElement>(null)
  useEffect(() => {
    const bar = tb.current, on = bar?.querySelector<HTMLElement>('[aria-current="page"]')
    if (bar && on && bar.scrollWidth > bar.clientWidth) bar.scrollLeft = on.offsetLeft - (bar.clientWidth - on.offsetWidth) / 2
  }, [kind])

  // 读到哪一节：标题过了屏幕上方 190px 就算读到；拉到底算最后一节 / reading position
  useEffect(() => {
    const spy = () => {
      const a = art.current
      if (!a) return
      setPill(window.pageYOffset > 160 && a.getBoundingClientRect().bottom > window.innerHeight - 60)
      if (Date.now() < hold.current) return
      let i = 0
      a.querySelectorAll<HTMLElement>(':scope > section').forEach((s, n) => { if (s.getBoundingClientRect().top < 190) i = n })
      if (window.innerHeight + window.pageYOffset >= document.documentElement.scrollHeight - 4) i = heads.length - 1
      setAt(i)
    }
    spy()
    window.addEventListener('scroll', spy, { passive: true })
    window.addEventListener('resize', spy)
    return () => { window.removeEventListener('scroll', spy); window.removeEventListener('resize', spy) }
  }, [heads.length, kind, i18n.language])

  const go = (i: number) => {
    pop.close()
    const s = document.getElementById(`dsh-lgl-s${i}`)
    if (!s) return
    hold.current = Date.now() + (calm() ? 100 : 900)
    setAt(i)
    const y = i === 0 && isFaq ? 0 : s.getBoundingClientRect().top + window.pageYOffset - 108
    window.scrollTo({ top: y, behavior: calm() ? 'auto' : 'smooth' })
  }

  const toc = (cn: string) => (
    <ol className={cn}>
      {heads.map((h, i) => (
        <li key={i}>
          <button type="button" aria-current={i === at ? 'true' : undefined} onClick={() => go(i)}>
            {!isFaq && <i className="num">{i + 1}</i>}
            <span>{h}</span>
          </button>
        </li>
      ))}
    </ol>
  )

  const updated = lang === 'en' ? LEGAL_UPDATED : LEGAL_UPDATED.replace(/(\d+)-0?(\d+)-0?(\d+)/, '$1 年 $2 月 $3 日')

  return (
    <main id="main" className="dsh-lgl" tabIndex={-1}>
      <div className="dsh-lgl-w">
        <nav ref={tb} className="dsh-lgl-tb" aria-label={t('msc2.pub.lg.docs')}>
          {KINDS.map((k) => (
            <Link key={k} to={localePath(lang, `/${k}`)} aria-current={k === kind ? 'page' : undefined}>
              {k === 'faq' ? t('msc2.pub.hm.nav.faq') : t(`legal.${k}.title`)}
            </Link>
          ))}
        </nav>
        <header className="dsh-lgl-h">
          <h1>{title}</h1>
          {/* 常见问题标题下面不放东西（样稿如此）/ nothing under the FAQ title, as in the sample */}
          {!isFaq && <p className="num">{t('legal.lastUpdated')} {updated}</p>}
        </header>
        <nav className="dsh-lgl-c" aria-label={t('msc2.pub.lg.contents')}>{toc('')}</nav>
        <article ref={art} className="dsh-lgl-a" lang={lang === 'en' ? 'en' : 'zh-CN'}>
          {isFaq ? (
            FAQ_GROUPS.map((g, i) => (
              <section key={g.k} id={`dsh-lgl-s${i}`} className="dsh-lgl-q">
                <h2>{heads[i]}</h2>
                {g.q.map((n) => (
                  <div key={n} className="dsh-lgl-qa">
                    <h3>{t(FAQ_KEYS[n].q)}</h3>
                    <p>{t(FAQ_KEYS[n].a)}</p>
                  </div>
                ))}
              </section>
            ))
          ) : (
            <>
              <p className="dsh-lgl-in">{t(`legal.${kind}.intro`)}</p>
              {sections.map((s, i) => (
                <section key={i} id={`dsh-lgl-s${i}`}>
                  <h2><i className="num">{i + 1}</i>{s.h}</h2>
                  {s.p.map((para, j) => <p key={j}>{para}</p>)}
                </section>
              ))}
            </>
          )}
          {/* 联系方式：SUPPORT_EMAIL 留空就不出（见 config/site.ts）/ contact block, hidden while SUPPORT_EMAIL is empty */}
          {!isFaq && SUPPORT_EMAIL && (
            <div className="dsh-lgl-e">
              <h2>{t('legal.contactTitle')}</h2>
              <p>{t('legal.contactBody')}</p>
              <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
            </div>
          )}
          {isFaq && (
            <p className="dsh-lgl-e">{t('msc2.pub.lg.stuck')} <Link to="/support">{t('msc2.pub.lg.ticket')}</Link></p>
          )}
        </article>
      </div>

      {/* 手机：目录收成底下一颗胶囊 / phone: the contents fold into a bottom pill */}
      {/* 胶囊 = 样稿 .lg-f（data-lq pill、有弹性）；目录 = 样稿的 LQ.pop（anchor bc、带遮罩）：胶囊自己往上长成面板
          the pill = the sample's .lg-f (springy glass pill); the contents = the sample's LQ.pop (anchor bc,
          modal): the pill itself grows up into the panel */}
      <div className={cls('dsh-lgl-fw', pill && 'dsh-on')}>
        <GlassMenuBody menu={pop}>
          <div className="dsh-gmn-pp">{toc('dsh-lgl-pl')}</div>
        </GlassMenuBody>
        <button
          ref={pop.btn}
          type="button"
          className="dsh-lgl-f"
          data-lq="pill"
          data-lq-live=""
          aria-haspopup="dialog"
          aria-expanded={pop.open}
          aria-label={t('msc2.pub.lg.at', { i: at + 1, n: heads.length })}
          tabIndex={pill ? 0 : -1}
          onClick={pop.toggle}
        >
          <span className="num">{at + 1} / {heads.length}</span>
          <b>{heads[at]}</b>
          <Ic n="up" />
        </button>
      </div>
    </main>
  )
}
