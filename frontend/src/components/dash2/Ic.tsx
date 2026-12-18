// 2.0 仪表盘用的线条图标（样稿 demo.js 的 ICONS 那一套，24 格、1.7 线宽、圆头）。
// Line icons for the 2.0 dashboard, from the sample's icon set (24 grid, round caps).
const P: Record<string, JSX.Element> = {
  signal: <><circle cx="12" cy="12" r="1.8" /><path d="M8 16a5.7 5.7 0 0 1 0-8M16 8a5.7 5.7 0 0 1 0 8M5.2 18.8a9.6 9.6 0 0 1 0-13.6M18.8 5.2a9.6 9.6 0 0 1 0 13.6" /></>,
  eye: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" /><circle cx="12" cy="12" r="2.8" /></>,
  eyeoff: <path d="M4 4l16 16M9.9 5.8c.7-.2 1.4-.3 2.1-.3 6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-3 3.7M14 14.1a2.8 2.8 0 0 1-4-4M6.3 7.4A16 16 0 0 0 2.5 12S6 18.5 12 18.5c1.2 0 2.3-.2 3.3-.6" />,
  chevd: <path d="m6 9 6 6 6-6" />,
  left: <path d="m14.5 6-6 6 6 6" />,
  right: <path d="m9.5 6 6 6-6 6" />,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  up: <path d="M7 17 17 7M9 7h8v8" />,
  down: <path d="M7 7l10 10M17 9v8H9" />,
  flat: <path d="M5 12h14" />,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
  bolt: <path d="M13 3 5 13.5h6L10 21l9-11h-6.5L13 3Z" />,
  arrow: <path d="M5 12h14M13 6l6 6-6 6" />,
  swap: <path d="M16 4l4 4-4 4M20 8H8M8 20l-4-4 4-4M4 16h12" />,
  cal: <><rect x="3.5" y="5" width="17" height="15" rx="3" /><path d="M3.5 10h17M8 3v4M16 3v4" /></>,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  target: <><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="4.5" /><circle cx="12" cy="12" r=".6" /></>,
  layers: <path d="m12 4 8.5 4.5L12 13 3.5 8.5 12 4ZM3.5 12.5 12 17l8.5-4.5M3.5 16.5 12 21l8.5-4.5" />,
  lock: <><rect x="5" y="10.5" width="14" height="10" rx="2.5" /><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" /></>,
}
export type IcName = keyof typeof P

export default function Ic({ n, className }: { n: IcName | string; className?: string }) {
  return (
    <svg className={'dsh-i' + (className ? ' ' + className : '')} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {P[n] ?? null}
    </svg>
  )
}

// 方向图标：>0 向上、<0 向下、0 持平 / direction glyph
export function DirIc({ d }: { d: number }) {
  return <Ic n={d > 0 ? 'up' : d < 0 ? 'down' : 'flat'} />
}
