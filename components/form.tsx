"use client";
import { createContext, useContext, useState, useTransition, type FormEvent, type ReactNode } from "react";
import type { Result } from "../core/act.ts";

export const Tenant = createContext("");
export const TenantProvider = ({ id, children }: { id: string; children: ReactNode }) => <Tenant value={id}>{children}</Tenant>;

/** 每次送出都帶上這個畫面是替哪家公司開的。送出後保留使用者打的字（React 內建的表單動作會清掉），並顯示結果。 */
export function Form({ action, children, className, label }: { action: (f: FormData) => Promise<Result>; children: ReactNode; className?: string; label?: string }) {
  const [busy, go] = useTransition();
  const [result, setResult] = useState<Result>({});
  const tenant = useContext(Tenant);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget, data = new FormData(form, (e.nativeEvent as SubmitEvent).submitter);
    data.set("tenant", tenant);
    go(async () => {
      const r: Result | undefined = await action(data).catch((x): Result => {
        if (String((x as { digest?: string })?.digest).startsWith("NEXT_")) throw x;
        return { error: "連線中斷，還沒有儲存，請再試一次。" };
      });
      setResult(r ?? {});
      if (r?.ok && form.dataset.clear) form.reset();
    });
  };
  return (
    <form onSubmit={submit} className={className} aria-label={label} aria-busy={busy} data-clear={className?.includes("clears") ? "1" : undefined}>
      {children}
      {(result.error || result.ok) && <p role={result.error ? "alert" : "status"} className={`note full ${result.error ? "bad" : "ok"}`}>{result.error ?? result.ok}</p>}
    </form>
  );
}

export function Theme() {
  return (
    <button type="button" className="quiet" onClick={() => {
      const d = document.documentElement;
      const dark = d.dataset.theme ? d.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
      const next = dark ? "light" : "dark";
      d.dataset.theme = next;
      document.cookie = `theme=${next}; path=/; max-age=31536000; samesite=lax`;
    }}>深淺色</button>
  );
}
