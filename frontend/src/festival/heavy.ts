// 节日层的「重」部分 / the heavy half of the festival layer
//
// 插画（art）、入场编排（motion）和样式（festival.css）一年里只有几十天用得上。它们全部
// 经由这一个文件进一个独立 chunk；页面上用的都是同名轻壳（FestivalDecor.tsx、
// LogoOrnament.tsx 等），不在节日窗口里时连请求都不发。
// 别因为看着没人直接引用就删：它由 load.ts 动态 import()。
// 节日特效（开场、背景、挂饰）是另一套，在 festival/fx。
// The artwork, entrance choreography and festival.css are needed a few dozen days a year. All of
// it reaches the page through this one file, as one separate chunk; pages use the same-named light
// shells (FestivalDecor.tsx, LogoOrnament.tsx…), so outside a festival not even a request goes out.
// Nothing imports this file statically; load.ts pulls it in with import().
// The festival effects (intro, ambience, ornaments) are separate, in festival/fx.
export { FestivalEmptyMini } from './FestivalDecorImpl'
export { default as LogoOrnament } from './LogoOrnamentImpl'
export { default as FestivalRibbon } from './FestivalRibbonImpl'
