"use client";
import { useRouter } from "next/navigation";
import { useContext, useState } from "react";
import { Tenant } from "../../components/form.tsx";
import css from "./leave.module.css";

/** 這一次的檔整批不能用了，再按哪一份都一樣。其他的錯（連線中斷、伺服器忙）可以再按一次。 */
const OLD: Record<string, string> = {
  export_changed: "產生之後資料有變，這一次的檔案接不起來。請在下面重新產生。",
  export_expired: "這一次的檔案已經超過 24 小時，不能再下載。請在下面重新產生。",
  not_found: "這是之前產生的舊檔，已經不能下載。如果你剛才在別的分頁重新產生過，請按「看最新的檔案」；沒有的話，請在下面重新產生。"
};

/** 一份一個按鈕，前面 company 份是公司。用 fetch 送，失敗時在按下的那一份下面說原因；內容只在記憶體。 */
export function Parts({ id, parts, company }: { id: string; parts: number; company: number }) {
  const tenant = useContext(Tenant), router = useRouter(), [busy, setBusy] = useState(0), [got, setGot] = useState<number[]>([]), [bad, setBad] = useState({ part: 0, text: "" }), [old, setOld] = useState("");
  const go = async (part: number) => {
    setBusy(part); setBad({ part: 0, text: "" });
    try {
      const r = await fetch("/leave/export", { method: "POST", body: new URLSearchParams({ tenant, export: id, part: String(part) }) });
      if (!r.ok) {
        const { error, code } = (await r.json()) as { error: string; code: string };
        if (Object.hasOwn(OLD, code)) setOld(code); else setBad({ part, text: error });
      } else {
        const url = URL.createObjectURL(await r.blob()), a = document.createElement("a");
        a.href = url; a.download = decodeURIComponent(r.headers.get("content-disposition")!.split("''")[1]!);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setGot((x) => [...new Set([...x, part])]);
      }
    } catch {
      setBad({ part, text: "連線中斷，沒有下載。請再試一次。" });
    }
    setBusy(0);
  };
  // 按鈕整批收起來，畫面會變短，所以捲到說明這裡
  if (old) return (
    <div role="alert" data-old className="note bad stack" ref={(el) => el?.scrollIntoView({ block: "center" })}>
      <p>{OLD[old]}</p>
      {got.length > 0 && <p>已經下載的 {got.length} 份請不要和新的混在一起用，新的每一份都要重新下載。</p>}
      {old === "not_found" && <button type="button" onClick={() => router.refresh()}>看最新的檔案</button>}
    </div>
  );
  return (
    <ul className={css.files}>
      {Array.from({ length: parts }, (_, i) => i + 1).map((n) => (
        <li key={n}>
          <button type="button" disabled={busy > 0} onClick={() => go(n)}>下載第 {n} 份，共 {parts} 份{n <= company ? "（公司）" : "（應徵者）"}{got.includes(n) ? "：已下載" : ""}</button>
          {bad.part === n && <p role="alert" className="note bad">{bad.text}</p>}
        </li>
      ))}
    </ul>
  );
}
