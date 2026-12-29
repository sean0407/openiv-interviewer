import Link from "next/link";
import { notFound } from "next/navigation";
import { Form } from "../../../components/form.tsx";
import { Shell } from "../../../components/shell.tsx";
import { ai, aiStopped } from "../../../core/ai.ts";
import { UserError } from "../../../core/errors.ts";
import * as h from "../../../core/hiring.ts";
import { context } from "../../../core/session.ts";
import { board as standards } from "../../../core/standards.ts";
import { STATUS } from "../../../core/words.ts";
import { assign, setStatus, unassign } from "../../actions.ts";
import { JobForm } from "./job-form.tsx";
import { SkillList } from "./skill-list.tsx";
import { Standard } from "./standard.tsx";

export default async function Job({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { run, here, who } = await context();
  const { job, team, people, board } = await run(async (q) => ({ job: await h.job(q, id), team: await h.team(q, id), people: await h.people(q), board: await standards(q, id) }))
    .catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  const noAi = ai() === null ? "目前沒有 AI 可用" : job.lead && await aiStopped(who) ? "AI 目前暫停使用" : null;
  const staffs = job.lead || here.is_admin;
  const free = people.filter((p) => p.active && (job.lead || p.account_id !== who.me) && !team.some((t) => t.account_id === p.account_id));
  return (
    <Shell>
      <div className="head"><h1>{job.title}</h1><span className={`chip ${job.status}`}>{STATUS[job.status]}</span></div>
      {!job.led && <p className="note bad">這個職缺目前沒有在職、可招募的負責人，請管理員指定一位。</p>}
      {job.lead && <div><Link href={`/compare/${job.id}`} className="button">比較應徵者</Link></div>}
      <section className="card">
        <h2>職缺內容</h2>
        {job.lead ? (
          <JobForm key={job.id} job={{ id: job.id, title: job.title, description: job.description, version: job.version }} />
        ) : <p className="long">{job.description || "還沒有內容。"}</p>}
      </section>
      {job.lead ? <Standard key={job.id} job={job.id} first={board} noAi={noAi} /> : board.versions[0] && (
        <section className="card">
          <h2>評分標準（第 {board.versions[0].version} 版）</h2>
          <SkillList skills={board.versions[0].skills} />
        </section>
      )}
      {job.lead && (
        <section className="card">
          <h2>狀態</h2>
          <Form action={setStatus} className="row">
            <input type="hidden" name="job" value={job.id} />
            <label>目前狀態<select name="status" autoComplete="off" defaultValue={job.status} key={job.status}>{Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <button>更新狀態</button>
          </Form>
        </section>
      )}
      {staffs && (
        <section className="card">
          <h2>面試成員</h2>
          <ul className="people">
            {team.map((t) => (
              <li key={t.account_id}>
                <div className="who"><strong>{t.name}</strong><span>{t.email}</span><span className="meta"><span className="chip">{t.lead ? "負責人" : "面試官"}</span>{!t.active && <span className="chip closed">已停用</span>}</span></div>
                <Form action={unassign} className="end" label={`移除 ${t.name}`}>
                  <input type="hidden" name="job" value={job.id} /><input type="hidden" name="account" value={t.account_id} />
                  <button>移除</button>
                </Form>
              </li>
            ))}
          </ul>
          {free.length > 0 ? (
            <Form action={assign} className="row">
              <input type="hidden" name="job" value={job.id} />
              <label>加入成員<select name="account">{free.map((p) => <option key={p.account_id} value={p.account_id}>{p.name}（{p.email}）</option>)}</select></label>
              <label>身分<select name="lead"><option value="0">面試官</option><option value="1">負責人</option></select></label>
              <button>加入</button>
            </Form>
          ) : <p>公司的成員都已加入。</p>}
        </section>
      )}
    </Shell>
  );
}
