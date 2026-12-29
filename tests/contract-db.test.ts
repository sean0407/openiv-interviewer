// CONTRACT.md「誰看得到什麼」「資料表」的約定測試（PGlite 套用 db/ 全部 SQL）。寫功能的人不能改這個檔。
//
// CONTRACT.md 沒寫欄位名稱與應徵者連結的查法，以這裡為準。下面沒列到的欄位都要有預設值或可為 null。
// 除 decisions 外，資料庫擁有者（沒有 app.me / app.tenant）直接寫入合法資料要成功；本檔的假資料靠它。
// 所有表都有 tenant_id；除 assignments、closings、ai_usage、quota_ledger 外都有 id uuid（有預設值）。
//   standards   job_id, version, status('draft'|'final'，預設 draft)
//   skills      standard_id, name, description, questions text[], levels text[]（5 個）, position
//   candidates  job_id, name, email, status('active'|'closed'|'disabled'，預設 active)
//   resumes     candidate_id, body, follow_ups jsonb（[{ask, quote}]，預設 []）
//   notices     version, body, backup_days, contact_email（必填）, published_at（null＝草稿）
//   invites     candidate_id, notice_id, token_hash(sha256 的 hex), created_at, expires_at（預設 30 天後）, revoked_at
//   consents    candidate_id, item('transcript'|'ai_score'|'keep'), granted, notice_id, at
//   requests    candidate_id, kind('correct'|'review'|'delete'), body（只有 delete 可空）, handled_by, result
//   interviews  candidate_id, standard_id, mode('room'|'call'|'manual'), status(預設 planned), started_at, ended_at
//   assignments candidate_id, account_id
//   lines       interview_id, client_id, speaker, text, start_ms, end_ms, edited_by
//   scores      interview_id, account_id, skill_id, score, reason, submitted_at
//   ai_scores   interview_id, skill_id, standard_id, score, reason, line_ids uuid[]（指 lines.id）, model
//   decisions   candidate_id, decided_by, decision('hire'|'again'|'no'), reason, previous_id（要接在最後一筆後面）
//   closings    job_id, candidate_id（一人一筆；刪除應徵者後為 null）, closed_at, reminded_at, keep_at, exported_at, deleted_at
//   quota_ledger kind('trial'|'purchase'|'refund'|'use'), amount, interview_id（唯一，可 null）, order_id（線上付款的才有）
//   pay_orders、pay_invoices 見 CONTRACT.md「付款」與 db/0006_pay.sql；pay_invoices 用 order_id 當主鍵
//   devices     account_id, token_hash(sha256 的 hex), created_at, expires_at（預設 30 天後）, revoked_at
//   ai_usage    day（台灣日期）, purpose, micro_usd
//   tenants     新增 ai_limit_micro_usd bigint not null，預設 20000000（20 美元）
// 其他函式：iv.start_interview(id, mode)（失敗時訊息就是 no_consent / no_interviews_left）、iv.add_ai_usage(purpose, micros)、
//   iv.device(token) → account_id, tenant_id（不登入呼叫；無效回 0 列）
//   iv.company_overview() → 一列：interviews_left（帳上加總）, interviews_pending（進行中還沒扣）, ai_used_micro_usd（台灣本月）,
//     ai_limit_micro_usd, jobs, candidates, interviews（全公司的數量）
// ai_usage 明細網站身分讀不到。這位應徵者任何一場面試開始後，現在或曾經是這個職缺負責人（job_members.lead）的人都不能再被指派，
// 錯誤訊息就是 already_started。AI 與人的分數都要在面試開始後才能寫。
// 網站身分的逐欄權限以 tests/isolation.test.ts 的清單為準。實作需要的內部表（例如曾任負責人的紀錄）可以多建，
// 但網站身分對它完全沒有權限，其他要求（tenant_id、RLS、稽核）照舊。
// 應徵者連結（不登入，只能呼叫這些函式；傳「原始 token」，資料庫自己做 sha256）：
//   iv.invite_view(token) → candidate_name, candidate_email, notice_version, notice_body, backup_days,
//     company_name, job_title, contact_email, expires_at（無效回 0 列）
//   iv.invite_consents(token) → 三個項目各一列：item, granted（最後一筆，沒有就是 false）, id（最後一筆，沒有就是 null）, current（是不是發給這位應徵者的最新告知版本）
//   iv.invite_consent(token, item, granted, seen)：同意要帶看到的 id，撤回不比對
//   iv.invite_request(token, kind, body)、iv.invite_requests(token) → kind, body, result
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { as, localDb, type Db, type Query, type Row, type Who } from "../core/db.ts";
import * as h from "../core/hiring.ts";
import { openCompany } from "../core/tenants.ts";
import { erase, SHUT } from "./close.ts";
import { taxId } from "./signup-kit.ts";

let on: Db;
const OLD = ["accounts", "tenants", "memberships", "jobs", "job_members", "audit"];
const NEW = ["standards", "skills", "candidates", "resumes", "notices", "invites", "consents", "requests", "interviews", "assignments", "lines", "scores", "ai_scores", "decisions", "closings", "quota_ledger", "devices", "ai_usage", "pay_orders", "pay_invoices"];

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const sys = (sql: string, params?: unknown[]): Promise<Row[]> => on.tx((q) => q(sql, params));
const insertSql = (table: string, keys: string[]) => `insert into iv.${table} (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")})`;
const ins = (table: string, v: Record<string, unknown>): [string, string, unknown[]] => [table, insertSql(table, Object.keys(v)), Object.values(v)];
const add = async (table: string, v: Record<string, unknown>, who?: Who) => {
  const sql = `${insertSql(table, Object.keys(v))} returning *`;
  return (await (who ? as(who, (q) => q(sql, Object.values(v)), on) : sys(sql, Object.values(v))))[0]!;
};

// ---- 試做後一律還原，所以每一格互不影響 ----
class Done {
  changed: boolean;
  constructor(changed: boolean) { this.changed = changed; }
}
// 可以當作「不行」的錯誤：沒權限/RLS、trigger raise、外鍵、check。其他（打錯欄位、漏欄位、唯一鍵洩漏）一律讓測試失敗
const DENIED = ["42501", "P0001", "23503", "23514"];
const digest = async (q: Query, table: string) =>
  (await q(`select coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as d from iv.${table} t`))[0]!.d as string;

/** 以 who 的身分執行寫入，回傳資料有沒有真的變。role=false 時用資料庫擁有者（測 trigger 與 check）。 */
async function writes(who: Who, table: string, sql: string, params: unknown[] = [], role = true): Promise<boolean> {
  try {
    await on.tx(async (q) => {
      await q("select set_config('app.me', $1, true), set_config('app.tenant', $2, true)", [who.me ?? "", who.tenant ?? ""]);
      const before = await digest(q, table);
      if (role) await q("set local role iv_app");
      await q(sql, params);
      await q("set constraints all immediate");
      await q("reset role");
      throw new Done(before !== (await digest(q, table)));
    });
  } catch (e) {
    if (e instanceof Done) return e.changed;
    if (DENIED.includes((e as any).code)) return false;
    throw e;
  }
  throw new Error("unreachable");
}
async function reads(who: Who, sql: string, params: unknown[] = []) {
  try {
    return (await as(who, (q) => q(sql, params), on)).length > 0;
  } catch (e) {
    if ((e as any).code === "42501") return false;
    throw e;
  }
}
const NOBODY: Who = { me: null, tenant: null };
/** 資料庫擁有者直接下 SQL（試做後還原） */
const raw = (table: string, sql: string, params: unknown[] = [], who: Who = NOBODY) => writes(who, table, sql, params, false);

// ---- 一家公司的完整假資料 ----
const STAFF = [
  ["admin", { admin: true }], ["lead", { hire: true }], ["lead2", { hire: true }], ["gonelead", { hire: true }],
  ["iv1", {}], ["peer", {}], ["half", {}], ["fresh", {}], ["idle", {}], ["gone", {}]
] as const;
type Name = (typeof STAFF)[number][0] | "both";

const orderRow = (created_by: string) => ({ plan: "pack20", credits: 20, amount: 2490, tax_id: "90000001", buyer_name: "虛構買受人", carrier: "ecpay", created_by });
async function world(tag: string) {
  const { tenant, ids } = await openCompany(on, `${tag} 測試公司`, [
    ...STAFF.map(([n, r]) => ({ email: `${n}@${tag}.test`, name: `${tag}-${n}`, ...r })),
    { email: "both@x.test", name: "兼任" }
  ]);
  const me = Object.fromEntries([...STAFF.map(([n]) => n), "both"].map((n, i) => [n, ids[i]!])) as Record<Name, string>;
  const who = (n: Name): Who => ({ me: me[n], tenant });
  const t = { tenant_id: tenant };

  const open = (n: Name, title: string) => as(who(n), (q) => h.addJob(q, { me: me[n], tenant }, title, ""), on);
  const job = await open("lead", "門市主管"), job2 = await open("lead2", "會計");
  await as(who("lead"), async (q) => {
    for (const n of ["iv1", "idle"] as const) await h.assign(q, tenant, job, me[n], false);
    await h.assign(q, tenant, job, me.gonelead, true);
  }, on);

  const skill = (standard_id: string, i: number) => ({ ...t, standard_id, name: `能力${i}`, description: "說明", questions: ["請舉一個實例"], levels: ["一", "二", "三", "四", "五"], position: i });
  const standard = async (job_id: string, version: number, final: boolean) => {
    const id = (await add("standards", { ...t, job_id, version })).id as string;
    const skills: string[] = [];
    for (let i = 1; i <= 4; i++) skills.push((await add("skills", skill(id, i))).id);
    if (final) await sys("update iv.standards set status = 'final' where id = $1", [id]);
    return { id, skills };
  };
  const std = await standard(job, 1, true);
  const draft = await standard(job, 2, false);
  const other = await standard(job2, 1, true);

  const person = async (job_id: string, label: string) =>
    (await add("candidates", { ...t, job_id, name: `${tag}應徵者${label}`, email: `${tag}-${label}@example.com` })).id as string;
  const c1 = await person(job, "一"), c4 = await person(job, "四"), c2 = await person(job2, "二");
  await add("resumes", { ...t, candidate_id: c1, body: "五年門市經驗", follow_ups: JSON.stringify([{ ask: "帶人規模", quote: null }]) });
  const notice = (await add("notices", { ...t, version: 1, body: "告知內容", backup_days: 7, contact_email: `hr-${tag}@example.com` })).id as string;
  await sys("update iv.notices set published_at = now() where id = $1", [notice]);
  const draftNotice = (await add("notices", { ...t, version: 2, body: "草稿", backup_days: 7, contact_email: `hr-${tag}@example.com` })).id as string;
  const token = `${tag}-token-c1-${randomUUID()}`;
  const invite = (await add("invites", { ...t, candidate_id: c1, notice_id: notice, token_hash: sha(token) })).id as string;
  for (const item of ["transcript", "ai_score"]) await add("consents", { ...t, candidate_id: c1, item, granted: true, notice_id: notice });
  const request = (await add("requests", { ...t, candidate_id: c1, kind: "review", body: "請人工覆核" })).id as string;
  for (const n of ["iv1", "peer", "half", "fresh", "gone"] as const) await add("assignments", { ...t, candidate_id: c1, account_id: me[n] });

  await sys("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', 5)", [tenant]);
  const interview = async (status: string) =>
    (await add("interviews", { ...t, candidate_id: c1, standard_id: std.id, mode: "room", status, started_at: status === "planned" ? null : new Date() })).id as string;
  const i1 = await interview("ended"), i2 = await interview("live"), i3 = await interview("planned"), i4 = await interview("ended");
  const line = async (interview_id: string, speaker: string, text: string) =>
    (await add("lines", { ...t, interview_id, client_id: randomUUID(), speaker, text, start_ms: 0, end_ms: 900 })).id as string;
  const said = await line(i1, "candidate", "我帶過八個人");
  const asked = await line(i1, "interviewer", "帶過幾個人？");
  const unknown = await line(i1, "unknown", "聽不出是誰");
  const said2 = await line(i2, "candidate", "第二場的回答");
  const said2Client = (await sys("select client_id from iv.lines where id = $1", [said2]))[0]!.client_id as string;

  const score = async (n: Name, k: number, submitted: boolean) =>
    (await add("scores", { ...t, interview_id: i1, account_id: me[n], skill_id: std.skills[k], score: 3, reason: "有實例", submitted_at: submitted ? new Date() : null })).id as string;
  const scoreOf: Record<string, string> = {};
  for (const n of ["iv1", "peer"] as const) for (let k = 0; k < 4; k++) scoreOf[`${n}${k}`] = await score(n, k, true);
  for (const k of [0, 1]) await score("half", k, true);
  const halfDraft = await score("half", 2, false);
  const ai: string[] = [];
  for (const [k, skill_id] of std.skills.entries())
    ai.push((await add("ai_scores", { ...t, interview_id: i1, skill_id, standard_id: std.id, score: k ? null : 4, reason: "依原話", line_ids: k ? [] : [said], model: "fake" })).id);

  // i4：iv1 全部交完、half 只交一項，還沒有 AI 分數
  const said4 = await line(i4, "candidate", "第四場的回答");
  for (const [n, k] of [["iv1", 0], ["iv1", 1], ["iv1", 2], ["iv1", 3], ["half", 0]] as const)
    await add("scores", { ...t, interview_id: i4, account_id: me[n], skill_id: std.skills[k], score: 3, reason: "有實例", submitted_at: new Date() });
  const device = (await add("devices", { ...t, account_id: me.lead, token_hash: sha(`${tag}-device-lead`) })).id as string;
  // 哪一台在收音：內部表，網站身分碰不到
  await add("recorders", { ...t, interview_id: i4, device_id: device });

  // gone、gonelead 在指派之後才停用
  await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = any($2)", [tenant, [me.gone, me.gonelead]]);
  const decision = (await add("decisions", { ...t, candidate_id: c1, decided_by: me.lead, decision: "again", reason: "想再確認排班經驗" }, who("lead"))).id as string;
  await add("closings", { ...t, job_id: job, candidate_id: c1 });
  // 停止使用：內部表，網站身分碰不到。用取消過的一次，才不會擋住下面的開始面試與下單
  await add("leavings", { ...t, asked_by: me.admin, due_at: new Date(), canceled_by: me.admin, canceled_at: new Date() });
  await add("leave_exports", { ...t, account_id: me.admin, expires_at: new Date(), people: [c1], parts: [1] });
  // db/0018_agree.sql 套用之後才有
  if ((await sys("select to_regclass('iv.agreements') is not null as ok"))[0]!.ok) await add("agreements", { ...t, account_id: me.iv1, kind: "user", version: "2026-01-05" });
  // db/0019_tax.sql 套用之後才有：改過一次統編，現在有新的，才不會擋住下單
  if ((await sys("select to_regclass('iv.tax_claims') is not null as ok"))[0]!.ok) {
    await sys("update iv.tenants set tax_id = $2 where id = $1", [tenant, taxId()]);
    await add("tax_claims", { ...t, tax_id: "90000001", reserved: false, closed_at: new Date() });
  }
  // db/0023_role_notices.sql 套用之後才有：一則人員變動通知與它的收件人
  if ((await sys("select to_regclass('iv.role_notices') is not null as ok"))[0]!.ok) {
    const notice = (await add("role_notices", { ...t, actor: me.admin, account_id: me.iv1, was: "member", now: "admin", alone: false })).id;
    await add("role_notice_people", { ...t, notice_id: notice, account_id: me.lead });
  }
  // db/0020_ai_running.sql 套用之後才有：正在跑的一次
  if ((await sys("select to_regclass('iv.ai_running') is not null as ok"))[0]!.ok) await as(who("iv1"), (q) => q("select iv.ai_start(gen_random_uuid())"), on);
  await sys("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values ($1, 'use', -1, $2) on conflict (interview_id) do nothing", [tenant, i1]);
  await add("ai_usage", { ...t, day: "2020-01-01", purpose: "resume", micro_usd: 10 });
  // 排程剛跑完，才能下單
  await sys("update iv.pay_state set swept_at = now()");
  // 剛付款、還能退的一筆，發票已開
  const order = (await add("pay_orders", { ...t, ...orderRow(me.admin), trade_no: `${tag.toUpperCase()}CONTRACT1`, status: "paid", ecpay_no: `${tag.toUpperCase()}E1`, auth_no: "1", paid_at: new Date() })).id as string;
  await add("quota_ledger", { ...t, kind: "purchase", amount: 20, order_id: order });
  await add("pay_invoices", { ...t, order_id: order, relate_no: `${tag.toUpperCase()}CONTRACT1`, status: "issued", number: "ZZ00000001", issued_at: new Date() });

  return { tag, tenant, me, who, job, job2, std, draft, other, c1, c2, c4, notice, draftNotice, token, invite, request, i1, i2, i3, i4, said, asked, unknown, said2, said2Client, said4, scoreOf, halfDraft, ai, decision, device, order };
}
type World = Awaited<ReturnType<typeof world>>;
let A: World, B: World;

before(async () => {
  on = await localDb();
  A = await world("a");
  B = await world("b");
});
after(() => on?.end());

// ---- 身分 ----
const WHO = ["lead", "lead2", "gonelead", "iv1", "peer", "half", "fresh", "idle", "gone", "admin", "both", "bothB", "Badmin", "Blead", "Biv1", "swapped", "anon", "anonA"] as const;
type Id = (typeof WHO)[number];
const identity = (n: Id): Who => {
  if (n === "bothB") return { me: A.me.both, tenant: B.tenant };
  if (n === "Badmin") return B.who("admin");
  if (n === "Blead") return B.who("lead");
  if (n === "Biv1") return B.who("iv1");
  if (n === "swapped") return { me: B.me.lead, tenant: A.tenant };
  if (n === "anon") return NOBODY; // 應徵者連結也是這個身分：直接查表一律不行
  if (n === "anonA") return { me: null, tenant: A.tenant };
  return A.who(n);
};
const LEAD: Id[] = ["lead"];
const TEAM: Id[] = ["iv1", "peer", "half", "fresh"];
const SEE: Id[] = [...LEAD, ...TEAM];

// open：約定沒寫清楚、這裡不判定的身分。其他沒列在 allow 的一律要被擋。
type Cell = { allow: Id[]; open?: Id[] };
type Read = Cell & { name?: string; sql: () => [string, unknown[]] };
type Write = Cell & { name: string; sql: (me: string | null) => [string, string, unknown[]] };
const mine = (v: Record<string, unknown>) => ({ tenant_id: A.tenant, ...v });
const up = (table: string, set: string, id: () => string) => (): [string, string, unknown[]] => [table, `update iv.${table} set ${set} where id = $1`, [id()]];
const del = (table: string, id: () => string) => (): [string, string, unknown[]] => [table, `delete from iv.${table} where id = $1`, [id()]];
const by = (table: string, id: () => string) => (): [string, unknown[]] => [`select 1 from iv.${table} where id = $1`, [id()]];
const of = (table: string, column: string, v: () => string) => (): [string, unknown[]] => [`select 1 from iv.${table} where ${column} = $1`, [v()]];
const on1 = (table: string, sql: string, params: () => unknown[]) => (): [string, string, unknown[]] => [table, sql, params()];
const skillRow = (standard_id: string) => ({ standard_id, name: "新能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position: 5 });

const MATRIX: Record<string, { read: Read[]; write: Write[] }> = {
  standards: {
    read: [{ name: "定案版", sql: by("standards", () => A.std.id), allow: SEE }, { name: "草稿", sql: by("standards", () => A.draft.id), allow: LEAD }],
    write: [
      { name: "新增版本", sql: () => ins("standards", mine({ job_id: A.job, version: 3 })), allow: LEAD },
      { name: "草稿定案", sql: up("standards", "status = 'final'", () => A.draft.id), allow: LEAD },
      { name: "刪草稿", sql: del("standards", () => A.draft.id), allow: [] }
    ]
  },
  skills: {
    read: [{ sql: by("skills", () => A.std.skills[0]!), allow: SEE }, { name: "草稿", sql: by("skills", () => A.draft.skills[0]!), allow: LEAD }],
    write: [
      { name: "草稿加一項", sql: () => ins("skills", mine(skillRow(A.draft.id))), allow: LEAD },
      { name: "改草稿", sql: up("skills", "name = '改名'", () => A.draft.skills[0]!), allow: LEAD },
      { name: "刪草稿的一項", sql: del("skills", () => A.draft.skills[0]!), allow: LEAD }
    ]
  },
  candidates: {
    read: [{ sql: by("candidates", () => A.c1), allow: SEE }],
    write: [
      { name: "新增", sql: () => ins("candidates", mine({ job_id: A.job, name: "新人", email: "new@example.com" })), allow: LEAD },
      { name: "改", sql: up("candidates", "name = '改名'", () => A.c1), allow: LEAD },
      { name: "改應徵者的 Email", sql: up("candidates", "email = 'moved@example.com'", () => A.c1), allow: LEAD },
      // 結案與刪除只能走 0009 的函式，負責人也不能直接改狀態或刪
      { name: "直接改狀態", sql: up("candidates", "status = 'closed'", () => A.c1), allow: [] },
      { name: "直接刪", sql: del("candidates", () => A.c1), allow: [] },
      { name: "經 close_candidates 結案", sql: on1("candidates", SHUT, () => [A.c1]), allow: LEAD }
    ]
  },
  resumes: {
    read: [{ sql: of("resumes", "candidate_id", () => A.c1), allow: SEE }],
    write: [
      { name: "新增", sql: () => ins("resumes", mine({ candidate_id: A.c4, body: "履歷", follow_ups: "[]" })), allow: LEAD },
      { name: "改", sql: on1("resumes", "update iv.resumes set body = '改過' where candidate_id = $1", () => [A.c1]), allow: LEAD },
      { name: "刪", sql: on1("resumes", "delete from iv.resumes where candidate_id = $1", () => [A.c1]), allow: [] }
    ]
  },
  notices: {
    read: [{ sql: by("notices", () => A.notice), allow: ["admin", "lead", "lead2"] }],
    write: [
      { name: "新增版本", sql: () => ins("notices", mine({ version: 3, body: "新版", backup_days: 7, contact_email: "hr@example.com" })), allow: ["admin"] },
      { name: "改草稿的聯絡 Email", sql: up("notices", "contact_email = 'new-hr@example.com'", () => A.draftNotice), allow: ["admin"] },
      { name: "改已發布的聯絡 Email", sql: up("notices", "contact_email = 'new-hr@example.com'", () => A.notice), allow: [] },
      { name: "發布", sql: up("notices", "published_at = now()", () => A.draftNotice), allow: ["admin"] },
      { name: "刪草稿", sql: del("notices", () => A.draftNotice), allow: [] }
    ]
  },
  invites: {
    read: [{ sql: by("invites", () => A.invite), allow: LEAD }],
    write: [
      { name: "發連結", sql: () => ins("invites", mine({ candidate_id: A.c4, notice_id: A.notice, token_hash: sha("new") })), allow: LEAD },
      { name: "作廢", sql: up("invites", "revoked_at = now()", () => A.invite), allow: LEAD },
      { name: "刪", sql: del("invites", () => A.invite), allow: [] }
    ]
  },
  consents: {
    read: [{ sql: of("consents", "candidate_id", () => A.c1), allow: SEE }],
    write: [
      { name: "代替應徵者同意", sql: () => ins("consents", mine({ candidate_id: A.c4, item: "transcript", granted: true, notice_id: A.notice })), allow: [] },
      { name: "改", sql: on1("consents", "update iv.consents set granted = false where candidate_id = $1", () => [A.c1]), allow: [] },
      { name: "刪", sql: on1("consents", "delete from iv.consents where candidate_id = $1", () => [A.c1]), allow: [] }
    ]
  },
  requests: {
    read: [{ sql: by("requests", () => A.request), allow: LEAD }],
    write: [
      { name: "代替應徵者提出", sql: () => ins("requests", mine({ candidate_id: A.c1, kind: "correct", body: "冒名" })), allow: [] },
      { name: "處理", sql: (me) => ["requests", "update iv.requests set handled_by = $2, result = '已覆核' where id = $1", [A.request, me]], allow: LEAD },
      { name: "改應徵者寫的內容", sql: up("requests", "body = '改掉'", () => A.request), allow: [] },
      { name: "刪", sql: del("requests", () => A.request), allow: [] }
    ]
  },
  interviews: {
    read: [{ sql: by("interviews", () => A.i1), allow: SEE }],
    write: [
      { name: "排面試", sql: () => ins("interviews", mine({ candidate_id: A.c1, standard_id: A.std.id, mode: "call" })), allow: LEAD },
      { name: "開始（start_interview）", sql: on1("interviews", "select iv.start_interview($1, 'room')", () => [A.i3]), allow: SEE },
      { name: "直接改成進行中（繞過檢查）", sql: up("interviews", "status = 'live'", () => A.i3), allow: [] },
      { name: "直接新增進行中的", sql: () => ins("interviews", mine({ candidate_id: A.c1, standard_id: A.std.id, mode: "room", status: "live" })), allow: [] },
      { name: "直接改方式", sql: up("interviews", "mode = 'manual'", () => A.i3), allow: [] },
      { name: "直接改開始時間", sql: up("interviews", "started_at = now() + interval '1 hour'", () => A.i2), allow: [] },
      { name: "已結束的改回進行中", sql: up("interviews", "status = 'live'", () => A.i1), allow: [] },
      { name: "結束", sql: up("interviews", "status = 'ended', ended_at = now()", () => A.i2), allow: SEE },
      { name: "刪", sql: del("interviews", () => A.i3), allow: [] }
    ]
  },
  assignments: {
    read: [{ sql: () => ["select 1 from iv.assignments where candidate_id = $1 and account_id = $2", [A.c1, A.me.iv1]], allow: ["lead", "iv1"], open: ["peer", "half", "fresh"] }],
    write: [
      { name: "指派", sql: () => ins("assignments", mine({ candidate_id: A.c1, account_id: A.me.idle })), allow: LEAD },
      { name: "取消指派", sql: on1("assignments", "delete from iv.assignments where candidate_id = $1 and account_id = $2", () => [A.c1, A.me.iv1]), allow: LEAD },
      { name: "換人", sql: on1("assignments", "update iv.assignments set account_id = $3 where candidate_id = $1 and account_id = $2", () => [A.c1, A.me.iv1, A.me.idle]), allow: [] }
    ]
  },
  lines: {
    read: [{ sql: by("lines", () => A.said), allow: SEE }],
    write: [
      { name: "寫逐字稿", sql: () => ins("lines", mine({ interview_id: A.i2, client_id: randomUUID(), speaker: "candidate", text: "新的一句", start_ms: 1, end_ms: 2 })), allow: TEAM },
      { name: "改說話者（set_speaker）", sql: () => ["lines", "select iv.set_speaker($1, $2, 'interviewer')", [A.i2, A.said2Client]], allow: TEAM },
      { name: "直接改說話者（要走 set_speaker）", sql: (me) => ["lines", "update iv.lines set speaker = 'interviewer', edited_by = $2 where id = $1", [A.said2, me]], allow: [] },
      { name: "改文字", sql: up("lines", "text = '竄改'", () => A.said), allow: [] },
      { name: "刪", sql: del("lines", () => A.said), allow: [] }
    ]
  },
  scores: {
    read: [
      // peer 交出的分數：負責人與自己全部交完的人才看得到
      { name: "別人交出的", sql: by("scores", () => A.scoreOf.peer0!), allow: ["lead", "iv1", "peer"] },
      // 沒被指派的招募負責人看得到自己職缺的全部，包含草稿
      { name: "別人的草稿", sql: by("scores", () => A.halfDraft), allow: ["half", "lead"] }
    ],
    write: [
      { name: "打自己的分", sql: (me) => ins("scores", mine({ interview_id: A.i2, account_id: me, skill_id: A.std.skills[0], score: 4, reason: "理由" })), allow: TEAM },
      { name: "改自己的草稿", sql: up("scores", "score = 5", () => A.halfDraft), allow: ["half"] },
      { name: "交出", sql: up("scores", "submitted_at = now()", () => A.halfDraft), allow: ["half"] },
      { name: "改交出的分數", sql: up("scores", "score = 1", () => A.scoreOf.iv10!), allow: [] },
      { name: "刪交出的分數", sql: del("scores", () => A.scoreOf.iv10!), allow: [] },
      { name: "刪草稿", sql: del("scores", () => A.halfDraft), allow: [] }
    ]
  },
  ai_scores: {
    read: [{ sql: by("ai_scores", () => A.ai[0]!), allow: ["lead", "iv1", "peer"] }],
    write: [
      // 由招募負責人、或這一場已交分的面試官觸發。i2 沒有面試官交完分；i4 只有 iv1 交完
      { name: "寫 AI 分數（沒人交完的場）", sql: () => ins("ai_scores", mine({ interview_id: A.i2, skill_id: A.std.skills[0], standard_id: A.std.id, score: 3, reason: "依原話", line_ids: [A.said2], model: "fake" })), allow: LEAD },
      { name: "寫 AI 分數（iv1 交完的場）", sql: () => ins("ai_scores", mine({ interview_id: A.i4, skill_id: A.std.skills[0], standard_id: A.std.id, score: 3, reason: "依原話", line_ids: [A.said4], model: "fake" })), allow: ["lead", "iv1"] },
      { name: "改", sql: up("ai_scores", "score = 5", () => A.ai[0]!), allow: [] },
      { name: "刪", sql: del("ai_scores", () => A.ai[0]!), allow: [] }
    ]
  },
  decisions: {
    read: [{ sql: by("decisions", () => A.decision), allow: LEAD }],
    write: [
      { name: "決定", sql: (me) => ins("decisions", mine({ candidate_id: A.c1, decided_by: me, decision: "hire", reason: "符合四項能力", previous_id: A.decision })), allow: LEAD },
      { name: "冒負責人的名", sql: () => ins("decisions", mine({ candidate_id: A.c1, decided_by: A.me.lead, decision: "hire", reason: "符合四項能力", previous_id: A.decision })), allow: LEAD },
      { name: "改", sql: up("decisions", "decision = 'no'", () => A.decision), allow: [] },
      { name: "刪", sql: del("decisions", () => A.decision), allow: [] }
    ]
  },
  closings: {
    read: [{ sql: of("closings", "candidate_id", () => A.c1), allow: LEAD }],
    write: [
      { name: "直接寫結案", sql: () => ins("closings", mine({ job_id: A.job, candidate_id: A.c4 })), allow: [] },
      { name: "經 close_candidates 結案", sql: on1("closings", SHUT, () => [A.c4]), allow: LEAD },
      { name: "自己清掉應徵者", sql: on1("closings", "update iv.closings set candidate_id = null where candidate_id = $1", () => [A.c1]), allow: [] },
      { name: "直接記匯出", sql: on1("closings", "update iv.closings set exported_at = now() where candidate_id = $1", () => [A.c1]), allow: [] },
      { name: "經 note_export 記匯出", sql: on1("closings", "select iv.note_export($1, 'copy')", () => [A.c1]), allow: LEAD },
      { name: "刪", sql: on1("closings", "delete from iv.closings where candidate_id = $1", () => [A.c1]), allow: [] }
    ]
  },
  quota_ledger: {
    read: [{ sql: of("quota_ledger", "tenant_id", () => A.tenant), allow: ["admin"] }],
    write: [
      // 內容都是資料庫擁有者寫得進的，這樣被拒才是因為身分
      ...["trial", "purchase", "refund"].map((kind): Write => ({ name: `自己加 ${kind}`, sql: () => ins("quota_ledger", mine({ kind, amount: 100 })), allow: [] })),
      { name: "自己加 use", sql: () => ins("quota_ledger", mine({ kind: "use", amount: -1, interview_id: A.i2 })), allow: [] },
      { name: "改", sql: on1("quota_ledger", "update iv.quota_ledger set amount = 100 where tenant_id = $1", () => [A.tenant]), allow: [] },
      { name: "刪", sql: on1("quota_ledger", "delete from iv.quota_ledger where tenant_id = $1", () => [A.tenant]), allow: [] }
    ]
  },
  devices: {
    read: [{ name: "負責人的裝置", sql: by("devices", () => A.device), allow: LEAD }],
    write: [
      { name: "建自己的", sql: (me) => ins("devices", mine({ account_id: me, token_hash: sha(randomUUID()) })), allow: ["lead", "lead2", "iv1", "peer", "half", "fresh", "idle", "admin", "both"] },
      { name: "替負責人建", sql: () => ins("devices", mine({ account_id: A.me.lead, token_hash: sha(randomUUID()) })), allow: LEAD },
      { name: "作廢負責人的", sql: up("devices", "revoked_at = now()", () => A.device), allow: LEAD },
      { name: "延長期限", sql: up("devices", "expires_at = now() + interval '90 days'", () => A.device), allow: [] },
      { name: "刪", sql: del("devices", () => A.device), allow: [] }
    ]
  },
  ai_usage: {
    // 明細誰都讀不到，要看總數用 company_overview()
    read: [{ sql: of("ai_usage", "tenant_id", () => A.tenant), allow: [] }],
    write: [
      { name: "直接記用量（要走 add_ai_usage）", sql: () => ins("ai_usage", mine({ day: "2020-01-02", purpose: "score", micro_usd: 100 })), allow: [] },
      // 寫到呼叫者自己目前這家公司
      // 停用的人（gone、gonelead）也記得進：送出後才被停用的那一次，費用還是要記
      { name: "經 add_ai_usage 記用量", sql: on1("ai_usage", "select iv.add_ai_usage('score', 100)", () => []), allow: ["lead", "lead2", "gonelead", "iv1", "peer", "half", "fresh", "idle", "gone", "admin", "both", "bothB", "Badmin", "Blead", "Biv1"] },
      { name: "經 add_ai_usage 記負數抵掉用量", sql: on1("ai_usage", "select iv.add_ai_usage('score', -100)", () => []), allow: [] },
      { name: "改", sql: on1("ai_usage", "update iv.ai_usage set micro_usd = 0 where tenant_id = $1", () => [A.tenant]), allow: [] },
      { name: "刪", sql: on1("ai_usage", "delete from iv.ai_usage where tenant_id = $1", () => [A.tenant]), allow: [] }
    ]
  },
  pay_orders: {
    read: [
      { sql: by("pay_orders", () => A.order), allow: ["admin"] },
      { name: "統編、金額、狀態", sql: () => ["select tax_id, amount, status from iv.pay_orders where id = $1", [A.order]], allow: ["admin"] },
      ...["ecpay_no", "auth_no", "tries", "tried_at", "buyer_name", "closings", "refund_at", "auth_bad_at"].map((c): Read => ({ name: `綠界的編號、重試與結案紀錄 ${c}`, sql: () => [`select ${c} from iv.pay_orders where id = $1`, [A.order]], allow: [] }))
    ],
    write: [
      // 內容都是資料庫擁有者寫得進的，這樣被拒才是因為身分
      { name: "直接加待付款的", sql: () => ins("pay_orders", mine({ ...orderRow(A.me.admin), trade_no: "DIRECT1" })), allow: [] },
      { name: "直接加已付款的", sql: () => ins("pay_orders", mine({ ...orderRow(A.me.admin), trade_no: "DIRECT2", status: "paid", ecpay_no: "DIRECT2", paid_at: new Date() })), allow: [] },
      ...["status = 'failed'", "status = 'refunding'", "paid_at = now() + interval '1 day'", "tries = 9"].map((set): Write => ({ name: `直接改 ${set}`, sql: up("pay_orders", set, () => A.order), allow: [] })),
      { name: "刪", sql: del("pay_orders", () => A.order), allow: [] },
      // 寫到呼叫者自己目前這家公司
      { name: "經 pay_start 下單", sql: on1("pay_orders", "select iv.pay_start('pack20', 'ecpay', null, '90000001', '虛構買受人', now())", () => []), allow: ["admin", "Badmin"] },
      { name: "經 pay_refund 退甲公司的", sql: on1("pay_orders", "select iv.pay_refund($1, now())", () => [A.order]), allow: ["admin"] },
      { name: "執行收款的函式：下一筆", sql: on1("pay_orders", "select iv.pay_next(now() + interval '1 day', 'pending')", () => []), allow: [] },
      { name: "執行收款的函式：付款成立", sql: on1("pay_orders", "select iv.pay_paid('ACONTRACT1', 2490, 'AE1', '1', now())", () => []), allow: [] },
      ...[["補授權單號", "iv.pay_set_auth('ACONTRACT1', '1', 'other', now())"], ["結案", "iv.pay_close_refund('ACONTRACT1', true, 'other', now())"]].map(([what, call]): Write => ({ name: `執行營運的函式：${what}`, sql: on1("pay_orders", `select ${call}`, () => []), allow: [] })),
      { name: "執行收款的函式：退款完成", sql: on1("pay_orders", "select iv.pay_refunded($1, now())", () => [A.order]), allow: [] }
    ]
  },
  pay_invoices: {
    read: [
      { sql: of("pay_invoices", "order_id", () => A.order), allow: ["admin"] },
      ...["relate_no", "tries", "tried_at"].map((c): Read => ({ name: `重試紀錄 ${c}`, sql: () => [`select ${c} from iv.pay_invoices where order_id = $1`, [A.order]], allow: [] }))
    ],
    write: [
      ...["status = 'void'", "tries = 9"].map((set): Write => ({ name: `直接改 ${set}`, sql: on1("pay_invoices", `update iv.pay_invoices set ${set} where order_id = $1`, () => [A.order]), allow: [] })),
      { name: "刪", sql: on1("pay_invoices", "delete from iv.pay_invoices where order_id = $1", () => [A.order]), allow: [] },
      { name: "執行收款的函式：領發票", sql: on1("pay_invoices", "select iv.pay_invoice_next(now() + interval '1 day')", () => []), allow: [] },
      { name: "執行收款的函式：改存綠界載具", sql: on1("pay_invoices", "select iv.pay_invoice_to_ecpay($1, 0, now())", () => [A.order]), allow: [] },
      ...[["改存綠界載具", "iv.pay_invoice_ecpay('ACONTRACT1', 'other', now())"], ["已人工開立", "iv.pay_invoice_by_hand('ACONTRACT1', 'issued', 'ZZ00000001', now(), 'other', now())"]].map(([what, call]): Write => ({ name: `執行營運的函式：${what}`, sql: on1("pay_invoices", `select ${call}`, () => []), allow: [] })),
      { name: "執行收款的函式：記發票結果", sql: on1("pay_invoices", "select iv.pay_invoice_done($1, 0, 'issued', 'ZZ00000001', now())", () => [A.order]), allow: [] }
    ]
  }
};

describe("誰看得到什麼：逐表、逐動作、逐身分", () => {
  for (const [table, { read, write }] of Object.entries(MATRIX)) {
    for (const r of read) test(`${table} 讀${r.name ? `（${r.name}）` : ""}`, async () => {
      const [sql, params] = r.sql();
      const wrong: string[] = [];
      for (const n of WHO) {
        if (r.open?.includes(n)) continue;
        const got = await reads(identity(n), sql, params);
        if (got !== r.allow.includes(n)) wrong.push(`${n}: ${got ? "讀得到（不該）" : "讀不到（該可以）"}`);
      }
      assert.deepEqual(wrong, []);
    });
    for (const w of write) test(`${table} ${w.name}`, async () => {
      const wrong: string[] = [];
      for (const n of WHO) {
        if (w.open?.includes(n)) continue;
        const who = identity(n);
        const [t, sql, params] = w.sql(who.me);
        const got = await writes(who, t, sql, params);
        if (got !== w.allow.includes(n)) wrong.push(`${n}: ${got ? "寫得進（不該）" : "寫不進（該可以）"}`);
      }
      assert.deepEqual(wrong, []);
    });
  }

  test("新表自動納入：iv 底下每張表都要在上面的權限表裡，而且有 RLS、tenant_id、稽核", async () => {
    const tables = await sys("select relname as t, relrowsecurity as rls, pg_get_userbyid(relowner) as owner from pg_class where relnamespace = 'iv'::regnamespace and relkind in ('r','p','v','m')");
    const names = tables.map((r) => r.t as string);
    assert.deepEqual(NEW.filter((t) => !names.includes(t)), [], "約定的表都在");
    assert.deepEqual(Object.keys(MATRIX).sort(), [...NEW].sort());
    for (const r of tables) assert.deepEqual([r.t, r.rls, r.owner], [r.t, true, "iv_owner"]);
    // 約定以外的只能是網站身分完全碰不到的內部表
    const internal = names.filter((t) => !OLD.includes(t) && !NEW.includes(t));
    for (const t of internal) {
      const open = (await sys("select has_table_privilege('iv_app', $1, 'select, insert, update, delete') or has_any_column_privilege('iv_app', $1, 'select, insert, update') as open", [`iv.${t}`]))[0]!.open;
      assert.equal(open, false, `${t} 網站身分有權限：要先改約定與這份測試`);
    }
    const logged = new Set((await sys("select distinct action from iv.audit")).map((r) => r.action));
    // 註冊申請還沒有公司，沒有 tenant_id，也不寫稽核（會留下個資）；pay_state 全站一列，只有排程的時間；
    // 營運的三張（db/0011_ops.sql）不屬於任何公司：操作紀錄、停止開關、等著通知的錯誤，內容只收固定格式；
    // 還原後要重做的統編指令（db/0019_tax.sql）只有公司代號、哪一次、哪一種、重做時動到哪一列保留，那家公司可能不在還原回來的資料庫，所以連不了公司；
    // 登出過的登入（db/0021_sign_out.sql）只有隨機編號與到期時間，看不出是誰、哪家公司。只有這九張可以例外
    // （第九張是註冊的次數限制，db/0022_signup_shared.sql：只有加了密鑰的雜湊與時間，申請時還沒有公司）
    assert.deepEqual((await sys("select column_name as c from information_schema.columns where table_schema = 'iv' and table_name = 'pay_state' order by 1")).map((r) => r.c), ["checks_paused_until", "id", "paused_until", "swept_at"]);
    const columns = await sys("select table_name || '.' || column_name as c from information_schema.columns where table_schema = 'iv' and table_name in ('ops_log', 'ops_switches', 'alerts', 'tax_redo') order by 1");
    assert.deepEqual(columns.map((r) => r.c), ["alerts.batches", "alerts.code", "alerts.count", "alerts.first_at", "alerts.last_at", "alerts.orders", "alerts.sent_at", "alerts.trying_at",
      "ops_log.action", "ops_log.at", "ops_log.code", "ops_log.id", "ops_log.in_tx", "ops_log.reason", "ops_log.run", "ops_log.target", "ops_log.ticket", "ops_log.who", "ops_switches.changed_at", "ops_switches.changed_by", "ops_switches.name", "ops_switches.stopped",
      "tax_redo.at", "tax_redo.claim", "tax_redo.company", "tax_redo.done_at", "tax_redo.done_runs", "tax_redo.kind", "tax_redo.run"]);
    if (names.includes("signed_out")) assert.deepEqual((await sys("select column_name as c from information_schema.columns where table_schema = 'iv' and table_name = 'signed_out' order by 1")).map((r) => r.c), ["id", "until"]);
    if (names.includes("signup_hits")) assert.deepEqual((await sys("select column_name as c from information_schema.columns where table_schema = 'iv' and table_name = 'signup_hits' order by 1")).map((r) => r.c), ["key", "last", "times"]);
    for (const t of [...NEW, ...internal].filter((t) => !["signups", "signup_sends", "pay_state", "ops_log", "ops_switches", "alerts", "tax_redo", "signed_out", "signup_hits"].includes(t))) {
      assert.ok((await sys("select 1 from information_schema.columns where table_schema = 'iv' and table_name = $1 and column_name = 'tenant_id' and is_nullable = 'NO'", [t]))[0], `${t}.tenant_id not null`);
      assert.ok(logged.has(`${t}.insert`), `${t} 有稽核觸發器`);
    }
  });

  test("iv_app 沒有清表、建觸發器、外鍵參照的權限；函式不開給所有人，search_path 固定且 pg_temp 排最後", async () => {
    assert.ok((await sys("select 1 from pg_class where relnamespace = 'iv'::regnamespace and relname = 'candidates'"))[0], "0002 有套用");
    const wide = await sys(`select c.relname, x.privilege_type from pg_class c, aclexplode(c.relacl) x
      where c.relnamespace = 'iv'::regnamespace and x.grantee in (0, 'iv_app'::regrole) and x.privilege_type not in ('SELECT','INSERT','UPDATE','DELETE','USAGE')`);
    assert.deepEqual(wide, []);
    assert.deepEqual(await sys("select proname from pg_proc where pronamespace = 'iv'::regnamespace and (proacl is null or exists (select 1 from aclexplode(proacl) x where x.grantee = 0))"), []);
    // 沒寫 pg_temp 的話它會排第一，網站身分建的暫存型別就能在擁有者權限下執行
    assert.deepEqual(await sys("select proname from pg_proc where pronamespace = 'iv'::regnamespace and not coalesce(proconfig @> array['search_path=pg_catalog, pg_temp'], false) order by 1"), []);
  });

  test("收回招募權限、停權公司：立刻什麼都看不到", async () => {
    const hire = (v: boolean) => sys("update iv.memberships set can_hire = $3 where tenant_id = $1 and account_id = $2", [A.tenant, A.me.lead, v]);
    await hire(false);
    try {
      for (const t of ["candidates", "resumes", "decisions", "invites"]) assert.equal(await reads(A.who("lead"), `select 1 from iv.${t}`), false, t);
    } finally {
      await hire(true);
    }
    const status = (v: string) => sys("update iv.tenants set status = $2 where id = $1", [B.tenant, v]);
    await status("suspended");
    try {
      for (const t of NEW) for (const n of ["admin", "lead", "iv1"] as const) assert.equal(await reads(B.who(n), `select 1 from iv.${t}`), false, `${n} ${t}`);
    } finally {
      await status("active");
    }
  });
});

describe("交分前看不到別人與 AI 的分數，也推測不出有沒有", () => {
  // 把這個身分能看到的每一張表整個倒出來；看不到的表記錯誤碼
  const view = async (who: Who) => {
    const out: Record<string, unknown> = {};
    for (const t of [...OLD.filter((t) => t !== "accounts"), ...NEW]) {
      // 操作紀錄讀不到流水號，整列讀會被拒，所以只讀開放的欄位
      const row = { audit: "row(t.actor, t.action, t.target, t.detail, t.at)", pay_orders: "row(t.id, t.status)", pay_invoices: "row(t.order_id, t.status, t.number)" }[t] ?? "t";
      try {
        out[t] = (await as(who, (q) => q(`select ${row}::text as r from iv.${t} t order by 1`), on)).map((r) => r.r);
      } catch (e) {
        if ((e as any).code !== "42501") throw e;
        out[t] = "42501";
      }
    }
    return out;
  };
  const addOthers = async (skill: number) => {
    const t = { tenant_id: A.tenant, interview_id: A.i2, skill_id: A.std.skills[skill] };
    await add("scores", { ...t, account_id: A.me.peer, score: 2, reason: "別人的", submitted_at: new Date() });
    await add("ai_scores", { ...t, standard_id: A.std.id, score: 5, reason: "AI 的", line_ids: [A.said2], model: "fake" });
    // 真的打分一定會記用量
    await as(A.who("lead"), (q) => q("select iv.add_ai_usage('score', 100)"), on);
  };

  test("沒交分的面試官：別人交分、AI 打分前後，他查得到的東西完全一樣", async () => {
    const before = await view(A.who("fresh"));
    await addOthers(0);
    assert.deepEqual(await view(A.who("fresh")), before);
  });

  test("同時是管理員的面試官，沒交分前也不能從操作紀錄看出別人打了沒", async () => {
    await sys("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [A.tenant, A.c1, A.me.admin]);
    try {
      const before = await view(A.who("admin"));
      assert.ok(Array.isArray(before.audit) && before.audit.length > 0, "管理員讀得到操作紀錄（不然這項比不出東西）");
      await addOthers(1);
      assert.deepEqual(await view(A.who("admin")), before);
    } finally {
      await sys("delete from iv.assignments where candidate_id = $1 and account_id = $2", [A.c1, A.me.admin]);
    }
  });

  test("操作紀錄：網站身分看不到任何用量紀錄，也讀不到流水號", async () => {
    await as(A.who("iv1"), (q) => q("select iv.add_ai_usage('score', 7)"), on);
    assert.ok((await sys("select 1 from iv.audit where tenant_id = $1 and action = 'ai_usage.insert'", [A.tenant]))[0], "紀錄本身有寫（對照）");
    const admin = <T>(sql: string) => as(A.who("admin"), (q) => q(sql), on) as Promise<T>;
    assert.ok((await admin<Row[]>("select actor, action, at from iv.audit order by at desc")).length > 0);
    assert.deepEqual(await admin("select action from iv.audit where action like 'ai\\_usage%'"), []);
    for (const sql of ["select id from iv.audit", "select * from iv.audit", "select action from iv.audit order by id"])
      await assert.rejects(admin(sql), { code: "42501" }, sql);
  });

  test("只交了一部分、或同時是負責人但沒交分：都看不到別人與 AI 的", async () => {
    assert.equal(await reads(A.who("half"), "select 1 from iv.scores where interview_id = $1 and account_id <> $2", [A.i1, A.me.half]), false, "half scores");
    assert.equal(await reads(A.who("half"), "select 1 from iv.ai_scores where interview_id = $1", [A.i1]), false, "half ai_scores");
    // 負責人只能在開始前加入，所以另開一家公司照順序來
    const s = await shop(2);
    const x = await s.planned();
    await s.join(s.lead, x.c, s.lead.me!);
    await s.start(x.id, "room");
    await s.say(x.id);
    await s.scoreAll(x.id, s.iv);
    await s.aiScore(x.id, s.lead2);
    assert.ok(await reads(s.iv,"select 1 from iv.ai_scores where interview_id = $1", [x.id]), "交完的人看得到（對照）");
    assert.equal(await reads(s.lead, "select 1 from iv.scores where interview_id = $1", [x.id]), false, "負責人自己也要面試時，先交分");
    assert.equal(await reads(s.lead, "select 1 from iv.ai_scores where interview_id = $1", [x.id]), false);
  });

  test("在上一場交過分，不代表看得到下一場別人的", async () => {
    // iv1 交完 i1，還沒打 i2
    assert.equal(await reads(A.who("iv1"), "select 1 from iv.scores where interview_id = $1", [A.i2]), false);
    assert.equal(await reads(A.who("iv1"), "select 1 from iv.ai_scores where interview_id = $1", [A.i2]), false);
  });

  test("錯誤訊息與唯一鍵衝突不洩漏：冒寫別人的分數或 AI 分數，有沒有那一筆回答都一樣", async () => {
    const attempt = async (table: string, v: Record<string, unknown>) => {
      const [, sql, params] = ins(table, v);
      try {
        await as(A.who("fresh"), async (q) => { await q(sql, params); throw new Done(true); }, on);
      } catch (e) {
        if (e instanceof Done) return "寫入成功";
        const x = e as any;
        return `${x.code} ${x.message}`;
      }
      return "?";
    };
    const t = { tenant_id: A.tenant, interview_id: A.i1 };
    const score = (account_id: string) => attempt("scores", { ...t, account_id, skill_id: A.std.skills[3], score: 1, reason: "" });
    const there = await score(A.me.peer), absent = await score(A.me.idle);
    assert.match(there, /^(42501|P0001) /);
    assert.equal(there, absent);
    const ai = (interview_id: string, line: string) => attempt("ai_scores", { ...t, interview_id, skill_id: A.std.skills[3], standard_id: A.std.id, score: 1, reason: "", line_ids: [line], model: "x" });
    const has = await ai(A.i1, A.said), none = await ai(A.i2, A.said2);
    assert.match(has, /^(42501|P0001) /);
    assert.equal(has, none);
    // 自己打同一項能力，不會因為別人打過而衝突
    const [, sql, params] = ins("scores", { ...t, account_id: A.me.fresh, skill_id: A.std.skills[0], score: 1, reason: "" });
    assert.equal(await writes(A.who("fresh"), "scores", sql, params), true);
  });

  test("自己全部交出後就看得到別人交出的與 AI 分數，但看不到別人的草稿", async () => {
    assert.ok(await reads(A.who("peer"), "select 1 from iv.scores where interview_id = $1 and account_id = $2", [A.i1, A.me.iv1]));
    assert.ok(await reads(A.who("peer"), "select 1 from iv.ai_scores where interview_id = $1", [A.i1]));
    assert.equal(await reads(A.who("peer"), "select 1 from iv.scores where id = $1", [A.halfDraft]), false);
    assert.ok(await reads(A.who("lead"), "select 1 from iv.scores where id = $1", [A.halfDraft]), "沒被指派的負責人看得到全部");
  });

  test("交分看「這一場」：別場還沒交，不影響已經交完的那一場", async () => {
    // peer 交完 i1，i4 一項都沒打
    assert.ok(await reads(A.who("peer"), "select 1 from iv.scores where interview_id = $1 and account_id = $2", [A.i1, A.me.iv1]));
    assert.equal(await reads(A.who("peer"), "select 1 from iv.scores where interview_id = $1", [A.i4]), false);
  });
});

// 一家只有一位負責人、一位面試官、指定場數的新公司
let shops = 0;
async function shop(credits: number) {
  const s = `shop${++shops}`;
  const { tenant, ids } = await openCompany(on, s, [
    { email: `admin@${s}.test`, name: "管理員姓名甲", admin: true }, { email: `lead@${s}.test`, name: "負責人姓名乙", hire: true }, { email: `iv@${s}.test`, name: "面試官姓名丙" },
    { email: `lead2@${s}.test`, name: "共同負責人", hire: true }, { email: `iv2@${s}.test`, name: "第二面試官" }
  ]);
  const admin: Who = { me: ids[0]!, tenant }, lead: Who = { me: ids[1]!, tenant }, iv: Who = { me: ids[2]!, tenant }, lead2: Who = { me: ids[3]!, tenant }, iv2: Who = { me: ids[4]!, tenant };
  const t = { tenant_id: tenant };
  const job = await as(lead, (q) => h.addJob(q, { me: ids[1]!, tenant }, "職缺", ""), on);
  await as(lead, (q) => h.assign(q, tenant, job, ids[3]!, true), on);
  const standard = (await add("standards", { ...t, job_id: job, version: 1 })).id as string;
  const skills: string[] = [];
  for (let i = 1; i <= 4; i++) skills.push((await add("skills", { ...t, ...skillRow(standard), position: i })).id);
  await sys("update iv.standards set status = 'final' where id = $1", [standard]);
  const notice = (await add("notices", { ...t, version: 1, body: "告知", backup_days: 7, contact_email: "hr@shop.example.com" })).id as string;
  await sys("update iv.notices set published_at = now() where id = $1", [notice]);
  if (credits) await sys("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', $2)", [tenant, credits]);
  const consent = (candidate_id: string, item: string, granted: boolean) => add("consents", { ...t, candidate_id, item, granted, notice_id: notice, ...(item === "call" && granted && { wording: 1 }) });
  // 線上會議要另外同意（NNNN_call_consent.sql 放進 db/ 之後）；同意逐字稿的人在這裡都一起同意，只差這一項的在 tests/call-consent.test.ts
  const asksCall = (await sys("select 1 where to_regprocedure('iv.call_wording()') is not null"))[0] !== undefined;
  /** 一位應徵者加一場排定的面試，面試官已指派 */
  const planned = async (items: string[] = ["transcript", "ai_score"]) => {
    const c = (await add("candidates", { ...t, job_id: job, name: "應徵者", email: "c@example.com" })).id as string;
    await add("assignments", { ...t, candidate_id: c, account_id: ids[2]! });
    // 同意以最後一次發的連結為準，所以一定先有連結
    await add("invites", { ...t, candidate_id: c, notice_id: notice, token_hash: sha(randomUUID()) });
    for (const item of asksCall && items.includes("transcript") ? [...items, "call"] : items) await consent(c, item, true);
    const id = (await add("interviews", { ...t, candidate_id: c, standard_id: standard, mode: "room" })).id as string;
    return { id, c };
  };
  const start = (id: string, mode: string, who: Who = iv) => as(who, (q) => q("select iv.start_interview($1, $2)", [id, mode]), on);
  const say = (interview_id: string, client_id: string = randomUUID()) =>
    as(iv, (q) => q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, $3, 'candidate', '一句', 0, 1) on conflict (interview_id, client_id) do nothing", [tenant, interview_id, client_id]), on);
  const end = (id: string) => as(iv, (q) => q("update iv.interviews set status = 'ended', ended_at = now() where id = $1", [id]), on);
  const row = async (id: string) => (await sys("select status, mode, started_at::text as started_at from iv.interviews where id = $1", [id]))[0]!;
  const used = async () => (await sys("select interview_id, amount from iv.quota_ledger where tenant_id = $1 and kind = 'use' order by interview_id", [tenant])).map((r) => [r.interview_id, r.amount]);
  const join = (by: Who, candidate_id: string, account: string) =>
    as(by, (q) => q("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [tenant, candidate_id, account]), on);
  const leave = (by: Who, candidate_id: string, account: string) =>
    as(by, (q) => q("delete from iv.assignments where candidate_id = $1 and account_id = $2", [candidate_id, account]), on);
  const scoreStmt = (who: Who, interview_id: string, k: number, submitted: boolean) =>
    ins("scores", { ...t, interview_id, account_id: who.me, skill_id: skills[k], score: 3, reason: "有實例", submitted_at: submitted ? new Date() : null });
  const scoreAll = async (interview_id: string, who: Who) => {
    for (let k = 0; k < 4; k++) await add("scores", { ...t, interview_id, account_id: who.me, skill_id: skills[k], score: 3, reason: "有實例", submitted_at: new Date() }, who);
  };
  const aiStmt = async (interview_id: string, k = 0) => {
    const line = (await sys("select id from iv.lines where interview_id = $1 limit 1", [interview_id]))[0]?.id;
    return ins("ai_scores", { ...t, interview_id, skill_id: skills[k], standard_id: standard, score: line ? 3 : null, reason: "依原話", line_ids: line ? [line] : [], model: "fake" });
  };
  const aiScore = async (interview_id: string, who: Who = lead, k = 0) => {
    const [, sql, params] = await aiStmt(interview_id, k);
    return as(who, (q) => q(sql, params), on);
  };
  return { tenant, admin, lead, lead2, iv, iv2, job, notice, standard, skills, consent, planned, start, say, end, row, used, join, leave, scoreStmt, scoreAll, aiStmt, aiScore };
}
/** 回傳錯誤的代碼與訊息（寫得進就回「寫入成功」），試做後還原 */
async function answer(who: Who, [, sql, params]: [string, string, unknown[]]) {
  try {
    await as(who, async (q) => { await q(sql, params); throw new Done(true); }, on);
  } catch (e) {
    if (e instanceof Done) return "寫入成功";
    return `${(e as any).code} ${(e as any).message}`;
  }
  return "?";
}
const refused = (why: string) => ({ code: "P0001", message: why });

describe("扣場：iv.start_interview 與第一句逐字稿", () => {
  test("開始：變成進行中並記時間，重送結果相同，開始本身不扣", async () => {
    const s = await shop(3);
    for (const [mode, who] of [["room", s.iv], ["call", s.lead], ["manual", s.iv]] as const) {
      const { id } = await s.planned();
      await s.start(id, mode, who);
      const first = await s.row(id);
      assert.deepEqual([first.status, first.mode, !!first.started_at], ["live", mode, true]);
      await s.start(id, mode, who);
      // 重送換一種方式也不能改掉原本的（不然可以開完再改成不扣場）
      await assert.rejects(s.start(id, mode === "manual" ? "room" : "manual", who), { code: "P0001" });
      assert.deepEqual(await s.row(id), first);
    }
    assert.deepEqual(await s.used(), []);
  });

  test("已結束的不會被重新開始；方式只有三種", async () => {
    const s = await shop(3);
    const { id } = await s.planned();
    await assert.rejects(s.start(id, "video"));
    await s.start(id, "room");
    await s.end(id);
    await assert.rejects(s.start(id, "room"), { code: "P0001" });
    assert.equal((await s.row(id)).status, "ended");
  });

  test("結束時間不早於開始時間（同一個交易裡開場又結束也一樣）", async () => {
    const s = await shop(1);
    const { id } = await s.planned();
    await as(s.iv, async (q) => {
      await q("select pg_sleep(0.02)"); // 讓交易開始時間明顯早於開場時間
      await q("select iv.start_interview($1, 'room')", [id]);
      await q("update iv.interviews set status = 'ended' where id = $1", [id]);
    }, on);
    const [r] = await sys("select started_at is not null as started, ended_at >= started_at as ok from iv.interviews where id = $1", [id]);
    assert.deepEqual([r!.started, r!.ok], [true, true]);
  });

  test("句子因主鍵衝突被略過（on conflict do nothing）不扣場", async () => {
    const s = await shop(3);
    const x = await s.planned(), y = await s.planned(), line = randomUUID();
    const put = (interview_id: string, tail: string) =>
      as(s.iv, (q) => q(`insert into iv.lines (id, tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, $3, $4, 'candidate', '一句', 0, 1) ${tail}`, [line, s.tenant, interview_id, randomUUID()]), on);
    await s.start(x.id, "room");
    await s.start(y.id, "room");
    await put(x.id, "");
    await put(y.id, "on conflict do nothing");
    await assert.rejects(put(y.id, ""), { code: "23505" });
    assert.equal(await count("lines", "interview_id", y.id), 0);
    assert.deepEqual(await s.used(), [[x.id, -1]]);
    await s.say(y.id); // 真的存進去才扣（對照）
    assert.equal((await s.used()).length, 2);
  });

  test("帳本裡只有 use 能帶 interview_id（資料庫擁有者也一樣）", async () => {
    const s = await shop(1);
    const x = await s.planned();
    const put = (kind: string, amount: number) => raw(...ins("quota_ledger", { tenant_id: s.tenant, kind, amount, interview_id: x.id }));
    for (const [kind, amount] of [["trial", 1], ["purchase", 1], ["refund", 1], ["refund", -1]] as const) assert.equal(await put(kind, amount), false, `${kind} ${amount}`);
    assert.equal(await put("use", -1), true);
  });

  test("沒有權限的人開不了", async () => {
    const s = await shop(3), other = await shop(3);
    const { id } = await s.planned();
    const admin = (await sys("select account_id from iv.memberships where tenant_id = $1 and is_admin", [s.tenant]))[0]!.account_id as string;
    for (const who of [{ me: admin, tenant: s.tenant }, other.lead, other.iv, { me: other.lead.me, tenant: s.tenant }, NOBODY]) await assert.rejects(s.start(id, "room", who));
    assert.equal((await s.row(id)).status, "planned");
  });

  test("room、call 需要 transcript 同意；manual 不需要；撤回後不能再開", async () => {
    const s = await shop(5);
    const none = await s.planned([]), aiOnly = await s.planned(["ai_score"]), back = await s.planned();
    await s.consent(back.c, "transcript", false);
    for (const x of [none, aiOnly, back]) for (const mode of ["room", "call"]) {
      await assert.rejects(s.start(x.id, mode), refused("no_consent"));
      assert.equal((await s.row(x.id)).status, "planned");
    }
    for (const x of [none, aiOnly, back]) await s.start(x.id, "manual");
  });

  test("沒有場數：room、call 丟 no_interviews_left，manual 仍可用", async () => {
    const s = await shop(0);
    const x = await s.planned();
    for (const mode of ["room", "call"]) await assert.rejects(s.start(x.id, mode), refused("no_interviews_left"));
    await s.start(x.id, "manual");
    assert.equal((await s.row(x.id)).status, "live");
    assert.deepEqual(await s.used(), []);
  });

  test("開著還沒扣的也占一場；沒講半句就結束或取消不扣，位子放出來", async () => {
    const s = await shop(1);
    const x = await s.planned(), y = await s.planned(), z = await s.planned(), cancelled = await s.planned();
    await s.end(cancelled.id);
    await s.start(x.id, "room");
    await assert.rejects(s.start(y.id, "call"), refused("no_interviews_left"));
    await s.start(x.id, "room"); // 重送不算第二場
    await s.start(z.id, "manual");
    await s.end(x.id);
    await s.start(y.id, "call");
    assert.deepEqual(await s.used(), []);
  });

  test("第一句逐字稿扣 1 場，之後不再扣；用完後不能開新場，已開的可重送，manual 可用", async () => {
    const s = await shop(1);
    for (const mode of ["call"] as const) {
      const x = await s.planned(), y = await s.planned(), z = await s.planned();
      await s.start(x.id, mode);
      const client = randomUUID();
      await s.say(x.id, client);
      assert.deepEqual(await s.used(), [[x.id, -1]]);
      await s.say(x.id, client);
      await s.say(x.id);
      assert.deepEqual(await s.used(), [[x.id, -1]]);
      await assert.rejects(s.start(y.id, "room"), refused("no_interviews_left"));
      await s.start(x.id, mode);
      await s.say(x.id);
      await s.start(z.id, "manual");
    }
  });

  test("沒開始的面試，網站寫不進逐字稿（不能繞過場數與同意的檢查）", async () => {
    const s = await shop(0);
    const x = await s.planned();
    await assert.rejects(s.say(x.id));
    assert.deepEqual(await s.used(), []);
  });

  test("manual：不扣場、不能寫逐字稿，AI 分數一筆都不能寫（null 也不行）", async () => {
    const s = await shop(2);
    const x = await s.planned();
    await s.start(x.id, "manual");
    await assert.rejects(s.say(x.id));
    assert.deepEqual(await s.used(), []);
    const ai = (score: number | null) => raw(...ins("ai_scores", { tenant_id: s.tenant, interview_id: x.id, skill_id: s.skills[0], standard_id: s.standard, score, reason: "", line_ids: [], model: "x" }));
    assert.equal(await ai(null), false);
    assert.equal(await ai(3), false);
    await assert.rejects(s.aiScore(x.id));
    await s.end(x.id);
    await assert.rejects(s.aiScore(x.id), "結束後");
    assert.equal(await count("ai_scores", "interview_id", x.id), 0);
  });
});

describe("招募負責人只能在這位應徵者第一場面試開始前被指派", () => {
  const already = refused("already_started");
  type Shop = Awaited<ReturnType<typeof shop>>;
  const setLead = (s: Shop, account: string, lead: boolean) => as(s.lead2, (q) => h.assign(q, s.tenant, s.job, account, lead), on);
  const drop = (s: Shop, account: string) => as(s.lead2, (q) => h.unassign(q, s.job, account), on);
  const mayHire = (s: Shop, account: string) => sys("update iv.memberships set can_hire = true where tenant_id = $1 and account_id = $2", [s.tenant, account]);

  test("開始前可以；開始後（進行中、已結束、manual）不行；一般面試官不受限", async () => {
    const s = await shop(3);
    const early = await s.planned();
    await s.join(s.lead, early.c, s.lead.me!);
    await s.leave(s.lead, early.c, s.lead.me!);
    await s.join(s.lead2, early.c, s.lead.me!); // 開始前退出可以再加回
    for (const [mode, ended] of [["room", false], ["call", true], ["manual", false]] as const) {
      const x = await s.planned();
      await s.start(x.id, mode);
      if (ended) await s.end(x.id);
      await assert.rejects(s.join(s.lead, x.c, s.lead.me!), already, `${mode} 自己加`);
      await assert.rejects(s.join(s.lead2, x.c, s.lead.me!), already, `${mode} 別的負責人代加`);
      await assert.rejects(s.join(s.lead, x.c, s.lead2.me!), already, `${mode} 加別的負責人`);
      await s.join(s.lead, x.c, s.iv2.me!);
    }
  });

  test("開始後才退出：算沒被指派、看得到全部，但加不回來", async () => {
    const s = await shop(2);
    const x = await s.planned();
    await s.join(s.lead, x.c, s.lead.me!);
    await s.start(x.id, "room");
    await s.say(x.id);
    await s.scoreAll(x.id, s.iv);
    assert.equal(await reads(s.lead, "select 1 from iv.scores where interview_id = $1", [x.id]), false);
    await s.leave(s.lead, x.c, s.lead.me!);
    assert.ok(await reads(s.lead, "select 1 from iv.scores where interview_id = $1", [x.id]));
    for (const by of [s.lead, s.lead2]) await assert.rejects(s.join(by, x.c, s.lead.me!), already);
    assert.equal(await writes(s.lead, "scores", ...(s.scoreStmt(s.lead, x.id, 0, true).slice(1) as [string, unknown[]])), false, "看完分數不能再打分");
  });

  test("兩場之間：下一場還沒開始也不能加入，看過上一場分數的人回不去打分", async () => {
    const s = await shop(3);
    const x = await s.planned();
    await s.start(x.id, "room");
    await s.say(x.id);
    await s.scoreAll(x.id, s.iv);
    await s.end(x.id);
    await add("interviews", { tenant_id: s.tenant, candidate_id: x.c, standard_id: s.standard, mode: "room" });
    for (const by of [s.lead, s.lead2]) await assert.rejects(s.join(by, x.c, s.lead.me!), already);
    assert.equal(await writes(s.lead, "scores", ...(s.scoreStmt(s.lead, x.id, 0, true).slice(1) as [string, unknown[]])), false);
    await s.join(s.lead, x.c, s.iv2.me!);
  });

  test("沒開始就取消的不算開始", async () => {
    const s = await shop(1);
    const x = await s.planned();
    await s.end(x.id);
    await s.join(s.lead, x.c, s.lead.me!);
  });

  for (const [how, demote] of [["降成一般成員", (s: Shop) => setLead(s, s.lead.me!, false)], ["移出職缺", (s: Shop) => drop(s, s.lead.me!)]] as const) {
    test(`開始後${how}也不能加入，再升回負責人也一樣`, async () => {
      const s = await shop(2);
      const x = await s.planned();
      await s.start(x.id, "room");
      await demote(s);
      await assert.rejects(s.join(s.lead2, x.c, s.lead.me!), already, "降下來之後");
      await setLead(s, s.lead.me!, true);
      await assert.rejects(s.join(s.lead2, x.c, s.lead.me!), already, "升回來之後");
      await demote(s);
      await assert.rejects(s.join(s.lead2, x.c, s.lead.me!), already, "再降一次");
    });

    test(`開始前就${how}：開始前仍可指派，開始後曾任負責人的不行`, async () => {
      const s = await shop(2);
      const x = await s.planned(), open = await s.planned();
      await demote(s);
      await s.join(s.lead2, x.c, s.lead.me!);
      await s.leave(s.lead2, x.c, s.lead.me!);
      await s.start(x.id, "room");
      await assert.rejects(s.join(s.lead2, x.c, s.lead.me!), already);
      // 限制是看應徵者的：還沒開始的那一位照樣可以
      await s.join(s.lead2, open.c, s.lead.me!);
    });
  }

  test("開始後才當上負責人的人也不能加入，之後降回去也一樣", async () => {
    const s = await shop(2);
    const x = await s.planned();
    await s.start(x.id, "room");
    await mayHire(s, s.iv2.me!);
    await setLead(s, s.iv2.me!, true);
    await assert.rejects(s.join(s.lead2, x.c, s.iv2.me!), already);
    await setLead(s, s.iv2.me!, false);
    await assert.rejects(s.join(s.lead2, x.c, s.iv2.me!), already);
  });

  test("只看這個職缺的負責人紀錄：有招募權限、是別的職缺負責人、是本職缺一般成員，都照樣可以加入", async () => {
    const s = await shop(2);
    const x = await s.planned();
    await mayHire(s, s.iv2.me!);
    await as(s.iv2, (q) => h.addJob(q, { me: s.iv2.me!, tenant: s.tenant }, "另一個職缺", ""), on);
    await setLead(s, s.iv2.me!, false);
    await s.start(x.id, "room");
    await s.join(s.lead2, x.c, s.iv2.me!);
  });

  test("被擋下的訊息和別人打了沒、AI 打了沒無關", async () => {
    const s = await shop(3);
    const empty = await s.planned(), full = await s.planned();
    for (const x of [empty, full]) { await s.start(x.id, "room"); await s.say(x.id); }
    await s.scoreAll(full.id, s.iv);
    await s.aiScore(full.id, s.lead2);
    const attempt = (c: string) => answer(s.lead, ins("assignments", { tenant_id: s.tenant, candidate_id: c, account_id: s.lead.me }));
    assert.equal(await attempt(full.c), "P0001 already_started");
    assert.equal(await attempt(empty.c), "P0001 already_started");
  });

  test("被指派又沒交分的負責人：不能觸發 AI 評分，也試不出有沒有 AI 分數；交完才可以", async () => {
    const s = await shop(2);
    const x = await s.planned();
    await s.join(s.lead, x.c, s.lead.me!);
    await s.start(x.id, "room");
    await s.say(x.id);
    await s.aiScore(x.id, s.lead2, 0);
    const has = await answer(s.lead, await s.aiStmt(x.id, 0)), none = await answer(s.lead, await s.aiStmt(x.id, 1));
    assert.match(has, /^(42501|P0001) /);
    assert.equal(has, none);
    await s.scoreAll(x.id, s.lead);
    assert.equal(await answer(s.lead, await s.aiStmt(x.id, 1)), "寫入成功");
  });

  test("被指派的負責人交完分後，看得到的和沒被指派的負責人一樣（含別人的草稿）", async () => {
    const s = await shop(1);
    const x = await s.planned();
    await s.join(s.lead, x.c, s.lead.me!);
    await s.start(x.id, "room");
    const [, sql, params] = s.scoreStmt(s.iv, x.id, 0, false);
    await as(s.iv, (q) => q(sql, params), on);
    const draft = (who: Who) => reads(who, "select 1 from iv.scores where interview_id = $1 and account_id = $2 and submitted_at is null", [x.id, s.iv.me]);
    assert.equal(await draft(s.lead2), true);
    assert.equal(await draft(s.lead), false);
    await s.scoreAll(x.id, s.lead);
    assert.equal(await draft(s.lead), true);
  });

  test("AI 分數每場每項能力只有一筆，不能重打", async () => {
    const s = await shop(1);
    const x = await s.planned();
    await s.start(x.id, "room");
    await s.say(x.id);
    await s.aiScore(x.id, s.lead, 0);
    await assert.rejects(s.aiScore(x.id, s.lead, 0), { code: "23505" });
    const [, sql, params] = await s.aiStmt(x.id, 0);
    await assert.rejects(sys(sql, params), { code: "23505" });
  });
});

describe("分數要在面試開始後才能寫", () => {
  test("排定中、沒開始就取消的都寫不進（草稿與交出都一樣）；開始後可以", async () => {
    const s = await shop(3);
    const x = await s.planned(), cancelled = await s.planned(), manual = await s.planned();
    await s.end(cancelled.id);
    const can = (id: string, submitted: boolean) => writes(s.iv, "scores", ...(s.scoreStmt(s.iv, id, 0, submitted).slice(1) as [string, unknown[]]));
    for (const id of [x.id, cancelled.id]) for (const submitted of [false, true]) assert.equal(await can(id, submitted), false, `${id === x.id ? "排定中" : "取消"} ${submitted}`);
    await s.start(x.id, "room");
    await s.start(manual.id, "manual");
    for (const id of [x.id, manual.id]) assert.equal(await can(id, false), true);
    await s.end(x.id);
    assert.equal(await can(x.id, true), true, "結束後還能交分");
  });

  test("AI 分數也一樣：排定中、沒開始就取消的寫不進；開始後、結束後可以", async () => {
    const s = await shop(3);
    const x = await s.planned(), cancelled = await s.planned(), manual = await s.planned();
    await s.end(cancelled.id);
    // 還沒有逐字稿，所以是沒有引用的 null 分數
    const can = async (id: string) => writes(s.lead, "ai_scores", ...((await s.aiStmt(id)).slice(1) as [string, unknown[]]));
    for (const id of [x.id, cancelled.id]) assert.equal(await can(id), false, id === x.id ? "排定中" : "取消");
    // 有權限的人得到 not_started；沒權限的人只知道自己不行，問不出開了沒
    for (const id of [x.id, cancelled.id]) {
      assert.equal(await answer(s.iv, s.scoreStmt(s.iv, id, 0, false)), "P0001 not_started");
      assert.equal(await answer(s.lead, await s.aiStmt(id)), "P0001 not_started");
      assert.match(await answer(s.iv2, s.scoreStmt(s.iv2, id, 0, false)), /^(P0001 forbidden|42501 )/);
    }
    await s.start(x.id, "room");
    await s.start(manual.id, "manual");
    assert.equal(await can(x.id), true);
    assert.equal(await can(manual.id), false, "manual 沒有逐字稿，不寫 AI 分數");
    await s.end(x.id);
    assert.equal(await can(x.id), true, "結束後");
  });
});

describe("iv.company_overview()", () => {
  const overview = (who: Who) => as(who, (q) => q("select * from iv.company_overview()"), on);
  const numbers = (r: Row) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)]));
  async function refusedOr0(who: Who) {
    try {
      return (await overview(who)).length === 0;
    } catch (e) {
      assert.ok(DENIED.includes((e as any).code), `${(e as any).code} ${(e as any).message}`);
      return true;
    }
  }

  test("管理員與招募負責人（不必同時是兩者）拿到全公司的數量，沒有姓名", async () => {
    const s = await shop(3);
    const spent = await s.planned(), open = await s.planned(), manual = await s.planned();
    await s.planned();
    await s.start(spent.id, "room");
    await s.say(spent.id);
    await s.start(open.id, "call");
    await s.start(manual.id, "manual");
    await as(s.lead2, (q) => h.addJob(q, { me: s.lead2.me!, tenant: s.tenant }, "另一個職缺", ""), on);
    // 今天的不算（不然看得出剛剛有人觸發 AI），昨天的算，上個月的不算；每月 1 日時昨天就是上個月
    await as(s.iv, (q) => q("select iv.add_ai_usage('score', 555)"), on);
    const today = "(now() at time zone 'Asia/Taipei')::date";
    await sys(`insert into iv.ai_usage (tenant_id, day, purpose, micro_usd) values ($1, ${today} - 1, 'score', 1200)`, [s.tenant]);
    await sys("insert into iv.ai_usage (tenant_id, day, purpose, micro_usd) values ($1, (date_trunc('month', now() at time zone 'Asia/Taipei') - interval '2 days')::date, 'score', 999999)", [s.tenant]);
    const used = (await sys(`select extract(day from ${today}) > 1 as ok`))[0]!.ok ? 1200 : 0;
    const want = { interviews_left: 2, interviews_pending: 1, ai_used_micro_usd: used, ai_limit_micro_usd: 20_000_000, jobs: 2, candidates: 4, interviews: 4 };
    for (const [name, who] of [["管理員", s.admin], ["負責人", s.lead], ["另一位負責人", s.lead2]] as const) {
      const rows = await overview(who);
      assert.equal(rows.length, 1, name);
      // 欄位剛好是這幾個數字，沒有地方放姓名
      assert.deepEqual(Object.keys(rows[0]!).sort(), Object.keys(want).sort(), name);
      assert.deepEqual(numbers(rows[0]!), want, name);
    }
  });

  test("只有 can_hire、沒有負責任何職缺：叫不到總覽，也讀不到告知版本；開了職缺就可以", async () => {
    const s = await shop(1);
    await sys("update iv.memberships set can_hire = true where tenant_id = $1 and account_id = $2", [s.tenant, s.iv2.me]);
    const notices = () => reads(s.iv2, "select 1 from iv.notices where tenant_id = $1", [s.tenant]);
    assert.ok(await refusedOr0(s.iv2));
    assert.equal(await notices(), false);
    await as(s.iv2, (q) => h.addJob(q, { me: s.iv2.me!, tenant: s.tenant }, "自己的職缺", ""), on);
    assert.equal((await overview(s.iv2)).length, 1);
    assert.equal(await notices(), true);
  });

  test("一般面試官、停用的人、沒登入、別家公司的人都叫不到；各公司只看到自己的", async () => {
    const s = await shop(3), other = await shop(7);
    await s.planned();
    for (const [name, who] of [
      ["面試官", s.iv], ["第二面試官", s.iv2], ["沒登入", NOBODY], ["只帶公司", { me: null, tenant: s.tenant }],
      ["別家管理員換公司", { me: other.admin.me, tenant: s.tenant }], ["別家負責人換公司", { me: other.lead.me, tenant: s.tenant }]
    ] as const) assert.ok(await refusedOr0(who), name);
    const theirs = numbers((await overview(other.admin))[0]!);
    assert.deepEqual([theirs.interviews_left, theirs.jobs, theirs.candidates, theirs.interviews], [7, 1, 0, 0]);
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [s.tenant, s.lead2.me]);
    assert.ok(await refusedOr0(s.lead2), "停用");
    await sys("update iv.tenants set status = 'suspended' where id = $1", [s.tenant]);
    assert.ok(await refusedOr0(s.admin), "公司停權");
  });
});

type Shop = Awaited<ReturnType<typeof shop>>;
/** 給這位應徵者發一條連結，回傳原始 token */
async function linkFor(s: Shop, candidate_id: string) {
  const token = randomUUID() + randomUUID();
  const notice_id = (await sys("select id from iv.notices where tenant_id = $1", [s.tenant]))[0]!.id;
  await add("invites", { tenant_id: s.tenant, candidate_id, notice_id, token_hash: sha(token) });
  return token;
}
const open = (sql: string, params: unknown[]) => as(NOBODY, (q) => q(sql, params), on);
const count = async (table: string, column: string, value: string) => (await sys(`select count(*)::int as n from iv.${table} where ${column} = $1`, [value]))[0]!.n as number;
const denied = (e: any) => DENIED.includes(e.code);
/** 這一項最後一筆同意或撤回的 id，沒有就是 null */
const lastId = async (candidate_id: string, item: string) =>
  ((await sys("select id from iv.consents where candidate_id = $1 and item = $2 order by seq desc limit 1", [candidate_id, item]))[0]?.id ?? null) as string | null;

describe("面試 id 用過就不能再用", () => {
  test("扣過場的 id，刪掉應徵者後本公司與別家公司都不能再建（不然就能免費開場）", async () => {
    const s = await shop(1), other = await shop(1);
    const x = await s.planned();
    await s.start(x.id, "room");
    await s.say(x.id);
    await as(s.lead, erase(x.c), on);
    assert.equal(await count("interviews", "id", x.id), 0);
    for (const [name, shopNow] of [["本公司", s], ["別家公司", other]] as const) {
      const y = await shopNow.planned();
      const row = (id: string) => ins("interviews", { id, tenant_id: shopNow.tenant, candidate_id: y.c, standard_id: shopNow.standard, mode: "room" });
      assert.equal(await writes(shopNow.lead, ...row(randomUUID())), true, `${name}：新的 id 可以（對照）`);
      assert.equal(await writes(shopNow.lead, ...row(x.id)), false, name);
      assert.equal(await raw(...row(x.id)), false, `${name}（直接 SQL）`);
    }
    assert.deepEqual(await s.used(), [[x.id, -1]]);
  });
});

describe("停權公司、停用或結案的應徵者", () => {
  test("停權公司的應徵者連結：看得到告知、能撤回、能提要求，不能新增同意", async () => {
    const s = await shop(1);
    const x = await s.planned();
    const token = await linkFor(s, x.c);
    await sys("update iv.tenants set status = 'suspended' where id = $1", [s.tenant]);
    assert.equal((await open("select * from iv.invite_view($1)", [token])).length, 1);
    for (const item of ["transcript", "ai_score", "keep"]) await assert.rejects(open("select iv.invite_consent($1, $2, true, $3)", [token, item, await lastId(x.c, item)]), refused("company_suspended"), item);
    assert.equal((await sys("select 1 from iv.consents where candidate_id = $1 and item <> 'call'", [x.c])).length, 2);
    await open("select iv.invite_consent($1, 'transcript', false, null)", [token]);
    await open("select iv.invite_request($1, 'review', '請覆核')", [token]);
    assert.deepEqual([(await sys("select 1 from iv.consents where candidate_id = $1 and item <> 'call'", [x.c])).length, await count("requests", "candidate_id", x.c)], [3, 1]);
  });

  for (const status of ["disabled", "closed"]) test(`${status === "closed" ? "結案" : "停用"}的應徵者：不能開場、寫逐字稿、寫分數`, async () => {
    const s = await shop(5);
    const running = await s.planned(), waiting = await s.planned();
    await s.start(running.id, "room");
    await s.say(running.id);
    const set = (v: string) => sys("update iv.candidates set status = $2 where id in ($1, $3)", [running.c, v, waiting.c]);
    await set(status);
    for (const mode of ["room", "call", "manual"]) await assert.rejects(s.start(waiting.id, mode), denied, mode);
    assert.equal((await s.row(waiting.id)).status, "planned");
    await assert.rejects(s.say(running.id), denied);
    for (const submitted of [false, true]) assert.equal(await writes(s.iv, ...s.scoreStmt(s.iv, running.id, 0, submitted)), false, `分數 ${submitted}`);
    assert.equal(await count("lines", "interview_id", running.id), 1);
    await assert.rejects(s.aiScore(running.id), denied, "AI 分數");
    const client = (await sys("select client_id from iv.lines where interview_id = $1", [running.id]))[0]!.client_id;
    const speaker = () => as(s.iv, (q) => q("select iv.set_speaker($1, $2, 'interviewer')", [running.id, client]), on);
    await assert.rejects(speaker(), denied, "改說話者");
    await set("active");
    await s.aiScore(running.id);
    await speaker();
    await s.say(running.id);
    await s.start(waiting.id, "room");
    assert.equal(await writes(s.iv, ...s.scoreStmt(s.iv, running.id, 0, true)), true, "恢復後可以（對照）");
  });
});

describe("逐字稿重送已存過的 client_id", () => {
  const send = (s: Shop, interview_id: string, client_id: string, who: Who, tail = "") =>
    as(who, (q) => q(`insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, $3, 'interviewer', '重送時改過的字', 5, 9) ${tail}`, [s.tenant, interview_id, client_id]), on);
  const stored = (id: string) => sys("select t::text as r from iv.lines t where interview_id = $1 order by 1", [id]);
  const CONFLICT = "on conflict (interview_id, client_id) do nothing";

  for (const [when, stop] of [
    ["進行中", async () => {}],
    ["面試結束後", async (s: Shop, x: { id: string }) => { await s.end(x.id); }],
    ["撤回同意後", async (s: Shop, x: { c: string }) => { await s.consent(x.c, "transcript", false); }]
  ] as const) test(`${when}：直接略過，不出錯、不改內容、不多扣；沒存過的照規則；沒權限的一律拒絕`, async () => {
    const s = await shop(2), other = await shop(1);
    const x = await s.planned(), client = randomUUID();
    await s.start(x.id, "room");
    await s.say(x.id, client);
    await stop(s, x);
    const was = await stored(x.id);
    for (const tail of ["", CONFLICT]) await send(s, x.id, client, s.iv, tail);
    assert.deepEqual(await stored(x.id), was);
    assert.equal((await s.used()).length, 1);
    if (when !== "進行中") await assert.rejects(send(s, x.id, randomUUID(), s.iv, CONFLICT), { code: "P0001" }, "沒存過的");
    for (const [name, who] of [["沒被指派", s.iv2], ["沒被指派的負責人", s.lead], ["管理員", s.admin], ["別家公司", other.iv], ["沒登入", NOBODY]] as const)
      for (const id of [client, randomUUID()]) await assert.rejects(send(s, x.id, id, who, CONFLICT), denied, `${name} ${id === client ? "存過的" : "沒存過的"}`);
    await s.leave(s.lead, x.c, s.iv.me!);
    await assert.rejects(send(s, x.id, client, s.iv, CONFLICT), denied, "取消指派後");
    assert.deepEqual(await stored(x.id), was);
  });
});

describe("iv.set_speaker：改說話者唯一的路", () => {
  async function room() {
    const s = await shop(2);
    const x = await s.planned(), client = randomUUID();
    await s.start(x.id, "room");
    await s.say(x.id, client);
    const set = (speaker: string, who: Who = s.iv) => as(who, (q) => q("select iv.set_speaker($1, $2, $3)", [x.id, client, speaker]), on);
    const line = async () => (await sys("select speaker, edited_by, text from iv.lines where interview_id = $1 and client_id = $2", [x.id, client]))[0]!;
    return { s, x, set, line };
  }

  test("被指派的人改得動、記下是誰改的，面試結束後仍可校正；說話者只能是那三種", async () => {
    const { s, x, set, line } = await room();
    await set("interviewer");
    assert.deepEqual(await line(), { speaker: "interviewer", edited_by: s.iv.me, text: "一句" });
    await s.end(x.id);
    await set("unknown");
    assert.equal((await line()).speaker, "unknown");
    await assert.rejects(set("ai"));
    assert.equal((await line()).speaker, "unknown");
  });

  type Room = Awaited<ReturnType<typeof room>>;
  for (const [when, stop] of [
    ["撤回同意", ({ s, x }: Room) => s.consent(x.c, "transcript", false)],
    ["應徵者停用", ({ x }: Room) => sys("update iv.candidates set status = 'disabled' where id = $1", [x.c])],
    ["應徵者結案", ({ x }: Room) => sys("update iv.candidates set status = 'closed' where id = $1", [x.c])],
    ["取消指派", ({ s, x }: Room) => s.leave(s.lead, x.c, s.iv.me!)]
  ] as const) test(`${when}後拒絕（進行中與結束後都一樣）`, async () => {
    for (const ended of [false, true]) {
      const r = await room();
      if (ended) await r.s.end(r.x.id);
      await stop(r);
      await assert.rejects(r.set("interviewer"), denied, `${ended}`);
      assert.equal((await r.line()).speaker, "candidate");
    }
  });
});

describe("iv.withdraw_for：招募負責人代為登記撤回", () => {
  const call = (s: Shop, c: string, item: string, who: Who = s.lead) => as(who, (q) => q("select iv.withdraw_for($1, $2)", [c, item]), on);
  const state = async (c: string, item: string) => (await sys("select granted from iv.consents where candidate_id = $1 and item = $2 order by seq desc limit 1", [c, item]))[0]?.granted ?? false;

  test("連結作廢、過期也能登記；只能撤回；稽核記下是誰", async () => {
    const s = await shop(3);
    const x = await s.planned();
    await linkFor(s, x.c);
    await sys("update iv.invites set revoked_at = now() where candidate_id = $1", [x.c]);
    const log = () => as(s.admin, (q) => q("select action from iv.audit where actor = $1 and action like 'consents.%'", [s.lead.me]), on);
    assert.equal((await log()).length, 0);
    await call(s, x.c, "transcript");
    assert.equal(await state(x.c, "transcript"), false);
    assert.equal((await log()).length, 1, "稽核記下是負責人登記的");
    await assert.rejects(s.start(x.id, "room"), refused("no_consent"));
    await call(s, x.c, "keep"); // 本來就沒同意，登記撤回也不會變成同意
    assert.equal(await state(x.c, "keep"), false);
    await assert.rejects(call(s, x.c, "video"));
    const args = await sys("select pronargs::int as n from pg_proc where pronamespace = 'iv'::regnamespace and proname = 'withdraw_for'");
    assert.deepEqual(args.map((r) => r.n), [2], "沒有可以傳「同意」的參數");
  });

  test("只是過期、沒有作廢的連結：連結不能用了，負責人照樣能登記", async () => {
    const s = await shop(1);
    const x = await s.planned();
    const token = await linkFor(s, x.c);
    await sys("update iv.invites set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where candidate_id = $1", [x.c]);
    await assert.rejects(open("select iv.invite_consent($1, 'transcript', false, null)", [token]), denied);
    assert.equal(await state(x.c, "transcript"), true);
    await call(s, x.c, "transcript");
    assert.equal(await state(x.c, "transcript"), false);
  });

  test("只有這個職缺的負責人可以", async () => {
    const s = await shop(1), other = await shop(1);
    const x = await s.planned();
    await linkFor(s, x.c);
    await sys("update iv.memberships set can_hire = true where tenant_id = $1 and account_id = $2", [s.tenant, s.iv2.me]);
    await as(s.iv2, (q) => h.addJob(q, { me: s.iv2.me!, tenant: s.tenant }, "另一個職缺", ""), on);
    for (const [name, who] of [
      ["面試官", s.iv], ["管理員", s.admin], ["別的職缺的負責人", s.iv2], ["別家公司", other.lead], ["別家換公司", { me: other.lead.me, tenant: s.tenant }], ["沒登入", NOBODY]
    ] as const) await assert.rejects(call(s, x.c, "transcript", who), denied, name);
    assert.equal(await state(x.c, "transcript"), true);
    assert.equal((await sys("select 1 from iv.consents where candidate_id = $1 and item <> 'call'", [x.c])).length, 2);
    await call(s, x.c, "transcript", s.lead2);
    assert.equal(await state(x.c, "transcript"), false);
  });
});

test("同一位應徵者最多 20 筆未處理的要求（換連結也一樣），處理掉才能再提", async () => {
  const s = await shop(0);
  const x = await s.planned(), y = await s.planned();
  // 內容每次不同：相同的要求只算一筆
  let sent = 0;
  const ask = (token: string) => open("select iv.invite_request($1, 'correct', $2)", [token, `請更正 ${++sent}`]);
  const token = await linkFor(s, x.c);
  for (let i = 0; i < 20; i++) await ask(token);
  await assert.rejects(ask(token), { code: "P0001" });
  await assert.rejects(ask(await linkFor(s, x.c)), { code: "P0001" });
  await ask(await linkFor(s, y.c));
  await as(s.lead, (q) => q("update iv.requests set handled_by = $2, result = '已處理' where id = (select id from iv.requests where candidate_id = $1 limit 1)", [x.c, s.lead.me]), on);
  await ask(token);
  assert.equal(await count("requests", "candidate_id", x.c), 21);
});

describe("桌面 App 的裝置憑證：devices 與 iv.device(token)", () => {
  const device = (token: string) => as(NOBODY, (q) => q("select * from iv.device($1)", [token]), on);
  const issue = async (who: Who, extra: Record<string, unknown> = {}) => {
    const token = randomUUID() + randomUUID();
    const row = await add("devices", { tenant_id: who.tenant, account_id: who.me, token_hash: sha(token), ...extra });
    return { token, id: row.id as string };
  };

  test("有效的憑證回傳本人與公司；拿雜湊、亂猜、過期、作廢都回空", async () => {
    const s = await shop(0);
    const ok = await issue(s.iv), revoked = await issue(s.iv);
    const expired = await issue(s.iv, { created_at: new Date(Date.now() - 31 * 86400_000), expires_at: new Date(Date.now() - 86400_000) });
    await as(s.iv, (q) => q("update iv.devices set revoked_at = now() where id = $1", [revoked.id]), on);
    assert.deepEqual((await device(ok.token)).map((r) => [r.account_id, r.tenant_id]), [[s.iv.me, s.tenant]]);
    for (const [name, token] of [["雜湊", sha(ok.token)], ["亂猜", "guess"], ["空字串", ""], ["過期", expired.token], ["作廢", revoked.token]] as const)
      assert.deepEqual(await device(token), [], name);
  });

  test("成員停用或公司停用：憑證立即無效", async () => {
    const s = await shop(0);
    const d = await issue(s.iv), l = await issue(s.lead);
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [s.tenant, s.iv.me]);
    assert.deepEqual(await device(d.token), []);
    assert.equal((await device(l.token)).length, 1, "別人的不受影響");
    await sys("update iv.tenants set status = 'suspended' where id = $1", [s.tenant]);
    assert.deepEqual(await device(l.token), []);
  });

  test("30 天到期、只存雜湊、作廢後不能復原", async () => {
    const s = await shop(0);
    const d = await issue(s.iv);
    const days = Number((await sys("select extract(epoch from expires_at - now()) / 86400 as d from iv.devices where id = $1", [d.id]))[0]!.d);
    assert.ok(days > 29.9 && days <= 30);
    const cols = (await sys("select column_name as c from information_schema.columns where table_schema = 'iv' and table_name = 'devices'")).map((r) => r.c);
    assert.ok(cols.includes("token_hash") && !cols.includes("token"));
    const base = { tenant_id: s.tenant, account_id: s.iv.me, token_hash: sha("d1") };
    assert.equal(await raw(...ins("devices", base)), true);
    assert.equal(await raw(...ins("devices", { ...base, expires_at: new Date(Date.now() + 31 * 86400_000) })), false);
    assert.equal(await raw(...ins("devices", { ...base, token_hash: "not-a-hash" })), false);
    await sys("update iv.devices set revoked_at = now() where id = $1", [d.id]);
    assert.equal(await raw("devices", "update iv.devices set revoked_at = null where id = $1", [d.id]), false);
    assert.equal(await writes(s.iv, "devices", "update iv.devices set revoked_at = null where id = $1", [d.id]), false);
  });
});

describe("資料表：standards、skills", () => {
  test("定案的標準直接用 SQL 也改不了、刪不了、加不了能力", async () => {
    const s = A.std.id, k = A.std.skills[0]!;
    const list: [string, string, unknown[]][] = [
      ["standards", "update iv.standards set status = 'draft' where id = $1", [s]],
      ["standards", "update iv.standards set version = 9 where id = $1", [s]],
      ["standards", "update iv.standards set job_id = $2 where id = $1", [s, A.job2]],
      ["standards", "delete from iv.standards where id = $1", [s]],
      ["skills", "update iv.skills set name = 'x' where id = $1", [k]],
      ["skills", "update iv.skills set levels = array['x','x','x','x','x'] where id = $1", [k]],
      ["skills", "update iv.skills set standard_id = $2 where id = $1", [k, A.draft.id]],
      ["skills", "update iv.skills set standard_id = $2 where id = $1", [A.draft.skills[0], s]],
      ["skills", "delete from iv.skills where id = $1", [k]],
      ins("skills", { tenant_id: A.tenant, ...skillRow(s), position: 9 })
    ];
    for (const [table, sql, p] of list) {
      assert.equal(await raw(table, sql, p), false, sql);
      assert.equal(await writes(A.who("lead"), table, sql, p), false, `lead: ${sql}`);
    }
  });

  test("4–6 項能力才能定案", async () => {
    for (const [n, ok] of [[0, false], [3, false], [4, true], [6, true], [7, false]] as const) {
      let did = false;
      try {
        await on.tx(async (q) => {
          const id = (await q("insert into iv.standards (tenant_id, job_id, version) values ($1, $2, 50) returning id", [A.tenant, A.job]))[0]!.id;
          for (let i = 1; i <= n; i++) await q("insert into iv.skills (tenant_id, standard_id, name, description, questions, levels, position) values ($1, $2, 'n', 'd', array['q'], array['1','2','3','4','5'], $3)", [A.tenant, id, i]);
          await q("update iv.standards set status = 'final' where id = $1", [id]);
          await q("set constraints all immediate");
          throw new Done(true);
        });
      } catch (e) {
        if (e instanceof Done) did = true;
        else if (!DENIED.includes((e as any).code)) throw e;
      }
      assert.equal(did, ok, `${n} 項`);
    }
  });

  test("不能一新增就是定案的空標準；版本在同一職缺內唯一；題目 1–5、分數描述 5 個", async () => {
    assert.equal(await raw(...ins("standards", { tenant_id: A.tenant, job_id: A.job, version: 51, status: "final" })), false);
    await assert.rejects(sys("insert into iv.standards (tenant_id, job_id, version) values ($1, $2, 1)", [A.tenant, A.job]), { code: "23505" });
    const base = { tenant_id: A.tenant, ...skillRow(A.draft.id), position: 8 };
    assert.equal(await raw(...ins("skills", { ...base, questions: ["1", "2", "3", "4", "5"] })), true);
    for (const bad of [{ questions: [] }, { questions: ["1", "2", "3", "4", "5", "6"] }, { levels: ["1", "2", "3", "4"] }, { levels: ["1", "2", "3", "4", "5", "6"] }, { name: "  " }])
      assert.equal(await raw(...ins("skills", { ...base, ...bad })), false, JSON.stringify(bad));
  });
});

describe("資料表：candidates、resumes、notices、invites", () => {
  test("狀態只有三種；履歷上限 40,000 字", async () => {
    for (const [s, ok] of [["closed", true], ["disabled", true], ["hired", false]] as const)
      assert.equal(await raw("candidates", "update iv.candidates set status = $2 where id = $1", [A.c1, s]), ok, s);
    const resume = (n: number) => raw(...ins("resumes", { tenant_id: A.tenant, candidate_id: A.c4, body: "字".repeat(n), follow_ups: "[]" }));
    assert.equal(await resume(40000), true);
    assert.equal(await resume(40001), false);
  });

  test("發布的告知直接用 SQL 也改不了、刪不了、退不回草稿", async () => {
    for (const sql of [
      "update iv.notices set body = 'x' where id = $1", "update iv.notices set backup_days = 999 where id = $1",
      "update iv.notices set version = 9 where id = $1", "update iv.notices set published_at = null where id = $1", "delete from iv.notices where id = $1"
    ]) assert.equal(await raw("notices", sql, [A.notice]), false, sql);
    assert.equal(await raw("notices", "update iv.notices set body = 'x' where id = $1", [A.draftNotice]), true, "草稿可改");
  });

  test("連結只存雜湊、30 天到期、只能用發布過的告知、作廢後不能復原或延長", async () => {
    const cols = (await sys("select column_name as c from information_schema.columns where table_schema = 'iv' and table_name = 'invites'")).map((r) => r.c);
    assert.ok(cols.includes("token_hash") && !cols.includes("token"), "沒有原始 token 欄位");
    const days = Number((await sys("select extract(epoch from expires_at - now()) / 86400 as d from iv.invites where id = $1", [A.invite]))[0]!.d);
    assert.ok(days > 29.9 && days <= 30);
    const base = { tenant_id: A.tenant, candidate_id: A.c4, notice_id: A.notice, token_hash: sha("x1") };
    assert.equal(await raw(...ins("invites", base)), true);
    assert.equal(await raw(...ins("invites", { ...base, expires_at: new Date(Date.now() + 31 * 86400_000) })), false);
    assert.equal(await raw(...ins("invites", { ...base, notice_id: A.draftNotice })), false);
    assert.equal(await raw(...ins("invites", { ...base, token_hash: "not-a-hash" })), false);
    assert.equal(await writes(A.who("lead"), "invites", "update iv.invites set expires_at = now() + interval '90 days' where id = $1", [A.invite]), false);
    await sys("update iv.invites set revoked_at = now() where id = $1", [B.invite]);
    assert.equal(await writes(B.who("lead"), "invites", "update iv.invites set revoked_at = null where id = $1", [B.invite]), false);
    assert.equal(await raw("invites", "update iv.invites set revoked_at = null where id = $1", [B.invite]), false);
  });
});

describe("應徵者連結：只碰得到自己那一筆", () => {
  const link = (sql: string, params: unknown[]) => as(NOBODY, (q) => q(sql, params), on);
  const invite = async (w: World, candidate_id: string, extra: Record<string, unknown> = {}) => {
    const token = randomUUID() + randomUUID();
    const row = await add("invites", { tenant_id: w.tenant, candidate_id, notice_id: w.notice, token_hash: sha(token), ...extra });
    return { token, id: row.id as string };
  };

  test("看得到自己的告知；別人的資料不在裡面", async () => {
    const [v, ...more] = await link("select * from iv.invite_view($1)", [A.token]);
    assert.equal(more.length, 0);
    assert.deepEqual([v!.candidate_name, v!.candidate_email, v!.notice_version, v!.notice_body, v!.backup_days], ["a應徵者一", "a-一@example.com", 1, "告知內容", 7]);
  });

  test("同意、撤回、再同意：目前狀態＝最後一筆，歷史都留著並記告知版本", async () => {
    const { token } = await invite(A, A.c4);
    const state = async () => Object.fromEntries((await link("select * from iv.invite_consents($1)", [token])).map((r) => [r.item, r.granted]));
    for (const g of [true, false, true, false]) {
      await link("select iv.invite_consent($1, 'keep', $2, $3)", [token, g, await lastId(A.c4, "keep")]);
      assert.equal((await state()).keep, g);
    }
    const rows = await sys("select notice_id from iv.consents where candidate_id = $1 and item = 'keep'", [A.c4]);
    assert.deepEqual(rows.map((r) => r.notice_id), Array(4).fill(A.notice));
    assert.equal((await state()).transcript ?? false, false);
    await assert.rejects(link("select iv.invite_consent($1, 'video', true, null)", [token]));
  });

  test("更正與覆核只看得到自己的", async () => {
    const { token } = await invite(A, A.c4);
    await link("select iv.invite_request($1, 'correct', '姓名寫錯了')", [token]);
    assert.deepEqual((await link("select * from iv.invite_requests($1)", [token])).map((r) => [r.kind, r.body]), [["correct", "姓名寫錯了"]]);
    assert.ok(!(await link("select * from iv.invite_requests($1)", [A.token])).some((r) => r.body === "姓名寫錯了"));
    await assert.rejects(link("select iv.invite_request($1, 'complain', 'x')", [token]));
  });

  test("亂猜、拿雜湊當 token、過期、作廢：都看不到也寫不了", async () => {
    const expired = await invite(A, A.c1, { created_at: new Date(Date.now() - 31 * 86400_000), expires_at: new Date(Date.now() - 86400_000) });
    const revoked = await invite(A, A.c1);
    await sys("update iv.invites set revoked_at = now() where id = $1", [revoked.id]);
    // 先確認正常的連結函式查得到東西，免得下面全部空回也算過
    assert.equal((await link("select * from iv.invite_view($1)", [A.token])).length, 1);
    for (const [name, token] of [["亂猜", "guess"], ["空字串", ""], ["雜湊", sha(A.token)], ["過期", expired.token], ["作廢", revoked.token]] as const) {
      assert.deepEqual(await link("select * from iv.invite_view($1)", [token]), [], name);
      assert.deepEqual(await link("select * from iv.invite_consents($1)", [token]), [], name);
      assert.deepEqual(await link("select * from iv.invite_requests($1)", [token]), [], name);
      await assert.rejects(link("select iv.invite_consent($1, 'transcript', true, null)", [token]), refused("bad_invite"), name);
      await assert.rejects(link("select iv.invite_request($1, 'review', 'x')", [token]), { code: "P0001" }, name);
    }
  });
});

describe("資料表：consents 與逐字稿、AI 分數", () => {
  const line = (v: Record<string, unknown> = {}) => ins("lines", { tenant_id: A.tenant, interview_id: A.i2, client_id: randomUUID(), speaker: "candidate", text: "一句話", start_ms: 0, end_ms: 1, ...v });
  const ai = (v: Record<string, unknown> = {}) => ins("ai_scores", { tenant_id: A.tenant, interview_id: A.i2, skill_id: A.std.skills[3], standard_id: A.std.id, score: 3, reason: "依原話", line_ids: [A.said2], model: "fake", ...v });
  const both = async (stmt: () => [string, string, unknown[]], who: Who) => [await writes(who, ...stmt()), await raw(...stmt())];
  const consent = (item: string, granted: boolean) => add("consents", { tenant_id: A.tenant, candidate_id: A.c1, item, granted, notice_id: A.notice });

  test("撤回後立刻不能寫逐字稿（直接用 SQL 也不行），再同意才可以", async () => {
    assert.deepEqual(await both(() => line(), A.who("iv1")), [true, true]);
    await consent("transcript", false);
    try {
      assert.deepEqual(await both(() => line(), A.who("iv1")), [false, false]);
      assert.equal(await raw(...ai()), true, "逐字稿同意不影響 AI 分數同意");
    } finally {
      await consent("transcript", true);
    }
    assert.deepEqual(await both(() => line(), A.who("iv1")), [true, true]);
  });

  test("撤回 ai_score 後不能寫 AI 分數；keep 的同意不算數", async () => {
    await consent("ai_score", false);
    await consent("keep", true);
    try {
      assert.deepEqual(await both(() => ai(), A.who("lead")), [false, false]);
    } finally {
      await consent("ai_score", true);
    }
    assert.deepEqual(await both(() => ai(), A.who("lead")), [true, true]);
  });

  test("從沒同意的應徵者：不能寫逐字稿與 AI 分數", async () => {
    // 面試要是進行中的，被擋才只可能是因為沒有同意
    const i = await add("interviews", { tenant_id: A.tenant, candidate_id: A.c4, standard_id: A.std.id, mode: "room", status: "live", started_at: new Date() });
    assert.equal(await raw(...line({ interview_id: i.id })), false, "lines");
    assert.equal(await raw(...ai({ interview_id: i.id, score: null, line_ids: [] })), false, "ai_scores");
  });

  test("AI 分數沒有引用就必須是 null", async () => {
    assert.equal(await raw(...ai({ score: null, line_ids: [] })), true);
    assert.equal(await raw(...ai({ line_ids: [] })), false);
    // 欄位設成 not null 也算擋下
    assert.equal(await raw(...ai({ line_ids: null })).catch((e) => (e.code === "23502" ? false : Promise.reject(e))), false);
    assert.equal(await raw(...ai({ line_ids: [null] })), false);
    assert.equal(await raw("ai_scores", "update iv.ai_scores set line_ids = '{}' where id = $1", [A.ai[0]]), false);
    for (const [score, ok] of [[1, true], [5, true], [0, false], [6, false]] as const) assert.equal(await raw(...ai({ score })), ok, `${score}`);
  });

  test("引用不能指到別場、別人（面試官或認不出的人）的話、別家公司或不存在的句子", async () => {
    const asked2 = (await add("lines", { tenant_id: A.tenant, interview_id: A.i2, client_id: randomUUID(), speaker: "interviewer", text: "第二場的提問", start_ms: 0, end_ms: 1 })).id;
    const unknown2 = (await add("lines", { tenant_id: A.tenant, interview_id: A.i2, client_id: randomUUID(), speaker: "unknown", text: "第二場聽不出是誰", start_ms: 0, end_ms: 1 })).id;
    assert.equal(await raw(...ai()), true, "引用本場應徵者的話可以（對照）");
    for (const [name, line_ids] of [
      ["別場", [A.said]], ["混一句別場", [A.said2, A.said]], ["面試官說的", [asked2]], ["認不出是誰的", [unknown2]],
      ["混一句面試官的", [A.said2, asked2]], ["別家公司", [B.said2]], ["不存在", [randomUUID()]]
    ] as const) {
      assert.equal(await raw(...ai({ line_ids })), false, name);
      assert.equal(await raw(...ai({ line_ids, score: null })), false, `${name}（分數 null）`);
    }
    // 改既有的分數也一樣
    const cite = (id: unknown) => raw("ai_scores", "update iv.ai_scores set line_ids = $2, score = 2 where id = $1", [A.ai[1], [id]]);
    assert.equal(await cite(A.said), true, "改成引用本場應徵者的話可以（對照）");
    for (const id of [A.asked, A.unknown, A.said2]) assert.equal(await cite(id), false);
  });

  test("面試要用同一職缺的定案版本；分數的能力與 AI 的版本要對得上", async () => {
    const iv = (standard_id: string) => raw(...ins("interviews", { tenant_id: A.tenant, candidate_id: A.c1, standard_id, mode: "room" }));
    assert.equal(await iv(A.std.id), true);
    assert.equal(await iv(A.draft.id), false, "草稿");
    assert.equal(await iv(A.other.id), false, "別的職缺");
    assert.equal(await raw(...ins("scores", { tenant_id: A.tenant, interview_id: A.i2, account_id: A.me.iv1, skill_id: A.other.skills[0], score: 3, reason: "" })), false);
    assert.equal(await raw(...ai({ skill_id: A.other.skills[0] })), false);
    assert.equal(await raw(...ai({ standard_id: A.other.id })), false);
  });

  test("interviews、lines 的值只能是約定的那幾種", async () => {
    for (const [mode, ok] of [["room", true], ["call", true], ["manual", true], ["video", false]] as const)
      assert.equal(await raw(...ins("interviews", { tenant_id: A.tenant, candidate_id: A.c1, standard_id: A.std.id, mode })), ok, mode);
    assert.equal(await raw("interviews", "update iv.interviews set status = 'paused' where id = $1", [A.i2]), false);
    for (const [speaker, ok] of [["candidate", true], ["interviewer", true], ["unknown", true], ["ai", false]] as const)
      assert.equal(await raw(...line({ speaker })), ok, speaker);
  });

  test("client_id 重送不重複；同一場內唯一，別場可以同號", async () => {
    const client = randomUUID();
    const send = () => as(A.who("iv1"), (q) => q(`insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms)
      values ($1, $2, $3, 'candidate', '重送的句子', 0, 1) on conflict (interview_id, client_id) do nothing`, [A.tenant, A.i2, client]), on);
    await Promise.all([send(), send(), send()]);
    await send();
    assert.equal((await sys("select count(*)::int as n from iv.lines where interview_id = $1 and client_id = $2", [A.i2, client]))[0]!.n, 1);
    const other = await add("interviews", { tenant_id: A.tenant, candidate_id: A.c1, standard_id: A.std.id, mode: "room", status: "live", started_at: new Date() });
    assert.equal(await raw(...line({ interview_id: other.id, client_id: client })), true);
    const [, sql, params] = line({ client_id: client });
    await assert.rejects(sys(sql, params), { code: "23505" });
  });
});

describe("資料表：scores、decisions、只加不改", () => {
  test("分數 1–5 或 null", async () => {
    for (const [score, ok] of [[1, true], [5, true], [null, true], [0, false], [6, false]] as const)
      assert.equal(await raw(...ins("scores", { tenant_id: A.tenant, interview_id: A.i2, account_id: A.me.iv1, skill_id: A.std.skills[0], score, reason: "" })), ok, `${score}`);
  });

  test("交出的分數直接用 SQL 也改不了、刪不了、收不回；本人也不行", async () => {
    for (const set of ["score = 1", "score = null", "reason = '改'", "submitted_at = null", "submitted_at = now() + interval '1 day'"]) {
      const sql = `update iv.scores set ${set} where id = $1`;
      assert.equal(await raw("scores", sql, [A.scoreOf.iv10]), false, set);
      assert.equal(await writes(A.who("iv1"), "scores", sql, [A.scoreOf.iv10]), false, `iv1: ${set}`);
    }
    assert.equal(await raw("scores", "delete from iv.scores where id = $1", [A.scoreOf.iv10]), false);
    assert.equal(await raw("scores", "update iv.scores set score = 5 where id = $1", [A.halfDraft]), true, "草稿可改");
  });

  test("付款紀錄直接用 SQL 也刪不了、清不掉；下單內容與綠界給的編號改不了；帳連不到別家的訂單", async () => {
    for (const table of ["pay_orders", "pay_invoices"]) {
      assert.equal(await raw(table, `delete from iv.${table} where tenant_id = $1`, [A.tenant]), false, `${table} 刪`);
      assert.equal(await raw(table, `truncate iv.${table} cascade`), false, `${table} 清空`);
    }
    for (const set of ["plan = 'pack60'", "credits = 60", "amount = 1", "tax_id = '90000001x'", "buyer_name = '別人'", "trade_no = 'X'", "ecpay_no = 'X'", "auth_no = '2'", "created_at = now()"]) assert.equal(await takes("pay_orders", `update iv.pay_orders set ${set} where id = $1`, [A.order]), false, set);
    for (const set of ["relate_no = 'X'", "number = 'ZZ00000002'", "issued_at = now() + interval '1 day'"]) assert.equal(await takes("pay_invoices", `update iv.pay_invoices set ${set} where order_id = $1`, [A.order]), false, set);
    await sys("update iv.pay_orders set closings = closings || '[{\"result\":\"refunded\",\"reason\":\"一\"}]' where id = $1", [A.order]);
    for (const set of ["closings = '[]'", "closings = jsonb_set(closings, '{0,reason}', '\"二\"')", "closings = '[{\"reason\":\"插隊\"}]' || closings"]) assert.equal(await takes("pay_orders", `update iv.pay_orders set ${set} where id = $1`, [A.order]), false, set);
    for (const [name, v] of [["第二筆購買", { kind: "purchase", amount: 20 }], ["沒在退款就收回", { kind: "refund", amount: -20 }], ["憑空加回來", { kind: "refund", amount: 20 }]] as const)
      assert.equal(await takes(...ins("quota_ledger", { tenant_id: A.tenant, order_id: A.order, ...v })), false, name);
    assert.equal(await takes(...ins("quota_ledger", { tenant_id: B.tenant, order_id: A.order, kind: "purchase", amount: 20 })), false, "別家的訂單");
  });

  test("consents、decisions、quota_ledger、audit 直接用 SQL 也改不了、刪不了、清不掉", async () => {
    for (const [table, set] of [["consents", "granted = not granted"], ["decisions", "reason = '事後改寫的理由'"], ["quota_ledger", "amount = 99"], ["audit", "action = 'x'"]] as const) {
      assert.equal(await raw(table, `update iv.${table} set ${set} where tenant_id = $1`, [A.tenant]), false, `${table} 改`);
      assert.equal(await raw(table, `delete from iv.${table} where tenant_id = $1`, [A.tenant]), false, `${table} 刪`);
      if (table !== "audit") assert.equal(await raw(table, `truncate iv.${table}`), false, `${table} 清空`);
    }
  });

  const decide = (v: Record<string, unknown>) => ins("decisions", { tenant_id: A.tenant, candidate_id: A.c1, decided_by: A.me.lead, decision: "no", reason: "缺少帶人經驗", previous_id: A.decision, ...v });

  test("決定一定有人與理由（至少 5 個字）", async () => {
    const d = (v: Record<string, unknown>) => writes(A.who("lead"), ...decide(v));
    for (const x of ["hire", "again", "no"]) assert.equal(await d({ decision: x }), true, x);
    assert.equal(await d({ reason: "五個字剛好" }), true);
    for (const bad of [{ reason: "四個字喔" }, { reason: "" }, { reason: "  好　　  " }, { reason: "   ab   " }, { decision: "maybe" }]) assert.equal(await d(bad), false, JSON.stringify(bad));
    for (const bad of [{ reason: null }, { decided_by: null }]) {
      const [, sql, params] = decide(bad);
      await assert.rejects(as(A.who("lead"), (q) => q(sql, params), on), JSON.stringify(bad));
    }
  });

  test("署名只能是自己：決定的人、覆核處理人都不能填別人", async () => {
    const lead = A.who("lead");
    for (const n of ["lead2", "iv1", "admin", "gonelead"] as const) {
      const stmt = decide({ decided_by: A.me[n] });
      assert.equal(await writes(lead, ...stmt), false, `決定署名 ${n}`);
      assert.equal(await raw(...stmt, lead), false, `決定署名 ${n}（直接 SQL）`);
    }
    const handle = (by: string) => writes(lead, "requests", "update iv.requests set handled_by = $2, result = 'x' where id = $1", [A.request, by]);
    assert.equal(await handle(A.me.lead), true);
    assert.equal(await handle(A.me.lead2), false);
  });

  test("沒有任何非本人的路徑能寫決定：排程、系統、別人代寫、停用或別的負責人", async () => {
    const stmt = (decided_by: string) => decide({ decided_by, reason: "系統自動淘汰" });
    assert.equal(await writes(A.who("lead"), ...stmt(A.me.lead)), true, "本人從網站（對照）");
    assert.equal(await raw(...stmt(A.me.lead), A.who("lead")), false, "排程或腳本填了負責人的帳號");
    assert.equal(await raw(...stmt(A.me.lead)), false, "沒有登入身分的系統");
    assert.equal(await raw(...stmt(A.me.lead), { me: null, tenant: A.tenant }), false, "只帶公司的排程");
    for (const n of ["iv1", "admin", "lead2"] as const) assert.equal(await raw(...stmt(A.me.lead), A.who(n)), false, `${n} 代寫`);
    for (const n of ["iv1", "admin", "lead2", "gonelead"] as const) assert.equal(await raw(...stmt(A.me[n]), A.who(n)), false, `${n} 沒有權限決定`);
  });
});

describe("資料表：quota_ledger、ai_usage", () => {
  test("同一場的第二筆帳被唯一限制擋下（真的同時寫在 parallel.test.ts）", async () => {
    const fresh = (await add("interviews", { tenant_id: A.tenant, candidate_id: A.c1, standard_id: A.std.id, mode: "room" })).id;
    const use = () => sys("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values ($1, 'use', -1, $2)", [A.tenant, fresh]);
    const count = async () => (await sys("select count(*)::int as n from iv.quota_ledger where interview_id = $1", [fresh]))[0]!.n as number;
    const got = await Promise.allSettled([use(), use(), use(), use(), use()]);
    assert.equal(got.filter((r) => r.status === "fulfilled").length, 1);
    for (const r of got) if (r.status === "rejected") assert.equal((r.reason as any).code, "23505");
    assert.equal(await count(), 1);
  });

  test("帳的種類只有四種；上限是公司的欄位，網站的身分改不了", async () => {
    assert.equal(await raw(...ins("quota_ledger", { tenant_id: A.tenant, kind: "purchase", amount: 1 })), true);
    await assert.rejects(sys("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', 1)", [A.tenant]), /quota_ledger_one_trial/, "試用已經有一筆，不能再送");
    assert.equal(await raw(...ins("quota_ledger", { tenant_id: A.tenant, kind: "gift", amount: 1 })), false);
    assert.equal(Number((await sys("select ai_limit_micro_usd as n from iv.tenants where id = $1", [A.tenant]))[0]!.n), 20_000_000, "預設 20 美元");
    for (const n of ["admin", "lead"] as const)
      assert.equal(await writes(A.who(n), "tenants", "update iv.tenants set ai_limit_micro_usd = 999999999 where id = $1", [A.tenant]), false, n);
  });

  test("add_ai_usage 記到自己公司、台灣日期（不看連線時區），超過上限也照記", async () => {
    const s = await shop(0);
    await as(s.iv, async (q) => {
      // 和台北差 19 小時的時區
      await q("set local timezone = 'Pacific/Pago_Pago'");
      await q("select iv.add_ai_usage('resume', 30000000)");
      await q("select iv.add_ai_usage('score', 5)");
    }, on);
    const rows = await sys("select purpose, micro_usd::int as m, day = (now() at time zone 'Asia/Taipei')::date as today from iv.ai_usage where tenant_id = $1 order by micro_usd", [s.tenant]);
    assert.deepEqual(rows.map((r) => [r.purpose, r.m, r.today]), [["score", 5, true], ["resume", 30000000, true]]);
  });
});

describe("每一個帶 tenant_id 的外鍵都不能連到別家公司", () => {
  test("目錄檢查：有 tenant_id 的表互相參照時，外鍵兩邊都帶 tenant_id", async () => {
    const fks = await sys(`select c.conrelid::regclass::text as t, c.confrelid::regclass::text as f,
        array(select a.attname::text from unnest(c.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by i) as cols,
        array(select a.attname::text from unnest(c.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n order by i) as refs
      from pg_constraint c where c.contype = 'f' and c.connamespace = 'iv'::regnamespace`);
    const tenanted = new Set((await sys("select 'iv.' || table_name as t from information_schema.columns where table_schema = 'iv' and column_name = 'tenant_id'")).map((r) => r.t));
    const fresh = new Set(fks.map((k) => (k.t as string).replace("iv.", "")).filter((t) => NEW.includes(t)));
    for (const t of NEW.filter((t) => t !== "ai_usage")) assert.ok(fresh.has(t), `${t} 要有外鍵`);
    for (const k of fks) if (tenanted.has(k.t) && tenanted.has(k.f)) {
      const i = k.cols.indexOf("tenant_id");
      assert.ok(i >= 0 && k.refs[i] === "tenant_id", `${k.t} (${k.cols}) → ${k.f} (${k.refs})`);
    }
  });

  // 每一條參照：自己公司的值寫得進（證明這句 SQL 沒問題），換成甲公司的值就寫不進
  type Make = (w: World) => Record<string, unknown>;
  type Ref = [string, string, Make, (w: World) => unknown];
  const t = (w: World, v: Record<string, unknown>) => ({ tenant_id: w.tenant, ...v });
  const invite: Make = (w) => t(w, { candidate_id: w.c4, notice_id: w.notice, token_hash: sha(w.tag + "ref") });
  const interview: Make = (w) => t(w, { candidate_id: w.c1, standard_id: w.std.id, mode: "room" });
  const consent: Make = (w) => t(w, { candidate_id: w.c1, item: "keep", granted: true, notice_id: w.notice });
  const line: Make = (w) => t(w, { interview_id: w.i2, client_id: randomUUID(), speaker: "candidate", text: "x", start_ms: 0, end_ms: 1 });
  const score: Make = (w) => t(w, { interview_id: w.i2, account_id: w.me.iv1, skill_id: w.std.skills[0], score: 3, reason: "" });
  const ai: Make = (w) => t(w, { interview_id: w.i2, skill_id: w.std.skills[0], standard_id: w.std.id, score: null, reason: "", line_ids: [], model: "x" });
  const decision: Make = (w) => t(w, { candidate_id: w.c1, decided_by: w.me.lead, decision: "no", reason: "缺少帶人經驗", previous_id: w.decision });
  const request: Make = (w) => t(w, { candidate_id: w.c1, kind: "review", body: "x" });
  const assignment: Make = (w) => t(w, { candidate_id: w.c4, account_id: w.me.idle });
  const REFS: Ref[] = [
    ["standards", "job_id", (w) => t(w, { job_id: w.job, version: 60 }), (w) => w.job],
    ["skills", "standard_id", (w) => t(w, { ...skillRow(w.draft.id), position: 7 }), (w) => w.draft.id],
    ["candidates", "job_id", (w) => t(w, { job_id: w.job, name: "n", email: "n@example.com" }), (w) => w.job],
    ["resumes", "candidate_id", (w) => t(w, { candidate_id: w.c4, body: "x", follow_ups: "[]" }), (w) => w.c4],
    ["invites", "candidate_id", invite, (w) => w.c4],
    ["invites", "notice_id", invite, (w) => w.notice],
    ["consents", "candidate_id", consent, (w) => w.c1],
    ["consents", "notice_id", consent, (w) => w.notice],
    ["requests", "candidate_id", request, (w) => w.c1],
    ["requests", "handled_by", (w) => ({ ...request(w), handled_by: w.me.lead }), (w) => w.me.lead],
    ["interviews", "candidate_id", interview, (w) => w.c1],
    ["interviews", "standard_id", interview, (w) => w.std.id],
    ["assignments", "candidate_id", assignment, (w) => w.c4],
    ["assignments", "account_id", assignment, (w) => w.me.idle],
    ["lines", "interview_id", line, (w) => w.i2],
    ["lines", "edited_by", (w) => ({ ...line(w), edited_by: w.me.iv1 }), (w) => w.me.iv1],
    ["scores", "interview_id", score, (w) => w.i2],
    ["scores", "account_id", score, (w) => w.me.iv1],
    ["scores", "skill_id", score, (w) => w.std.skills[0]],
    ["ai_scores", "interview_id", ai, (w) => w.i2],
    ["ai_scores", "skill_id", ai, (w) => w.std.skills[0]],
    ["ai_scores", "standard_id", ai, (w) => w.std.id],
    ["decisions", "candidate_id", decision, (w) => w.c1],
    ["decisions", "previous_id", decision, (w) => w.decision],
    ["closings", "candidate_id", (w) => t(w, { job_id: w.job, candidate_id: w.c4 }), (w) => w.c4],
    ["closings", "job_id", (w) => t(w, { job_id: w.job, candidate_id: w.c4 }), (w) => w.job],
    ["devices", "account_id", (w) => t(w, { account_id: w.me.idle, token_hash: sha(w.tag + "refdev") }), (w) => w.me.idle],
    ["quota_ledger", "interview_id", (w) => t(w, { kind: "use", amount: -1, interview_id: w.i3 }), (w) => w.i3],
    ["pay_orders", "created_by", (w) => t(w, { ...orderRow(w.me.admin), trade_no: "REF1" }), (w) => w.me.admin],
    ["recorders", "interview_id", (w) => t(w, { interview_id: w.i2, device_id: w.device }), (w) => w.i3],
    ["recorders", "device_id", (w) => t(w, { interview_id: w.i2, device_id: w.device }), (w) => w.device]
  ];
  for (const [table, column, row, theirs] of REFS) test(`${table}.${column}`, async () => {
    // 乙公司的負責人身分；直接用擁有者寫，只看資料庫的規則本身。決定只收網站身分，所以用網站身分寫
    const who = B.who("lead"), role = table === "decisions";
    assert.equal(await writes(who, ...ins(table, row(B)), role), true, "自己公司寫得進");
    assert.equal(await writes(who, ...ins(table, { ...row(B), [column]: theirs(A) }), role), false, "寫進了指向甲公司的值");
  });
});

/** 寫得進回 true；被任何限制擋下回 false。成功也會還原。 */
const takes = (...stmt: Parameters<typeof raw>) => raw(...stmt).catch(() => false);
/** 剛好被資料庫的規則擋下，不是打錯欄位之類的錯 */
const ruled = (e: any) => ["P0001", "23514", "23502", "23505"].includes(e.code);

describe("resumes.follow_ups：jsonb 的 [{ask, quote}]", () => {
  const item = { ask: "帶過幾個人？", quote: "帶領門市團隊" };
  const long = (n: number) => "字".repeat(n);
  const GOOD: [string, unknown][] = [
    ["空陣列", []], ["一筆", [item]], ["quote 是 null", [{ ask: "問", quote: null }]], ["剛好 500 字", [{ ask: long(500), quote: long(500) }]], ["剛好 30 筆", Array(30).fill(item)]
  ];
  const BAD: [string, unknown][] = [
    ["物件", {}], ["單一筆沒包陣列", item], ["字串", "帶人規模"], ["數字", 1], ["JSON null", null], ["元素是字串", ["帶人規模"]], ["元素是 null", [null]], ["元素是陣列", [[]]],
    ["31 筆", Array(31).fill(item)], ["空的 ask", [{ ask: "", quote: null }]], ["沒有 ask", [{ quote: null }]], ["ask 是 null", [{ ask: null, quote: null }]],
    ["ask 是數字", [{ ask: 1, quote: null }]], ["ask 是陣列", [{ ask: ["問"], quote: null }]], ["ask 501 字", [{ ask: long(501), quote: null }]],
    ["quote 501 字", [{ ask: "問", quote: long(501) }]], ["quote 是數字", [{ ask: "問", quote: 1 }]], ["quote 是布林", [{ ask: "問", quote: false }]],
    ["quote 是物件", [{ ask: "問", quote: {} }]], ["quote 是陣列", [{ ask: "問", quote: [] }]],
    ["ask 只有半形空白", [{ ask: "   ", quote: null }]], ["ask 只有換行與 tab", [{ ask: "\n\t\r\n", quote: null }]], ["ask 只有全形空白", [{ ask: "\u3000\u3000", quote: null }]],
    ["沒有 quote 這個 key", [{ ask: "問" }]], ["第二筆沒有 quote", [item, { ask: "問" }]], ["多一個欄位", [{ ...item, note: "x" }]], ["第二筆不合格", [item, { ask: "", quote: null }]]
  ];
  const insert = (v: unknown) => ins("resumes", { tenant_id: A.tenant, candidate_id: A.c4, body: "x", follow_ups: JSON.stringify(v) });
  const update = (v: unknown) => writes(A.who("lead"), "resumes", "update iv.resumes set follow_ups = $2 where candidate_id = $1", [A.c1, JSON.stringify(v)]).catch(() => false);

  test("合格的形狀：新增與網站身分修改都寫得進", async () => {
    for (const [name, v] of GOOD) {
      assert.equal(await takes(...insert(v)), true, `新增：${name}`);
      assert.equal(await update(v), true, `修改：${name}`);
    }
  });

  test("不合格的形狀：新增與修改都寫不進", async () => {
    // 對照：欄位真的收得下合格的，下面的被拒才算數
    assert.equal(await takes(...insert([item])), true);
    for (const [name, v] of BAD) {
      assert.equal(await takes(...insert(v)), false, `新增：${name}`);
      assert.equal(await update(v), false, `修改：${name}`);
    }
    assert.equal(await takes(...ins("resumes", { tenant_id: A.tenant, candidate_id: A.c4, body: "x", follow_ups: null })), false, "SQL null");
  });

  test("沒給就是空陣列", async () => {
    const s = await shop(0);
    const x = await s.planned();
    await add("resumes", { tenant_id: s.tenant, candidate_id: x.c, body: "x" });
    assert.equal((await sys("select follow_ups::text as f from iv.resumes where candidate_id = $1", [x.c]))[0]!.f, "[]");
  });
});

describe("notices.contact_email：必填，發布後不可改", () => {
  const notice = (extra: Record<string, unknown>) => ins("notices", { tenant_id: A.tenant, version: 50, body: "告知", backup_days: 7, ...extra });
  const BLANK: [string, Record<string, unknown>][] = [["沒給", {}], ["null", { contact_email: null }], ["空字串", { contact_email: "" }], ["只有空白", { contact_email: " \u3000 " }], ["不是 Email", { contact_email: "請洽人資" }]];

  test("沒填或不是 Email 不能建立，草稿也不能改成空的", async () => {
    assert.equal(await takes(...notice({ contact_email: "hr@example.com" })), true, "對照");
    for (const [name, extra] of BLANK) {
      assert.equal(await takes(...notice(extra)), false, name);
      if (name !== "沒給")
        assert.equal(await takes("notices", "update iv.notices set contact_email = $2 where id = $1", [A.draftNotice, extra.contact_email]), false, `改草稿：${name}`);
    }
  });

  test("發布後連資料庫擁有者都改不了；草稿改得了，改完能發布", async () => {
    assert.equal(await takes("notices", "update iv.notices set contact_email = 'x@example.com' where id = $1", [A.notice]), false);
    assert.equal(await takes("notices", "update iv.notices set contact_email = 'x@example.com', published_at = now() where id = $1", [A.draftNotice]), true);
  });
});

/** 應徵者用連結提出要求，回傳那一筆的 id */
const request = async (token: string, kind: string, body: string | null) => (await open("select iv.invite_request($1, $2, $3) as id", [token, kind, body]))[0]!.id as string;
const rows = (c: string) => sys("select id, kind, body from iv.requests where candidate_id = $1 order by created_at, id", [c]);
const handle = (s: Shop, id: string) => as(s.lead, (q) => q("update iv.requests set handled_by = $2, result = '已處理' where id = $1", [id, s.lead.me]), on);
async function applicant(s?: Shop) {
  s ??= await shop(2);
  const x = await s.planned();
  return { s, x, token: await linkFor(s, x.c) };
}

describe("iv.invite_request：刪除要求與重複的要求", () => {
  test("種類只有 correct、review、delete，回傳那一筆的 id", async () => {
    const { x, token } = await applicant();
    const ids = [];
    for (const kind of ["correct", "review", "delete"]) ids.push(await request(token, kind, "內容"));
    assert.deepEqual((await rows(x.c)).map((r) => r.id).sort(), [...ids].sort());
    for (const kind of ["correction", "complain", ""]) await assert.rejects(request(token, kind, "內容"), ruled, kind);
    assert.equal((await rows(x.c)).length, 3);
  });

  test("delete 可以不寫內容；correct、review 一定要寫", async () => {
    const s = await shop(0);
    for (const body of ["", "  ", null]) {
      const { x, token } = await applicant(s);
      const id = await request(token, "delete", body);
      assert.deepEqual((await rows(x.c)).map((r) => r.id), [id], JSON.stringify(body));
    }
    const { x, token } = await applicant(s);
    for (const kind of ["correct", "review"]) for (const body of ["", "  ", "\n\t", null]) await assert.rejects(request(token, kind, body), ruled, `${kind} ${JSON.stringify(body)}`);
    assert.equal((await rows(x.c)).length, 0);
  });

  test("種類與去掉前後空白的內容和未處理的某一筆相同：回同一筆，不多一筆（換連結也一樣）", async () => {
    const { s, x, token } = await applicant();
    const first = await request(token, "correct", "年資寫錯了");
    const other = await linkFor(s, x.c);
    for (const [t, body] of [[token, "年資寫錯了"], [token, "  年資寫錯了  "], [token, "\n\t年資寫錯了\r\n"], [token, "\u3000年資寫錯了\u3000"], [other, "年資寫錯了"]] as const)
      assert.equal(await request(t, "correct", body), first, JSON.stringify(body));
    assert.equal((await rows(x.c)).length, 1);
    const more = [await request(token, "review", "年資寫錯了"), await request(token, "correct", "年資寫錯了。"), await request(token, "correct", "年資 寫錯了")];
    assert.equal(new Set([first, ...more]).size, 4, "種類或內容不同就是新的一筆");
    const another = await applicant(s);
    assert.notEqual(await request(another.token, "correct", "年資寫錯了"), first, "別的應徵者的不算重複");
  });

  test("處理過之後可以再送，是新的一筆；之後重送回新的那一筆", async () => {
    const { s, x, token } = await applicant();
    const first = await request(token, "review", "請覆核");
    await handle(s, first);
    const second = await request(token, "review", "請覆核");
    assert.notEqual(second, first);
    assert.equal(await request(token, "review", "請覆核"), second);
    assert.equal((await rows(x.c)).length, 2);
  });

  test("未處理的 delete 最多一筆；處理後可以再提", async () => {
    const { s, x, token } = await applicant();
    const first = await request(token, "delete", "");
    assert.equal(await request(token, "delete", ""), first);
    // 內容不同也回原本那一筆：不多一筆，也不改原本的內容
    for (const body of ["請全部刪掉", null]) assert.equal(await request(token, "delete", body), first, JSON.stringify(body));
    assert.deepEqual((await rows(x.c)).map((r) => [r.id, r.body ?? ""]), [[first, ""]]);
    await handle(s, first);
    assert.notEqual(await request(token, "delete", ""), first);
    assert.equal((await rows(x.c)).length, 2);
  });

  test("滿 20 筆時重送既有的仍回同一筆；新的內容才被拒", async () => {
    const { x, token } = await applicant();
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push(await request(token, "correct", `第 ${i} 點`));
    assert.equal(await request(token, "correct", "第 3 點"), ids[3]);
    assert.equal(await request(token, "correct", " 第 19 點 "), ids[19]);
    await assert.rejects(request(token, "correct", "第 20 點"), { code: "P0001", message: "too_many_requests" });
    assert.equal((await rows(x.c)).length, 20);
  });

  test("滿 20 筆時仍提得出 delete，之後其他種類照樣被擋", async () => {
    const { x, token } = await applicant();
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push(await request(token, "correct", `第 ${i} 點`));
    const del = await request(token, "delete", "請刪除我的資料");
    assert.ok(!ids.includes(del));
    assert.equal((await rows(x.c)).length, 21);
    for (const kind of ["correct", "review"]) await assert.rejects(request(token, kind, "再一件"), { code: "P0001", message: "too_many_requests" }, kind);
    assert.equal(await request(token, "correct", "第 3 點"), ids[3]);
    assert.equal(await request(token, "delete", "換個說法"), del);
    assert.equal((await rows(x.c)).length, 21);
  });

  test("提出刪除、負責人標示處理完，都不會自動刪任何東西", async () => {
    const { s, x, token } = await applicant();
    await s.start(x.id, "room");
    await s.say(x.id);
    await s.scoreAll(x.id, s.iv);
    await add("resumes", { tenant_id: s.tenant, candidate_id: x.c, body: "履歷" });
    const kept = async () => [
      await count("resumes", "candidate_id", x.c), await count("consents", "candidate_id", x.c), await count("invites", "candidate_id", x.c),
      await count("assignments", "candidate_id", x.c), await count("interviews", "candidate_id", x.c), await count("lines", "interview_id", x.id),
      await count("scores", "interview_id", x.id), (await sys("select status from iv.candidates where id = $1", [x.c]))[0]?.status
    ];
    const was = await kept();
    const id = await request(token, "delete", null);
    assert.deepEqual(await kept(), was);
    await handle(s, id);
    assert.deepEqual(await kept(), was);
    assert.equal((await open("select * from iv.invite_view($1)", [token])).length, 1, "連結照常");
  });
});

describe("iv.invite_view：讓應徵者知道是誰在蒐集資料", () => {
  const view = async (token: string) => (await open("select * from iv.invite_view($1)", [token]))[0]!;

  test("公司名稱、職缺名稱、聯絡 Email、到期時間，都是自己這條連結的", async () => {
    for (const [w, c, title, tag] of [[A, "c1", "門市主管", "a"], [A, "c2", "會計", "a"], [B, "c1", "門市主管", "b"]] as const) {
      const token = randomUUID() + randomUUID();
      await add("invites", { tenant_id: w.tenant, candidate_id: w[c], notice_id: w.notice, token_hash: sha(token) });
      const v = await view(token);
      const [want] = await sys("select t.name, i.expires_at from iv.invites i join iv.tenants t on t.id = i.tenant_id where i.token_hash = $1", [sha(token)]);
      assert.deepEqual([v.company_name, v.job_title, v.contact_email], [want!.name, title, `hr-${tag}@example.com`], `${tag} ${c}`);
      assert.equal(new Date(v.expires_at).getTime(), new Date(want!.expires_at).getTime());
    }
  });

  test("聯絡 Email 是連結所用那一版告知的，不是最新版的", async () => {
    const { s, x, token } = await applicant();
    const next = (await add("notices", { tenant_id: s.tenant, version: 2, body: "新告知", backup_days: 7, contact_email: "new-hr@shop.example.com" })).id;
    await sys("update iv.notices set published_at = now() where id = $1", [next]);
    assert.equal((await view(token)).contact_email, "hr@shop.example.com");
    const later = randomUUID() + randomUUID();
    await add("invites", { tenant_id: s.tenant, candidate_id: x.c, notice_id: next, token_hash: sha(later) });
    assert.equal((await view(later)).contact_email, "new-hr@shop.example.com");
  });
});

describe("稽核不含聯絡 Email、追問與要求的內容", () => {
  test("網站身分寫入與修改這些欄位後，稽核裡找不到任何一段", async () => {
    const { s, x, token } = await applicant();
    const secret = ["contact-9q@example.com", "moved-7z@example.com", "追問秘密甲", "原句秘密乙", "刪除理由秘密丙", "更正秘密丁"];
    await add("notices", { tenant_id: s.tenant, version: 2, body: "草稿", backup_days: 7, contact_email: "first@example.com" }, s.admin);
    await as(s.admin, (q) => q("update iv.notices set contact_email = $2 where tenant_id = $1 and version = 2", [s.tenant, secret[0]]), on);
    await as(s.lead, (q) => q("update iv.candidates set email = $2 where id = $1", [x.c, secret[1]]), on);
    await add("resumes", { tenant_id: s.tenant, candidate_id: x.c, body: "x" }, s.lead);
    await as(s.lead, (q) => q("update iv.resumes set follow_ups = $2 where candidate_id = $1", [x.c, JSON.stringify([{ ask: secret[2], quote: secret[3] }])]), on);
    await handle(s, await request(token, "delete", secret[4]!));
    await request(token, "correct", secret[5]!);
    const log = await sys("select actor, action, target, detail from iv.audit where tenant_id = $1", [s.tenant]);
    for (const action of ["notices.update", "candidates.update", "resumes.update", "requests.insert", "requests.update"]) assert.ok(log.some((r) => r.action === action), action);
    const text = JSON.stringify(log);
    for (const v of secret) assert.ok(!text.includes(v), v);
  });
});

describe("刪除應徵者", () => {
  test("履歷、逐字稿、分數、同意一起刪掉；全部資料表找不到姓名、Email、內容；稽核與帳還在", async () => {
    const t = { tenant_id: A.tenant };
    const secrets = { name: "刪測甲乙丙", email: "erase-7f3q@example.com", resume: "履歷秘密段ZK77", line: "逐字稿秘密句QX91", note: "追問秘密PP12" };
    const c = (await add("candidates", { ...t, job_id: A.job, name: secrets.name, email: secrets.email })).id as string;
    await add("resumes", { ...t, candidate_id: c, body: secrets.resume, follow_ups: JSON.stringify([{ ask: secrets.note, quote: secrets.resume }]) });
    const token = randomUUID() + randomUUID();
    await add("invites", { ...t, candidate_id: c, notice_id: A.notice, token_hash: sha(token) });
    for (const item of ["transcript", "ai_score", "keep"]) await add("consents", { ...t, candidate_id: c, item, granted: true, notice_id: A.notice });
    await add("requests", { ...t, candidate_id: c, kind: "correct", body: `我是${secrets.name}`, handled_by: A.me.lead, result: `已改 ${secrets.email}` });
    await add("assignments", { ...t, candidate_id: c, account_id: A.me.iv1 });
    const i = (await add("interviews", { ...t, candidate_id: c, standard_id: A.std.id, mode: "room", status: "ended", started_at: new Date() })).id as string;
    const l =(await add("lines", { ...t, interview_id: i, client_id: randomUUID(), speaker: "candidate", text: secrets.line, start_ms: 0, end_ms: 1 })).id as string;
    for (const skill_id of A.std.skills) await add("scores", { ...t, interview_id: i, account_id: A.me.iv1, skill_id, score: 3, reason: `${secrets.name}：${secrets.line}`, submitted_at: new Date() });
    await add("ai_scores", { ...t, interview_id: i, skill_id: A.std.skills[0], standard_id: A.std.id, score: 4, reason: secrets.line, line_ids: [l], model: "fake" });
    await add("decisions", { ...t, candidate_id: c, decided_by: A.me.lead, decision: "no", reason: `${secrets.name} 經驗不足` }, A.who("lead"));
    // 結案的職缺要和應徵者的一致
    assert.equal(await raw(...ins("closings", { ...t, job_id: A.job2, candidate_id: c })), false);
    await add("closings", { ...t, job_id: A.job, candidate_id: c });
    await sys("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values ($1, 'use', -1, $2) on conflict (interview_id) do nothing", [A.tenant, i]);
    const emptied = async () => (await sys("select job_id, closed_at from iv.closings where tenant_id = $1 and candidate_id is null", [A.tenant]));
    assert.equal((await emptied()).length, 0);

    await as(A.who("lead"), erase(c), on);

    const kept = await emptied();
    assert.deepEqual(kept.map((r) => [r.job_id, !!r.closed_at]), [[A.job, true]], "結案紀錄留公司、職缺、時間，應徵者清空");
    assert.ok(await reads(A.who("lead"), "select 1 from iv.closings where candidate_id is null"), "負責人還看得到");
    for (const n of ["admin", "lead2", "iv1"] as const) assert.equal(await reads(A.who(n), "select 1 from iv.closings where candidate_id is null"), false, n);

    const tables = (await sys("select relname as t from pg_class where relnamespace = 'iv'::regnamespace and relkind in ('r','p','m')")).map((r) => r.t);
    for (const table of tables) for (const [kind, secret] of Object.entries(secrets))
      assert.equal((await sys(`select count(*)::int as n from iv.${table} x where position($1 in x::text) > 0`, [secret]))[0]!.n, 0, `${table} 還有 ${kind}`);
    const gone: [string, string, string][] = [
      ["candidates", "id", c], ["resumes", "candidate_id", c], ["invites", "candidate_id", c], ["consents", "candidate_id", c],
      ["requests", "candidate_id", c], ["interviews", "candidate_id", c], ["assignments", "candidate_id", c], ["decisions", "candidate_id", c],
      ["lines", "interview_id", i], ["scores", "interview_id", i], ["ai_scores", "interview_id", i]
    ];
    for (const [table, column, value] of gone)
      assert.equal((await sys(`select count(*)::int as n from iv.${table} where ${column} = $1`, [value]))[0]!.n, 0, table);
    assert.deepEqual(await as(NOBODY, (q) => q("select * from iv.invite_view($1)", [token]), on), []);
    const log = await sys("select actor, action, at from iv.audit where action = 'candidates.delete' and actor = $1", [A.me.lead]);
    assert.ok(log.length > 0 && log[0]!.at, "稽核留著刪除的時間與動作");
    assert.equal((await sys("select count(*)::int as n from iv.quota_ledger where interview_id = $1", [i]))[0]!.n, 1, "帳不跟著刪");
  });

  test("稽核裡沒有任何應徵者資料與面試內容", async () => {
    const log = JSON.stringify(await sys("select target, detail, action from iv.audit"));
    for (const s of ["a應徵者", "@example.com", "我帶過八個人", "五年門市經驗", "想再確認排班經驗", "有實例", "請人工覆核"]) assert.ok(!log.includes(s), s);
    assert.ok(log.includes("lines.insert"));
  });
});

describe("哪一筆同意算數（0004）", () => {
  const ITEMS = ["transcript", "ai_score", "keep"] as const;
  /** 發布新版告知（不發連結） */
  const publish = async (s: Shop, version: number) => {
    const id = (await add("notices", { tenant_id: s.tenant, version, body: `告知第 ${version} 版`, backup_days: 7, contact_email: "hr@shop.example.com" })).id as string;
    await sys("update iv.notices set published_at = now() where id = $1", [id]);
    return id;
  };
  /** 由負責人用網站身分發連結 */
  const invite = async (s: Shop, c: string, notice_id: string, who: Who = s.lead) => {
    const token = randomUUID() + randomUUID();
    const [, sql, params] = ins("invites", { tenant_id: s.tenant, candidate_id: c, notice_id, token_hash: sha(token) });
    await as(who, (q) => q(sql, params), on);
    return token;
  };
  const list = async (token: string) => (await open("select * from iv.invite_consents($1)", [token])) as { item: string; granted: boolean; id: string | null; current: boolean }[];
  const one = async (token: string, item: string) => (await list(token)).find((r) => r.item === item)!;
  const send = (token: string, item: string, granted: boolean, seen: string | null) => open("select iv.invite_consent($1, $2, $3, $4)", [token, item, granted, seen]);
  /** 照畫面現在看到的那一筆選 */
  const choose = async (token: string, item: string, granted: boolean) => send(token, item, granted, (await one(token, item)).id);
  const consented = async (c: string, item: string, who?: Who) => {
    const ask = (q: Query) => q("select iv.consented($1, $2) as ok", [c, item]);
    return (await (who ? as(who, ask, on) : on.tx(ask)))[0]!.ok as boolean;
  };
  const withdraw = (s: Shop, c: string, item: string, who: Who = s.lead) => as(who, (q) => q("select iv.withdraw_for($1, $2)", [c, item]), on);
  const rows = (c: string) => count("consents", "candidate_id", c);
  async function fresh(items: string[] = []) {
    const s = await shop(5), x = await s.planned(items);
    return { s, ...x, token: await invite(s, x.c, s.notice) };
  }

  test("三個項目都有一列：還沒選過的 id 是 null；選過的帶最後一筆的 id", async () => {
    const { c, token } = await fresh();
    assert.deepEqual((await list(token)).map((r) => [r.item, r.granted, r.id, r.current]).sort(), [...ITEMS].sort().map((i) => [i, false, null, false]));
    await send(token, "keep", true, null);
    assert.deepEqual(await one(token, "keep"), { item: "keep", granted: true, id: await lastId(c, "keep"), current: true });
    assert.equal((await list(token)).length, 3);
    await choose(token, "keep", false);
    assert.deepEqual(await one(token, "keep"), { item: "keep", granted: false, id: await lastId(c, "keep"), current: true });
  });

  test("A：看到不同意 → 別處同意 → 負責人登記撤回 → 舊分頁的同意被擋（changed），沒寫入", async () => {
    for (const first of [null, false]) {
      const { s, c, token } = await fresh();
      if (first === false) await send(token, "ai_score", false, null);
      const seen = (await one(token, "ai_score")).id;
      await choose(token, "ai_score", true);
      await withdraw(s, c, "ai_score");
      const was = await rows(c);
      await assert.rejects(send(token, "ai_score", true, seen), refused("changed"));
      assert.deepEqual([await rows(c), await consented(c, "ai_score")], [was, false]);
      await choose(token, "ai_score", true); // 重新整理後看到最新的，就能同意
      assert.equal(await consented(c, "ai_score"), true);
    }
  });

  test("B：本來就不是同意時登記撤回也留一筆，舊分頁的同意因此被擋；重複登記也一樣", async () => {
    for (const first of [null, false]) {
      const { s, c, token } = await fresh();
      if (first === false) await send(token, "keep", false, null);
      const was = await rows(c);
      for (let i = 1; i <= 2; i++) {
        const seen = (await one(token, "keep")).id;
        await withdraw(s, c, "keep");
        assert.equal(await rows(c), was + i);
        assert.notEqual((await one(token, "keep")).id, seen);
        await assert.rejects(send(token, "keep", true, seen), refused("changed"));
      }
      assert.equal(await consented(c, "keep"), false);
      assert.deepEqual((await sys("select granted from iv.consents where candidate_id = $1 and item <> 'keep'", [c])), [], "別的項目不受影響");
    }
  });

  test("沒有連結的應徵者沒有同意可撤：not_found，不寫入", async () => {
    const s = await shop(0);
    const c = (await add("candidates", { tenant_id: s.tenant, job_id: s.job, name: "沒有連結", email: "n@example.com" })).id as string;
    for (const item of ITEMS) await assert.rejects(withdraw(s, c, item), refused("not_found"), item);
    assert.equal(await rows(c), 0);
    assert.equal(await consented(c, "transcript"), false);
  });

  test("C：只發布新版不影響；一發新版連結，舊版同意就不算數，開場、逐字稿、改說話者、AI 分數都停", async () => {
    const { s, id, c, token } = await fresh(["transcript", "ai_score"]);
    const waiting = (await add("interviews", { tenant_id: s.tenant, candidate_id: c, standard_id: s.standard, mode: "room" })).id as string;
    await s.start(id, "room");
    const client = randomUUID();
    await s.say(id, client);
    const v2 = await publish(s, 2);
    assert.deepEqual([await consented(c, "transcript"), await consented(c, "ai_score")], [true, true]);
    assert.equal((await one(token, "transcript")).current, true);
    await s.say(id);

    const next = await invite(s, c, v2);
    for (const who of [undefined, s.lead, s.iv]) for (const item of ["transcript", "ai_score"]) assert.equal(await consented(c, item, who), false, item);
    const no = refused("no_consent");
    await assert.rejects(s.say(id), no);
    await assert.rejects(s.start(waiting, "room"), no);
    await assert.rejects(s.aiScore(id), no);
    await assert.rejects(as(s.iv, (q) => q("select iv.set_speaker($1, $2, 'interviewer')", [id, client]), on), no);
    for (const t of [token, next]) {
      const r = await one(t, "transcript");
      assert.deepEqual([r.granted, r.current, r.id], [true, false, await lastId(c, "transcript")], "看得到選過，但不算數");
    }

    // 在新連結重選就恢復，而且只恢復選的那一項
    await choose(next, "transcript", true);
    for (const who of [undefined, s.lead, s.iv]) assert.equal(await consented(c, "transcript", who), true);
    assert.equal(await consented(c, "ai_score"), false);
    assert.equal((await one(next, "transcript")).current, true);
    await s.say(id);
    await s.start(waiting, "room");
    await assert.rejects(s.aiScore(id), no);
  });

  test("新版連結之後作廢或過期，舊版同意也不會復活", async () => {
    for (const how of ["revoked_at = now()", "created_at = now() - interval '31 days', expires_at = now() - interval '1 day'"]) {
      const { s, c } = await fresh(["transcript"]);
      const v2 = await publish(s, 2);
      await invite(s, c, v2);
      await sys(`update iv.invites set ${how} where candidate_id = $1 and notice_id = $2`, [c, v2]);
      assert.equal(await consented(c, "transcript"), false, how);
    }
  });

  test("再發同一版的連結不影響同意，兩條連結都還能選；同一個交易裡發兩版，新版的算", async () => {
    const { s, c, token } = await fresh(["transcript"]);
    const again = await invite(s, c, s.notice);
    assert.equal(await consented(c, "transcript"), true);
    await choose(token, "keep", true);
    await choose(again, "keep", false);
    await choose(token, "keep", true);
    assert.equal(await consented(c, "keep"), true);
    // 時間完全一樣
    const v2 = await publish(s, 2), t = { tenant_id: s.tenant, candidate_id: c };
    await as(s.lead, async (q) => { for (const notice_id of [s.notice, v2]) { const [, sql, params] = ins("invites", { ...t, notice_id, token_hash: sha(randomUUID()) }); await q(sql, params); } }, on);
    assert.equal(await consented(c, "transcript"), false);
  });

  test("不能再發比上次舊的版本（old_notice），上次那條作廢或過期也一樣；同一版、更新的版本可以", async () => {
    const { s, c } = await fresh(["transcript"]);
    const v2 = await publish(s, 2), v3 = await publish(s, 3);
    await invite(s, c, v2);
    const sent = () => count("invites", "candidate_id", c);
    const was = await sent();
    for (const how of ["notice_id = notice_id", "revoked_at = now()", "created_at = now() - interval '31 days', expires_at = now() - interval '1 day'"]) {
      await sys(`update iv.invites set ${how} where candidate_id = $1 and notice_id = $2`, [c, v2]);
      await assert.rejects(invite(s, c, s.notice), refused("old_notice"), how);
      assert.equal(await raw(...ins("invites", { tenant_id: s.tenant, candidate_id: c, notice_id: s.notice, token_hash: sha(randomUUID()) })), false, `${how}（直接 SQL）`);
    }
    assert.deepEqual([await sent(), await consented(c, "transcript")], [was, false], "舊版的同意不會復活");
    const again = await invite(s, c, v2); // 同一版可以再發
    await choose(again, "transcript", true);
    await invite(s, c, v2);
    assert.equal(await consented(c, "transcript"), true, "再發同一版，同意照舊");
    await invite(s, c, v3);
    await assert.rejects(invite(s, c, v2), refused("old_notice"));
    // 只看這位應徵者：別人還是可以發舊版
    const y = await s.planned();
    await invite(s, y.c, s.notice);
  });

  test("舊連結：看得到、能撤回、能提要求，不能新增同意（old_notice）；它的撤回對新版的同意也有效", async () => {
    const { s, c, token } = await fresh(["transcript"]);
    const next = await invite(s, c, await publish(s, 2));
    assert.equal((await open("select * from iv.invite_view($1)", [token]))[0]!.notice_version, 1);
    const was = await rows(c);
    for (const item of ITEMS) await assert.rejects(choose(token, item, true), refused("old_notice"), item);
    assert.equal(await rows(c), was);
    await choose(next, "transcript", true);
    assert.equal(await consented(c, "transcript"), true);
    await send(token, "transcript", false, null); // 撤回不比對 seen
    assert.equal(await consented(c, "transcript"), false);
    await open("select iv.invite_request($1, 'delete', '')", [token]);
    assert.equal(await count("requests", "candidate_id", c), 1);
  });

  test("seen 只認這位應徵者這一項的最後一筆：別人的、別項目的、較早的、亂給的、該有卻沒給的都是 changed", async () => {
    const { s, c, token } = await fresh();
    const y = await s.planned(["keep"]), other = await fresh(["keep"]);
    await choose(token, "keep", true);
    const early = await lastId(c, "keep");
    await choose(token, "keep", false);
    await choose(token, "ai_score", true);
    const was = await rows(c);
    for (const [name, seen] of [["同公司別人的", await lastId(y.c, "keep")], ["別家公司的", await lastId(other.c, "keep")], ["別項目的", await lastId(c, "ai_score")], ["較早的", early], ["亂給的", randomUUID()], ["沒給", null]] as const)
      await assert.rejects(send(token, "keep", true, seen), refused("changed"), name);
    await assert.rejects(send(token, "transcript", true, await lastId(c, "keep")), refused("changed"), "還沒選過的項目帶了 id");
    assert.equal(await rows(c), was);
    // 撤回不管 seen 是什麼都寫得進去
    for (const seen of [null, randomUUID(), early]) await send(token, "keep", false, seen);
    assert.equal(await rows(c), was + 3);
  });

  for (const status of ["closed", "disabled"]) test(`D：${status} 的應徵者不能產生連結、不能新增同意、不能送 AI（candidate_closed）；撤回與要求可以`, async () => {
    const { s, c, token } = await fresh(["transcript", "ai_score"]);
    await sys("update iv.candidates set status = $2 where id = $1", [c, status]);
    const was = [await rows(c), await count("invites", "candidate_id", c)];
    await assert.rejects(invite(s, c, s.notice), refused("candidate_closed"));
    await assert.rejects(choose(token, "keep", true), refused("candidate_closed"));
    assert.deepEqual([await rows(c), await count("invites", "candidate_id", c)], was);
    // 送 AI 之前問的是這個函式
    for (const item of ["transcript", "ai_score"]) assert.equal(await consented(c, item, s.lead), false, item);
    await choose(token, "transcript", false);
    await withdraw(s, c, "ai_score");
    await open("select iv.invite_request($1, 'review', '請覆核')", [token]);
    assert.deepEqual([await rows(c), await count("requests", "candidate_id", c)], [was[0]! + 2, 1]);
    await sys("update iv.candidates set status = 'active' where id = $1", [c]);
    await invite(s, c, s.notice);
    await choose(token, "keep", true);
    // 留用同意正是結案後才用得到：不看狀態，撤回才失效
    await sys("update iv.candidates set status = $2 where id = $1", [c, status]);
    for (const who of [undefined, s.lead]) assert.equal(await consented(c, "keep", who), true, "結案後 keep 照舊");
    await choose(token, "keep", false);
    assert.equal(await consented(c, "keep"), false);
  });

  test("權限：面試官、管理員、別家公司、沒登入的人發不了連結也登記不了撤回，被拒時看不出狀態", async () => {
    const { s, c } = await fresh(["transcript"]), other = await shop(0);
    const was = [await rows(c), await count("invites", "candidate_id", c)];
    for (const status of ["active", "closed"]) {
      await sys("update iv.candidates set status = $2 where id = $1", [c, status]);
      for (const [name, who] of [["面試官", s.iv], ["管理員", s.admin], ["別家公司", other.lead], ["別家換公司", { me: other.lead.me, tenant: s.tenant }], ["沒登入", NOBODY]] as const) {
        await assert.rejects(invite(s, c, s.notice, who), refused("forbidden"), name);
        await assert.rejects(withdraw(s, c, "transcript", who), refused("forbidden"), name);
      }
    }
    await sys("update iv.candidates set status = 'active' where id = $1", [c]);
    assert.deepEqual([await rows(c), await count("invites", "candidate_id", c)], was);
    // 看得到這位應徵者的人才問得出同意
    for (const [who, ok] of [[s.lead, true], [s.iv, true], [s.iv2, false], [s.admin, false], [other.lead, false], [NOBODY, false]] as const) assert.equal(await consented(c, "transcript", who), ok);
  });

  test("沒有留下不檢查的入口：三參數的版本不在", async () => {
    const f = await sys("select p.oid::regprocedure::text as f, has_function_privilege('iv_app', p.oid, 'execute') as app, has_function_privilege('public', p.oid, 'execute') as pub from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.proname in ('invite_consent', 'hold_invite', 'last_notice') order by 1");
    assert.deepEqual(f.map((r) => [r.f, r.app, r.pub]), [["iv.hold_invite(text,boolean)", false, false], ["iv.invite_consent(text,text,boolean,uuid)", true, false], ["iv.last_notice(uuid)", false, false]]);
  });
});
