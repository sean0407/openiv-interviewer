"use client";
// 下載。用 fetch 送，失敗時才能在原地說原因；內容只在記憶體，存好就放掉。
import { useRouter } from "next/navigation";
import { useContext, useState, type ReactNode } from "react";
import { Tenant } from "../../../components/form.tsx";
import type { Kind } from "../../../core/closing.ts";

export function Save({ id, kind, children }: { id: string; kind: Kind; children: ReactNode }) {
  const tenant = useContext(Tenant), router = useRouter(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const go = async () => {
    setBusy(true); setError("");
    try {
      const r = await fetch(`/closing/${id}/export`, { method: "POST", body: new URLSearchParams({ tenant, kind }) });
      if (!r.ok) setError(r.status === 401 ? "登入已過期，沒有下載。請重新登入再試一次。" : ((await r.json()) as { error: string }).error);
      else {
        const url = URL.createObjectURL(await r.blob()), a = document.createElement("a");
        a.href = url; a.download = decodeURIComponent(r.headers.get("content-disposition")!.split("''")[1]!);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        router.refresh();
      }
    } catch {
      setError("連線中斷，沒有下載。請再試一次。");
    }
    setBusy(false);
  };
  return <><button type="button" disabled={busy} onClick={go}>{children}</button>{error && <p role="alert" className="note bad">{error}</p>}</>;
}
