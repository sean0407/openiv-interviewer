"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import type { Result } from "../../../core/act.ts";
import { confirm, resend } from "../actions.ts";

/**
 * 確認與重寄放在同一張表單：只留最後一次的結果，重寄成功後不會還掛著舊的錯誤。
 * unsent 是信沒寄出時的說明，寄成功之前一直都在。unsure 是按下確認後斷線的說明：公司可能已經開好，不能說「還沒有儲存」。
 */
export function Enter({ email, unsent, unsure }: { email: string; unsent: string | null; unsure: Result }) {
  const [last, setLast] = useState<Result>();
  const send = async (f: FormData) => {
    const again = f.has("again");
    const r = await (again ? resend(f) : confirm(f)).catch((x): Result => {
      if (String((x as { digest?: string })?.digest).startsWith("NEXT_")) throw x; // 轉頁
      return again ? { error: "連線中斷，不確定信有沒有寄出。請再按一次「重寄驗證碼」，並用最新的一封。" } : unsure;
    });
    setLast(r);
    return r;
  };
  return (
    <>
      <Form action={send} className="card stack">
        <p>{unsent ? "驗證碼要寄到" : "驗證碼已寄到"} <strong>{email}</strong>。10 分鐘內有效，最多輸入 5 次。{!unsent && "沒看到信的話，請找找垃圾信件匣。"}</p>
        {unsent && last?.error !== unsent && <p role="alert" className="note bad">{unsent}</p>}
        <input type="hidden" name="email" value={email} />
        <label>6 位數驗證碼<input name="code" required inputMode="numeric" autoComplete="one-time-code" /></label>
        <button className="main">確認</button>
        <button name="again" value="1" formNoValidate>重寄驗證碼</button>
      </Form>
      {last?.data === "login" && <a href="/login" className="button">試著登入</a>}
      {last?.data === "tick" && <a href="/signup" className="button">重新勾選</a>}
    </>
  );
}
