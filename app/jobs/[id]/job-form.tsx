"use client";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import type { Job } from "../../../core/hiring.ts";
import { editJob } from "../actions.ts";
import { useUnsaved } from "./unsaved.ts";

/** 版本號和正在編輯的字放在一起，只在自己存好後更新：重新整理帶來別人的新版本時，字不會被清掉，也不會蓋掉別人的修改。 */
export function JobForm({ job }: { job: Pick<Job, "id" | "title" | "description" | "version"> }) {
  const [now, set] = useState(job), [saved, setSaved] = useState(job);
  useUnsaved(now.title !== saved.title || now.description !== saved.description);
  const save = async (f: FormData) => {
    const r = await editJob(f);
    if (r.data) {
      set((n) => ({ ...n, version: r.data!.version }));
      setSaved(now); // 送出的那一份；等待時又打的字還算沒存
    }
    return r;
  };
  return (
    <Form action={save} className="stack">
      <input type="hidden" name="job" value={now.id} /><input type="hidden" name="version" value={now.version} />
      <label>職缺名稱<input name="title" required maxLength={120} value={now.title} onChange={(e) => set((n) => ({ ...n, title: e.target.value }))} autoComplete="off" /></label>
      <label>職缺內容<textarea name="description" autoComplete="off" rows={10} maxLength={20000} value={now.description} onChange={(e) => set((n) => ({ ...n, description: e.target.value }))} /></label>
      <button className="main">儲存</button>
    </Form>
  );
}
