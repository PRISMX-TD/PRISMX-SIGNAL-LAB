// 公开页外壳：包在每个公开路由外面（见 App.tsx）。两件事：
// ① 按路由声明的语言同步 i18n（syncLanguage，不写偏好——被动访问 /en 不该
//    覆盖用户主动选过的语言）；
// ② SPA 内部导航时同步 title/description/canonical：预渲染的 head 只对首次
//    加载生效，从首页点到 /faq 时 head 还停在首页那套，这里补上。
import { useEffect, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { useAuth } from '../store/auth'
import { isAppLang, syncLanguage } from '../i18n'
import { readStorage } from '../utils/safeStorage'
import { langFromPath, pageById, ORIGIN, type PageId, type PublicLang } from './meta'
import { PublicFrame } from '../components/msc2/PubChrome'

export default function PublicShell({ lang, page, children }: { lang: PublicLang; page: PageId; children: ReactNode }) {
  // useAuth 在这里是安全的：PublicShell 只在客户端路由树（AuthProvider 之内）
  // 出现；预渲染入口（seo/entry-server.tsx）直接渲染页面组件，不经过本组件。
  const { isAuthed } = useAuth()

  useEffect(() => {
    // 首页对已登录用户只是个跳板（Home 立刻重定向去 /dashboard）。但 i18n 在
    // 模块初始化时已按 URL 把 '/' 判成中文（见 i18n/index.ts 的 urlLang 优先），
    // 光跳过同步不够——要把语言还原成用户存储的偏好，别让「中文首页」的 URL
    // 声明污染登录后的界面语言。读走 safeStorage：PublicShell 确实只在客户端
    // 渲染（见下方 useAuth 注释），但"在客户端"不等于"localStorage 可用"——
    // Safari 无痕与被策略禁用站点数据的浏览器照样会抛。读不到就退回中文。
    // The read goes through safeStorage: PublicShell does only render on the
    // client (see the useAuth note below), but "on the client" is not "storage
    // works" — Safari private mode and policy-disabled site data still throw. A
    // failed read falls back to Chinese.
    if (page === 'home' && isAuthed) {
      const stored = readStorage('prismx_lang')
      syncLanguage(isAppLang(stored) ? stored : 'zh')
      return
    }
    syncLanguage(lang)
  }, [lang, page, isAuthed])

  useEffect(() => {
    const def = pageById(page)
    document.title = def.title[lang]
    document.querySelector('meta[name="description"]')?.setAttribute('content', def.description[lang])
    document.querySelector('link[rel="canonical"]')?.setAttribute('href', ORIGIN + def.path[lang])
  }, [page, lang])

  // 2.0：条款和常见问题套公开页框（页头、页脚）；首页（含 /intro 的旧落地页）有自己的页头页脚。
  // 预渲染不经过这里，entry-server 用同一个 PublicFrame 包。
  // 2.0: legal and FAQ pages get the public frame; the home pages carry their own. The prerender
  // skips this component and wraps with the same PublicFrame in entry-server.
  if (page === 'home') return <>{children}</>
  return <PublicFrame authed={isAuthed}>{children}</PublicFrame>
}

// 当前公开页的语言（从 URL 推导）。放这里而不是 meta.ts：要用 react-router 的 hook。
export function usePublicLang(): PublicLang {
  const { pathname } = useLocation()
  return langFromPath(pathname) ?? 'zh'
}
