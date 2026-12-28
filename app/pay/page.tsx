import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BrowserOnly } from "../../components/browser-only.tsx";
import { Shell } from "../../components/shell.tsx";
import { billTo, orders, PLANS, say, site, type Order } from "../../core/pay.ts";
import { quota } from "../../core/quota.ts";
import { context } from "../../core/session.ts";
import { when } from "../candidates/words.ts";
import { Buy } from "./buy.tsx";
import css from "./pay.module.css";
import { Refund } from "./refund.tsx";

export const metadata: Metadata = { title: "購買場次" };

const STATUS = { pending: ["待付款", "draft"], paid: ["已付款", "open"], failed: ["付款失敗", "closed"], expired: ["已逾時", "closed"], refunding: ["退款處理中", "draft"], refunded: ["已退款", "closed"] } as const;
const ABOUT: Partial<Record<Order["status"], string>> = {
  pending: "還沒收到付款結果。剛付完的話，請等一下再重新整理。沒有付款的訂單，一天後會自動取消。",
  failed: "這筆沒有付款成功，沒有加場次。",
  expired: "超過一天沒有收到付款，沒有加場次。",
  refunding: "已收到你的退款申請，場次已經先收回。系統會接著處理，不用再送一次。超過一天還沒完成，請聯絡我們。"
};
const price = (n: number) => `NT$${n.toLocaleString("en-US")}`;
function bill({ status, invoice }: Order) {
  if (!invoice || invoice.status === "none") return invoice && "發票：沒有開立";
  if (!invoice.number) return status === "paid" ? "發票：開立中" : "發票：處理中";
  // 退款了，作廢或折讓還沒做完
  const more = { void: "（已作廢）", allowance: "（已折讓）", issued: status === "refunded" ? "（作廢處理中）" : "", todo: "" }[invoice.status];
  return `發票：${invoice.number}${more}`;
}

export default async function Pay() {
  const { here, who, run, inApp, stop } = await context(true);
  if (!here.is_admin) notFound();
  if (inApp) return <BrowserOnly title="購買場次" open />;
  // 還沒同意說明與條款：只能看紀錄與退款
  const why = await stop(), d = site(), config = d.config;
  const [all, { left, pending }, to] = [await orders(d, who), await run(quota), await run(billTo)];
  return (
    <Shell open>
      <h1>購買場次</h1>
      <section className="card">
        <h2>剩 {left} 場</h2>
        <p>{pending > 0 && `其中 ${pending} 場正在面試中使用。`}面試開始後，存下第一句逐字稿才會扣 1 場。用手動方式面試不扣場數。</p>
      </section>
      <section className="card">
        <h2>選擇方案</h2>
        {to.lost ? <p>現在不能購買，原因寫在這一頁最上面。</p>
          : why === "legal_missing" ? <p>要先同意 OpenSaid 的說明與條款才能購買。內容還沒準備好，請晚一點再來。購買紀錄和退款照常。</p>
          : why ? <p>要先同意 OpenSaid 的說明與條款才能購買。購買紀錄和退款照常。<a href="/agree">去看說明與條款</a></p>
          : config && !d.sales ? <p>暫停購買。購買紀錄和退款照常，剩下的場次也可以照常使用。</p> : config ? <div className="stack">
          {config.mode === "test" && <p className="note ok">這是測試環境，不會真的扣款，也不會開出真的發票。</p>}
          <Buy plans={(Object.keys(PLANS) as (keyof typeof PLANS)[]).map((id) => ({ id, credits: PLANS[id].credits, price: price(PLANS[id].amount) }))} taxId={to.tax_id} buyer={to.name} />
          <ul className={`${css.rules} ${css.small}`}>
            <li>價格含稅，信用卡一次付清。付款在綠界的頁面進行，我們不會收到完整卡號。</li>
            <li>付款後 7 天內，那次買的場次完全沒用過，可以全額退款。</li>
            <li>場次會先用贈送的，再照付款先後用買的。</li>
            <li>{config.seller ? `收款單位：${config.seller.name}（統一編號 ${config.seller.tax_id}）` : "收款單位：還沒設定（只有測試環境會這樣）"}</li>
          </ul>
        </div> : <p>{NOT_YET}</p>}
      </section>
      <section className="card">
        <h2>購買紀錄（{all.length}）</h2>
        {!all.length && <p>還沒有購買紀錄。</p>}
        <ul className={css.orders}>
          {all.map((o) => (
            <li key={o.id} data-order={o.trade_no}>
              <div className={css.top}><strong>{o.credits} 場・{price(o.amount)}</strong><span className={`chip ${STATUS[o.status][1]}`}>{STATUS[o.status][0]}</span></div>
              <p className={css.small}>{o.paid_at ? "付款時間" : "下單時間"} {when(o.paid_at ?? o.created_at)}<br />訂單編號 {o.trade_no}{bill(o) && <><br />{bill(o)}</>}</p>
              {o.moved && <p className={css.small}>手機條碼開不成發票，已改存綠界載具，通知寄到購買人的 Email。</p>}
              {ABOUT[o.status] && <p className={css.small}>{ABOUT[o.status]}</p>}
              {o.status === "paid" && (o.refund.ok ? <Refund id={o.id} credits={o.credits} price={price(o.amount)} /> : <p className={css.small}>{say(o.refund.code)}</p>)}
            </li>
          ))}
        </ul>
      </section>
    </Shell>
  );
}
const NOT_YET = "還沒開放購買。現在不能線上付款，剩下的場次可以照常使用。";
