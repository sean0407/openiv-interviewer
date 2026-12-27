"use client";
import { useEffect, useState, type ReactNode } from "react";
import { Form } from "../../../components/form.tsx";
import { allow } from "../actions.ts";

/** children 是要一起送出的 challenge 與 state。連結只活 60 秒，過了就收起來，請人再按一次。 */
export function Allow({ children }: { children: ReactNode }) {
  const [link, setLink] = useState<string | null>(null), [late, setLate] = useState(false);
  useEffect(() => {
    if (!link) return;
    const t = setTimeout(() => { setLink(null); setLate(true); }, 55_000);
    return () => clearTimeout(t);
  }, [link]);
  const go = async (f: FormData) => {
    const r = await allow(f);
    if (r.data) { setLink(r.data); setLate(false); }
    return r;
  };
  if (link) return (
    <div className="stack" role="status">
      <p>已允許。請在一分鐘內按下面的按鈕回到 App，不要把連結傳給別人。</p>
      <a href={link} className="button main">打開 OpenSaid</a>
    </div>
  );
  return (
    <Form action={go} className="stack">
      {children}
      {late && <p role="alert" className="note bad">剛才的連結過期了。還要登入的話，請再按一次。</p>}
      <button className="main">數字一樣，允許登入</button>
    </Form>
  );
}
