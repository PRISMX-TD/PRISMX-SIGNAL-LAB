// 法务文本页：服务条款 / 隐私政策 / 风险披露三份文档共用一个组件。
//
// 为什么三份共用一个组件而不是三个页面文件：三份文档的结构完全相同（标题 +
// 引言 + 若干「小标题 + 段落」+ 联系方式），差别只在内容，而内容全部来自 i18n。
// 拆成三个文件只会把同一份排版抄三遍，以后调一次字号要改三处。
//
// 这三个路由必须**公开可访问**（不在 Protected 之下）：
//   ① 未登录的访客要能在注册前读到条款，这是「注册即视为同意」能成立的前提；
//   ② Google OAuth 的正式验证流程要求提供一个可公开访问的隐私政策 URL，放在
//      登录墙后面会直接卡住验证；
//   ③ 搜索引擎与合规审查方都拿不到 token。
//
// Legal text page: terms of service / privacy policy / risk disclosure share one
// component. They have identical structure (title + intro + a list of
// "heading + paragraphs" + contact), differing only in content, and all content
// comes from i18n — three separate files would just triplicate the same layout
// and turn one type-scale tweak into three edits.
//
// These three routes must be **publicly reachable** (outside Protected):
//   1. a visitor has to be able to read the terms before registering, which is
//      what makes "registering constitutes acceptance" meaningful;
//   2. Google OAuth's verification process requires a publicly accessible
//      privacy-policy URL, and hiding it behind the login wall blocks it;
//   3. neither search engines nor compliance reviewers have a token.
//
// 2.0（2026-12）：排版换成样稿 03 页面样稿/说明与条款.html，和常见问题共用 components/msc2/LegalDoc；
// 页头页脚由 PublicShell 的公开页框给。内容、公开可访问这几条不变。
// 2.0 (2026-12): the layout follows the legal sample and is shared with the FAQ page via
// components/msc2/LegalDoc; header and footer come from PublicShell's public frame.
import LegalDocView from '../components/msc2/LegalDoc'

export type LegalDoc = 'terms' | 'privacy' | 'risk'

export default function LegalPage({ doc }: { doc: LegalDoc }) {
  return <LegalDocView kind={doc} />
}
