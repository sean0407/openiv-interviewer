"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import { reply } from "../actions.ts";
import { Sure } from "../confirm.tsx";

/** seen 是開始寫的時候看到的結果，只在自己存好後更新：別人先回覆了就會被擋下來，不會蓋掉。 */
export function Reply({ id, result, what }: { id: string; result: string | null; what: string }) {
  const [seen, setSeen] = useState(result), [text, setText] = useState(result ?? "");
  const send = async (f: FormData) => {
    f.set("request", id);
    f.set("seen", JSON.stringify(seen));
    f.set("result", text);
    const r = await reply(f);
    if (r.ok) setSeen(text);
    return r;
  };
  return (
    <Form action={send} className="stack" label={what}>
      <label>處理結果（應徵者會看到）<textarea rows={3} required value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" /></label>
      <Sure ask="應徵者會看到這段回覆。確定送出？">回覆應徵者</Sure>
    </Form>
  );
}
