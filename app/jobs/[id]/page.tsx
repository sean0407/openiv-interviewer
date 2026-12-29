import Link from "next/link";
import { notFound } from "next/navigation";
import { Form } from "../../../components/form.tsx";
import { RoleNotices } from "../../../components/role-notices.tsx";
import { Said, SaidForm } from "../../../components/said.tsx";
import { Shell } from "../../../components/shell.tsx";
import { ai, aiStopped } from "../../../core/ai.ts";
import { UserError } from "../../../core/errors.ts";
import * as h from "../../../core/hiring.ts";
import { group, list as moved } from "../../../core/roles.ts";
import { context } from "../../../core/session.ts";
import { onJob } from "../../../core/scores.ts";
import { board as standards } from "../../../core/standards.ts";
import { STATUS } from "../../../core/words.ts";
import { assign, setStatus, unassign } from "../../actions.ts";
import { Blocks } from "./blocks.tsx";
import { JobForm } from "./job-form.tsx";
import { Next, Records, stepOf } from "./next.tsx";
import { SkillList } from "./skill-list.tsx";
import { Standard } from "./standard.tsx";

export default async function Job({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { run, here, who } = await context();
  const { job, team, people, board, has, roles } = await run(async (q) => {
    const job = await h.job(q, id);
    return { job, team: await h.team(q, id), people: await h.people(q), board: await standards(q, id), has: job.lead ? await onJob(q, id) : null, roles: group((await moved(q)).filter((n) => n.job_id === job.id)) };
  })
    .catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  const noAi = ai() === null ? "目前沒有 AI 可用" : job.lead && await aiStopped(who) ? "AI 目前暫停使用" : null;
  const staffs = job.lead || here.is_admin;
  const free = people.filter((p) => p.active && (job.lead || p.account_id !== who.me) && !team.some((t) => t.account_id === p.account_id));
  const step = has && stepOf(job, board.versions.some((v) => v.status === "final"), has);
  const members = staffs && (
    <section className="card">
      <h2>面試成員</h2>
      <Said>
      <ul className="people">
        {team.map((t) => (
          <li key={t.account_id}>
            <div className="who"><strong>{t.name}</strong><span>{t.email}</span><span className="meta"><span className="chip">{t.lead ? "負責人" : "面試官"}</span>{!t.active && <span className="chip closed">已停用</span>}</span></div>
            <SaidForm action={unassign} className="end" label={`移除 ${t.name}`}>
              <input type="hidden" name="job" value={job.id} /><input type="hidden" name="account" value={t.account_id} />
              <button>移除</button>
            </SaidForm>
          </li>
        ))}
      </ul>
      </Said>
      {free.length > 0 ? (
        <Form action={assign} className="row">
          <input type="hidden" name="job" value={job.id} />
          <label>加入成員<select name="account">{free.map((p) => <option key={p.account_id} value={p.account_id}>{p.name}（{p.email}）</option>)}</select></label>
          <label>身分<select name="lead"><option value="0">面試官</option><option value="1">負責人</option></select></label>
          <button>加入</button>
        </Form>
      ) : <p>公司的成員都已加入。</p>}
    </section>
  );
  return (
    <Shell>
      <div className="head"><h1>{job.title}</h1><span className={`chip ${job.status}`}>{STATUS[job.status]}</span></div>
      {!job.led && <p className="note bad">這個職缺目前沒有在職、可招募的負責人，請管理員指定一位。</p>}
      {has ? (
        <>
          {step && <Next step={step} />}
          <RoleNotices groups={roles} />
          <Blocks key={job.id} first={step?.first ?? "about"} parts={{
            about: <section className="card"><JobForm job={{ id: job.id, title: job.title, description: job.description, version: job.version }} /></section>,
            standard: <Standard job={job.id} first={board} noAi={noAi} />,
            status: (
              <section className="card">
                <h2>狀態</h2>
                <Form action={setStatus} className="row">
                  <input type="hidden" name="job" value={job.id} />
                  <label>目前狀態<select name="status" autoComplete="off" defaultValue={job.status} key={job.status}>{Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
                  <button>更新狀態</button>
                </Form>
              </section>
            ),
            team: members
          }} />
          {has.people && !has.scored && <Records job={job.id} />}
        </>
      ) : (
        <>
          <RoleNotices groups={roles} />
          <section className="card">
            <h2>職缺內容</h2>
            <p className="long">{job.description || "還沒有內容。"}</p>
          </section>
          {board.versions[0] && (
            <section className="card">
              <h2>評分標準（第 {board.versions[0].version} 版）</h2>
              <SkillList skills={board.versions[0].skills} />
            </section>
          )}
          {members}
        </>
      )}
    </Shell>
  );
}
