// 下载页：提供 PRISMX 桥接程序下载、使用教程与注意事项。
// Download page: PRISMX Bridge download, usage guide and important notes.
import { useEffect, useState } from 'react'
import PageHead from '../components/shell/PageHead'
import SocialLinks, { useHasSocialLinks } from '../components/shell/SocialLinks'
import { useTranslation } from 'react-i18next'
import { bridgeVersionApi } from '../api/client'

// 安装包直链见 api/bridgeDownload.ts（与「连接 MT5」页的下载入口共用一份）。
// Installer link lives in api/bridgeDownload.ts, shared with the Bind page's entry.
import { BRIDGE_DOWNLOAD_URL as DOWNLOAD_URL, BRIDGE_FILENAME } from '../api/bridgeDownload'

export default function DownloadPage() {
  const { t } = useTranslation()

  // 版本号从后端取（它抓的是 GitHub releases/latest 的 tag，带 10 分钟缓存，
  // 见后端 services/bridge_version_check.py），不再在这里硬编码。
  //
  // 原因：运维手册里「发版时需手动同步两处版本号」这条本身就是个隐患——
  // bridge_app.py 的 APP_VERSION 和这里的常量，漏改一处，下载页就会告诉用户
  // 一个错误的版本号，而下载链接走的是 releases/latest、拿到的其实是新版。
  // 用户看到的版本与实际下载到的版本对不上，排查「我到底装的哪个版本」时会
  // 直接被带偏。事实上这两处此刻就已经漂移了（文档写 1.3.16，代码写 1.3.17）。
  // 现在这里只剩一个「真实来源」：GitHub Release 的 tag。
  //
  // 拿不到时（GitHub 抓取失败 / 用户网络问题）不显示版本徽标，而不是显示一个
  // 可能过期的写死值——没有信息好过错误信息。
  //
  // The version comes from the backend (which reads the GitHub releases/latest
  // tag with a 10-minute cache, see services/bridge_version_check.py) instead of
  // being hardcoded here.
  //
  // Why: the ops manual's "remember to update the version in two places on every
  // release" was itself the hazard — bridge_app.py's APP_VERSION and this
  // constant. Miss one and the download page states a version while the download
  // link, which points at releases/latest, hands over a different one. A user
  // whose displayed version doesn't match what they installed is sent straight
  // down the wrong path when debugging "which build am I even on". The two had in
  // fact already drifted (docs said 1.3.16, code said 1.3.17). Now there is one
  // source of truth: the GitHub Release tag.
  //
  // When it can't be fetched (GitHub down, user's network), the badge is simply
  // omitted rather than showing a possibly-stale hardcoded value — no information
  // beats wrong information.
  const [version, setVersion] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    bridgeVersionApi
      .status()
      .then((r) => { if (alive && r.latest) setVersion(r.latest) })
      .catch(() => {})
    return () => { alive = false }
  }, [])

  // 这张卡有标题和说明文字，一个平台都没配时整张卡都不该出现——只让 SocialLinks
  // 自己不渲染的话，留下的是一个「加入社群」标题底下什么都没有的空卡。
  // This card has a heading and body copy, so with no platform configured the
  // whole card must go: letting SocialLinks render nothing on its own would leave
  // a "Join the community" heading over an empty box.
  const social = useHasSocialLinks()

  const guide = [
    { title: t('download.g1Title'), desc: t('download.g1Desc') },
    { title: t('download.g2Title'), desc: t('download.g2Desc') },
    { title: t('download.g3Title'), desc: t('download.g3Desc') },
    { title: t('download.g4Title'), desc: t('download.g4Desc') },
  ]
  const notes = [
    t('download.n1'),
    t('download.n2'),
    t('download.n3'),
    t('download.n4'),
    t('download.n5'),
  ]

  return (
    // 页面宽度交给 Layout 的 max-w-7xl 统一决定，与其它页面对齐——这里以前自己
    // 套了一层 max-w-4xl，切到本页时内容会比别的页面窄一截。
    // Page width is left to Layout's max-w-7xl to match the other pages; this
    // used to add its own max-w-4xl, making the page narrower than the rest.
    <div>
      {/* 页头用全站统一的 PageHead；下载卡只留版本 / 平台与按钮。原来标题在卡里，
          还压着一团紫色模糊光球——全站早已不用发光，这里一并去掉。
          The site-wide PageHead; the card keeps only version / platform and the
          button. The title used to sit inside the card under a violet blur blob,
          which the rest of the app stopped using long ago. */}
      <PageHead as="h1" title={t('download.title')} subtitle={t('download.subtitle')} />
      <div className="glass p-6">
        <div className="flex flex-col items-start gap-6 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-neutral-500">
              {version && (
                <span className="tag border border-prism-600/40 bg-prism-600/10 text-prism-300">
                  {t('download.version')} v{version}
                </span>
              )}
              <span>{t('download.platform')}</span>
            </div>
          </div>
          <a
            href={DOWNLOAD_URL}
            download={BRIDGE_FILENAME}
            className="btn-primary flex shrink-0 items-center gap-2 px-6 py-3 text-base"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            {t('download.downloadBtn')}
          </a>
        </div>
      </div>

      {/* 宽屏两栏：教程步骤本身是两列卡片，占左侧主栏；说明与注意事项都是短文本，
          叠在右侧窄栏里，既填掉空白又不会让正文行长到难读。
          Two columns on wide screens: the guide's own two-card grid takes the
          wider left column, while the short "what it is" / notes blocks stack in
          the narrow right one — filling the space without stretching body text
          into hard-to-read long lines. */}
      <div className="mt-5 grid grid-cols-1 items-start gap-5 lg:grid-cols-3">
        {/* 使用教程 / usage guide */}
        <div className="glass p-6 lg:col-span-2">
          <h3 className="mb-4 font-display text-lg font-semibold text-neutral-100">
            {t('download.guideTitle')}
          </h3>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {guide.map((g, i) => (
              <div
                key={i}
                className="rounded-panel border border-white/10 bg-white/[0.03] p-4 transition hover:border-prism-600/30"
              >
                <div className="font-medium text-prism-300">{g.title}</div>
                <p className="mt-1.5 text-sm leading-relaxed text-neutral-400">{g.desc}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-5">
          {/* 桥接是什么 / what the bridge does */}
          <div className="glass p-6">
            <h3 className="font-display text-lg font-semibold text-neutral-100">
              {t('download.whatTitle')}
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-neutral-400">{t('download.whatDesc')}</p>
          </div>

          {/* 加入社群。放在右栏「桥接是什么」之后、注意事项之前：装完之后的下一步
              是找人问和看更新，而注意事项是装之前要读的——但注意事项那块带左侧
              琥珀边、视觉最重，压在最后才不会把这张安静的卡挤没。
              Join-the-community card, in the right column after "what the bridge
              does" and before the notes: once installed, the next step is asking
              people and following updates. The notes block carries the amber rule
              and the most visual weight, so it stays last rather than burying
              this quieter card. */}
          {social && (
            <div className="glass p-6">
              <h3 className="font-display text-lg font-semibold text-neutral-100">
                {t('social.communityTitle')}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-neutral-400">{t('social.communityDesc')}</p>
              <SocialLinks className="mt-4" size={20} />
            </div>
          )}

          {/* 注意事项 / important notes */}
          <div className="rounded-card bg-warn/10 p-6">
            <h3 className="mb-3 flex items-center gap-2 font-display text-lg font-semibold text-neutral-100">
              <svg className="shrink-0 text-warn" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              {t('download.notesTitle')}
            </h3>
            <ul className="space-y-2.5">
              {notes.map((n, i) => (
                <li key={i} className="flex gap-2.5 text-sm text-neutral-300">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-warn/70" />
                  <span className="leading-relaxed">{n}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </div>
  )
}
