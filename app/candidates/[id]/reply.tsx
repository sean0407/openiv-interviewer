"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import { reply } from "../actions.ts";
import css from "../candidates.module.css";
import { Sure } from "../confirm.tsx";

/**
 * 還沒回覆與已回覆都由這一個元件畫，打到一半的字才不會因為別人先回覆就不見。
 * draft.seen 是開始寫的時候看到的結果：別人先回覆了就會被擋下來，不會蓋掉。
 */
export function Reply({ id, result, by, what }: { id: string; result: string | null; by: string | null; what: string }) {
  const [draft, setDraft] = useState<{ text: string; seen: string | null } | null>(null);
  const late = draft !== null && draft.seen !== result;
  const send = async (f: FormData) => {
    f.set("request", id);
    f.set("seen", JSON.stringify(draft ? draft.seen : result));
    f.set("result", draft?.text ?? result ?? "");
    const r = await reply(f);
    if (r.ok) setDraft(null);
    return r;
  };
  const form = (
    <Form action={send} className="stack" label={what}>
      <label>處理結果（應徵者會看到）<textarea rows={3} required value={draft?.text ?? result ?? ""} onChange={(e) => setDraft({ text: e.target.value, seen: draft ? draft.seen : result })} autoComplete="off" /></label>
      <Sure ask="應徵者會看到這段回覆。確定送出？">回覆應徵者</Sure>
    </Form>
  );
  return (
    <>
      {result !== null && <p className={css.quote}>{by}已回覆：{result}</p>}
      {late && <p role="status" className="note bad">你寫到一半時，這一筆已經有人回覆。下面是你還沒送出的內容。要改用你的內容，請先複製，重新整理後再按「修改回覆」。</p>}
      {result === null || late ? form : <details className={css.more}><summary>修改回覆</summary>{form}</details>}
    </>
  );
}
