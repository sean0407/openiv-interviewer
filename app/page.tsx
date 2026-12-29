import Link from "next/link";
import { Shell } from "../components/shell.tsx";
import { RoleNotices } from "../components/role-notices.tsx";
import { Steps } from "../components/steps.tsx";
import { overview } from "../core/closing.ts";
import { jobs } from "../core/hiring.ts";
import { group as changes, list as moved } from "../core/roles.ts";
import { context } from "../core/session.ts";
import { STATUS } from "../core/words.ts";
import { group } from "./closing/words.ts";

export default async function Jobs() {
  const { run, here } = await context();
  const { list, closing, roles } = await run(async (q) => ({ list: await jobs(q), closing: await overview(q), roles: changes(await moved(q)) }));
  const mine = closing.people.filter((p) => group(p) !== "本人同意留用").length;
  // 沒有負責人的職缺，管理員只看得到數量。要求刪除的人可能也算在別的數量裡，所以只能說至少幾位
  const lost = here.is_admin ? closing.jobs.filter((j) => !j.led).reduce((n, j) => n + Math.max(j.asked, j.still_open + j.waiting + j.disabled), 0) : 0;
  const hire = here.can_hire && <Link href="/jobs/new" className="button main">開新職缺</Link>;
  return (
    <Shell>
      <div className="head"><h1>職缺</h1>{list.length > 0 && hire}</div>
      {mine > 0 && <p className="note bad"><Link href="/closing">有 {mine} 位應徵者等你處理</Link></p>}
      {lost > 0 && <p className="note bad"><Link href="/closing">有職缺沒有負責人，至少 {lost} 位應徵者沒有人處理</Link></p>}
      <RoleNotices groups={roles} />
      {list.length === 0 && (hire ? <Steps>{hire}</Steps> : <p className="card">還沒有人把你加入職缺。加入後會出現在這裡。</p>)}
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
