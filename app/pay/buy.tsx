"use client";
import { useEffect, useRef, useState } from "react";
import { Form } from "../../components/form.tsx";
import { buy, type Checkout } from "./actions.ts";
import css from "./pay.module.css";

/** 綠界只收瀏覽器用表單送過去的。內容是伺服器給的，已經簽好，這裡不能改。 */
function leave({ action, fields }: Checkout) {
  const form = document.createElement("form");
  Object.assign(form, { method: "post", action });
  for (const [name, value] of Object.entries(fields)) form.append(Object.assign(document.createElement("input"), { type: "hidden", name, value }));
  document.body.append(form);
  form.submit();
}

/** buyer 是空的：沒有登記統編，或公司名稱不能直接當抬頭，請買的人填。 */
export function Buy({ plans, taxId, buyer }: { plans: { id: string; credits: number; price: string }[]; taxId: string | null; buyer: string | null }) {
  const [mobile, setMobile] = useState(false), byPhone = useRef<HTMLInputElement>(null);
  // 網頁程式載入前就選好的，不會觸發 onChange
  useEffect(() => setMobile(byPhone.current!.checked), []);
  return (
    <Form className="stack" label="購買場次" action={async (f) => {
      const r = await buy(f);
      if (r.data) leave(r.data);
      return r;
    }}>
      <fieldset className={css.group}>
        <legend>方案</legend>
        {plans.map((p) => (
          <label key={p.id} className={css.choice}><input type="radio" name="plan" value={p.id} required /><strong>{p.credits} 場</strong><span className={css.price}>{p.price}</span></label>
        ))}
      </fieldset>
      <fieldset className={css.group}>
        <legend>電子發票存到哪裡</legend>
        <label className={css.choice}><input type="radio" name="carrier" value="ecpay" defaultChecked onChange={() => setMobile(false)} /><span>綠界載具，發票通知寄到你的 Email</span></label>
        <label className={css.choice}><input ref={byPhone} type="radio" name="carrier" value="mobile" onChange={() => setMobile(true)} /><span>手機條碼</span></label>
      </fieldset>
      {mobile && <label>手機條碼（「/」開頭，共 8 碼，英文要大寫）<input name="barcode" required autoComplete="off" autoCapitalize="characters" spellCheck={false} /></label>}
      {taxId ? <p className={css.long}>發票會開給{buyer ? `「${buyer}」，` : ""}統一編號 {taxId}。{!buyer && "公司名稱超過 60 字或有特殊字元，不能直接印在發票上，請填發票抬頭。"}</p> : <label>發票的統一編號（8 位數字）<input name="tax" required inputMode="numeric" autoComplete="off" /></label>}
      {/* 不限制長度：貼上太長的名稱會被默默截斷，由資料庫檢查 */}
      {!buyer && <label>發票抬頭（公司名稱，最多 60 字）<input name="buyer" required autoComplete="organization" /></label>}
      <button className="main">前往付款</button>
    </Form>
  );
}
