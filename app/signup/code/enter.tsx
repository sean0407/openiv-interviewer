"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import type { Result } from "../../../core/act.ts";
import { confirm, resend } from "../actions.ts";

/** 確認與重寄放在同一張表單：只留最後一次的結果，重寄成功後不會還掛著舊的錯誤。unsent 是信沒寄出時的說明，重新整理也要看得到。 */
export function Enter({ email, unsent }: { email: string; unsent: string | null }) {
  const [last, setLast] = useState<Result>();
  const send = async (f: FormData) => {
    const r = await (f.has("again") ? resend(f) : confirm(f));
    setLast(r);
    return r;
  };
  return (
    <Form action={send} className="card stack">
      <p>{unsent ? "驗證碼要寄到" : "驗證碼已寄到"} <strong>{email}</strong>。10 分鐘內有效，最多輸入 5 次。{!unsent && "沒看到信的話，請找找垃圾信件匣。"}</p>
      {unsent && !last?.error && <p role="alert" className="note bad">{unsent}</p>}
      <input type="hidden" name="email" value={email} />
      <label>6 位數驗證碼<input name="code" required inputMode="numeric" autoComplete="one-time-code" /></label>
      <button className="main">確認</button>
      <button name="again" value="1" formNoValidate>重寄驗證碼</button>
    </Form>
  );
}
