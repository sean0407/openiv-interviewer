"use client";
import { useRouter } from "next/navigation";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Result } from "../core/act.ts";
import { Tenant } from "./form.tsx";

type State<D, P> = { busy: boolean; result: Result<D, P> | null; ready: boolean };
export type Ask<D = unknown, P = unknown> = State<D, P> & {
  /** 送出。已經在問時什麼都不做，連按不會多花一次錢。 */
  go: (input: unknown) => Promise<void>;
  cancel: () => void;
  /** ready：AI 寫好了，但等待期間內容變過，所以沒有填入。take 換成 AI 的版本，keep 留著使用者的。 */
  take: () => void;
  keep: () => void;
};
/**
 * 問 AI。url 是用 core/ask.ts 的 askRoute 寫的 route；等待時表單照常能改、能存。
 * value 是 AI 會換掉的那些內容現在的樣子（能轉成 JSON 的值），fill 把 AI 的結果填進去。
 * 結果回來時 value 和送出時一樣才直接填；變過就不動，由 <AskNote> 讓使用者自己選。
 */
export function useAsk<D = unknown, P = unknown>(url: string, page: { value: unknown; fill: (data: D) => void }): Ask<D, P> {
  const tenant = useContext(Tenant), router = useRouter();
  const now = useRef<AbortController | null>(null), latest = useRef(page);
  useLayoutEffect(() => { latest.current = page; });
  const [state, set] = useState<State<D, P>>({ busy: false, result: null, ready: false });
  const stop = () => { now.current?.abort(); now.current = null; };
  useEffect(() => stop, []);

  const cancel = useCallback(() => { stop(); set({ busy: false, result: null, ready: false }); }, []);
  const go = useCallback(async (input: unknown) => {
    if (now.current) return;
    const mine = (now.current = new AbortController()), before = JSON.stringify(latest.current.value);
    set({ busy: true, result: null, ready: false });
    let result: Result<D, P>;
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tenant, input }), signal: mine.signal });
      result = (await r.json()) as Result<D, P>;
    } catch {
      result = { error: "連線中斷，AI 沒有完成。你可以先手動填寫，或再試一次。" };
    }
    if (now.current !== mine) return; // 取消了，或已經離開
    now.current = null;
    const same = JSON.stringify(latest.current.value) === before, data = result.data;
    set({ busy: false, result, ready: data !== undefined && !same });
    if (data !== undefined && same) latest.current.fill(data);
    if (result.error === undefined) router.refresh(); // route 可能寫了資料；只更新伺服器給的部分，欄位裡的字不動
  }, [url, tenant, router]);
  const keep = useCallback(() => set((s) => ({ ...s, ready: false })), []);
  const take = () => {
    if (state.ready && state.result?.data !== undefined) page.fill(state.result.data);
    keep();
  };
  return { ...state, go, cancel, take, keep };
}

/** 等待、寫好、失敗時的說明，放在按鈕旁邊。 */
export function AskNote({ ask }: { ask: Pick<Ask, "busy" | "cancel" | "ready" | "take" | "keep"> & { result: Result | null } }) {
  if (ask.busy) return <div className="note ok asking"><p role="status">AI 正在寫，可以先手動填寫。</p><button type="button" onClick={ask.cancel}>取消</button></div>;
  if (ask.ready) return (
    <div className="note ok asking">
      <p role="status">AI 寫好了。你剛才改過內容，所以沒有換掉。</p>
      <div className="row"><button type="button" onClick={ask.take}>改用 AI 的版本</button><button type="button" onClick={ask.keep}>保留我的</button></div>
    </div>
  );
  return ask.result?.error ? <p role="alert" className="note bad">{ask.result.error}</p> : null;
}
