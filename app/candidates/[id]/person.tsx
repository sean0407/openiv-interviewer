"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import { rename } from "../actions.ts";
import css from "../candidates.module.css";
import { NameField } from "../name.tsx";

type Person = { name: string; email: string };
/** draft 是打到一半的內容，和開始改的時候看到的樣子；沒在改就跟著伺服器的資料走。 */
export function EditPerson({ id, now }: { id: string; now: Person }) {
  const [draft, setDraft] = useState<(Person & { seen: Person }) | null>(null);
  const { name, email } = draft ?? now;
  const edit = (part: Partial<Person>) => setDraft((d) => ({ ...(d ?? { ...now, seen: now }), ...part }));
  const save = async (f: FormData) => {
    const seen = draft?.seen ?? now;
    f.set("candidate", id);
    f.set("seen_name", seen.name);
    f.set("seen_email", seen.email);
    const r = await rename(f);
    // 等的時候又改過，就留著，改成接在剛存好的那一份後面
    const { data } = r;
    if (data) setDraft((d) => (d && (d.name !== name || d.email !== email) ? { ...d, seen: data } : null));
    return r;
  };
  return (
    <details className={css.more}>
      <summary>修改姓名或 Email</summary>
      <Form action={save} className="card stack">
        <NameField value={name} onEdit={(v) => edit({ name: v })} />
        <label>Email<input name="email" type="email" required maxLength={254} autoComplete="off" value={email} onChange={(e) => edit({ email: e.target.value })} /></label>
        <p>送 AI 之前，會用這兩欄找出履歷裡要遮蔽的地方，請確認沒有打錯。羅馬拼音的姓名可能遮不掉。</p>
        <button className="main">儲存姓名與 Email</button>
      </Form>
    </details>
  );
}
