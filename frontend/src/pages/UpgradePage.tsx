// ⚠ 封存（2026-12-25）：自助付款的升级页不再对用户开放，升级和续费一律找客服（utils/upgradeContact）。
// 没有任何地方引用这个文件，不会进打包；/upgrade 会转去客服页。留着是为了以后要恢复自助付款时直接用：
// 在 App.tsx 把 /upgrade 换回这个页面即可，后端的下单、到账接口一直都在。恢复前先看两件事：
// 权益表里的「优先客服」与实际不符（工单不按会员等级排）；试用卡现在在 components/support/TrialOffer。
// Sealed on 2026-12-25: the self-serve upgrade page is closed and upgrades / renewals go through support
// (utils/upgradeContact). Nothing imports this file, so it isn't bundled; /upgrade redirects to support. Kept so
// self-serve payment can come back by routing /upgrade here again (the payment endpoints are still live). Check
// first: the "priority support" row isn't true (tickets aren't ranked by plan), and the trial card now lives in
// components/support/TrialOffer.
import { useEffect, useState, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { QRCodeSVG } from "qrcode.react";
import PartnerBrokerCard from "../components/notices/PartnerBrokerCard";
import { EmailVerifyInline } from "../components/notices/EmailVerifyNotice";
import { useAuth } from "../store/auth";
import { paymentApi, userApi } from "../api/client";
import { useDocumentTitle } from "../utils/hooks/useDocumentTitle";
import { appTitle } from "../utils/routeTitle";
import { localizeApiError, fmtDate, parseTime } from "../api/utils";
import type { TrialStatus } from "../api/types";
import { copyToClipboard } from "../components/ui/Copyable";
import { EMPTY } from "../utils/format";
import Ic from "../components/dash2/Ic";

type Plan = { id: string; name: string; price_usd: number; original_price_usd?: number | null; days: number; tag?: string };
type SaleInfo = { percent: number; badge: string; end_at: string; monthly: number; yearly: number } | null;
type PaymentState =
  | { step: "select" }
  | { step: "pay"; paymentId: string; payAddress: string; payAmount: number; payCurrency: string; amountUsd: number; plan: string; validUntil: string | null }
  | { step: "done" }
  // partialAmount：过期/失败时若已收到部分金额（>0），一并带出来在错误页
  // 提示用户"钱到了一部分"，而不是让人以为已转的钱凭空消失。
  // partialAmount: if a nonzero partial amount was received before the
  // payment expired/failed, carried along so the error screen can tell the
  // user "part of it arrived" instead of leaving them thinking it vanished.
  | { step: "error"; msg: string; partialAmount?: number; payCurrency?: string };

// 只接受 USDT，且仅保留低网络费的链（去掉最贵的 ERC-20 / Arbitrum）
// accept USDT only, keeping just the low-network-fee chains (dropped pricey ERC-20 / Arbitrum)
const USDT_NETWORKS: Array<{ code: string; label: string; note: string }> = [
  { code: "usdttrc20", label: "TRC-20", note: "Tron" },
  { code: "usdtbsc", label: "BEP-20", note: "BSC" },
  { code: "usdtsol", label: "Solana", note: "SOL" },
  { code: "usdtmatic", label: "Polygon", note: "MATIC" },
  { code: "usdtton", label: "TON", note: "Ton" },
];

const USDT_META: Record<string, { label: string; note: string }> = Object.fromEntries(
  USDT_NETWORKS.map((n) => [n.code, { label: n.label, note: n.note }]),
);

// 权益对比行（键指向 i18n）/ feature comparison rows (keys point to i18n)
const FEATURES: Array<{ key: string; free: string; pro: string }> = [
  { key: "featSignals", free: "featSignalsFree", pro: "featSignalsPro" },
  { key: "featWinrate", free: "featWinrateFree", pro: "featWinratePro" },
  { key: "featMt5", free: "featMt5Free", pro: "featMt5Pro" },
  { key: "featTrade", free: "featTradeFree", pro: "featTradePro" },
  { key: "featAuto", free: "featAutoFree", pro: "featAutoPro" },
  { key: "featPush", free: "featPushFree", pro: "featPushPro" },
  { key: "featSupport", free: "featSupportFree", pro: "featSupportPro" },
];

// CheckIcon / DashIcon 内联图标 / inline icons
function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className="v2s-ic">
      <path d="M20 6L9 17l-5-5" />
    </svg>
  );
}

function DashIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" className="v2s-ic v2s-sm" aria-hidden>
      <path d="M6 12h12" />
    </svg>
  );
}

// FREE 档不支持的项在各语言里统一写成「—」。/ Unsupported FREE items are "—" in every language.
const NOT_IN_FREE = "—";

// 未完成支付的本地持久化：用户扫码转账后切走/刷新/锁屏太久回来，页面状态
// 全在内存里会直接丢回选套餐页——此时 USDT 可能已经转出去了，界面却像是
// 要重新下单。存一份到 localStorage，挂载时用它先恢复界面，再用真实状态核实。
// Persist an in-flight payment locally: if the user navigates away, refreshes,
// or their phone locks mid-scan, in-memory-only state would drop them back to
// plan selection — even though the USDT may already be on its way. Cache it in
// localStorage so the page can restore on mount, then verify against the
// server's actual status.
const PENDING_PAYMENT_KEY = "prismx_pending_payment";
type PendingPayment = Extract<PaymentState, { step: "pay" }>;

function loadPendingPayment(): PendingPayment | null {
  try {
    const raw = localStorage.getItem(PENDING_PAYMENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingPayment>;
    if (parsed && parsed.step === "pay" && typeof parsed.paymentId === "string") {
      return parsed as PendingPayment;
    }
    return null;
  } catch {
    return null;
  }
}

function savePendingPayment(s: PendingPayment) {
  try {
    localStorage.setItem(PENDING_PAYMENT_KEY, JSON.stringify(s));
  } catch { /* ignore */ }
}

function clearPendingPayment() {
  try {
    localStorage.removeItem(PENDING_PAYMENT_KEY);
  } catch { /* ignore */ }
}

export default function UpgradePage() {
  const { t } = useTranslation();
  const { user, refreshUser } = useAuth();

  useDocumentTitle(appTitle(t("upgrade.title")));

  const [plans, setPlans] = useState<Plan[]>([]);
  const [sale, setSale] = useState<SaleInfo>(null);
  const [currencies, setCurrencies] = useState<string[]>([]);
  const [chosenPlan, setChosenPlan] = useState<string>("pro_monthly");
  const [chosenCoin, setChosenCoin] = useState<string>("usdttrc20");
  const [state, setState] = useState<PaymentState>({ step: "select" });
  const [loading, setLoading] = useState(false);
  // 三态而不是布尔：复制失败必须让用户知道。这里复制的是收款地址——如果
  // 写剪贴板失败了却照样显示"已复制"，用户会把剪贴板里的旧内容当成地址粘
  // 到钱包里，那是真金白银打错地方。
  // Tri-state rather than a boolean: a failed copy has to be visible. This
  // copies the payment address — showing "copied" when the clipboard write
  // actually failed leads the user to paste whatever was there before into
  // their wallet, i.e. real funds to the wrong address.
  const [copyState, setCopyState] = useState<"idle" | "ok" | "fail">("idle");
  const [remaining, setRemaining] = useState<number | null>(null);
  // 支付窗口仍开着时，NOWPayments 已确认收到的部分金额（低于应付金额即为
  // 少转）；null = 还没有数据。用于在倒计时期间就提示"钱到了一部分"。
  // Amount NOWPayments has confirmed receiving while the payment window is
  // still open (less than the full amount means an under-send); null = no
  // data yet. Powers the "partial amount received" notice during the countdown.
  const [actuallyPaid, setActuallyPaid] = useState<number | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const clockRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // 免费试用状态：独立请求 + 独立 catch，失败只当"不可用"处理，绝不能因为
  // 这一个次要请求失败就拖垮套餐/支付区的渲染（一次账户页的部署时序教训：
  // 前端先上线、后端端点还没部署时，共用 catch 会让整块区域白屏）。
  // Free-trial status: its own request with its own catch — a failure here
  // only means "treat as unavailable", it must never take down the plans/
  // payment area's rendering (the 2026-07-16 Account-page deploy-timing
  // lesson, see the product spec's 6.17 "上线注意").
  const [trialStatus, setTrialStatus] = useState<TrialStatus | null>(null);
  const [claimingTrial, setClaimingTrial] = useState(false);
  const [trialClaimError, setTrialClaimError] = useState<string | null>(null);
  const [trialClaimedUntil, setTrialClaimedUntil] = useState<string | null>(null);
  // 试用中提示要展示到期日期，AccountPage 同样是直接调 userApi.me() 取
  // planExpiresAt（该字段不在全局 user store 里），此处照抄同一模式而不是
  // 为了这一个日期扩大全局状态。/ The trial-active notice needs the expiry
  // date; AccountPage sources it the same way (planExpiresAt isn't in the
  // global user store) — mirrored here rather than growing global state for
  // one date field.
  const [planExpiresAt, setPlanExpiresAt] = useState<string | null>(null);

  useEffect(() => {
    paymentApi.getPlans().then((r) => {
      setPlans(r.plans);
      setSale(r.sale ?? null);
    }).catch(() => {});
    paymentApi.getCurrencies().then((r) => {
      const usdtOnly = USDT_NETWORKS.filter((n) => r.currencies.some((c) => c.toLowerCase() === n.code));
      const available = usdtOnly.length ? usdtOnly.map((n) => n.code) : USDT_NETWORKS.map((n) => n.code);
      setCurrencies(available);
      const preferred = available.find((c) => c.toLowerCase() === "usdttrc20");
      if (preferred) setChosenCoin(preferred);
      else if (available.length) setChosenCoin(available[0]);
    }).catch(() => {});
    paymentApi.getTrial().then(setTrialStatus).catch(() => setTrialStatus(null));
    userApi.me().then((r) => setPlanExpiresAt(r.planExpiresAt)).catch(() => {});
    // 依赖是空数组，不是 [t]。effect 体内根本没有用到 t——挂着它的后果是每切一次
    // 界面语言就把这四个请求重发一轮，其中 getCurrencies 还会重置 chosenCoin，
    // 把用户刚选的网络打回 TRC20。
    // Empty deps, not [t]: the effect body never uses t, and listing it re-fired
    // all four requests on every language switch — getCurrencies among them,
    // which resets chosenCoin and throws the user's just-picked network back to
    // TRC20.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClaimTrial = useCallback(async () => {
    setClaimingTrial(true);
    setTrialClaimError(null);
    try {
      const res = await paymentApi.claimTrial();
      setTrialClaimedUntil(res.planExpiresAt);
      setPlanExpiresAt(res.planExpiresAt);
      await refreshUser();
    } catch (e: unknown) {
      const msg = e instanceof Error ? localizeApiError(e.message) : t("common.error");
      setTrialClaimError(msg);
    } finally {
      setClaimingTrial(false);
    }
  }, [refreshUser, t]);

  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      if (clockRef.current) clearInterval(clockRef.current);
    };
  }, []);

  const selectedPlan = plans.find((p) => p.id === chosenPlan);

  const startCountdown = useCallback((validUntil: string | null) => {
    if (clockRef.current) clearInterval(clockRef.current);
    if (!validUntil) { setRemaining(null); return; }
    // parseTime 而不是裸 new Date：后端若给出不带时区标记的时间戳（Postgres 的
    // TIMESTAMP 读出来常常是这样），裸 new Date 会按**浏览器本地时区**解析，
    // 非 UTC+8 的用户看到的支付倒计时就整块偏掉——付款窗口本身是有限的，这不是
    // 显示问题而是会让人错过付款。parseTime 无标记时补 'Z'（见 api/utils）。
    // parseTime rather than a bare new Date: if the backend emits a timestamp
    // with no timezone marker (Postgres TIMESTAMP columns commonly read out that
    // way), a bare new Date parses it in the *browser's* zone and the payment
    // countdown is wrong by the offset for anyone outside UTC+8. The payment
    // window is finite, so this is missed payments rather than a display quirk.
    // parseTime appends 'Z' when unmarked (see api/utils).
    const parsed = parseTime(validUntil);
    if (!parsed || Number.isNaN(parsed.getTime())) { setRemaining(null); return; }
    const deadline = parsed.getTime();
    const tick = () => {
      const secs = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      setRemaining(secs);
      if (secs <= 0 && clockRef.current) clearInterval(clockRef.current);
    };
    tick();
    clockRef.current = setInterval(tick, 1000);
  }, []);

  // 轮询单笔支付状态直到终态；抽成独立函数供 handlePay 与挂载恢复共用。
  // Poll one payment's status to a terminal state; shared by handlePay and the
  // mount-time recovery effect below.
  const pollPayment = useCallback((paymentId: string) => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(async () => {
      try {
        const s = await paymentApi.status(paymentId);
        if (s.status === "FINISHED") {
          if (pollRef.current) clearInterval(pollRef.current);
          if (clockRef.current) clearInterval(clockRef.current);
          clearPendingPayment();
          setState({ step: "done" });
          // 立即刷新本地 user.plan：之前用一个没人监听的自定义事件通知全局
          // 刷新，付款成功后仪表盘/导航仍显示 FREE，需要用户手动切页才会更新。
          // Refresh the cached user.plan right away — this used to dispatch a
          // custom event nobody listened for, so the dashboard/nav kept
          // showing FREE right after a successful payment until the user
          // navigated to a page that happened to refetch it.
          void refreshUser();
        } else if (s.status === "FINISHED_MISMATCH") {
          // 钱收到了，但金额或币种与订单对不上，后端刻意没有发放权益、留给人工核对
          // （见 backend/app/routers/payments.py 的 FINISHED_MISMATCH）。
          //
          // 这一支必须单独处理：它是终局，不能落进下面的"仍在处理中"分支，否则页面
          // 会一直转圈轮询到倒计时结束——而用户是**真的付了钱**。措辞也不能复用
          // paymentExpired（"已过期或失败，请重试"），那会把一个已付款的人引去再付一次。
          //
          // Money arrived but the amount or currency disagrees with the order, so the
          // backend deliberately credited nothing and left it for a human. This is a
          // terminal state and must not fall through to "still processing", which
          // would spin until the countdown expires even though the user did pay. The
          // wording must not reuse paymentExpired either — telling someone who has
          // already paid to "try again" is the worst possible outcome here.
          if (pollRef.current) clearInterval(pollRef.current);
          if (clockRef.current) clearInterval(clockRef.current);
          clearPendingPayment();
          setState({
            step: "error",
            msg: t("upgrade.paymentMismatch"),
            partialAmount: s.actually_paid ?? undefined,
            payCurrency: s.pay_currency,
          });
        } else if (s.status === "REFUNDED" || s.status === "REFUNDED_UNCREDITED") {
          // 已退款是终局：停止轮询，别让页面一直转圈；措辞也不能叫人「重试」再付一次。
          // Refunded is terminal: stop polling instead of spinning, and don't tell
          // the user to "try again" (i.e. pay a second time).
          if (pollRef.current) clearInterval(pollRef.current);
          if (clockRef.current) clearInterval(clockRef.current);
          clearPendingPayment();
          setState({ step: "error", msg: t("upgrade.paymentRefunded") });
        } else if (s.status === "EXPIRED" || s.status === "FAILED") {
          if (pollRef.current) clearInterval(pollRef.current);
          if (clockRef.current) clearInterval(clockRef.current);
          clearPendingPayment();
          setState({
            step: "error",
            msg: t("upgrade.paymentExpired"),
            partialAmount: s.actually_paid ?? undefined,
            payCurrency: s.pay_currency,
          });
        } else {
          // 仍在处理中：同步已到账的部分金额，供支付页在倒计时期间提示。
          // Still processing: sync the partial amount received so far, shown
          // on the pay screen during the countdown.
          setActuallyPaid(s.actually_paid ?? null);
        }
      } catch { /* silently skip poll errors */ }
    }, 5000);
  }, [t, refreshUser]);

  // 恢复未完成的支付：挂载时若本地存着一笔未完成的支付，先用它乐观恢复
  // 支付页（不让用户以为要重新下单），再向后端核实真实状态。
  // Recover an in-flight payment on mount: optimistically restore the pay
  // screen from the local cache (so the user doesn't think they must start
  // over), then confirm the real status with the backend.
  useEffect(() => {
    const pending = loadPendingPayment();
    if (!pending) return;
    let cancelled = false;
    setState(pending);
    startCountdown(pending.validUntil);
    paymentApi.status(pending.paymentId).then((s) => {
      if (cancelled) return;
      if (s.status === "FINISHED") {
        clearPendingPayment();
        setState({ step: "done" });
        void refreshUser();
      } else if (s.status === "FINISHED_MISMATCH") {
        // 与 pollPayment 里同一判断：终局，且绝不能说成"已过期，请重试"。
        // Same call as in pollPayment: terminal, and never worded as "expired, retry".
        clearPendingPayment();
        setState({
          step: "error",
          msg: t("upgrade.paymentMismatch"),
          partialAmount: s.actually_paid ?? undefined,
          payCurrency: s.pay_currency,
        });
      } else if (s.status === "EXPIRED" || s.status === "FAILED") {
        clearPendingPayment();
        setState({
          step: "error",
          msg: t("upgrade.paymentExpired"),
          partialAmount: s.actually_paid ?? undefined,
          payCurrency: s.pay_currency,
        });
      } else {
        setActuallyPaid(s.actually_paid ?? null);
        pollPayment(pending.paymentId);
      }
    }).catch(() => {
      // 查询失败（网络问题）：保留乐观恢复的支付页，轮询会继续重试确认。
      // Status check failed (network): keep the optimistically-restored pay
      // screen; polling keeps retrying to confirm.
      if (!cancelled) pollPayment(pending.paymentId);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount only
  }, []);

  const handlePay = useCallback(async () => {
    setLoading(true);
    setActuallyPaid(null);
    try {
      const res = await paymentApi.create(chosenPlan, chosenCoin);
      const payState: PendingPayment = {
        step: "pay",
        paymentId: res.payment_id,
        payAddress: res.pay_address,
        payAmount: res.pay_amount,
        payCurrency: res.pay_currency,
        amountUsd: res.amount_usd,
        plan: res.plan,
        validUntil: res.valid_until,
      };
      setState(payState);
      savePendingPayment(payState);
      startCountdown(res.valid_until);
      pollPayment(res.payment_id);
    } catch (e: unknown) {
      const msg = e instanceof Error ? localizeApiError(e.message) : t("common.error");
      setState({ step: "error", msg });
    } finally {
      setLoading(false);
    }
  }, [chosenPlan, chosenCoin, startCountdown, pollPayment, t]);

  const handleRetry = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (clockRef.current) clearInterval(clockRef.current);
    clearPendingPayment();
    setRemaining(null);
    setActuallyPaid(null);
    setState({ step: "select" });
  };

  const copyAddress = async (addr: string) => {
    // App 的安卓 WebView 会拒绝 navigator.clipboard.writeText，copyToClipboard 带 execCommand 兜底。
    // The App's Android WebView rejects navigator.clipboard.writeText; copyToClipboard falls back to execCommand.
    if (await copyToClipboard(addr)) {
      setCopyState("ok");
      setTimeout(() => setCopyState("idle"), 2000);
    } else {
      setCopyState("fail");
      setTimeout(() => setCopyState("idle"), 4000);
    }
  };

  const fmtCountdown = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  };

  // 这里刻意不渲染 AuroraBackground：Layout 已经为所有登录后的页面铺了一层，
  // 再铺一层不只是白做功，而是会画出一道可见的接缝——Layout 的 .page-enter 用
  // `animation: … both` 播一段带 transform 的入场动画，填充状态永久保留，于是
  // 该元素成了 position:fixed 子元素的包含块。本页自己的 `fixed inset-0` 背景
  // 因此被关进 <main> 那一列里：列内两层极光（网格透明度翻倍、光球叠加）、列
  // 外一层，边界正好是主内容列的四边。
  //
  // Deliberately no AuroraBackground here: Layout already lays one down for every
  // authed page. A second one isn't just wasted work — it draws a visible seam.
  // Layout's .page-enter runs a transform keyframe with `animation: … both`, so
  // it stays permanently in the animation's fill state, which makes it the
  // containing block for position:fixed descendants. This page's own
  // `fixed inset-0` background was therefore confined to the <main> column: two
  // aurora layers inside it (doubled grid opacity, doubled orbs) against one
  // outside, with the seam tracing the content column's edges.
  return (
    <div className="dsh v2s-up">
      {state.step === "select" && renderSelect()}
      {state.step === "pay" && renderPay()}
      {state.step === "done" && renderDone()}
      {state.step === "error" && renderError()}
    </div>
  );

  function renderSelect() {
    const isPro = user?.plan === "PRO";
    // 试用中的用户 plan 也是 "PRO"（等级判断全部复用既有权益逻辑），但他们
    // 不是"已经付费"——支付区必须继续对他们展示（他们是最该被转化的人），
    // 只有真正付费/管理员赠送的 PRO 才隐藏支付区、显示"已是 PRO"。
    // A trialing user's plan is also "PRO" (all entitlement checks are reused
    // as-is), but they haven't paid — the payment area must stay visible for
    // them (they're the prime conversion target). Only a genuinely paid or
    // admin-granted PRO hides the payment area and shows "already PRO".
    const isPaidPro = isPro && !user?.planIsTrial;
    const monthly = plans.find((p) => p.days === 30);
    const yearly = plans.find((p) => p.days === 365);
    // 年付折扣角标此前写死 "-20%"，不管后台把价格改成多少都不变。改成按
    // 月付价格 ×12 与年付价格的真实差算出百分比，后台改价立刻联动。
    // The yearly-discount badge used to be hardcoded "-20%" regardless of
    // whatever price the admin actually set. Compute the real percentage
    // from monthly price × 12 vs. the yearly price so it stays in sync with
    // whatever the admin configures.
    const yearlyDiscountPct =
      monthly && yearly && monthly.price_usd > 0
        ? Math.round((1 - yearly.price_usd / (monthly.price_usd * 12)) * 100)
        : null;
    return (
      <div className="v2s-in">
        {/* 标题 / page header
            左对齐、不放 PRO 徽章（下面整页都在讲 PRO）；2.0 起用黑底上的大标题，不放进卡片。
            Left-aligned with no PRO badge (the whole page is about PRO); in 2.0 the
            headline sits straight on the black page, not inside a card. */}
        <header className="v2s-up-head">
          <h1>{t("upgrade.title")}</h1>
          <p>{t("upgrade.subtitle")}</p>
        </header>

        {/* 促销横幅 / sale banner */}
        {sale?.badge && (
          <div className="v2s-up-sale">
            <b>{sale.badge} · {sale.percent}% OFF</b>
            {sale.end_at && <small className="num">{t("upgrade.saleEnds")}: {sale.end_at.slice(0, 10)}</small>}
          </div>
        )}

        {/* 计费周期切换 / billing cycle toggle */}
        <div className="v2s-up-cycle">
          <div className="dsh-sgm dsh-lg" role="group" aria-label={`${t("upgrade.monthly")} / ${t("upgrade.yearly")}`}>
            <button type="button" aria-pressed={chosenPlan === "pro_monthly"} onClick={() => setChosenPlan("pro_monthly")}>
              {t("upgrade.monthly")}
            </button>
            <button type="button" aria-pressed={chosenPlan === "pro_yearly"} onClick={() => setChosenPlan("pro_yearly")}>
              {t("upgrade.yearly")}
              {!sale && yearlyDiscountPct != null && yearlyDiscountPct > 0 && (
                <span className="v2s-up-off num">-{yearlyDiscountPct}%</span>
              )}
            </button>
          </div>
        </div>

        {/* 免费试用横幅：仅当后台开放且该用户从未用过时展示 / free-trial banner,
            shown only while the admin switch is on and this user hasn't claimed yet */}
        {trialStatus?.eligible && !trialClaimedUntil && (
          <section className="dsh-tile v2s-up-trial">
            <h3>{t("upgrade.trialTitle")}</h3>
            <p>{t("upgrade.trialDesc", { n: trialStatus.days })}</p>
            {trialClaimError && (
              <p className="v2s-up-err" role="alert">{trialClaimError}</p>
            )}
            {/* 没验证邮箱：领取按钮换成验证引导（后端 /payments/trial/claim 会 403）。
                trialStatus 只在进页时拉一次；之后在别的标签页验证完，refreshUser 会把
                user.emailVerified 刷成 true，那时不用刷新页面就放出领取按钮。
                Unverified: swap the claim button for the verify prompt. trialStatus
                is fetched once on entry; once refreshUser reports verified the
                button comes back without a reload. */}
            {trialStatus.needsEmailVerification && user?.emailVerified !== true ? (
              <EmailVerifyInline reason="trial" className="v2s-up-verify" />
            ) : (
              <button
                type="button"
                onClick={handleClaimTrial}
                disabled={claimingTrial}
                aria-busy={claimingTrial}
                className="dsh-tbtn dsh-go v2s-up-wide"
              >
                {claimingTrial ? (
                  <>
                    <i className="dsh-cs-spin" aria-hidden="true" />
                    {t("upgrade.trialClaiming")}
                  </>
                ) : (
                  t("upgrade.trialCta")
                )}
              </button>
            )}
          </section>
        )}
        {trialClaimedUntil && (
          <p className="dsh-tile v2s-up-ok" role="status">
            {t("upgrade.trialStarted", { date: fmtDate(trialClaimedUntil) })}
          </p>
        )}

        {/* 合作券商开户福利：白拿一个月 PRO 的路径，摆在付费卡之前。
            对已付费的 PRO 隐藏——送他们一个月「PRO」没有意义，只会让人以为
            自己刚才那笔钱花亏了。试用中的用户仍然看得到（他们正是该转化的人，
            而开户是比掏钱更低的门槛）。
            Partner-broker bonus: the path to free PRO, placed ahead of
            the paid cards. Hidden from paid PRO users — offering them a month of
            what they just bought only makes the purchase look like a mistake.
            Trialing users still see it: they're the conversion target, and opening
            an account is a lower bar than paying. */}
        {!isPaidPro && <PartnerBrokerCard className="v2s-up-broker" />}

        {/* 双卡定价并排 / two pricing cards */}
        <div className="v2s-up-plans">
          {/* FREE 卡 */}
          <article className="v2s-up-card">
            <div className="v2s-up-card-h">
              <h2>{t("upgrade.planFree")}</h2>
              {!isPro && <span className="v2s-up-pill">{t("upgrade.currentPlan")}</span>}
            </div>
            <div className="v2s-up-price">
              <p className="num"><b>$0</b></p>
              <small>{t("upgrade.freeTagline")}</small>
            </div>
            <ul className="v2s-up-feats">
              {/* 2026-11-15 起不支持的项前面是横线图标、整行灰字，不再拼「 — 值」——值本身就是
                  「—」，以前显示成「一键下单 — —」。
                  Since 2026-11-15 an unsupported item gets a dash icon and an all-grey row
                  instead of " — value"; the value itself is "—", which used to render as
                  "One-tap orders — —". */}
              {FEATURES.map((f) => {
                const free = t(`upgrade.${f.free}`)
                const no = free === NOT_IN_FREE
                return (
                  <li key={f.key} className={no ? "v2s-no" : undefined}>
                    <span className="v2s-up-dot" aria-hidden="true">{no ? <DashIcon /> : "·"}</span>
                    {no ? (
                      <span>{t(`upgrade.${f.key}`)}</span>
                    ) : (
                      <span>
                        <b>{t(`upgrade.${f.key}`)}</b>
                        <em> · {free}</em>
                      </span>
                    )}
                  </li>
                )
              })}
            </ul>
          </article>

          {/* PRO 卡：深紫底 + 半透明紫细线，与落地页定价区（dsh-hpr-p）同一种材质；不发光。
              卡内文字全部用白色的不同透明度档位：白 100% 主信息、白 85% 次要。
              PRO card: deep violet fill with a translucent violet hairline, the same
              material as the landing pricing (dsh-hpr-p); no glow. Text inside is steps
              of white (100% primary, 85% secondary). */}
          <article className="v2s-up-card v2s-up-pro">
            <div className="v2s-up-card-h">
              <h2>{t("upgrade.planPro")}</h2>
              <span className="v2s-up-pill">
                {isPro ? t("upgrade.currentPlan") : t("upgrade.mostPopular")}
              </span>
            </div>
            <div className="v2s-up-price">
              <p className="num">
                <b>${selectedPlan?.price_usd ?? monthly?.price_usd ?? EMPTY}</b>
                {selectedPlan?.original_price_usd != null && selectedPlan.original_price_usd !== selectedPlan.price_usd && (
                  <s>${selectedPlan.original_price_usd}</s>
                )}
                <span>/ {chosenPlan === "pro_yearly" ? t("upgrade.yearly") : t("upgrade.monthly")}</span>
              </p>
              <small>
                {chosenPlan === "pro_yearly" && yearly
                  ? t("upgrade.perMonth", { price: (yearly.price_usd / 12).toFixed(0) })
                  : t("upgrade.proTagline")}
              </small>
            </div>
            <ul className="v2s-up-feats">
              {FEATURES.map((f) => (
                <li key={f.key}>
                  <span className="v2s-up-dot" aria-hidden="true"><CheckIcon /></span>
                  <span>
                    <b>{t(`upgrade.${f.key}`)}</b>
                    <em> · {t(`upgrade.${f.pro}`)}</em>
                  </span>
                </li>
              ))}
            </ul>
          </article>
        </div>

        {/* 支付区 / payment area */}
        {isPaidPro ? (
          <p className="dsh-tile v2s-up-ok">{t("upgrade.alreadyPro")}</p>
        ) : (
          <section className="dsh-tile v2s-up-pay">
            {/* 试用中提示：订阅后付费时长从付款日起算，不叠加试用剩余天数
                (与后端 _sync_payment_status 的规则一致) / trial-active notice:
                subscribing now starts paid time from the payment date, not
                stacked on top of remaining trial days (matches the backend rule) */}
            {user?.planIsTrial && user?.plan === "PRO" && (
              <p className="v2s-up-warn">
                {t("upgrade.trialActiveNotice", { date: fmtDate(planExpiresAt) })}
              </p>
            )}

            {/* 步骤标题 / step label */}
            <div className="v2s-up-step">
              <span className="num" aria-hidden="true">1</span>
              <h3>{t("upgrade.chooseCoin")}</h3>
            </div>

            {/* 币种网格 / coin grid */}
            <div className="v2s-up-coins">
              {currencies.map((code) => {
                const meta = USDT_META[code] ?? { label: code.toUpperCase(), note: "" };
                const active = chosenCoin === code;
                const isTrc = code === "usdttrc20";
                return (
                  <button
                    key={code}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setChosenCoin(code)}
                    className="v2s-up-coin"
                  >
                    {active && (
                      <span className="v2s-up-tick" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                      </span>
                    )}
                    <span className="v2s-up-coin-t">
                      <b>USDT</b>
                      <i>{meta.label}</i>
                    </span>
                    <small className={isTrc ? "v2s-vi" : undefined}>{isTrc ? t("upgrade.recommended") : meta.note}</small>
                  </button>
                );
              })}
            </div>

            {/* 总价行 / total row */}
            <div className="v2s-up-total">
              <div>
                <p>{t("upgrade.totalDue")}</p>
                <small>
                  {chosenPlan === "pro_yearly" ? t("upgrade.yearly") : t("upgrade.monthly")} · USDT {USDT_META[chosenCoin]?.label ?? ""}
                </small>
              </div>
              <p className="num"><b>${selectedPlan?.price_usd ?? EMPTY}</b><span>USDT</span></p>
            </div>

            {/* 主按钮 / CTA */}
            <button
              type="button"
              onClick={handlePay}
              disabled={loading || !selectedPlan}
              aria-busy={loading}
              className="dsh-tbtn dsh-go v2s-up-wide v2s-up-cta"
            >
              {loading ? (
                <>
                  <i className="dsh-cs-spin" aria-hidden="true" />
                  {t("upgrade.payCreating")}
                </>
              ) : (
                t("upgrade.payButton", { price: selectedPlan ? `$${selectedPlan.price_usd}` : "" })
              )}
            </button>
            <p className="v2s-up-secure">
              <Ic n="lock" />
              {t("upgrade.secureNote")}
            </p>
          </section>
        )}
      </div>
    );
  }

  function renderPay() {
    if (state.step !== "pay") return null;
    const meta = USDT_META[state.payCurrency] ?? { label: state.payCurrency.toUpperCase(), note: "" };
    const expired = remaining !== null && remaining <= 0;
    return (
      <div className="v2s-up-col v2s-in">
        {/* 标题 / header */}
        <header className="v2s-up-head v2s-c">
          <h1>{t("upgrade.payTitle")}</h1>
          <p>{t("upgrade.payHint")}</p>
        </header>

        {/* 倒计时 / countdown */}
        {remaining !== null && (
          <p className={`v2s-up-clock${expired ? " v2s-bad" : ""}`}>
            <span>{t("upgrade.timeLeft")}</span>
            <b className="num">{expired ? "0:00" : fmtCountdown(remaining)}</b>
          </p>
        )}

        {expired ? (
          <section className="dsh-tile v2s-up-box v2s-c">
            <p className="v2s-up-mute">{t("upgrade.expiredRetry")}</p>
            <button type="button" onClick={handleRetry} className="dsh-tbtn dsh-go v2s-up-btn">{t("upgrade.retry")}</button>
          </section>
        ) : (
          <>
            {/* 二维码卡 / QR card */}
            <section className="dsh-tile v2s-up-box v2s-c">
              <div className="v2s-up-qr">
                <QRCodeSVG value={state.payAddress} size={176} level="M" />
              </div>
              <p className="v2s-up-qr-t">{t("upgrade.scanToPay")}</p>
              <small className="v2s-up-mute">{t("upgrade.orCopyManually")}</small>
            </section>

            {/* 金额卡 / amount card */}
            <section className="dsh-tile v2s-up-box v2s-c">
              <p className="v2s-up-lbl">{t("upgrade.sendAmount")}</p>
              <p className="v2s-up-amt num">{state.payAmount}</p>
              <span className="v2s-up-net"><b>USDT</b><i>{meta.label}</i></span>
              <p className="v2s-up-mute num">≈ ${state.amountUsd} USD</p>
              <p className="v2s-up-exact">{t("upgrade.amountExact")}</p>
            </section>

            {/* 部分到账提示：转账已收到一部分但不够，还没到终态（过期/失败），
                钱不是凭空消失，补上差额即可完成。/ Partial-payment notice: some
                funds arrived but not enough, still not terminal (expired/
                failed) — the funds aren't lost, sending the remainder finishes it. */}
            {actuallyPaid != null && actuallyPaid > 0 && actuallyPaid < state.payAmount && (
              <p className="v2s-up-warn v2s-c" role="status">
                {t("upgrade.partialPaymentNotice", {
                  paid: actuallyPaid,
                  remaining: (state.payAmount - actuallyPaid).toFixed(6).replace(/0+$/, "").replace(/\.$/, ""),
                })}
              </p>
            )}

            {/* 地址卡 / address card */}
            <section className="dsh-tile v2s-up-box">
              <p className="v2s-up-lbl">
                {t("upgrade.sendTo")} · <span className="v2s-vi">{meta.label}</span>
              </p>
              <p className="v2s-up-addr">{state.payAddress}</p>
              <button
                type="button"
                onClick={() => copyAddress(state.payAddress)}
                className={`dsh-tbtn v2s-up-wide${copyState === "fail" ? " v2s-bad" : ""}`}
              >
                {copyState === "ok"
                  ? t("upgrade.copied")
                  : copyState === "fail"
                    ? t("upgrade.copyFailed")
                    : t("common.copy")}
              </button>
            </section>

            {/* 截图提示 / screenshot tip */}
            <p className="v2s-up-tip">
              <span aria-hidden="true">📸</span>
              <span>{t("upgrade.screenshotTip")}</span>
            </p>

            {/* 轮询提示 / polling hint */}
            <p className="v2s-up-poll">
              <i aria-hidden="true" />
              {t("upgrade.pollingHint")}
            </p>

            <div className="v2s-c">
              <button type="button" onClick={handleRetry} className="dsh-tbtn dsh-line v2s-up-btn">{t("common.cancel")}</button>
            </div>
          </>
        )}
      </div>
    );
  }

  function renderDone() {
    return (
      <div className="v2s-up-col v2s-up-end v2s-in">
        <span className="v2s-up-badge v2s-good" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 6L9 17l-5-5" />
          </svg>
        </span>
        <h1>{t("upgrade.successTitle")}</h1>
        <p>{t("upgrade.successDesc")}</p>
        <button type="button" onClick={() => { window.location.href = "/dashboard"; }} className="dsh-tbtn dsh-go v2s-up-btn">
          {t("upgrade.goDashboard")}
        </button>
      </div>
    );
  }

  function renderError() {
    if (state.step !== "error") return null;
    // 有部分到账金额时改用专门的提示：告知用户钱已经到了一部分、没有消失，
    // 应联系客服处理，而不是让"重试"看起来像是要重新掏一遍全款。
    // With a nonzero partial amount, swap in a dedicated notice: tell the
    // user part of the funds arrived and weren't lost, and to contact
    // support — instead of letting "retry" read as "pay the full amount again".
    const hasPartial = state.partialAmount != null && state.partialAmount > 0;
    return (
      <div className="v2s-up-col v2s-up-end v2s-in">
        <span className="v2s-up-badge v2s-bad" aria-hidden="true"><b>!</b></span>
        <h1>{t("upgrade.errorTitle")}</h1>
        <p className="v2s-break">{state.msg}</p>
        {hasPartial && (
          <p className="v2s-up-warn v2s-l">
            {t("upgrade.partialPaymentExpiredNotice", {
              paid: state.partialAmount,
              currency: (USDT_META[state.payCurrency ?? ""] ?? { label: (state.payCurrency ?? "").toUpperCase() }).label,
            })}
          </p>
        )}
        <button type="button" onClick={handleRetry} className="dsh-tbtn dsh-go v2s-up-btn">{t("upgrade.retry")}</button>
      </div>
    );
  }
}
