"use client";
// 一次結案好幾位。一開始都沒勾；只帶勾選的人與畫面上看到的進行中面試。
import Link from "next/link";
import { useState } from "react";
import { Form } from "../../components/form.tsx";
import { Sure } from "../candidates/confirm.tsx";
import { close } from "./actions.ts";
import css from "./closing.module.css";

type One = { id: string; name: string; job: string; live: string[]; planned: number; owing: string };
export function Many({ list }: { list: One[] }) {
  const [on, setOn] = useState<string[]>([]);
  const picked = list.filter((p) => on.includes(p.id)), live = picked.flatMap((p) => p.live);
  const ask = `要結案 ${picked.length} 位應徵者。${live.length ? `其中 ${live.length} 場正在進行的面試會馬上結束，還沒存到公司的最後幾句會刪掉。` : ""}排好的面試會取消，還沒交的評分不能再交，結案後不能改回進行中。確定結案？`;
  return (
    <Form action={close} className="stack">
      <ul className={`people ${css.list}`}>
        {list.map((p) => (
          <li key={p.id}>
            <div className={css.pick}>
              <label><input type="checkbox" name="candidate" autoComplete="off" value={p.id} checked={on.includes(p.id)} onChange={(e) => setOn(e.target.checked ? [...on, p.id] : on.filter((x) => x !== p.id))} />{p.name}</label>
              <span>{p.job}</span>
              {p.live.length > 0 && <span>{p.live.length} 場面試正在進行</span>}
              {p.planned > 0 && <span>{p.planned} 場面試排好還沒開始</span>}
              {p.owing && <span>{p.owing}</span>}
            </div>
            <Link href={`/closing/${p.id}`} className={`button ${css.none}`} aria-label={`查看：${p.name}`}>查看</Link>
          </li>
        ))}
      </ul>
      {live.map((id) => <input key={id} type="hidden" name="live" value={id} />)}
      <Sure className="main" disabled={!picked[0]} ask={ask}>結案選取的人{picked[0] ? `（${picked.length}）` : ""}</Sure>
    </Form>
  );
}
