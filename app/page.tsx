import Link from "next/link";
import { Shell } from "../components/shell.tsx";
import { jobs } from "../core/hiring.ts";
import { context } from "../core/session.ts";
import { STATUS } from "../core/words.ts";

export default async function Jobs() {
  const { run, here } = await context();
  const list = await run(jobs);
  return (
    <Shell>
      <div className="head"><h1>職缺</h1>{here.can_hire && <Link href="/jobs/new" className="button main">開新職缺</Link>}</div>
      {list.length === 0 && <p className="card">{here.can_hire ? "還沒有職缺。按「開新職缺」開始。" : "還沒有人把你加入職缺。加入後會出現在這裡。"}</p>}
      <ul className="list">
        {list.map((j) => (
          <li key={j.id}><Link href={`/jobs/${j.id}`}>
            <span className="name">{j.title}</span>
            <span className="meta"><span className={`chip ${j.status}`}>{STATUS[j.status]}</span>{!j.led && <span className="chip draft">需要新負責人</span>}<span>{j.people} 位面試成員</span></span>
          </Link></li>
        ))}
      </ul>
    </Shell>
  );
}
