// 職缺與成員。能不能看、能不能改由資料庫的 RLS 決定；這裡檢查輸入，並把「改了 0 筆」變成錯誤。
import { randomUUID } from "node:crypto";
import type { Query, Row } from "./db.ts";
import { UserError } from "./errors.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const id = (v: unknown) => {
  if (typeof v !== "string" || !UUID.test(v)) throw new UserError("not_found");
  return v;
};
const text = (v: unknown, max: number, code: string, empty = false) => {
  const s = typeof v === "string" ? v.replace(/\r\n/g, "\n").replaceAll("\0", "").trim() : "";
  if ((!s && !empty) || [...s].length > max) throw new UserError(code);
  return s;
};
const number = (v: unknown) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 && n < 2 ** 31 ? n : 0;
};
const one = (rows: Row[]) => {
  if (!rows[0]) throw new UserError("not_found");
  return rows[0];
};

export type Status = "draft" | "open" | "closed";
export type Job = { id: string; title: string; description: string; status: Status; version: number; lead: boolean; led: boolean; people: number };
const JOB = `select j.id, j.title, j.description, j.status, j.version, iv.leads(j.id) as lead, iv.has_lead(j.id) as led,
  (select count(*)::int from iv.job_members m where m.job_id = j.id) as people from iv.jobs j`;

export const jobs = async (q: Query) => (await q(`${JOB} order by j.status = 'closed', j.created_at desc, j.id`)) as Job[];
export const job = async (q: Query, jobId: unknown) => one(await q(`${JOB} where j.id = $1`, [id(jobId)])) as Job;

export async function addJob(q: Query, who: { me: string; tenant: string }, title: unknown, description: unknown) {
  const jobId = randomUUID();
  await q("insert into iv.jobs (id, tenant_id, title, description, created_by) values ($1, $2, $3, $4, $5)", [
    jobId, who.tenant, text(title, 120, "bad_title"), text(description, 20000, "bad_description", true), who.me
  ]);
  return jobId;
}

export async function editJob(q: Query, jobId: unknown, version: unknown, title: unknown, description: unknown) {
  const changed = await q("update iv.jobs set title = $3, description = $4 where id = $1 and version = $2 returning id", [
    id(jobId), number(version), text(title, 120, "bad_title"), text(description, 20000, "bad_description", true)
  ]);
  if (changed[0]) return;
  throw new UserError((await job(q, jobId)).lead ? "changed" : "forbidden");
}

export async function setStatus(q: Query, jobId: unknown, status: unknown) {
  if (status !== "draft" && status !== "open" && status !== "closed") throw new UserError("bad_status");
  if (!(await q("update iv.jobs set status = $2 where id = $1 returning id", [id(jobId), status]))[0]) throw new UserError("forbidden");
}

export type Person = { account_id: string; name: string; email: string; is_admin: boolean; can_hire: boolean; active: boolean; version: number };
export const people = async (q: Query) =>
  (await q("select account_id, name, email, is_admin, can_hire, active, version from iv.memberships order by active desc, name, email")) as Person[];

export type Mate = { account_id: string; lead: boolean; name: string | null; email: string | null; active: boolean | null };
export const team = async (q: Query, jobId: unknown) =>
  (await q(
    `select m.account_id, m.lead, p.name, p.email, p.active from iv.job_members m
      left join iv.memberships p on p.tenant_id = m.tenant_id and p.account_id = m.account_id
      where m.job_id = $1 order by m.lead desc, p.name, m.account_id`,
    [id(jobId)]
  )) as Mate[];

export async function assign(q: Query, tenant: string, jobId: unknown, accountId: unknown, lead: boolean) {
  await q(
    `insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, $4)
      on conflict (job_id, account_id) do update set lead = excluded.lead`,
    [tenant, id(jobId), id(accountId), lead]
  );
}
export async function unassign(q: Query, jobId: unknown, accountId: unknown) {
  if (!(await q("delete from iv.job_members where job_id = $1 and account_id = $2 returning job_id", [id(jobId), id(accountId)]))[0]) throw new UserError("forbidden");
}

export async function addPerson(q: Query, email: unknown, name: unknown, admin: boolean, hire: boolean) {
  await q("select iv.add_member($1, $2, $3, $4)", [text(email, 254, "bad_email"), text(name, 60, "bad_name"), admin, hire]);
}
export async function editPerson(q: Query, accountId: unknown, version: unknown, admin: boolean, hire: boolean, active: boolean) {
  const changed = await q("update iv.memberships set is_admin = $2, can_hire = $3, active = $4 where account_id = $1 and version = $5 returning account_id", [id(accountId), admin, hire, active, number(version)]);
  if (changed[0]) return;
  const mine = (await q("select iv.is_admin() as yes"))[0]!.yes && (await people(q)).some((p) => p.account_id === accountId);
  throw new UserError(mine ? "changed" : "forbidden");
}
