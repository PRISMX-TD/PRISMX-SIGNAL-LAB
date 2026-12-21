// 2.0 新建策略的第一步（样稿 .sg-pick 弹窗）：六套推荐在前，每套写出名字、一句话说明和它实际用的条件；
// 底下一行「从空白开始」。功能同 components/strategies/PresetPicker.tsx（文件留着）：拉不到预设不挡空白。
// 卡片头上一张黄金 1 小时的小图（真 K 线 + 这套用到的价格指标线，StratMini）；样稿还标出最近一次触发，那要前端引擎，这里不标。
//
// 2.0 first step of a new strategy: the six presets first, each with its name, a one-line description and the
// conditions it really uses; "start blank" below. Same behaviour as components/strategies/PresetPicker.tsx (kept):
// a failed preset fetch never blocks blank. Each card heads with a gold 1-hour thumbnail (real candles + the preset's
// price-pane lines, via StratMini); the sample's last-trigger dot needs a client engine, so it is not marked.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { StrategyPresets, StrategyTemplateKey } from '../../api/types'
import Ic from '../dash2/Ic'
import type { UsageCatalog } from '../strategies/conditionTypes'
import StratMini, { firstWithBars } from './StratMini'
import { PLUS, StratDialog } from './StratParts'

export default function StratPresets({ options, presets, symbols, loading, error, onStart, onCancel }: {
  options: { key: StrategyTemplateKey; label: string; desc: string }[]
  presets: StrategyPresets | null
  catalog: UsageCatalog | null
  /** 缩略图的候选品种（在推行情的），按顺序找第一个有 K 线的 / thumbnail candidates (fed symbols), first with candles wins */
  symbols: string[]
  loading: boolean
  error: string | null
  onStart: (template: StrategyTemplateKey | null) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  // 缩略图默认黄金 1 小时；黄金没在推或没历史时换第一个有 K 线的在推品种，不让六张图一起空着
  // Thumbnails default to gold 1h; if gold isn't fed or has no history, use the first fed symbol with candles
  const key = ['XAUUSD', ...symbols.filter((s) => s !== 'XAUUSD')].slice(0, 6).join(',')
  const [thumb, setThumb] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void firstWithBars(key.split(','), '60').then((s) => { if (alive) setThumb(s ?? 'XAUUSD') })
    return () => { alive = false }
  }, [key])
  return (
    <StratDialog title={t('msc2.strat.pickTitle')} sub={t('msc2.strat.pickSub')} onClose={onCancel} wide>
      {loading ? (
        <div className="dsh-cs-pre dsh-sk" aria-hidden="true">{Array.from({ length: 6 }, (_, i) => <i key={i} />)}</div>
      ) : error ? (
        <p className="dsh-cs-hint dsh-warn" role="alert">{error}</p>
      ) : options.length === 0 ? (
        <p className="dsh-cs-hint">{t('strategy.presetNone')}</p>
      ) : (
        <div className="dsh-cs-pre">
          {options.map((o) => {
            const p = presets?.[o.key]
            return (
              <button key={o.key} type="button" onClick={() => onStart(o.key)} aria-label={t('msc2.strat.presetUseAria', { use: t('strategy.presetUse'), name: o.label })}>
                <span className="dsh-cs-pre-ch" aria-hidden="true">{thumb && <StratMini symbol={thumb} interval="60" conds={p?.conditions ?? []} signals={[]} />}</span>
                <b>{o.label}</b>
                <span>{o.desc}</span>
              </button>
            )
          })}
        </div>
      )}
      <button className="dsh-cs-blank" type="button" onClick={() => onStart(null)}>
        <span className="dsh-cs-plus">{PLUS}</span>
        <span><b>{t('strategy.presetBlankTitle')}</b><small>{t('msc2.strat.blankHint2')}</small></span>
        <Ic n="right" />
      </button>
    </StratDialog>
  )
}
