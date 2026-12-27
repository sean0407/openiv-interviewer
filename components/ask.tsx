"use client";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Result } from "../core/act.ts";
import { Tenant } from "./form.tsx";

export type Ask<D = unknown, P = unknown> = {
  busy: boolean;
  /** 送出並等結果。取消、離開頁面或已經在問時是 null，所以遲到的結果不會被拿去改畫面。 */
  go: (input: unknown) => Promise<Result<D, P> | null>;
  cancel: () => void;
  /** 最近一次的結果；取消後是 null。 */
  result: Result<D, P> | null;
};
/** 問 AI。url 是用 core/ask.ts 的 askRoute 寫的 route；等待時表單照常能改、能存。 */
export function useAsk<D = unknown, P = unknown>(url: string): Ask<D, P> {
  const tenant = useContext(Tenant);
  const now = useRef<AbortController | null>(null);
  const [state, set] = useState<{ busy: boolean; result: Result<D, P> | null }>({ busy: false, result: null });
  const stop = () => { now.current?.abort(); now.current = null; };
  useEffect(() => stop, []);

  const cancel = useCallback(() => { stop(); set({ busy: false, result: null }); }, []);
  const go = useCallback(async (input: unknown) => {
    if (now.current) return null; // 連按兩下不會多花一次錢
    const mine = (now.current = new AbortController());
    set({ busy: true, result: null });
    let result: Result<D, P>;
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tenant, input }), signal: mine.signal });
      result = (await r.json()) as Result<D, P>;
    } catch {
      result = { error: "連線中斷，AI 沒有完成。你可以先手動填寫，或再試一次。" };
    }
    if (now.current !== mine) return null; // 取消了，或已經離開
    now.current = null;
    set({ busy: false, result });
    return result;
  }, [url, tenant]);
  return { ...state, go, cancel };
}

/** 等待與失敗時的說明，放在按鈕旁邊。 */
export function AskNote({ ask }: { ask: Pick<Ask, "busy" | "cancel" | "result"> }) {
  if (ask.busy) return <div className="note ok asking"><p role="status">AI 正在寫，可以先手動填寫。</p><button type="button" onClick={ask.cancel}>取消</button></div>;
  return ask.result?.error ? <p role="alert" className="note bad">{ask.result.error}</p> : null;
}
