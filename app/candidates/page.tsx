import Link from "next/link";
import { Shell } from "../../components/shell.tsx";
import { candidates } from "../../core/candidates.ts";
import { jobs } from "../../core/hiring.ts";
import { context } from "../../core/session.ts";
import { People } from "./people.tsx";

export default async function Candidates() {
  const { run } = await context();
  const { list, leads } = await run(async (q) => ({ list: await candidates(q), leads: (await jobs(q)).some((j) => j.lead) }));
  return (
    <Shell>
      <div className="head"><h1>應徵者</h1>{leads && <Link href="/candidates/new" className="button main">新增應徵者</Link>}</div>
      {leads && <p><Link href="/closing">結案與刪除</Link></p>}
      {list.length === 0 ? (
        <p className="card">{leads ? "還沒有應徵者。按「新增應徵者」，填姓名和 Email 就能開始。" : "還沒有人指派應徵者給你。指派後會出現在這裡。"}</p>
      ) : (
        // Email 只給負責人：面試官用不到
        <People list={list.map((c) => ({ id: c.id, name: c.name, email: c.lead ? c.email : null, status: c.status, job: c.job_title }))} />
      )}
    </Shell>
  );
}
