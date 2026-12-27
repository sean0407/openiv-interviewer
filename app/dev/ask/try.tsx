"use client";
// 用法示範：正在編輯的內容放 useState，把它和「怎麼填」交給 useAsk。
import { useState } from "react";
import { AskNote, useAsk } from "../../../components/ask.tsx";
import { Form } from "../../../components/form.tsx";
import { save } from "./actions.ts";

export function Try({ job }: { job: string }) {
  const [text, setText] = useState("");
  const ask = useAsk<string>("/dev/ask/run", { value: text, fill: setText });
  return (
    <Form action={save} className="card stack">
      <input type="hidden" name="job" value={job} />
      <label>職缺內容<textarea name="text" rows={6} value={text} onChange={(e) => setText(e.target.value)} /></label>
      <label>備註<input name="note" autoComplete="off" /></label>
      <AskNote ask={ask} />
      <div className="row">
        <button type="button" disabled={ask.busy} onClick={() => ask.go({ job, text })}>請 AI 寫</button>
        <button className="main">儲存</button>
      </div>
    </Form>
  );
}
