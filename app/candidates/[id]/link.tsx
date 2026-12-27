"use client";
// 剛產生的連結只放在這個畫面的記憶體裡：重新整理就沒有了，伺服器也只留雜湊。
import { useRef, useState } from "react";
import { Form } from "../../../components/form.tsx";
import { invite } from "../actions.ts";

export function MakeLink({ id, live, ready }: { id: string; live: string[]; ready: boolean }) {
  const [made, setMade] = useState<{ id: string; url: string } | null>(null);
  const [copied, setCopied] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const make = async (f: FormData) => {
    f.set("candidate", id);
    const { data, ...said } = await invite(f);
    if (data) {
      setMade({ id: data.id, url: `${location.origin}/c/${data.token}` });
      setCopied("");
    }
    return said;
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(made!.url);
      setCopied("已複製。");
    } catch {
      field.current?.select();
      setCopied("這個瀏覽器不讓網頁複製。連結已經選起來了，請自己複製。");
    }
  };
  return (
    <>
      <Form action={make} className="stack"><button className="main" disabled={!ready}>產生應徵者連結</button></Form>
      {/* 作廢之後就不再顯示 */}
      {made && live.includes(made.id) && (
        <div className="stack">
          <label>新的連結（只顯示這一次，離開這頁就看不到）<input ref={field} readOnly value={made.url} onFocus={(e) => e.target.select()} /></label>
          <div className="row"><button type="button" onClick={copy}>複製連結</button></div>
          {copied && <p role="status">{copied}</p>}
          <p>用你平常聯絡應徵者的方式傳給本人。拿到連結的人就能打開，請不要貼在群組或公開的地方。</p>
        </div>
      )}
    </>
  );
}
