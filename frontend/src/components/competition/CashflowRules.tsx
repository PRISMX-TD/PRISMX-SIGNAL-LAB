// 出入金计分说明（排行榜 / 比赛详情共用，默认收起）。
//
// 两个榜的口径是同一份代码（backend gamification/boards/ 的 return_score，
// 比赛走 competitions.py:137 复用它），所以说明也只能有一份——分成两段各写各的，
// 迟早会漂成两套说法。
//
// 为什么要有这块：收益率的分母不是"期初余额"而是**每笔仓位各自的当时本金**
// （取开仓、平仓两个时刻里钱多的那个）。这条规则从榜规芯片那一行文案里读不出来，
// 而它恰好是用户最容易误解、也最容易怀疑平台不公的地方（"我提了款是不是就白干
// 了"）。四个例子比任何抽象表述都省事。
//
// 默认收起：绝大多数用户不出入金，对他们这块是噪音；展开的成本是一次点击。
// 用原生 <details> 而不是 useState，理由同 BindPage 的桥接折叠块——键盘可达性和
// "点标题展开"的语义浏览器已经给全了。
//
// Deposit / withdrawal scoring explainer, shared by the leaderboard and the
// competition detail page, collapsed by default.
//
// Both boards score through one implementation (return_score in the backend's
// gamification/boards/, reused by competitions.py), so the copy is shared too:
// two separately-worded copies would drift apart.
//
// Why it exists: the denominator is not "balance at period start" but each
// position's own capital-at-time (the larger of its open and close moments).
// That rule is not readable from the one-line gate chip, and it is exactly where
// users suspect unfairness ("does withdrawing wipe out what I earned?"). Four
// worked examples beat any abstract phrasing.
//
// Native <details> rather than useState, same reasoning as BindPage's bridge
// disclosure: the browser already gives the keyboard affordance and the
// click-the-heading-to-expand semantics.
//
// 2026-10-06 起比赛换了口径（后端 competitions.comp_return_score）：只算平台单、分母
// 固定为报名本金、出入金不影响成绩、结束时没平的平台单按当时浮盈计入。所以比赛这一档
// 不再讲「当时本金」那四个例子，改成一份自己的说明；排行榜那档照旧。
// Since 2026-10-06 competitions score differently (platform trades only, fixed
// signup-capital denominator, cash flow ignored, open platform trades valued at
// the end), so the competition variant has its own body; the board variant is
// unchanged.
import { useTranslation } from 'react-i18next'
import { fmtUsd } from '../../api/utils'

// case5（赚了钱后提走大部分，2026-11-19）：出金先算提走本期赚的钱，见 boards.position_capitals ④。
const CASES = [1, 2, 3, 4, 5] as const
// case6（计入之后提款到门槛以下，2026-11-19）紧跟 case4「计入之后亏了」，跨期那条留在最后。
// case6 (withdrawing below the floor after qualifying, 2026-11-19) sits next to case4.
const FLOOR_CASES = [1, 2, 3, 4, 6, 5] as const
// 到期时还没平的单（2026-12-29）：规则在后端 boards/open_losses.py，改了那边这里的例子要跟着改。
// Trades still open at period end; mirrors boards/open_losses.py, keep the examples in step.
const OPEN_CASES = [1, 2, 3, 4, 5] as const

export default function CashflowRules({
  minBaselineUsd,
  maxBaselineUsd = null,
  variant,
  plain: plainProp,
}: {
  minBaselineUsd: number
  // 本金上限：只有设了上限的比赛传进来。与下限相等时两条说明合成一句「只收正好 X」。
  // Capital ceiling: passed only by a competition that has one. Equal to the floor,
  // the two notes collapse into one "exactly X only" line.
  maxBaselineUsd?: number | null
  // variant 管两件事：
  //  ① 封存那一条的说法——周期榜是"周期结束即封存"，比赛是"以终审结果为准"；
  //  ② 外观档位。排行榜上下都是卡片，这里也做成卡片才不突兀；比赛详情的右栏是
  //     发丝线 + 11.5px 灰字的规则清单，一张实色卡加 32px 圆钮压在它下面像掉进去
  //     的另一个组件，所以那边降成"规则清单的第四条可展开项"：无面、无边框，
  //     只有一条上边线和一个小箭头，字号也跟着那份清单走。
  // variant drives two things: the wording of the sealing note (a period seals
  // itself, a competition settles), and the visual register. The leaderboard is
  // surrounded by cards, so a card belongs there; the competition detail's right
  // column is a hairline list of 11.5px muted rules, where a filled card with a
  // 32px round button reads as a foreign object — there it degrades to a fourth,
  // expandable item of that same list.
  variant: 'board' | 'competition'
  // 外观单独指定（2026-12-02）：排行榜改版后这块接在「上榜条件」卡的底部，要用安静档的外观，
  // 但文案仍是排行榜那一份。不传时沿用上面的老规矩（比赛 = 安静档，排行榜 = 卡片）。
  // Look, set on its own (2026-12-02): on the redesigned leaderboard this closes the
  // entry-rules card and needs the quiet look with the board's wording. Omitted, the old
  // rule above applies (competition = quiet, board = card).
  plain?: boolean
}) {
  const { t } = useTranslation()
  // comp 管文案，plain 管外观。/ comp picks the wording, plain picks the look.
  const comp = variant === 'competition'
  const plain = plainProp ?? comp
  // 门槛例子的金额（门槛 100 时）：不够门槛 90、差额 10；补入金后那笔赚 11 = (100 + 10) 的 10%；
  // 持仓中补入金那笔赚 20 = 100 的 20%。例子里写死的 10% / 20% 靠这两个比例成立。
  // Floor example amounts (at a 100 floor): 90 below, a 10 gap; the post-top-up trade earns
  // 11 = 10% of (100 + 10); the spanning trade earns 20 = 20% of 100. The copy's fixed
  // 10% / 20% hold because of these ratios.
  const low = Math.round(minBaselineUsd * 0.9)
  const gap = minBaselineUsd - low
  const floorVars = {
    usd: fmtUsd(minBaselineUsd), low: fmtUsd(low), loss: fmtUsd(gap),
    gain: fmtUsd(Math.round((minBaselineUsd + gap) * 10) / 100), p20: fmtUsd(Math.round(minBaselineUsd * 20) / 100),
  }

  return (
    <details className={plain ? 'cf-rules is-plain' : 'card glass cf-rules'}>
      <summary>
        <span className="min-w-0">
          <span className="t">{t(comp ? 'cashflowRules.comp.title' : 'cashflowRules.title')}</span>
          <span className="h">{t(comp ? 'cashflowRules.comp.hint' : 'cashflowRules.hint')}</span>
        </span>
        <span className="chev" aria-hidden="true">
          <svg width={plain ? 14 : 16} height={plain ? 14 : 16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </span>
      </summary>

      {comp ? (
        <div className="cf-body">
          <p className="cf-lead">{t('cashflowRules.comp.lead')}</p>
          <ul className="cf-notes">
            <li>{t('cashflowRules.comp.platformOnly')}</li>
            <li>{t('cashflowRules.comp.fixedBase')}</li>
            <li>{t('cashflowRules.comp.openAtEnd')}</li>
            <li>{t('cashflowRules.comp.review')}</li>
            {maxBaselineUsd != null && maxBaselineUsd === minBaselineUsd ? (
              <li>{t('cashflowRules.comp.entryExact', { usd: fmtUsd(maxBaselineUsd) })}</li>
            ) : (
              <>
                <li>{t('cashflowRules.comp.entryFloor', { usd: fmtUsd(minBaselineUsd) })}</li>
                {maxBaselineUsd != null && (
                  <li>{t('cashflowRules.comp.entryCeiling', { usd: fmtUsd(maxBaselineUsd) })}</li>
                )}
              </>
            )}
            <li>{t('cashflowRules.noteWinRate')}</li>
            <li>{t('cashflowRules.noteSealedComp')}</li>
          </ul>
        </div>
      ) : (
      <div className="cf-body">
        <p className="cf-lead">{t('cashflowRules.lead')}</p>
        <p className="cf-formula">{t('cashflowRules.formula')}</p>

        {/* 本金门槛放在前面：这是用户最常问的「为什么我不上榜」。只剔除本金不够时做的那几笔、
            门槛只认入金、不计入的单赚的钱并进后面的分母（2026-10-26 起）。例子里的金额跟着
            门槛走，管理端改了门槛也不会写错数。
            The capital floor comes first: it answers the most common "why am I not ranked".
            Only trades on too little capital are skipped, the floor counts deposits only, and
            skipped profit joins later denominators (since 2026-10-26). Example amounts follow
            the configured floor so they stay right when an admin changes it. */}
        <h4 className="cf-sub">{t('cashflowRules.floor.title', floorVars)}</h4>
        <ol className="cf-cases">
          {FLOOR_CASES.map((n) => (
            <li key={n}>
              <span className="cf-case-head">
                <span className="cf-case-t">{t(`cashflowRules.floor.case${n}.t`, floorVars)}</span>
                <span className={n === 1 ? 'cf-case-r num is-off' : 'cf-case-r num'}>{t(`cashflowRules.floor.case${n}.r`, floorVars)}</span>
              </span>
              <span className="cf-case-s">{t(`cashflowRules.floor.case${n}.s`, floorVars)}</span>
              <span className="cf-case-w">{t(`cashflowRules.floor.case${n}.w`, floorVars)}</span>
            </li>
          ))}
        </ol>

        <h4 className="cf-sub">{t('cashflowRules.openEnd.title')}</h4>
        <ol className="cf-cases">
          {OPEN_CASES.map((n) => (
            <li key={n}>
              <span className="cf-case-head">
                <span className="cf-case-t">{t(`cashflowRules.openEnd.case${n}.t`)}</span>
                <span className={`cf-case-r num${n === 4 ? ' is-off' : n === 3 ? '' : ' is-loss'}`}><bdi dir={n === 4 ? undefined : 'ltr'}>{t(`cashflowRules.openEnd.case${n}.r`)}</bdi></span>
              </span>
              <span className="cf-case-s">{t(`cashflowRules.openEnd.case${n}.s`)}</span>
              <span className="cf-case-w">{t(`cashflowRules.openEnd.case${n}.w`)}</span>
            </li>
          ))}
        </ol>

        <h4 className="cf-sub">{t('cashflowRules.flowsTitle')}</h4>
        <ol className="cf-cases">
          {CASES.map((n) => (
            <li key={n}>
              <span className="cf-case-head">
                <span className="cf-case-t">{t(`cashflowRules.case${n}.t`)}</span>
                {/* 结果百分比用等宽数字：四行的百分号要对齐才看得出这是同一把尺。
                    Tabular figures so the four percentages align into one scale. */}
                <span className="cf-case-r num">{t(`cashflowRules.case${n}.r`)}</span>
              </span>
              <span className="cf-case-s">{t(`cashflowRules.case${n}.s`)}</span>
              <span className="cf-case-w">{t(`cashflowRules.case${n}.w`)}</span>
            </li>
          ))}
        </ol>

        <ul className="cf-notes">
          <li>{t('cashflowRules.noteNewPeriod')}</li>
          <li>{t('cashflowRules.openEnd.noteLive')}</li>
          <li>{t('cashflowRules.openEnd.noteWinRate')}</li>
          <li>{t('cashflowRules.openEnd.noteUnlinked')}</li>
          <li>{t('cashflowRules.noteSmall')}</li>
          <li>{t('cashflowRules.noteWinRate')}</li>
          <li>{t('cashflowRules.noteSealedBoard')}</li>
        </ul>
      </div>
      )}
    </details>
  )
}
