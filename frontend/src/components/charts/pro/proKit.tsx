// 专业版终端独有的部件，打成一个按需 chunk（由 proLoader.ts 加载，别处不要静态引入）。
// 画线栏和行情表（ProDrawRail / ProWatchlist）经典版也用，不在这里，仍随图表页加载。
// ProTechPanel 仍是点开才拉。样式不在这里引：chart-pro.css / chart-tech.css 与经典版共用，留在图表页，
// 先后次序不变；全站 CSS 里专业版那一组由 proLoader 一起等。
//
// Parts only the pro terminal uses, in one on-demand chunk (loaded by proLoader.ts; never import it statically).
// The draw rail and the quote table are shared with the classic shell and stay with the page. No CSS is imported
// here: chart-pro.css / chart-tech.css are shared with classic and stay in the page's sheet in the same order;
// proLoader also waits for the pro group of the global CSS.
import type { ReactNode } from 'react'
import { lazyRetry } from '../../../utils/lazyRetry'
import type { ProAction } from './ProCommand'
import {
  IcBell, IcCalendar, IcCamera, IcClassic, IcDock, IcExpand, IcFocus, IcFx, IcGear, IcKeyboard, IcList, IcPlus, IcTrade,
} from './icons'

export { default as ProTopBar } from './ProTopBar'
export { default as ProWidgets, ProAlerts, ProDetails } from './ProWidgets'
export { default as ProCommand } from './ProCommand'
export { ProDock, ProIsland, ProTabBar } from './ProChrome'
export { ProTechMini } from '../tech/ProTech'
export const ProTechPanel = lazyRetry(() => import('../tech/ProTechPanel'), 'ProTechPanel')

/** 终端外壳的类名（经典版的在图表页里）/ the terminal shell's classes (classic's live in the page) */
export function proShellClass(desktop: boolean, focus: boolean, panel: boolean, land = false): string {
  return `pt ${desktop ? 'pt-d' : land ? 'pt-m pt-land' : 'pt-m'} ${focus && desktop ? 'pt-focus' : ''} ${panel && !(focus && desktop) ? 'has-panel' : ''}`
}

type ActionId =
  | 'newAlert' | 'alerts' | 'ind' | 'shot' | 'goto' | 'reset' | 'settings' | 'watch' | 'trade' | 'dock' | 'focus' | 'fs' | 'keys' | 'classic'

/** 命令面板「动作」一栏 / the palette's actions */
export function buildProActions(L: (k: string) => string, desktop: boolean, run: Record<ActionId, () => void>): ProAction[] {
  const row = (id: ActionId, key: string, icon: ReactNode, hint?: string): ProAction => ({ id, label: L(key), icon, hint, run: run[id] })
  const list: (ProAction | false)[] = [
    row('newAlert', 'charts.alert.new', <IcPlus size={15} />, 'Alt+A'),
    row('alerts', 'charts.alert.manager', <IcBell size={15} />),
    row('ind', 'charts.indicators.button', <IcFx size={15} />),
    row('shot', 'charts.shot.save', <IcCamera size={15} />, 'Ctrl+Alt+S'),
    row('goto', 'charts.goto.title', <IcCalendar size={15} />),
    row('reset', 'charts.ctx.reset', <IcExpand size={15} />),
    row('settings', 'charts.settings.title', <IcGear size={15} />),
    desktop && row('watch', 'charts.pro.w.watch', <IcList size={15} />),
    desktop && row('trade', 'charts.pro.w.trade', <IcTrade size={15} />),
    desktop && row('dock', 'charts.pro.dock', <IcDock size={15} />),
    desktop && row('focus', 'charts.pro.focus', <IcFocus size={15} />),
    row('fs', 'charts.fullscreen.enter', <IcExpand size={15} />),
    desktop && row('keys', 'charts.keys.title', <IcKeyboard size={15} />, '?'),
    row('classic', 'charts.pro.toClassic', <IcClassic size={15} />),
  ]
  return list.filter((a): a is ProAction => !!a)
}
