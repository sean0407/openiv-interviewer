import Link from "next/link";
import { Form } from "../../components/form.tsx";
import { Shell } from "../../components/shell.tsx";
import { Steps } from "../../components/steps.tsx";
import { ENDED, interviews, ready } from "../../core/live.ts";
import { context } from "../../core/session.ts";
import { schedule } from "./actions.ts";
import { Kept } from "./kept.tsx";
import { STATUS, TONE } from "./words.ts";

export default async function Interviews() {
  const { run } = await context();
  const { list, people, leads } = await run(async (q) => ({ list: await interviews(q), people: await ready(q), leads: (await q("select iv.leads_any() as yes"))[0]!.yes as boolean }));
  // 同名的人要分得出來
  const same = (p: (typeof people)[number]) => people.filter((x) => x.name === p.name && x.job === p.job).length > 1;
  return (
    <Shell>
      <h1>面試</h1>
      <Kept />
      {people.length > 0 && (
        <Form action={schedule} className="card row">
          <label>應徵者
            <select name="candidate" required defaultValue="">
              <option value="" disabled>請選擇</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.name}（{p.job}）{same(p) && ` ${p.email}`}</option>)}
            </select>
          </label>
          <button className="main">安排面試</button>
        </Form>
      )}
      {leads && people.length === 0 && list.length === 0 && <Steps><p>你負責的職缺還沒有進行中的應徵者。先新增一位，就能安排面試。</p><Link href="/candidates/new" className="button main">新增應徵者</Link></Steps>}
      {leads && people.length === 0 && list.length > 0 && <p className="card">你負責的職缺還沒有進行中的應徵者。<Link href="/candidates/new">新增應徵者</Link>之後，就能安排面試。</p>}
      {list.length === 0 && (!leads || people.length > 0) && <p className="card">{leads ? "還沒有面試。選一位應徵者，按「安排面試」開始。" : "還沒有面試。負責人安排並指派給你之後，會出現在這裡。"}</p>}
      {list.length === 0 && leads && people.length > 0 && <Steps />}
      <ul className="list">
        {list.map((i) => (
          <li key={i.id}><Link href={`/interviews/${i.id}`}>
            <span className="who"><strong>{i.name}</strong>{i.job && <span>應徵：{i.job}</span>}</span>
            <span className="meta">{i.mode === "manual" && <span>手動記錄</span>}{!i.mine && <span>沒有指派給你</span>}<span className={`chip ${TONE[i.status]}`}>{STATUS[i.status]}</span></span>
          </Link></li>
        ))}
      </ul>
      {list.filter((i) => i.status === "ended").length === ENDED && <p>已結束的只列最近 {ENDED} 場。</p>}
    </Shell>
  );
}
