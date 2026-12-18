// 2.0 公开首页（样稿 03 页面样稿/首页.html，版本四「浮层」）：/ 与 /en 在「游客预览」关着时给没登录的人看的那一页。
// 前半段是一段随滚动往前走的立体行情——一条信号从发出到平仓、再到判定（HomeFilm）；后半段是黑底上的
// 功能总览、数据、竞技场、会员、常见问题、收尾和页脚（HomeRest）。/intro 仍是旧的 LandingPage，不动。
// 首屏的标题、按钮和后面几屏的正文都是普通标记，预渲染（seo/entry-server.tsx）直接出 HTML。
//
// 2.0 public home (sample 首页.html): what logged-out visitors see at / and /en while the guest preview
// is off. The first half is a scroll-driven 3D market telling one signal's life (HomeFilm); the second
// half is features, data, arena, plans, FAQ, closing and footer on black (HomeRest). /intro keeps the
// old LandingPage. Hero and section copy are plain markup, so the prerender emits real HTML.
import { useEffect, useRef, useState } from 'react'
import HomeFilm, { prefersCalm } from '../components/msc2/HomeFilm'
import HomeHeader from '../components/msc2/HomeHeader'
import { HomeEnd, HomeFooter, HomeSections } from '../components/msc2/HomeRest'

const REG = '/login?mode=register'

export default function HomePage() {
  const end = useRef<HTMLElement>(null)
  // 减少动态：影片按段跳，入场动画不播 / reduced motion: the film jumps between steps, no entrance animation
  const [calm, setCalm] = useState(false)
  useEffect(() => { setCalm(prefersCalm()) }, [])
  return (
    <div id="top" className={`dsh dsh-hm${calm ? ' dsh-calm' : ''}`}>
      <HomeHeader regTo={REG} />
      <main id="main" tabIndex={-1}>
        <HomeFilm endRef={end} regTo={REG} />
        <HomeSections regTo={REG} />
        <HomeEnd ref={end} regTo={REG} />
      </main>
      <HomeFooter />
    </div>
  )
}
