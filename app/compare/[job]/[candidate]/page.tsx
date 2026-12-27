import Link from "next/link";
import { notFound } from "next/navigation";
import { Shell } from "../../../../components/shell.tsx";
import { history } from "../../../../core/decisions.ts";
import { UserError } from "../../../../core/errors.ts";
import { context } from "../../../../core/session.ts";
import { STATUS, when } from "../../../candidates/words.ts";
import css from "../../compare.module.css";
import { CHOICE, FIRST } from "../../words.ts";
import { Decide } from "./decide.tsx";

export default async function One({ params }: { params: Promise<{ job: string; candidate: string }> }) {
  const { job, candidate } = await params;
  const { run } = await context();
  const x = await run((q) => history(q, candidate)).catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  if (x.job.id !== job) notFound();
  return (
    <Shell>
      <div><h1>{x.name}</h1><p>應徵：{x.job.title}</p><p><Link href={`/compare/${x.job.id}`}>回到比較應徵者</Link></p></div>
      {x.locked ? <p className="card">{FIRST}，才能看決定或做決定。請到<Link href="/scores">評分</Link>找這位應徵者的面試。</p> : (
        <>
          {x.status === "active" ? <Decide key={x.id} id={x.id} name={x.name} seen={x.decisions[0]?.id ?? ""} />
            : <p className="card">這位應徵者{STATUS[x.status]}，不能再決定。紀錄還看得到。</p>}
          <section className="card stack" aria-labelledby="log">
            <h2 id="log" className={css.tight}>決定紀錄</h2>
            {!x.decisions[0] ? <p>還沒決定。</p> : (
              <ol className={css.log}>
                {x.decisions.map((d) => <li key={d.id}><strong>{CHOICE[d.decision]}</strong><p className={css.by}>{d.by ?? "負責人"}，{when(d.at)}</p><p className="long">{d.reason}</p></li>)}
              </ol>
            )}
          </section>
        </>
      )}
    </Shell>
  );
}
