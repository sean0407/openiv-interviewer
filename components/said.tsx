"use client";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Result } from "../core/act.ts";
import { Form } from "./form.tsx";

const Say = createContext<(text: string) => void>(() => {});
/** 按了之後自己會不見的表單（移除一列、收起通知）：成功的那句話留在這裡，不會跟著那一列消失；焦點也移過來，鍵盤不用從頭開始。 */
export function Said({ children }: { children: ReactNode }) {
  const [said, setSaid] = useState({ text: "", n: 0 }), line = useRef<HTMLParagraphElement>(null), from = useRef<Element | null>(null);
  // 那句話先出現，按下的按鈕要等這一頁的新內容到了才不見：每次重畫都看一下，不見了才把焦點移過來，只移一次。已經去按別的就不搶。
  useEffect(() => {
    if (!from.current || (from.current.isConnected && from.current !== document.body)) return;
    from.current = null;
    if (document.activeElement === document.body) line.current?.focus({ preventScroll: true });
  });
  return <Say value={(text) => { from.current = document.activeElement; setSaid((s) => ({ text, n: s.n + 1 })); }}>{children}{said.text && <p key={said.n} ref={line} role="status" tabIndex={-1} className="note ok">{said.text}</p>}</Say>;
}
/** 用法和 <Form> 一樣，要放在 <Said> 裡面。沒成功的話照舊寫在表單裡。 */
export function SaidForm({ action, ...rest }: Parameters<typeof Form>[0]) {
  const say = useContext(Say);
  return <Form {...rest} action={async (f): Promise<Result> => { const r = await action(f); if (r?.ok) { say(r.ok); return {}; } return r; }} />;
}
