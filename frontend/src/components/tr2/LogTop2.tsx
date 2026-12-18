// 2.0 交易页「日志」顶上那块（样稿 03 页面样稿/交易.html 日志页签的 .lg-top）：
//   左边四个数——近 7 天指令、执行成功、回执中位耗时、没执行成的；右边每条指令一根小柱，按天分组，
//   柱子越高回执越慢，没执行成的标红，撤掉的变淡。数据就是页面已经拿到的这个账户的指令，不另外请求。
//
// 2.0 trade page log header (sample .lg-top): four numbers for the last 7 days on the left, and one small bar per
// order on the right, grouped by day (taller = slower receipt, red = not executed, faded = cancelled). Uses the
// account's orders the page already has; no extra request.
import { useMemo, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { displaySymbol, parseTime } from '../../api/utils'
import type { Order } from '../../api/types'
import { LOCALE_TAG, currentLang } from '../../i18n'

const DAY = 86400000
const dayKey = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() }

export default function LogTop2({ orders }: { orders: Order[] }) {
  const { t } = useTranslation()
  const now = Date.now()
  const rows = useMemo(() => orders
    .map((o) => {
      const c = parseTime(o.createdAt)?.getTime() ?? NaN
      const u = parseTime(o.updatedAt)?.getTime() ?? NaN
      const bad = o.status === 'REJECTED' || o.status === 'FAILED'
      const ms = o.status !== 'PENDING' && Number.isFinite(c) && Number.isFinite(u) && u > c && u - c < 600000 ? u - c : null
      return { o, c, ms, bad }
    })
    .filter((x) => Number.isFinite(x.c) && x.c > now - 7 * DAY)
    .sort((a, b) => a.c - b.c), [orders, now])
  if (!rows.length) return null
  const bad = rows.filter((x) => x.bad).length
  const ok = rows.filter((x) => x.o.status === 'FILLED' && x.ms != null).map((x) => x.ms as number).sort((a, b) => a - b)
  const med = ok.length ? ok[Math.floor(ok.length / 2)] : null
  const groups: { d: number; l: typeof rows }[] = []
  for (const x of rows) {
    const d = dayKey(x.c)
    const g = groups[groups.length - 1]
    if (g && g.d === d) g.l.push(x)
    else groups.push({ d, l: [x] })
  }
  const today = dayKey(now)
  const tag = LOCALE_TAG[currentLang()]
  const fmt = new Intl.DateTimeFormat(tag, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  return (
    <div className="dsh-tile dsh-lg-top">
      <dl className="dsh-lg-st2 num">
        <div><dt>{t('tr2.lg2.n7')}</dt><dd>{rows.length}<small> {t('tr2.lg2.unit')}</small></dd></div>
        <div><dt>{t('tr2.lg2.ok')}</dt><dd>{((1 - bad / rows.length) * 100).toFixed(1)}<small>%</small></dd></div>
        <div><dt>{t('tr2.lg2.med')}</dt><dd>{med == null ? '—' : Math.round(med)}<small> {t('tr2.lg2.ms')}</small></dd></div>
        <div><dt>{t('tr2.lg2.bad')}</dt><dd>{bad}<small> {t('tr2.lg2.unit')}</small></dd></div>
      </dl>
      <div className={groups.length < 5 ? 'dsh-lg-strip dsh-is-few' : 'dsh-lg-strip'} role="img" aria-label={t('tr2.lg2.stripAria')}>
        {groups.map((g) => (
          <div key={g.d} className="dsh-lg-g">
            <div>
              {g.l.slice(-40).map((x) => (
                <i key={x.o.id} className={x.bad ? 'dsh-bad' : x.o.status === 'CANCELLED' ? 'dsh-mute' : undefined}
                  style={{ '--h': (0.28 + Math.min(1, (x.ms ?? 0) / 420) * 0.72).toFixed(2) } as CSSProperties}
                  title={`${fmt.format(new Date(x.c))} · ${t(`orders.action.${x.o.action}`, { defaultValue: x.o.action })} ${displaySymbol(x.o.symbol)} · ${x.ms == null ? '—' : `${Math.round(x.ms)} ${t('tr2.lg2.ms')}`}`} />
              ))}
            </div>
            <span className="num">{g.d === today ? t('tr2.h.today') : `${new Date(g.d).getMonth() + 1}/${new Date(g.d).getDate()}`}</span>
          </div>
        ))}
      </div>
      <p className="dsh-lg-k"><span>{t('tr2.lg2.taller')}</span><span><i aria-hidden="true" />{t('tr2.lg2.badKey')}</span></p>
    </div>
  )
}
