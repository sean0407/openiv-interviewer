"use client";
// 刪除：姓名一字不差才按得下去，還要再確認一次。刪完離開這一頁，網址不帶姓名。
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import type { Result } from "../../../core/act.ts";
import { Sure } from "../../candidates/confirm.tsx";
import { remove } from "../actions.ts";
import css from "../closing.module.css";

export function Wipe({ id, name }: { id: string; name: string }) {
  const [typed, setTyped] = useState(""), router = useRouter();
  const send = async (f: FormData): Promise<Result> => {
    const r = await remove(f);
    if (r.ok) router.replace("/closing?deleted");
    return r;
  };
  return (
    <Form action={send} className="stack">
      <input type="hidden" name="candidate" value={id} />
      <label><span>輸入姓名「<span className={css.name}>{name}</span>」才能刪除</span><input name="name" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></label>
      <Sure disabled={typed.trim() !== name.trim()} ask={`永久刪除「${name}」的全部資料？刪除後不能復原。`}>永久刪除</Sure>
    </Form>
  );
}
