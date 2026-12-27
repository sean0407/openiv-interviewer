"use client";
import { useState } from "react";
import { Form } from "../../components/form.tsx";
import { refund } from "./actions.ts";

/** 按了「退款」先說清楚會怎樣，再按「確定退款」才送出。 */
export function Refund({ id, credits, price }: { id: string; credits: number; price: string }) {
  const [asking, ask] = useState(false);
  return (
    <Form action={refund} className="stack" label={`${credits} 場的退款`}>
      <input type="hidden" name="order" value={id} />
      {asking ? <>
        <p>會退回 {price} 到原本的信用卡，並收回這 {credits} 場。入帳時間依發卡銀行。</p>
        <div className="checks"><button className="main">確定退款</button><button type="button" onClick={() => ask(false)}>先不要</button></div>
      </> : <button key="ask" type="button" onClick={() => ask(true)}>退款</button>}
    </Form>
  );
}
