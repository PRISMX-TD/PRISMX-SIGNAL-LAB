// FAQ 独立页：/faq 与 /en/faq。结构对 SEO 负责：<h1> + 每问一个 <h2>，
// 答案直接可见（刻意不做折叠——预渲染 HTML 的全文对爬虫可见，且必须与
// 注入的 FAQPage JSON-LD 一字不差）。版式与法务页一致。
// 2.0（2026-12）：和条款共用 components/msc2/LegalDoc（按主题分四组，答案照旧全部展开，
// 题目仍取 seo/faqContent 的 FAQ_KEYS，和 JSON-LD 一致）。
// 2.0 (2026-12): shares components/msc2/LegalDoc with the legal pages (four topic groups, answers
// still fully expanded, questions still from FAQ_KEYS so they match the JSON-LD).
import LegalDocView from '../components/msc2/LegalDoc'

export default function FaqPage() {
  return <LegalDocView kind="faq" />
}
