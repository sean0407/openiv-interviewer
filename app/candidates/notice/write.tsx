"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import { publish } from "../actions.ts";
import css from "../candidates.module.css";

type Now = { version: number; body: string; backup_days: number; contact: string | undefined };
/** seen 是開始寫的時候最新的版本，只在自己發布後更新：別人先發布了就會被擋下來，舊內文不會變成最新版。 */
export function Write({ now }: { now: Now | null }) {
  const [seen, setSeen] = useState(now?.version ?? 0);
  const send = async (f: FormData) => {
    f.set("seen", String(seen));
    const { data, ...said } = await publish(f);
    if (data !== undefined) setSeen(data);
    return said;
  };
  return (
    <Form action={send} className="stack">
      <label>告知內容<textarea name="body" autoComplete="off" rows={12} required defaultValue={now?.body} /></label>
      <div className="pair">
        <div className={css.field}>
          <label>備份保留天數<input name="days" autoComplete="off" type="number" inputMode="numeric" min={0} max={3650} step={1} required defaultValue={now?.backup_days} aria-describedby="days-help" /></label>
          <p id="days-help">資料刪除之後，備份還會留幾天。不清楚的話，請問負責系統的人。</p>
        </div>
        <div className={css.field}>
          <label>聯絡 Email<input name="contact" type="email" required maxLength={254} autoComplete="off" defaultValue={now?.contact} aria-describedby="contact-help" /></label>
          <p id="contact-help">應徵者看得到，連結到期後也靠它找公司。建議用公司的公用信箱，不要用個人信箱。</p>
        </div>
      </div>
      <p>發布後不能修改或收回，要調整就再發布一版。已經傳給應徵者的連結，看到的還是當時那一版。</p>
      <button className="main">發布新版本</button>
    </Form>
  );
}
