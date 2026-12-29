// B1、B2（指派）：公司之間、角色之間的隔離，全部對真的 Postgres 規則測。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { as, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { openCompany } from "../core/tenants.ts";
import { openPostgres } from "./quota-kit.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>, on: Db;
type Ids = { tenant: string; admin: string; lead: string; lead2: string; iv: string; both: string };
let A: Ids, B: Ids;
let jobA = "", jobA2 = "", jobB = "";
const a = (who: keyof Ids) => ({ me: A[who], tenant: A.tenant });
const b = (who: keyof Ids) => ({ me: B[who], tenant: B.tenant });
const run = <T>(who: Who, f: (q: Query) => Promise<T>) => as(who, f, on);
const fails = async (code: string, p: Promise<unknown>) => assert.equal(await p.then(() => "ok", codeOf), code);

const edit = async (q: Query, who: string, admin: boolean, hire: boolean, active: boolean) =>
  h.editPerson(q, who, (await h.people(q)).find((p) => p.account_id === who)?.version ?? 1, admin, hire, active);

async function company(name: string, s: string): Promise<Ids> {
  const { tenant, ids } = await openCompany(on, name, [
    { email: `admin@${s}.test`, name: "管理員", admin: true },
    { email: `lead@${s}.test`, name: "負責人", hire: true },
    { email: `lead2@${s}.test`, name: "另一位負責人", hire: true },
    { email: `iv@${s}.test`, name: "面試官" },
    { email: "both@x.test", name: "兼任" }
  ]);
  return { tenant, admin: ids[0]!, lead: ids[1]!, lead2: ids[2]!, iv: ids[3]!, both: ids[4]! };
}

before(async () => {
  pg = await openPostgres();
  on = pg.owner;
  A = await company("甲公司", "a");
  B = await company("乙公司", "b");
  jobA = await run(a("lead"), (q) => h.addJob(q, a("lead"), "門市主管", "帶團隊"));
  jobA2 = await run(a("lead2"), (q) => h.addJob(q, a("lead2"), "會計", ""));
  jobB = await run(b("lead"), (q) => h.addJob(q, b("lead"), "護理長", "機密"));
  await run(a("lead"), (q) => h.assign(q, A.tenant, jobA, A.iv, false));
  await hiringRows();
});
after(() => pg?.close());

// 0002 的每張表都在甲公司放一列，「別家公司」那一項才有東西可偷
async function hiringRows() {
  const put = async (sql: string, params: unknown[], who?: Who) =>
    (await (who ? run(who, (q) => q(sql, params)) : on.tx((q) => q(sql, params))))[0]?.id as string;
  const t = A.tenant;
  const standard = await put("insert into iv.standards (tenant_id, job_id, version) values ($1, $2, 1) returning id", [t, jobA]);
  const skills: string[] = [];
  for (let i = 1; i <= 4; i++)
    skills.push(await put("insert into iv.skills (tenant_id, standard_id, name, description, questions, levels, position) values ($1, $2, '能力', '說明', array['題'], array['1','2','3','4','5'], $3) returning id", [t, standard, i]));
  await put("update iv.standards set status = 'final' where id = $1", [standard]);
  const candidate = await put("insert into iv.candidates (tenant_id, job_id, name, email) values ($1, $2, '應徵者', 'c@example.com') returning id", [t, jobA]);
  await put("insert into iv.resumes (tenant_id, candidate_id, body) values ($1, $2, '履歷')", [t, candidate]);
  const notice = await put("insert into iv.notices (tenant_id, version, body, backup_days, contact_email) values ($1, 1, '告知', 7, 'hr@example.com') returning id", [t]);
  await put("update iv.notices set published_at = now() where id = $1", [notice]);
  await put("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash) values ($1, $2, $3, $4)", [t, candidate, notice, "a".repeat(64)]);
  for (const item of ["transcript", "ai_score"])
    await put("insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) values ($1, $2, $3, true, $4)", [t, candidate, item, notice]);
  await put("insert into iv.requests (tenant_id, candidate_id, kind, body) values ($1, $2, 'review', '覆核')", [t, candidate]);
  await put("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', 5)", [t]);
  await put("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [t, candidate, A.iv]);
  const interview = await put("insert into iv.interviews (tenant_id, candidate_id, standard_id, mode, status, started_at) values ($1, $2, $3, 'room', 'live', now()) returning id", [t, candidate, standard]);
  // 第一句逐字稿會自動扣場；沒扣到的話下面那一列補上，讓 use 一定存在
  const line = await put("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, gen_random_uuid(), 'candidate', '一句', 0, 1) returning id", [t, interview]);
  await put("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values ($1, 'use', -1, $2) on conflict (interview_id) do nothing", [t, interview]);
  await put("insert into iv.scores (tenant_id, interview_id, account_id, skill_id, score, submitted_at) values ($1, $2, $3, $4, 3, now())", [t, interview, A.iv, skills[0]]);
  await put("insert into iv.ai_scores (tenant_id, interview_id, skill_id, standard_id, score, reason, line_ids, model) values ($1, $2, $3, $4, 3, '依原話', $5, 'fake')", [t, interview, skills[0], standard, [line]]);
  await put("insert into iv.decisions (tenant_id, candidate_id, decided_by, decision, reason) values ($1, $2, $3, 'again', '想再確認經驗')", [t, candidate, A.lead], a("lead"));
  await put("insert into iv.closings (tenant_id, job_id, candidate_id) values ($1, $2, $3)", [t, jobA, candidate]);
  const device = await put("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3) returning id", [t, A.iv, "b".repeat(64)]);
  await put("insert into iv.recorders (tenant_id, interview_id, device_id) values ($1, $2, $3)", [t, interview, device]);
  await put("insert into iv.ai_usage (tenant_id, day, purpose, micro_usd) values ($1, current_date, 'resume', 1)", [t]);
  const order = await put(`insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, status, tax_id, buyer_name, carrier, created_by, ecpay_no, auth_no, paid_at)
    values ($1, 'ISOLATION1', 'pack20', 20, 2490, 'paid', '90000001', '甲公司', 'ecpay', $2, 'E1', '1', now()) returning id`, [t, A.admin]);
  await put("insert into iv.pay_invoices (order_id, tenant_id, relate_no) values ($1, $2, 'ISOLATION1')", [order, t]);
  // db/0018_agree.sql 套用之後才有
  if ((await on.tx((q) => q("select to_regclass('iv.agreements') is not null as ok")))[0]!.ok) await put("insert into iv.agreements (tenant_id, account_id, kind, version) values ($1, $2, 'user', '2026-01-05')", [t, A.iv]);
  // db/0019_tax.sql 套用之後才有；失去統編的不能下單，所以放在付款後面
  if ((await on.tx((q) => q("select to_regclass('iv.tax_claims') is not null as ok")))[0]!.ok) await put("insert into iv.tax_claims (tenant_id, tax_id, reserved, closed_at) values ($1, '90000001', false, now())", [t]);
  // db/0020_ai_running.sql 套用之後才有
  if ((await on.tx((q) => q("select to_regclass('iv.ai_running') is not null as ok")))[0]!.ok) await put("select iv.ai_start(gen_random_uuid())", [], a("iv"));
  // db/0023_role_notices.sql 套用之後才有
  if ((await on.tx((q) => q("select to_regclass('iv.role_notices') is not null as ok")))[0]!.ok) {
    const notice = await put("insert into iv.role_notices (tenant_id, actor, account_id, job_id, was, now, alone) values ($1, $2, $3, $4, 'none', 'interviewer', false) returning id", [t, A.admin, A.iv, jobA]);
    await put("insert into iv.role_notice_people (tenant_id, notice_id, account_id) values ($1, $2, $3)", [t, notice, A.lead]);
  }
  // 等待刪除時不能下單，所以放在付款後面
  await put("insert into iv.leavings (tenant_id, asked_by, due_at) values ($1, $2, now() + interval '7 days')", [t, A.admin]);
  await put("insert into iv.leave_exports (tenant_id, account_id, expires_at, people, parts) values ($1, $2, now() + interval '1 day', array[$3::uuid], '{1}')", [t, A.admin, candidate]);
}

test("the app holds exactly these rights and nothing else", async () => {
  // 整張表的權限；多給任何一項（包含清空整張表）都會失敗
  const rows = await on.tx((q) => q(`select c.relname || ' ' || x.privilege_type as r from pg_class c, aclexplode(c.relacl) x
    where c.relnamespace = 'iv'::regnamespace and x.grantee = 'iv_app'::regrole order by 1`));
  assert.deepEqual(rows.map((r) => r.r), [
    "ai_scores SELECT", "assignments DELETE", "assignments SELECT",
    "candidates SELECT","closings SELECT", "consents SELECT", "decisions SELECT", "devices SELECT",
    "interviews SELECT", "invites SELECT", "job_members DELETE", "job_members SELECT", "jobs SELECT", "lines SELECT",
    "memberships SELECT", "notices SELECT", "quota_ledger SELECT", "requests SELECT", "resumes SELECT", "scores SELECT",
    "skills DELETE", "skills SELECT", "standards SELECT", "tenants SELECT"
  ]);
  const columns = await on.tx((q) => q(`select c.relname || ' ' || x.privilege_type || ' ' || string_agg(t.attname, ',' order by t.attname) as r
    from pg_attribute t join pg_class c on c.oid = t.attrelid, aclexplode(t.attacl) x
    where c.relnamespace = 'iv'::regnamespace and x.grantee = 'iv_app'::regrole group by c.relname, x.privilege_type order by 1`));
  assert.deepEqual(columns.map((r) => r.r), [
    "ai_scores INSERT id,interview_id,line_ids,model,quotes,reason,score,skill_id,standard_id,tenant_id",
    "assignments INSERT account_id,candidate_id,tenant_id",
    // 沒有 id：流水號的缺號會透露有人寫了看不到的東西
    "audit SELECT action,actor,at,detail,target,tenant_id",
    "candidates INSERT email,id,job_id,name,tenant_id",
    // 狀態、刪除與 closings 只能走 0009 的函式
    "candidates UPDATE email,name",
    "decisions INSERT candidate_id,decided_by,decision,id,previous_id,reason,tenant_id",
    "devices INSERT account_id,id,system,tenant_id,token_hash",
    "devices UPDATE revoked_at",
    "interviews INSERT candidate_id,id,mode,standard_id,tenant_id",
    "interviews UPDATE ended_at,status",
    "invites INSERT candidate_id,id,notice_id,tenant_id,token_hash",
    "invites UPDATE revoked_at",
    "job_members INSERT account_id,job_id,lead,tenant_id",
    "job_members UPDATE lead",
    "jobs INSERT created_by,description,id,tenant_id,title",
    "jobs UPDATE description,status,title",
    "lines INSERT client_id,end_ms,id,interview_id,speaker,start_ms,tenant_id,text,way",
    "memberships UPDATE active,can_hire,is_admin,name",
    "notices INSERT backup_days,body,contact_email,id,tenant_id,version",
    "notices UPDATE backup_days,body,contact_email,published_at",
    // 沒有綠界的編號與重試紀錄；一欄都寫不進
    "pay_invoices SELECT ecpay_at,issued_at,number,order_id,status,tenant_id",
    "pay_orders SELECT amount,barcode,carrier,created_at,created_by,credits,id,paid_at,plan,refunded_at,status,tax_id,tenant_id,trade_no",
    "requests UPDATE handled_by,result",
    "resumes INSERT body,candidate_id,follow_ups,id,tenant_id",
    "resumes UPDATE body,follow_ups",
    "scores INSERT account_id,id,interview_id,reason,score,skill_id,submitted_at,tenant_id",
    "scores UPDATE reason,score,submitted_at",
    "skills INSERT description,id,levels,name,position,questions,standard_id,tenant_id",
    "skills UPDATE description,levels,name,position,questions",
    "standards INSERT id,job_id,tenant_id,version",
    "standards UPDATE status"
  ]);
  // 能寫資料的函式（volatile）只有這幾個；RLS 用的輔助函式只能是唯讀的（stable／immutable）
  const callable = await on.tx((q) => q(`select p.proname, p.provolatile from pg_proc p
    where p.pronamespace = 'iv'::regnamespace and p.prorettype <> 'trigger'::regtype and has_function_privilege('iv_app', p.oid, 'execute') order by p.proname`));
  assert.deepEqual(callable.filter((f) => f.provolatile === "v").map((f) => f.proname),
    ["add_ai_usage", "add_member", "agree", "ai_done", "ai_start", "alert_add", "alert_sent", "alert_take", "close_candidates", "delete_candidate", "device_seen", "hold_interview", "invite_call_consent", "invite_consent", "invite_request", "leave_ask", "leave_cancel", "leave_export", "leave_part", "leave_sign_in", "note_export", "pay_check", "pay_refund", "pay_start", "renew_interview", "role_mail_mine", "role_mail_sent", "see_role_notices", "set_speaker", "sign_in", "sign_out", "sign_out_device", "signup_check", "signup_hit", "signup_open", "signup_purge", "signup_start", "start_interview", "withdraw_for"]);
  for (const name of ["agreed", "ai_state", "company_devices", "company_overview", "device", "device_revoked", "invite_call", "invite_consents", "invite_requests", "invite_view", "is_signed_out", "leave_companies", "leave_view", "login_key", "my_role_notices", "my_tax_ids", "my_tenants", "pay_refund_block", "pay_unfinished", "role_told", "switch_on"]) assert.ok(callable.some((f) => f.proname === name), name);
  const role = (await on.tx((q) => q("select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = 'iv_app'")))[0]!;
  assert.deepEqual(Object.values(role), [false, false, false, false]);
});

test("收款與營運身分只有這幾個函式；加場次的函式網站一個都不能執行", async () => {
  const held = async (role: string) => (await on.tx((q) => q(`select array(select p.proname::text from pg_proc p where p.pronamespace = 'iv'::regnamespace and has_function_privilege('$ROLE', p.oid, 'execute') order by 1) as functions,
    array(select c.relname::text from pg_class c where c.relnamespace = 'iv'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
      and (has_any_column_privilege('$ROLE', c.oid, 'select, insert, update, references') or has_table_privilege('$ROLE', c.oid, 'delete, truncate, trigger'))) as tables,
    array(select g.rolname::text from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = '$ROLE'::regrole) as groups,
    array(select m.member::regrole::text from pg_auth_members m where m.roleid = '$ROLE'::regrole and m.member in ('iv_app'::regrole, 'iv_owner'::regrole, 'iv_pay'::regrole, 'iv_ops'::regrole)) as members,
    (select rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolcanlogin from pg_roles where rolname = '$ROLE') as wide`.replaceAll("$ROLE", role))))[0];
  const functions = ["pay_auth_bad", "pay_checks_paused", "pay_invoice_done", "pay_invoice_next", "pay_invoice_to_ecpay", "pay_next", "pay_paid", "pay_pause", "pay_pause_checks", "pay_refund_failed", "pay_refund_seen", "pay_refunded", "pay_stuck", "pay_swept", "pay_unpaid"];
  const rest = { tables: [], groups: [], members: [], wide: false };
  assert.deepEqual(await held("iv_pay"), { functions, ...rest });
  const ops = ["ops_ai_cost", "ops_begin", "ops_company", "ops_end", "ops_gone", "ops_history", "ops_orders", "ops_people", "ops_refund", "ops_set_company", "ops_set_member", "ops_settle_refund", "ops_status", "ops_switch", "ops_tax", "ops_tax_left", "ops_tax_release", "ops_tax_set", "ops_unbind", "pay_close_deleted", "pay_close_refund", "pay_invoice_by_hand", "pay_invoice_ecpay", "pay_set_auth", "pay_stuck"];
  assert.deepEqual(await held("iv_ops"), { functions: ops, ...rest });
  for (const f of [...functions, ...ops, "pay_refund_go", "pay_refund_why", "ops_use", "ops_target", "pay_note", "pay_buyer", "pay_plan", "check_order_entry", "keep_payment"])
    assert.deepEqual(await on.tx((q) => q("select proname from pg_proc where pronamespace = 'iv'::regnamespace and proname = $1 and has_function_privilege('iv_app', oid, 'execute')", [f])), [], f);
});

test("付款：別家公司、不是管理員的人，都不能下單、查或退；付款紀錄誰都不能刪改", async () => {
  const [o] = await on.tx((q) => q("select id from iv.pay_orders where tenant_id = $1", [A.tenant])), at = new Date();
  const start = (who: Who) => run(who, (q) => q("select id from iv.pay_start('pack20', 'ecpay', null, '90000001', '甲公司', $1)", [at]));
  for (const who of [a("lead"), a("iv"), { me: B.admin, tenant: A.tenant }, { me: null, tenant: A.tenant }, { me: A.admin, tenant: null }, { me: null, tenant: null }]) {
    await fails("forbidden", start(who));
    await fails("forbidden", run(who, (q) => q("select iv.pay_refund($1, $2)", [o!.id, at])));
    assert.equal((await run(who, (q) => q("select iv.pay_refund_block($1, $2) as no", [o!.id, at])))[0]!.no, "forbidden");
    assert.deepEqual(await run(who, (q) => q("select id from iv.pay_orders")), []);
    assert.deepEqual(await run(who, (q) => q("select order_id from iv.pay_invoices")), []);
  }
  await fails("not_found", run(b("admin"), (q) => q("select iv.pay_refund($1, $2)", [o!.id, at])));
  assert.equal((await run(a("admin"), (q) => q("select id from iv.pay_orders")))[0]!.id, o!.id);
  for (const sql of ["select ecpay_no from iv.pay_orders", "select closings from iv.pay_orders", "select * from iv.pay_state", "update iv.pay_state set swept_at = now()"]) await fails("forbidden", run(a("admin"), (q) => q(sql)));
  for (const sql of ["delete from iv.pay_invoices", "delete from iv.pay_orders", "update iv.pay_orders set amount = 1", "update iv.pay_orders set credits = 60", "update iv.pay_orders set buyer_name = '別人'", `update iv.pay_orders set tenant_id = '${B.tenant}'`,
    "update iv.pay_orders set ecpay_no = 'E2'", "update iv.pay_orders set id = gen_random_uuid()", "update iv.pay_invoices set relate_no = 'X'"]) {
    await fails("forbidden", run(a("admin"), (q) => q(sql)));
    await fails("append_only", on.tx((q) => q(sql)));
  }
});

test("no one reads or changes another company, in any table", async () => {
  // 之後新增的表會自動被測到
  const tables = (await on.tx((q) => q("select table_name as t from information_schema.columns where table_schema = 'iv' and column_name = 'tenant_id' order by 1"))).map((r) => r.t as string);
  for (const need of ["memberships", "jobs", "job_members", "audit"]) assert.ok(tables.includes(need));
  for (const need of ["standards", "skills", "candidates", "resumes", "notices", "invites", "consents", "requests", "interviews", "assignments", "lines", "scores", "ai_scores", "decisions", "closings", "quota_ledger", "devices", "ai_usage", "ai_running", "pay_orders", "pay_invoices"]) assert.ok(tables.includes(need), need);
  const strangers: Who[] = [
    b("admin"), b("lead"), b("iv"), b("both"),
    // 乙公司的人把公司換成甲公司；沒有身分；有公司沒有人；有人沒有公司
    { me: B.admin, tenant: A.tenant }, { me: B.lead, tenant: A.tenant }, { me: B.iv, tenant: A.tenant },
    { me: null, tenant: null }, { me: null, tenant: A.tenant }, { me: A.admin, tenant: null }
  ];
  for (const t of tables) {
    const real = (await on.tx((q) => q(`select count(*)::int as n from iv.${t} where tenant_id = $1`, [A.tenant])))[0]!.n;
    assert.ok(real > 0, `${t} has rows to steal`);
    for (const who of strangers) {
      const read = () => run(who, (q) => q(`select count(*)::int as n from iv.${t} where tenant_id = $1`, [A.tenant]));
      // AI 用量明細與內部表，網站身分根本沒有讀的權限
      const readable = (await on.tx((q) => q("select has_any_column_privilege('iv_app', $1, 'select') as ok", [`iv.${t}`])))[0]!.ok;
      if (!readable) await assert.rejects(read(), { code: "42501" }, t);
      else assert.equal((await read())[0]!.n, 0, `${t} is read`);
    }
  }
  const target = (await on.tx((q) => q("select id, name, status from iv.candidates where tenant_id = $1 order by id limit 1", [A.tenant])))[0]!;
  for (const who of strangers) {
    // 用網站真的有的權限去改甲公司的每一列
    for (const sql of [
      "update iv.memberships set is_admin = true where tenant_id = $1 returning 1",
      "update iv.jobs set title = 'x' where tenant_id = $1 returning 1",
      "update iv.job_members set lead = true where tenant_id = $1 returning 1",
      "delete from iv.job_members where tenant_id = $1 returning 1",
      "update iv.standards set status = status where tenant_id = $1 returning 1",
      "update iv.skills set name = 'x' where tenant_id = $1 returning 1",
      "update iv.candidates set name = 'x' where tenant_id = $1 returning 1",
      "update iv.resumes set body = 'x' where tenant_id = $1 returning 1",
      "update iv.notices set body = 'x' where tenant_id = $1 returning 1",
      "update iv.invites set revoked_at = now() where tenant_id = $1 returning 1",
      "update iv.requests set result = 'x' where tenant_id = $1 returning 1",
      "update iv.interviews set status = 'ended' where tenant_id = $1 returning 1",
      "update iv.scores set reason = 'x' where tenant_id = $1 returning 1",
      "update iv.devices set revoked_at = now() where tenant_id = $1 returning 1",
      "delete from iv.skills where tenant_id = $1 returning 1",
      "delete from iv.assignments where tenant_id = $1 returning 1"
    ]) assert.deepEqual(await run(who, (q) => q(sql, [A.tenant])), [], sql);
    // 這幾件網站身分連權限都沒有；改走的函式對別家公司的人一律說找不到
    for (const sql of [
      "delete from iv.candidates where tenant_id = $1 returning 1",
      "update iv.candidates set status = 'closed' where tenant_id = $1 returning 1",
      "update iv.closings set exported_at = now() where tenant_id = $1 returning 1"
    ]) await assert.rejects(run(who, (q) => q(sql, [A.tenant])), { code: "42501" }, sql);
    for (const sql of [
      "select iv.close_candidates(array[$1::uuid], '{}')", "select iv.note_export($1, 'copy')", "select iv.note_export($1, 'company')", "select iv.delete_candidate($1, $2)"
    ]) await assert.rejects(run(who, (q) => q(sql, sql.includes("$2") ? [target.id, target.name] : [target.id])), { message: "not_found" }, sql);
  }
  assert.deepEqual((await on.tx((q) => q("select id, name, status from iv.candidates where id = $1", [target.id])))[0], target, "一次都沒有動到");
  assert.deepEqual((await run(b("admin"), (q) => q("select name from iv.tenants"))).map((r) => r.name), ["乙公司"]);
  await fails("forbidden", run(b("admin"), (q) => q("select * from iv.accounts")));
});

test("writes can't cross over either", async () => {
  await fails("forbidden", run(b("lead"), (q) => h.addJob(q, { me: B.lead, tenant: A.tenant }, "偷渡", "")));
  await fails("forbidden", run(b("lead"), (q) => h.addJob(q, { me: A.lead, tenant: B.tenant }, "冒名", "")));
  await fails("not_found", run(b("lead"), (q) => h.job(q, jobA)));
  await fails("not_found", run(b("lead"), (q) => h.editJob(q, jobA, 1, "改", "")));
  await fails("forbidden", run(b("lead"), (q) => h.setStatus(q, jobA, "closed")));
  // 對方有沒有這個人，得到的回答都一樣
  await fails("forbidden", run(b("lead"), (q) => h.assign(q, A.tenant, jobA, B.lead, true)));
  await fails("forbidden", run(b("lead"), (q) => h.assign(q, A.tenant, jobA, A.lead, true)));
  // 乙公司的管理員把甲公司的職缺掛到自己公司：外鍵擋下
  await fails("unavailable", run(b("admin"), (q) => h.assign(q, B.tenant, jobA, B.iv, false)));
  await fails("bad_member", run(b("admin"), (q) => h.assign(q, B.tenant, jobB, A.iv, false)));
  await fails("forbidden", run(b("admin"), (q) => edit(q, A.iv, true, true, true)));
  await fails("forbidden", run({ me: B.admin, tenant: A.tenant }, (q) => h.addPerson(q, "new@b.test", "新人", true, true)));
});

test("someone in two companies sees one at a time", async () => {
  assert.equal(A.both, B.both);
  assert.equal((await run(a("both"), (q) => q("select * from iv.my_tenants()"))).length, 2);
  await run(a("lead"), (q) => h.assign(q, A.tenant, jobA, A.both, false));
  assert.deepEqual((await run(a("both"), h.jobs)).map((j) => j.title), ["門市主管"]);
  assert.deepEqual(await run(b("both"), h.jobs), []);
});

test("an interviewer sees only the jobs they are on, and changes nothing", async () => {
  assert.deepEqual((await run(a("iv"), h.jobs)).map((j) => [j.title, j.lead]), [["門市主管", false]]);
  await fails("not_found", run(a("iv"), (q) => h.job(q, jobA2)));
  await fails("forbidden", run(a("iv"), (q) => h.addJob(q, a("iv"), "自己開", "")));
  await fails("forbidden", run(a("iv"), (q) => h.editJob(q, jobA, 1, "改", "")));
  await fails("forbidden", run(a("iv"), (q) => h.assign(q, A.tenant, jobA, A.lead2, true)));
  await fails("self_grant", run(a("iv"), (q) => h.assign(q, A.tenant, jobA, A.iv, true)));
  await fails("forbidden", run(a("iv"), (q) => h.unassign(q, jobA, A.lead)));
  await fails("forbidden", run(a("iv"), (q) => edit(q, A.iv, true, true, true)));
  assert.deepEqual((await run(a("iv"), h.people)).map((p) => p.name), ["面試官"]);
  assert.deepEqual(await run(a("iv"), (q) => q("select actor, action, target, detail, at from iv.audit")), []);
});

test("one lead doesn't see or change another's job", async () => {
  await fails("not_found", run(a("lead"), (q) => h.job(q, jobA2)));
  await fails("self_grant", run(a("lead"), (q) => h.assign(q, A.tenant, jobA2, A.lead, true)));
  await fails("forbidden", run(a("lead"), (q) => h.assign(q, A.tenant, jobA2, A.iv, false)));
});

test("an admin hands jobs over but doesn't edit them", async () => {
  assert.equal((await run(a("admin"), h.jobs)).length, 2);
  await fails("forbidden", run(a("admin"), (q) => h.editJob(q, jobA, 1, "改", "")));
  await run(a("admin"), (q) => h.assign(q, A.tenant, jobA2, A.lead, true));
  await run(a("admin"), (q) => h.unassign(q, jobA2, A.lead2));
  await fails("last_lead", run(a("lead"), (q) => h.unassign(q, jobA2, A.lead)));
  await fails("last_lead", run(a("lead"), (q) => h.assign(q, A.tenant, jobA2, A.lead, false)));
  await fails("bad_member", run(a("admin"), (q) => h.assign(q, A.tenant, jobA2, A.iv, true)));
});

test("two people editing at once: the second is told", async () => {
  const v = (await run(a("lead"), (q) => h.job(q, jobA))).version;
  await run(a("lead"), (q) => h.editJob(q, jobA, v, "門市主管", "帶團隊、管庫存"));
  await fails("changed", run(a("lead"), (q) => h.editJob(q, jobA, v, "蓋掉", "")));
  assert.equal((await run(a("lead"), (q) => h.job(q, jobA))).description, "帶團隊、管庫存");
});

test("the last admin stays, and a person switched off is out at once", async () => {
  await fails("last_admin", run(a("admin"), (q) => edit(q, A.admin, false, false, true)));
  await fails("last_admin", run(a("admin"), (q) => edit(q, A.admin, true, false, false)));
  await run(a("admin"), (q) => edit(q, A.iv, false, false, false));
  assert.deepEqual(await run(a("iv"), h.jobs), []);
  assert.deepEqual(await run(a("iv"), (q) => q("select * from iv.my_tenants()")), []);
  await run(a("admin"), (q) => edit(q, A.iv, false, false, true));
  // 收回招募權限後，掛名負責人也不能再改
  await run(a("admin"), (q) => edit(q, A.lead, false, false, true));
  await fails("forbidden", run(a("lead"), (q) => h.setStatus(q, jobA, "open")));
  await run(a("admin"), (q) => edit(q, A.lead, false, true, true));
});

test("an admin can't give themselves a way in", async () => {
  await fails("self_grant", run(a("admin"), (q) => edit(q, A.admin, true, true, true)));
  for (const lead of [true, false]) await fails("self_grant", run(a("admin"), (q) => h.assign(q, A.tenant, jobA, A.admin, lead)));
});

test("a job whose leads have all left is shown, and only a working lead counts", async () => {
  await run(a("lead"), (q) => h.assign(q, A.tenant, jobA, A.lead2, true));
  await run(a("admin"), (q) => edit(q, A.lead2, false, true, false));
  await fails("last_lead", run(a("lead"), (q) => h.unassign(q, jobA, A.lead)));
  // 停用要立刻生效，所以最後一位負責人也能停用，但職缺會標示
  await run(a("admin"), (q) => edit(q, A.lead, false, true, false));
  assert.equal((await run(a("admin"), (q) => h.job(q, jobA))).led, false);
  await run(a("admin"), (q) => edit(q, A.lead, false, true, true));
  await run(a("admin"), (q) => edit(q, A.lead2, false, true, true));
  assert.equal((await run(a("admin"), (q) => h.job(q, jobA))).led, true);
  await run(a("lead"), (q) => h.unassign(q, jobA, A.lead2));
});

test("an old page can't switch someone back on", async () => {
  const old = (await run(a("admin"), h.people)).find((p) => p.account_id === A.iv)!.version;
  await run(a("admin"), (q) => h.editPerson(q, A.iv, old, false, false, false));
  await fails("changed", run(a("admin"), (q) => h.editPerson(q, A.iv, old, false, true, true)));
  assert.deepEqual(await run(a("iv"), h.jobs), []);
  await run(a("admin"), (q) => edit(q, A.iv, false, false, true));
});

test("a suspended company is shut for everyone in it only", async () => {
  await on.tx((q) => q("update iv.tenants set status = 'suspended' where id = $1", [B.tenant]));
  assert.deepEqual(await run(b("admin"), h.jobs), []);
  assert.deepEqual((await run(a("both"), (q) => q("select tenant_name from iv.my_tenants()"))).map((r) => r.tenant_name), ["甲公司"]);
  assert.equal((await run({ me: null, tenant: null }, (q) => q("select iv.sign_in('iv@b.test', 's1') as id")))[0]!.id, null);
  await on.tx((q) => q("update iv.tenants set status = 'active' where id = $1", [B.tenant]));
});

test("signing in needs an invitation and stays with one Google account", async () => {
  const signIn = (email: string, sub: string) =>
    run({ me: null, tenant: null }, async (q) => (await q("select iv.sign_in($1, $2) as id", [email, sub]))[0]!.id);
  assert.equal(await signIn("nobody@a.test", "s0"), null);
  assert.equal(await signIn(" IV@a.test", "s2"), A.iv);
  assert.equal(await signIn("iv@a.test", "s2"), A.iv);
  await fails("rebind", signIn("iv@a.test", "other"));
  await fails("rebind", signIn("lead@a.test", "s2"));
});

test("changes are on record without their contents, and the record can't be changed", async () => {
  const log = await run(a("admin"), (q) => q("select actor, action, detail from iv.audit order by at"));
  assert.ok(log.some((l) => l.action === "jobs.update" && l.actor === A.lead && l.detail.changed.includes("description")));
  assert.ok(!JSON.stringify(log).includes("庫存"));
  for (const sql of ["update iv.audit set action = 'x'", "delete from iv.audit"]) {
    await fails("forbidden", run(a("admin"), (q) => q(sql)));
    await assert.rejects(on.tx((q) => q(sql)), /append_only/);
  }
});

test("what is typed is checked", async () => {
  const add = (t: unknown, d: unknown) => run(a("lead"), (q) => h.addJob(q, a("lead"), t, d));
  await fails("bad_title", add("  ", ""));
  await fails("bad_title", add("長".repeat(121), ""));
  await fails("bad_description", add("職缺", "長".repeat(20001)));
  await fails("bad_status", run(a("lead"), (q) => h.setStatus(q, jobA, "gone")));
  await fails("not_found", run(a("lead"), (q) => h.job(q, "' or 1=1")));
  await fails("bad_email", run(a("admin"), (q) => h.addPerson(q, "not-an-email", "某人", false, false)));
  await fails("member_exists", run(a("admin"), (q) => h.addPerson(q, "IV@a.test", "某人", false, false)));
  await fails("bad_name", run(a("admin"), (q) => h.addPerson(q, "x@a.test", "", false, false)));
});
