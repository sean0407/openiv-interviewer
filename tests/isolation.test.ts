// B1、B2（指派）：公司之間、角色之間的隔離，全部對真的 Postgres 規則測。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { as, localDb, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { openCompany } from "../core/tenants.ts";

let on: Db;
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
  on = await localDb();
  A = await company("甲公司", "a");
  B = await company("乙公司", "b");
  jobA = await run(a("lead"), (q) => h.addJob(q, a("lead"), "門市主管", "帶團隊"));
  jobA2 = await run(a("lead2"), (q) => h.addJob(q, a("lead2"), "會計", ""));
  jobB = await run(b("lead"), (q) => h.addJob(q, b("lead"), "護理長", "機密"));
  await run(a("lead"), (q) => h.assign(q, A.tenant, jobA, A.iv, false));
});
after(() => on.end());

test("every table has row rules, and the app owns none of them", async () => {
  const rows = await on.tx((q) => q("select c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner) as owner from pg_class c where c.relnamespace = 'iv'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')"));
  assert.ok(rows.length >= 6);
  for (const r of rows) assert.deepEqual([r.relname, r.relrowsecurity, r.owner], [r.relname, true, "iv_owner"]);
  const open = await on.tx((q) => q("select p.proname from pg_proc p where p.pronamespace = 'iv'::regnamespace and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) x where x.grantee = 0))"));
  assert.deepEqual(open, [], "nothing is open to everyone");
  const loose = await on.tx((q) => q("select proname from pg_proc where pronamespace = 'iv'::regnamespace and not exists (select 1 from unnest(proconfig) c where c like 'search_path=%')"));
  assert.deepEqual(loose, []);
});

test("the app holds exactly these rights and nothing else", async () => {
  // 整張表的權限；多給任何一項（包含清空整張表）都會失敗
  const rows = await on.tx((q) => q(`select c.relname || ' ' || x.privilege_type as r from pg_class c, aclexplode(c.relacl) x
    where c.relnamespace = 'iv'::regnamespace and x.grantee = 'iv_app'::regrole order by 1`));
  assert.deepEqual(rows.map((r) => r.r), ["audit SELECT", "job_members DELETE", "job_members SELECT", "jobs SELECT", "memberships SELECT", "tenants SELECT"]);
  const columns = await on.tx((q) => q(`select c.relname || ' ' || x.privilege_type || ' ' || string_agg(t.attname, ',' order by t.attname) as r
    from pg_attribute t join pg_class c on c.oid = t.attrelid, aclexplode(t.attacl) x
    where c.relnamespace = 'iv'::regnamespace and x.grantee = 'iv_app'::regrole group by c.relname, x.privilege_type order by 1`));
  assert.deepEqual(columns.map((r) => r.r), [
    "job_members INSERT account_id,job_id,lead,tenant_id",
    "job_members UPDATE lead",
    "jobs INSERT created_by,description,id,tenant_id,title",
    "jobs UPDATE description,status,title",
    "memberships UPDATE active,can_hire,is_admin,name"
  ]);
  const role = (await on.tx((q) => q("select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = 'iv_app'")))[0]!;
  assert.deepEqual(Object.values(role), [false, false, false, false]);
});

test("no one reads or changes another company, in any table", async () => {
  // 之後新增的表會自動被測到
  const tables = (await on.tx((q) => q("select table_name as t from information_schema.columns where table_schema = 'iv' and column_name = 'tenant_id' order by 1"))).map((r) => r.t as string);
  for (const need of ["memberships", "jobs", "job_members", "audit"]) assert.ok(tables.includes(need));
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
      assert.equal((await run(who, (q) => q(`select count(*)::int as n from iv.${t} where tenant_id = $1`, [A.tenant])))[0]!.n, 0, `${t} is read`);
    }
  }
  for (const who of strangers) {
    // 用網站真的有的權限去改甲公司的每一列
    for (const sql of [
      "update iv.memberships set is_admin = true where tenant_id = $1 returning 1",
      "update iv.jobs set title = 'x' where tenant_id = $1 returning 1",
      "update iv.job_members set lead = true where tenant_id = $1 returning 1",
      "delete from iv.job_members where tenant_id = $1 returning 1"
    ]) assert.deepEqual(await run(who, (q) => q(sql, [A.tenant])), [], sql);
  }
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
  assert.deepEqual(await run(a("iv"), (q) => q("select * from iv.audit")), []);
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
  const log = await run(a("admin"), (q) => q("select actor, action, detail from iv.audit order by id"));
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
