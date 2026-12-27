"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import { reply } from "../actions.ts";
import css from "../candidates.module.css";
import { Sure } from "../confirm.tsx";

/**
 * 還沒回覆與已回覆都由這一個元件畫，打到一半的字才不會因為別人先回覆就不見。
 * draft.seen 是開始寫的時候看到的結果：別人先回覆了就會被擋下來，不會蓋掉。
 * draft.was 只有送出後又改過才有：那次送出之前的結果。畫面換成新的結果之前，不能說成別人先回覆。
 */
export function Reply({ id, result, by, what }: { id: string; result: string | null; by: string | null; what: string }) {
  const [draft, setDraft] = useState<{ text: string; seen: string | null; was?: string | null } | null>(null);
  const more = draft?.was !== undefined, late = draft !== null && draft.seen !== result && draft.was !== result;
  const send = async (f: FormData) => {
    f.set("request", id);
    const seen = draft ? draft.seen : result, text = draft?.text ?? result ?? "";
    f.set("seen", JSON.stringify(seen));
    f.set("result", text);
    const { data, ...said } = await reply(f);
    if (data !== undefined) setDraft((d) => (d && d.text !== text ? { text: d.text, seen: data, was: seen } : null));
    return said;
  };
  const form = (
    <Form action={send} className="stack" label={what}>
      <label>處理結果（應徵者會看到）<textarea rows={3} required value={draft?.text ?? result ?? ""} onChange={(e) => setDraft({ seen: result, ...draft, text: e.target.value })} autoComplete="off" /></label>
      <Sure ask="應徵者會看到這段回覆。確定送出？">回覆應徵者</Sure>
    </Form>
  );
  return (
    <>
      {result !== null && <p className={css.quote}>{by}已回覆：{result}</p>}
      {late && <p role="status" className="note bad">你寫到一半時，這一筆已經有人回覆。下面是你還沒送出的內容。要改用你的內容，請先複製，重新整理後再按「修改回覆」。</p>}
      {more && !late && <p>下面是你送出後又改的內容，還沒送出。</p>}
      {result === null || late || more ? form : <details className={css.more}><summary>修改回覆</summary>{form}</details>}
    </>
  );
}
