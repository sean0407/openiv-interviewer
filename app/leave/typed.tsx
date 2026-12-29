"use client";
import { useState } from "react";
import { Form } from "../../components/form.tsx";
import type { Result } from "../../core/act.ts";
import { Sure } from "../candidates/confirm.tsx";
import css from "./leave.module.css";

/** 只去掉頭尾的半形空白，和資料庫的 btrim 一樣。 */
const plain = (s: string) => s.replace(/^ +| +$/g, "");
/** 公司名稱一字不差才按得下去；tax 只給人看，不用輸入。ask 有給就再確認一次。 */
export function Typed({ name, tax, action, children, ask }: { name: string; tax?: string; action: (f: FormData) => Promise<Result>; children: string; ask?: string }) {
  const [typed, setTyped] = useState(""), off = plain(typed) !== plain(name);
  return (
    <Form action={action} className="stack">
      <label><span>輸入公司名稱「<span className={css.name}>{name}</span>」{tax && `（${tax}）`}才能繼續</span><input name="name" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></label>
      {ask ? <Sure disabled={off} ask={ask}>{children}</Sure> : <button disabled={off}>{children}</button>}
    </Form>
  );
}
