// 当前是不是 2.0 经典图表（不是专业版终端）。图表格子在两种外壳之间切换时不重建，
// 收藏画线条、选中画线的浮动条靠它决定穿不穿玻璃（专业版照旧）。
// Whether the 2.0 classic chart (not the pro terminal) is showing. Chart cells survive a shell switch,
// so the favourites bar and the drawing quick bar read this to wear glass in classic only.
import { createContext } from 'react'

export const ClassicCtx = createContext(false)
