"use client";
// 做決定的表單。不預填、不預選；seen 和下面的紀錄是同一次讀到的，所以就是使用者看到的最後一筆。
import { useState } from "react";
import { Form } from "../../../../components/form.tsx";
import { sure } from "../../../../components/sure.ts";
import type { Result } from "../../../../core/act.ts";
import { messageOf } from "../../../../core/errors.ts";
import { count } from "../../../../core/words.ts";
import { useUnsaved } from "../../../jobs/[id]/unsaved.ts";
import { decide } from "../../actions.ts";
import css from "../../compare.module.css";
import { CHOICE } from "../../words.ts";

const EMPTY = { decision: "", reason: "" };
export function Decide({ id, name, seen }: { id: string; name: string; seen: string }) {
  const [row, setRow] = useState(EMPTY);
  useUnsaved(row.decision !== "" || row.reason !== "");
  // 太短的先說太短，不用先問確定。空的照舊由伺服器說
  const short = row.reason.trim() !== "" && count(row.reason) < 5;
  const send = async (f: FormData): Promise<Result> => {
    if (row.decision && short) return { error: messageOf("reason_too_short")! };
    const r = await decide(f);
    // 等的時候又改過就留著
    if (r.ok) setRow((now) => (now === row ? EMPTY : now));
    return r;
  };
  const ask = `${name}：${CHOICE[row.decision as keyof typeof CHOICE]}。\n確定送出這個決定？送出後會留在紀錄裡，不能刪除；要改就再送一次新的決定。`;
  return (
    <section className="card stack" aria-labelledby="decide">
      <h2 id="decide" className={css.tight}>做決定</h2>
      <Form action={send} className="stack">
        <input type="hidden" name="candidate" value={id} /><input type="hidden" name="seen" value={seen} />
        <label>決定
          <select name="decision" autoComplete="off" value={row.decision} onChange={(e) => setRow({ ...row, decision: e.target.value })}>
            <option value="">請選擇</option>
            {Object.entries(CHOICE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>理由<textarea name="reason" rows={5} value={row.reason} autoComplete="off" aria-describedby="care" onChange={(e) => setRow({ ...row, reason: e.target.value })} /></label>
        <p id="care" className={css.by}>至少 5 個字，只寫和工作有關的事。不要寫年齡、婚育、健康等私人事項。</p>
        <button className="main" onClick={(e) => { if (row.decision && row.reason.trim() && !short && !sure(ask, e.currentTarget)) e.preventDefault(); }}>送出決定</button>
      </Form>
    </section>
  );
}
