"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import type { Job } from "../../../core/hiring.ts";
import { editJob } from "../actions.ts";
import css from "./job.module.css";
import { useUnsaved } from "./unsaved.ts";

/** 版本號和正在編輯的字放在一起，只在自己存好後更新：重新整理帶來別人的新版本時，字不會被清掉，也不會蓋掉別人的修改。 */
export function JobForm({ job }: { job: Pick<Job, "id" | "title" | "description" | "version"> }) {
  const [now, set] = useState(job), [saved, setSaved] = useState(job);
  // 只看打開這一頁的時候：有內容就收合。之後開或關都由使用者，存檔不會突然收起來
  const [open] = useState(!job.description.trim());
  const dirty = now.title !== saved.title || now.description !== saved.description;
  useUnsaved(dirty);
  const save = async (f: FormData) => {
    const r = await editJob(f);
    if (r.data) {
      set((n) => ({ ...n, version: r.data!.version }));
      setSaved(now); // 送出的那一份；等待時又打的字還算沒存
    }
    return r;
  };
  // 收合時表單還在頁面上，沒存的字不會不見。suppressHydrationWarning：網頁程式接手前就可以開關
  return (
    <details className={css.fold} open={open} suppressHydrationWarning>
      <summary>
        <h2>職缺內容</h2>
        <span className={css.some} aria-hidden="true">{now.description.trim().slice(0, 200)}</span>
        {dirty && <span className={`chip draft ${css.dirty}`}>還沒儲存</span>}
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="m3.5 6 4.5 4.5L12.5 6" /></svg>
      </summary>
      <Form action={save} className="stack">
        <input type="hidden" name="job" value={now.id} /><input type="hidden" name="version" value={now.version} />
        <label>職缺名稱<input name="title" required maxLength={120} value={now.title} onChange={(e) => set((n) => ({ ...n, title: e.target.value }))} autoComplete="off" /></label>
        <label>職缺內容<textarea name="description" autoComplete="off" rows={10} maxLength={20000} value={now.description} onChange={(e) => set((n) => ({ ...n, description: e.target.value }))} /></label>
        <button className="main">儲存</button>
      </Form>
    </details>
  );
}
