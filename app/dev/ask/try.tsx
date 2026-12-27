"use client";
import { useState } from "react";
import { AskNote, useAsk } from "../../../components/ask.tsx";
import { Form } from "../../../components/form.tsx";
import { save } from "./actions.ts";

export function Try({ job }: { job: string }) {
  const [text, setText] = useState("");
  const ask = useAsk<string>("/dev/ask/run");
  return (
    <Form action={save} className="card stack">
      <input type="hidden" name="job" value={job} />
      <label>職缺內容<textarea name="text" rows={6} value={text} onChange={(e) => setText(e.target.value)} /></label>
      <AskNote ask={ask} />
      <div className="row">
        <button type="button" disabled={ask.busy} onClick={async () => { const r = await ask.go(text); if (r?.data !== undefined) setText(r.data); }}>請 AI 寫</button>
        <button className="main">儲存</button>
      </div>
    </Form>
  );
}
