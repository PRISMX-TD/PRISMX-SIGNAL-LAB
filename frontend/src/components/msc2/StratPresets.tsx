// 2.0 新建策略的第一步（样稿 .sg-pick 弹窗）：六套推荐在前，每套写出名字、一句话说明和它实际用的条件；
// 底下一行「从空白开始」。功能同 components/strategies/PresetPicker.tsx（文件留着）：拉不到预设不挡空白。
// 样稿卡片上的小图靠前端引擎当场算触发点，产品没有，这里不画。
//
// 2.0 first step of a new strategy: the six presets first, each with its name, a one-line description and the
// conditions it really uses; "start blank" below. Same behaviour as components/strategies/PresetPicker.tsx (kept):
// a failed preset fetch never blocks blank. The sample's thumbnails need a client engine, so they're left out.
import { useTranslation } from 'react-i18next'
import type { StrategyPresets, StrategyTemplateKey } from '../../api/types'
import Ic from '../dash2/Ic'
import type { UsageCatalog } from '../strategies/conditionTypes'
import { PLUS, RuleText, StratDialog } from './StratParts'

export default function StratPresets({ options, presets, catalog, loading, error, onStart, onCancel }: {
  options: { key: StrategyTemplateKey; label: string; desc: string }[]
  presets: StrategyPresets | null
  catalog: UsageCatalog | null
  loading: boolean
  error: string | null
  onStart: (template: StrategyTemplateKey | null) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <StratDialog title={t('strategy.presetStartTitle')} sub={t('strategy.presetPickHint')} onClose={onCancel} wide>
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
              <button key={o.key} type="button" onClick={() => onStart(o.key)}>
                <b>{o.label}</b>
                <span>{o.desc}</span>
                {p && p.conditions.length > 0 && <small><RuleText conds={p.conditions} logic={p.logic} catalog={catalog} short={false} /></small>}
                <em>{t('strategy.presetUse')}<Ic n="arrow" /></em>
              </button>
            )
          })}
        </div>
      )}
      <button className="dsh-cs-blank" type="button" onClick={() => onStart(null)}>
        <span className="dsh-cs-plus">{PLUS}</span>
        <span><b>{t('strategy.presetBlankTitle')}</b><small>{t('strategy.presetBlankHint')}</small></span>
        <Ic n="right" />
      </button>
    </StratDialog>
  )
}
