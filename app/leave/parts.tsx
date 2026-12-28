"use client";
import { useContext, useState } from "react";
import { Tenant } from "../../components/form.tsx";

/** 一份一個按鈕。用 fetch 送，失敗時在原地說原因；內容只在記憶體。 */
export function Parts({ id, parts }: { id: string; parts: number }) {
  const tenant = useContext(Tenant), [busy, setBusy] = useState(0), [got, setGot] = useState<number[]>([]), [error, setError] = useState("");
  const go = async (part: number) => {
    setBusy(part); setError("");
    try {
      const r = await fetch("/leave/export", { method: "POST", body: new URLSearchParams({ tenant, export: id, part: String(part) }) });
      if (!r.ok) setError(((await r.json()) as { error: string }).error);
      else {
        const url = URL.createObjectURL(await r.blob()), a = document.createElement("a");
        a.href = url; a.download = decodeURIComponent(r.headers.get("content-disposition")!.split("''")[1]!);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setGot((x) => [...new Set([...x, part])]);
      }
    } catch {
      setError("連線中斷，沒有下載。請再試一次。");
    }
    setBusy(0);
  };
  return (
    <>
      {Array.from({ length: parts }, (_, i) => i + 1).map((n) => (
        <button key={n} type="button" disabled={busy > 0} onClick={() => go(n)}>下載第 {n} 份，共 {parts} 份{n === 1 ? "（公司）" : "（應徵者）"}{got.includes(n) ? "：已下載" : ""}</button>
      ))}
      {error && <p role="alert" className="note bad">{error}</p>}
    </>
  );
}
