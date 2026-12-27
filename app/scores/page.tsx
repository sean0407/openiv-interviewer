import Link from "next/link";
import { Shell } from "../../components/shell.tsx";
import { interviews } from "../../core/scores.ts";
import { context } from "../../core/session.ts";
import { when } from "../candidates/words.ts";
import { MINE, state, TONE } from "./words.ts";

export default async function Scores() {
  const { run } = await context();
  const all = await run(interviews);
  // 等我評分的排前面。只看自己的進度，不會透露別人的
  const waiting = (x: (typeof all)[number]) => x.started_at !== null && (x.mine === "todo" || x.mine === "draft");
  const list = [...all.filter(waiting), ...all.filter((x) => !waiting(x))];
  return (
    <Shell>
      <h1>評分</h1>
      {list.length === 0 ? (
        <p className="card">還沒有面試。被指派的面試，和你負責的職缺的面試，都會出現在這裡。</p>
      ) : (
        <ul className="list">
          {list.map((x) => (
            <li key={x.id}><Link href={`/scores/${x.id}`}>
              <span className="who"><strong>{x.candidate_name}</strong>{x.job_title && <span>應徵：{x.job_title}</span>}<span>面試{state(x)}{x.started_at && `，${when(x.started_at)}`}</span></span>
              <span className="meta"><span className={`chip ${TONE[x.mine]}`}>{MINE[x.mine]}</span></span>
            </Link></li>
          ))}
        </ul>
      )}
    </Shell>
  );
}
