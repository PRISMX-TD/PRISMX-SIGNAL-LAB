// 「我的奖品」子页（/lucky/prizes，2026-10-22）：跨所有期的中奖记录与领奖进度。
// 套订单回执页的设计语言：页头带返回，一排状态芯片（带计数），按日分组，一个奖品一张回执单
// （左边时间票根 + 打孔虚线，右边状态印章）。待领取的单上有领奖按钮，表单方式就地展开在单子下面。
// 轮盘页侧栏只留一张入口卡（PrizesEntry），发放 / 取消的站内通知与推送都落到这里。
// The "My prizes" sub-page (/lucky/prizes): wins across every round and their claim progress, in the
// orders page's receipt language: a head with a back link, status chips with counts, day groups and one
// receipt slip per prize (time stub with a perforation on the left, status stamp on the right). Pending
// slips carry the claim button; the claim form unfolds under its slip. The wheel page keeps only an
// entry card, and delivery / cancellation notifications and pushes land here.
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { luckyApi } from '../api/client'
import type { LuckyDraw, LuckyFulfillment } from '../api/luckyTypes'
import { localizeApiError, parseTime } from '../api/utils'
import { LOCALE_TAG, currentLang } from '../i18n'
import PrizeSlip2 from '../components/ar2b/PrizeSlip2'
import PrizeTile from '../components/ar2b/PrizeTile'
import Ic from '../components/dash2/Ic'
import { wonDraws } from '../utils/lucky/luckyView'
import { onRovingKeyDown } from '../utils/rovingTabs'
import { EMPTY } from '../utils/format'
import { zhUi } from '../api/luckyText'

type Filter = 'all' | 'pending' | 'submitted' | 'done' | 'cancelled'
const FILTERS: Filter[] = ['all', 'pending', 'submitted', 'done', 'cancelled']

const inFilter = (f: Filter, s: LuckyFulfillment) =>
  f === 'all' || (f === 'done' ? s === 'delivered' || s === 'auto_done' : s === f)

const TZ = 'Asia/Shanghai'
const dayKeyOf = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ }) // YYYY-MM-DD

export default function LuckyPrizesPage() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const [draws, setDraws] = useState<LuckyDraw[] | null>(null)
  const [err, setErr] = useState('')
  const [filter, setFilter] = useState<Filter>('all')

  // 加载失败时有「重试」：再拉一次（tries 变一下就重跑）/ a failed load offers Retry, which re-runs this effect
  const [tries, setTries] = useState(0)
  // 换语言时重拉：英文版是拿数据时换上的 / refetch on a language switch (copies are swapped in on fetch)
  const zh = zhUi(i18n.resolvedLanguage || i18n.language)
  useEffect(() => {
    let alive = true
    luckyApi.draws()
      .then((d) => { if (alive) setDraws(d.draws) })
      .catch((e) => { if (alive) setErr(e instanceof Error ? localizeApiError(e.message) : t('common.error')) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tries, zh])
  const retry = () => { setErr(''); setDraws(null); setTries((n) => n + 1) }

  const won = useMemo(() => (draws ? wonDraws(draws) : []), [draws])
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, pending: 0, submitted: 0, done: 0, cancelled: 0 }
    for (const d of won) for (const f of FILTERS) if (inFilter(f, d.fulfillmentStatus)) c[f] += 1
    return c
  }, [won])
  const shown = won.filter((d) => inFilter(filter, d.fulfillmentStatus))

  // 按北京时间的日期分组：今天 / 昨天 / 月-日 + 星期，与订单回执一致。
  // Day groups in Beijing time: today / yesterday / MM-DD + weekday, as on the orders page.
  const groups = useMemo(() => {
    const now = new Date()
    const today = dayKeyOf(now)
    const yesterday = dayKeyOf(new Date(now.getTime() - 86_400_000))
    const locale = LOCALE_TAG[currentLang()]
    const out: { key: string; label: string; sub: string; items: LuckyDraw[] }[] = []
    for (const d of shown) {
      const at = parseTime(d.createdAt) ?? new Date(NaN)
      const key = Number.isNaN(at.getTime()) ? '' : dayKeyOf(at)
      let g = out[out.length - 1]
      if (!g || g.key !== key) {
        const md = key.slice(5)
        const wd = key ? at.toLocaleDateString(locale, { timeZone: TZ, weekday: 'short' }) : ''
        g = key === today ? { key, label: t('orders.day.today'), sub: `${md} ${wd}`, items: [] }
          : key === yesterday ? { key, label: t('orders.day.yesterday'), sub: `${md} ${wd}`, items: [] }
            : { key, label: md || EMPTY, sub: wd, items: [] }
        out.push(g)
      }
      g.items.push(d)
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown.map((d) => d.id).join(), i18n.language])

  const change = (nd: LuckyDraw) => setDraws((xs) => xs && xs.map((x) => (x.id === nd.id ? nd : x)))

  // 2.0（2026-12-18，样稿 竞技场.html → 幸运轮盘 → 我的奖品）：大标题 + 三个大数字（待领取 / 处理中 / 已完成），
  // 筛选，按天分组，一行一个奖品带领奖进度。筛选、分组、领奖都和原来一样。
  // 2.0: title with three big counts (to claim / in progress / done), filter, day groups, one row per prize with
  // its claim progress. Filtering, grouping and claiming are unchanged.
  return (
    <div className="dsh dsh-ab dsh-lz dsh-lz-mp">
      <Link to="/lucky" className="dsh-cz-back"><Ic n="left" />{t('ar2b.l.back')}</Link>
      <header className="dsh-lz-mp-h">
        <div>
          <h2>{t('lucky.myPrizes')}</h2>
          <p>{t('lucky.prizesSub')}</p>
        </div>
        {draws && (
          <dl className="dsh-lz-mp-k num">
            <div><dt>{t('lucky.status.pending')}</dt><dd className={counts.pending ? 'is-due' : ''}>{counts.pending}</dd></div>
            <div><dt>{t('lucky.status.submitted')}</dt><dd>{counts.submitted}</dd></div>
            <div><dt>{t('lucky.filterDone')}</dt><dd>{counts.done}</dd></div>
          </dl>
        )}
      </header>

      {err ? (
        <div className="dsh-ab-err" role="alert"><b>{err}</b><button type="button" className="dsh-tbtn" onClick={retry}>{t('common.retry')}</button></div>
      ) : !draws ? (
        <div className="dsh-lz-mp-skel" aria-busy="true">{[0, 1, 2].map((i) => <i key={i} />)}</div>
      ) : (
        <>
          <div className="dsh-lz-mp-f">
            <div className="dsh-sgm" role="tablist" aria-label={t('lucky.myPrizes')} onKeyDown={onRovingKeyDown}>
              {FILTERS.map((f) => (
                <button key={f} type="button" role="tab" aria-selected={filter === f} tabIndex={filter === f ? 0 : -1} onClick={() => setFilter(f)}>
                  {f === 'all' ? t('signals.all') : f === 'done' ? t('lucky.filterDone') : t(`lucky.status.${f}`)}
                  <span className="dsh-n num">{counts[f]}</span>
                </button>
              ))}
            </div>
          </div>

          {shown.length === 0 ? (
            <div className="dsh-lz-empty">
              <PrizeTile kind="none" proDays={null} imageUrl={null} color="" size={64} />
              <p>{t('lucky.noPrizes')}</p>
              <small>{t('lucky.noPrizesHint')}</small>
            </div>
          ) : groups.map((g, gi) => (
            <section key={`${g.key}-${gi}`} className="dsh-lz-day">
              <header>
                {/* 今天 / 昨天后面跟「月-日 星期」，别的日子跟星期（同 1.0）/ today / yesterday get "MM-DD weekday", other days the weekday */}
                <b>{g.label}{g.sub && <small className="dsh-lz-day-sub num">{g.sub}</small>}</b>
                <span className="num">{t('lucky.dayCount', { n: g.items.length })}</span>
              </header>
              <ul className="dsh-lz-slips">
                {g.items.map((d) => <PrizeSlip2 key={d.id} draw={d} onChange={change} navigate={navigate} />)}
              </ul>
            </section>
          ))}
        </>
      )}
    </div>
  )
}
