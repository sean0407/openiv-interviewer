"use client";
// 名單與篩選。篩選只在瀏覽器裡做：姓名與 Email 不會跑進網址。
import Link from "next/link";
import { useState } from "react";
import { STATUS, TONE } from "./words.ts";

type One = { id: string; name: string; email: string | null; status: keyof typeof STATUS; job: string | null };
export function People({ list }: { list: One[] }) {
  const [find, setFind] = useState(""), [job, setJob] = useState("");
  const jobs = [...new Set(list.flatMap((c) => c.job ?? []))].sort((a, b) => a.localeCompare(b, "zh-Hant"));
  const want = find.trim().toLowerCase();
  const seen = list.filter((c) => (!job || c.job === job) && (!want || `${c.name}\n${c.email ?? ""}`.toLowerCase().includes(want)));
  return (
    <>
      {list.length > 8 && (
        <div className="card row">
          <label>找姓名或 Email<input value={find} onChange={(e) => setFind(e.target.value)} autoComplete="off" /></label>
          {jobs.length > 1 && <label>職缺<select autoComplete="off" value={job} onChange={(e) => setJob(e.target.value)}><option value="">全部</option>{jobs.map((j) => <option key={j}>{j}</option>)}</select></label>}
        </div>
      )}
      <p role="status">{seen.length === list.length ? `共 ${list.length} 位` : seen.length ? `找到 ${seen.length} 位` : "沒有符合的應徵者。換個字再找找看。"}</p>
      <ul className="list">
        {seen.map((c) => (
          <li key={c.id}><Link href={`/candidates/${c.id}`}>
            <span className="who"><strong>{c.name}</strong>{c.email && <span>{c.email}</span>}{c.job && <span>應徵：{c.job}</span>}</span>
            <span className="meta"><span className={`chip ${TONE[c.status]}`}>{STATUS[c.status]}</span></span>
          </Link></li>
        ))}
      </ul>
    </>
  );
}
