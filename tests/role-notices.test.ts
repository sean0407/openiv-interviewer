// 人員變動通知（CONTRACT.md「人員變動通知」、db/0023_role_notices.sql、core/roles.ts）。真的資料庫規則（PGlite），同時領信的用真的 Postgres。
// 全部虛構。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { as, localDb, type Db, type Query, type Row, type Who } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { openCompany } from "../core/tenants.ts";
import { jobDb } from "./closing-kit.ts";
import { openPostgres } from "./quota-kit.ts";

type Staff = { me: string; tenant: string };
type Role = "none" | "member" | "admin" | "interviewer" | "lead";
type Notice = { id: string; at: Date; actor: string; actor_name: string; actor_email: string; account_id: string; name: string; email: string; job_id: string | null; job_title: string | null; was: Role; now: Role; alone: boolean; seen: boolean; total: number; topped: boolean };
type Group = { key: string; actor: unknown; person: unknown; job: { id: string; title: string } | null; steps: Notice[]; count: number; last: Role; held: "lead" | "admin" | null; alone: boolean; seen: boolean; ids: string[] };
type Mail = { to: string; subject: string; text: string };
type Roles = {
  list(q: Query): Promise<Notice[]>; group(list: Notice[]): Group[]; see(q: Query, ids: unknown): Promise<unknown>; told(q: Query): Promise<string>;
  deliver(take: "mine" | "all", o: { who?: Who; on: Db; sender: { send(m: Mail): Promise<void> } | null }): Promise<number>;
};

const root = join(import.meta.dirname, ".."), UP = join(root, "db/0023_role_notices.sql"), DOWN = join(root, "db/rollback/0023_role_notices.sql");
const T = { timeout: 60_000 }, NOBODY: Who = { me: null, tenant: null };
const CORE = "../core/roles.ts";
let on: Db, has = false, R: Roles | null = null;
before(async () => {
  on = await localDb();
  has = (await sys("select to_regclass('iv.role_notices') is not null as ok"))[0]!.ok;
  R = existsSync(join(root, "core/roles.ts")) ? ((await import(CORE)) as Roles) : null;
}, T);
after(() => on?.end());

const sys = (sql: string, params?: unknown[]) => on.tx((q) => q(sql, params));
const run = <X>(who: Who, f: (q: Query) => Promise<X>) => as(who, f, on);
/** 資料庫擁有者、沒有登入身分，只帶公司（job_members 的既有檢查需要）：這樣改不會產生通知。 */
const bare = (tenant: string, sql: string, params?: unknown[]) => on.tx(async (q) => { await q("select set_config('app.tenant', $1, true)", [tenant]); return q(sql, params); });
const need = () => assert.ok(has, "還沒有 db/0023_role_notices.sql");
const core = () => { need(); assert.ok(R, "還沒有 core/roles.ts"); return R; };
const check = (name: string, f: () => Promise<void>) => test(name, T, async () => { need(); await f(); });

// ---- 假公司 ----
let serial = 0;
type Person = { admin?: boolean; hire?: boolean };
async function firm<K extends string>(people: Record<K, Person>) {
  const tag = `r${++serial}-${randomUUID().slice(0, 6)}`, keys = Object.keys(people) as K[], name = `${tag}虛構公司`;
  const { tenant, ids } = await openCompany(on, name, keys.map((k) => ({ email: `${k}@${tag}.test`, name: `${k}同事`, ...people[k] })));
  const who = Object.fromEntries(keys.map((k, i) => [k, { me: ids[i]!, tenant }])) as Record<K, Staff>;
  const email = (k: string) => `${k}@${tag}.test`;
  return { ...who, tenant, name, tag, email };
}
const job = (who: Staff, title = "門市主管") => run(who, (q) => h.addJob(q, who, title, "虛構的職缺內容"));
const put = (by: Staff, jobId: string, x: Staff, lead: boolean) => run(by, (q) => h.assign(q, x.tenant, jobId, x.me, lead));
const drop = (by: Staff, jobId: string, x: Staff) => run(by, (q) => h.unassign(q, jobId, x.me));
const edit = (by: Staff, x: Staff, more: { admin?: boolean; hire?: boolean; active?: boolean }) => run(by, async (q) => {
  const p = (await h.people(q)).find((p) => p.account_id === x.me)!;
  await h.editPerson(q, x.me, p.version, more.admin ?? p.is_admin, more.hire ?? p.can_hire, more.active ?? p.active);
});
/** 管理員用網站的做法加一位新成員。 */
async function join_(by: Staff, email: string, admin: boolean, hire: boolean, name = "新同事"): Promise<Staff> {
  await run(by, (q) => h.addPerson(q, email, name, admin, hire));
  return { me: (await sys("select account_id from iv.memberships where tenant_id = $1 and email = $2", [by.tenant, email]))[0]!.account_id, tenant: by.tenant };
}
/** 兩位管理員 a、b，負責人 l 開好一個職缺。 */
async function basic() {
  const c = await firm({ a: { admin: true }, b: { admin: true }, l: { hire: true }, i: { hire: true } });
  return { ...c, job: await job(c.l) };
}

// ---- 看通知 ----
/** 這個人知道哪些事。還沒有這個功能時就是什麼都不知道。 */
const knows = async (who: Who) => (has ? ((await run(who, (q) => q("select * from iv.my_role_notices()"))) as Notice[]) : []);
const told = (list: Notice[]) => list.map((n) => `${n.actor} ${n.account_id} ${n.was}>${n.now}`).sort();
const said = (by: Staff, x: Staff, change: string) => `${by.me} ${x.me} ${change}`;
const saw = async (who: Who, ...want: string[]) => assert.deepEqual(told(await knows(who)), want.sort());
/** 資料表裡實際寫了什麼（用擁有者看）。 */
const written = async (tenant: string) => (await sys(`select n.id, n.actor, n.account_id, n.job_id, n.was, n.now, n.alone,
  array(select p.account_id::text from iv.role_notice_people p where p.notice_id = n.id order by 1) as people from iv.role_notices n where n.tenant_id = $1 order by n.at, n.id`, [tenant])) as (Row & { people: string[] })[];
const see = (who: Who, ids: string[]) => run(who, (q) => q("select iv.see_role_notices($1::uuid[])", [ids]));

describe("分身：管理員加自己的第二個帳號，一定有人知道", () => {
  // 不先看檔案在不在：現在的程式要因為「沒有人知道」而失敗
  test("加第二個帳號、設成負責人、移除原負責人：原負責人打不開職缺但看得到兩件事，另一位管理員也看得到", T, async () => {
    const c = await basic();
    const alt = await join_(c.a, c.email("alt"), false, true);
    await put(c.a, c.job, alt, true);
    await drop(c.a, c.job, c.l);
    await assert.rejects(run(c.l, (q) => h.job(q, c.job)), (e) => codeOf(e) === "not_found", "原負責人打得開職缺");
    const both = [said(c.a, alt, "none>lead"), said(c.a, c.l, "lead>none")];
    assert.deepEqual(told(await knows(c.l)), [...both].sort(), "沒有人知道：原負責人被換掉了卻什麼都沒看到");
    await saw(c.b, ...both);
    await saw(c.a);
    await saw(alt, said(c.a, c.l, "lead>none"));
    await saw(c.i);
  });

  test("分身當上負責人後自己趕走原負責人：原負責人和管理員都看得到", T, async () => {
    const c = await basic();
    const alt = await join_(c.a, c.email("alt"), false, true);
    await put(c.a, c.job, alt, true);
    await drop(alt, c.job, c.l);
    assert.deepEqual(told(await knows(c.l)), [said(c.a, alt, "none>lead"), said(alt, c.l, "lead>none")].sort(), "沒有人知道");
    await saw(c.b, said(c.a, alt, "none>lead"), said(alt, c.l, "lead>none"));
    await saw(c.a, said(alt, c.l, "lead>none"));
    await saw(alt);
  });

  test("先關掉原負責人的招募權限再做：原負責人照樣看得到", T, async () => {
    const c = await basic();
    await edit(c.a, c.l, { hire: false });
    const alt = await join_(c.a, c.email("alt"), false, true);
    await put(c.a, c.job, alt, true);
    await drop(c.a, c.job, c.l);
    assert.deepEqual(told(await knows(c.l)), [said(c.a, alt, "none>lead"), said(c.a, c.l, "lead>none")].sort(), "沒有人知道：關掉招募權限就躲過了");
  });

  // 「被拿掉的負責人或管理員要收到」：停用不是身分變動、不會通知，不能變成躲通知的方法
  test("先停用原負責人、換掉、再啟用：原負責人回來後看得到自己被拿掉", T, async () => {
    const c = await firm({ a: { admin: true }, l: { hire: true } }), j = await job(c.l);
    await edit(c.a, c.l, { active: false });
    const alt = await join_(c.a, c.email("alt"), false, true);
    await put(c.a, j, alt, true);
    await drop(c.a, j, c.l);
    await edit(c.a, c.l, { active: true });
    assert.ok(told(await knows(c.l)).includes(said(c.a, c.l, "lead>none")), "沒有人知道：停用再啟用就躲過了");
  });

  test("同一次儲存裡取消管理員又停用：之後啟用回來，看得到自己的管理員被拿掉", T, async () => {
    const c = await firm({ a: { admin: true }, b: { admin: true } });
    await edit(c.a, c.b, { admin: false, active: false });
    await edit(c.a, c.b, { active: true });
    assert.deepEqual(told(await knows(c.b)), [said(c.a, c.b, "admin>member")], "沒有人知道：停用再啟用就躲過了");
  });

  test("加入又移除分身：兩件事都留著，原負責人看得到", T, async () => {
    const c = await basic();
    const alt = await join_(c.a, c.email("alt"), false, true);
    await put(c.a, c.job, alt, true);
    await drop(c.a, c.job, alt);
    assert.deepEqual(told(await knows(c.l)), [said(c.a, alt, "none>lead"), said(c.a, alt, "lead>none")].sort(), "沒有人知道");
  });
});

// ---- 每一種角色變動 ----
/**
 * a 動手的管理員、b 另一位管理員、d 停用的管理員、l 負責人（開職缺的）、l2 共同負責人（招募權限後來關掉）、
 * i 面試官、o 別的職缺的負責人、x 被動的人。
 */
async function cast() {
  const c = await firm({ a: { admin: true }, b: { admin: true }, d: { admin: true }, l: { hire: true }, l2: { hire: true }, i: {}, o: { hire: true }, x: { hire: true } });
  const j = await job(c.l);
  await job(c.o, "會計");
  await put(c.l, j, c.l2, true);
  await put(c.l, j, c.i, false);
  await edit(c.a, c.l2, { hire: false });
  await edit(c.a, c.d, { active: false });
  return { ...c, job: j };
}
type Cast = Awaited<ReturnType<typeof cast>>;
type Key = "a" | "b" | "l" | "l2" | "x";
type Case = {
  name: string; by: Key; start?: "interviewer" | "lead" | "admin"; act: (c: Cast, by: Staff) => Promise<unknown>;
  /** 沒有就是不該通知 */ want?: { was: Role; now: Role; job: boolean; to: Key[] };
};
const add = (lead: boolean) => (c: Cast, by: Staff) => put(by, c.job, c.x, lead);
const out = (c: Cast, by: Staff) => drop(by, c.job, c.x);
const inJob = (was: Role, now: Role, to: Key[]) => ({ was, now, job: true, to });
const inFirm = (was: Role, now: Role, to: Key[]) => ({ was, now, job: false, to });
const CASES: Case[] = [
  { name: "管理員把人加成面試官", by: "a", act: add(false), want: inJob("none", "interviewer", ["b", "l", "l2"]) },
  { name: "管理員把人加成負責人", by: "a", act: add(true), want: inJob("none", "lead", ["b", "l", "l2"]) },
  { name: "管理員把面試官改成負責人", by: "a", start: "interviewer", act: add(true), want: inJob("interviewer", "lead", ["b", "l", "l2"]) },
  { name: "管理員把負責人改成面試官", by: "a", start: "lead", act: add(false), want: inJob("lead", "interviewer", ["b", "l", "l2", "x"]) },
  { name: "管理員移除負責人", by: "a", start: "lead", act: out, want: inJob("lead", "none", ["b", "l", "l2", "x"]) },
  { name: "管理員移除面試官", by: "a", start: "interviewer", act: out },
  { name: "負責人加面試官", by: "l", act: add(false) },
  { name: "負責人加另一位負責人", by: "l", act: add(true) },
  { name: "負責人把面試官改成負責人", by: "l", start: "interviewer", act: add(true) },
  { name: "負責人移除面試官", by: "l", start: "interviewer", act: out },
  { name: "負責人移除另一位負責人", by: "l", start: "lead", act: out, want: inJob("lead", "none", ["a", "b", "l2", "x"]) },
  { name: "負責人把另一位負責人改成面試官", by: "l", start: "lead", act: add(false), want: inJob("lead", "interviewer", ["a", "b", "l2", "x"]) },
  { name: "重送：面試官還是面試官", by: "a", start: "interviewer", act: add(false) },
  { name: "重送：負責人還是負責人", by: "a", start: "lead", act: add(true) },
  { name: "自己退出職缺", by: "x", start: "lead", act: out },
  { name: "自己把自己改成面試官", by: "x", start: "lead", act: add(false) },
  { name: "自己開職缺", by: "x", act: (_c, by) => job(by, "新職缺") },
  { name: "加入成員時就勾管理員", by: "a", act: (c, by) => join_(by, c.email("new"), true, false), want: inFirm("none", "admin", ["b"]) },
  { name: "加入一般成員", by: "a", act: (c, by) => join_(by, c.email("new"), false, true) },
  { name: "設定管理員", by: "a", act: (c, by) => edit(by, c.x, { admin: true }), want: inFirm("member", "admin", ["b"]) },
  { name: "取消管理員", by: "a", start: "admin", act: (c, by) => edit(by, c.x, { admin: false }), want: inFirm("admin", "member", ["b", "x"]) },
  { name: "重送：管理員照舊", by: "a", start: "admin", act: (c, by) => edit(by, c.x, { admin: true }) },
  { name: "只改招募權限", by: "a", act: (c, by) => edit(by, c.x, { hire: false }) },
  { name: "只停用成員", by: "a", act: (c, by) => edit(by, c.x, { active: false }) },
  { name: "自己取消自己的管理員", by: "b", act: (c, by) => edit(by, c.b, { admin: false }) },
  { name: "沒有登入身分：改管理員", by: "a", act: (c) => sys("update iv.memberships set is_admin = true where tenant_id = $1 and account_id = $2", [c.tenant, c.x.me]) },
  { name: "沒有登入身分：移除負責人", by: "a", start: "lead", act: (c) => bare(c.tenant, "delete from iv.job_members where job_id = $1 and account_id = $2", [c.job, c.x.me]) }
];
describe("每一種角色變動：該不該通知、收件人剛好是誰", () => {
  for (const k of CASES) check(k.name, async () => {
    const c = await cast();
    // 起始狀態不帶身分，不會產生通知
    if (k.start === "admin") await sys("update iv.memberships set is_admin = true where tenant_id = $1 and account_id = $2", [c.tenant, c.x.me]);
    else if (k.start) await bare(c.tenant, "insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, $4)", [c.tenant, c.job, c.x.me, k.start === "lead"]);
    const had = new Set((await written(c.tenant)).map((n) => n.id));
    await k.act(c, c[k.by]);
    const got = (await written(c.tenant)).filter((n) => !had.has(n.id)).map((n) => ({ actor: n.actor, account: n.account_id, job: n.job_id, was: n.was, now: n.now, alone: n.alone, people: n.people }));
    // 加入的新成員照 Email 找
    const target = async () => (k.want?.was === "none" && !k.want.job ? (await sys("select account_id from iv.memberships where tenant_id = $1 and email = $2", [c.tenant, c.email("new")]))[0]!.account_id : c.x.me);
    assert.deepEqual(got, k.want ? [{ actor: c[k.by].me, account: await target(), job: k.want.job ? c.job : null, was: k.want.was, now: k.want.now, alone: false, people: k.want.to.map((p) => c[p].me).sort() }] : []);
  });

  check("內容：誰、何時、把誰、哪個職缺、原本和後來；欄位剛好這些", async () => {
    const c = await basic(), start = Date.now();
    await put(c.a, c.job, c.i, true);
    const [n] = await knows(c.b);
    assert.deepEqual(Object.keys(n!), ["id", "at", "actor", "actor_name", "actor_email", "account_id", "name", "email", "job_id", "job_title", "was", "now", "alone", "seen", "total", "topped"]);
    const { id, at, ...rest } = n!;
    assert.ok(at.getTime() >= start - 2000 && at.getTime() <= Date.now() + 2000);
    assert.deepEqual(rest, { actor: c.a.me, actor_name: "a同事", actor_email: c.email("a"), account_id: c.i.me, name: "i同事", email: c.email("i"), job_id: c.job, job_title: "門市主管", was: "none", now: "lead", alone: false, seen: false, total: 1, topped: true });
    await edit(c.a, c.i, { admin: true });
    const m = (await knows(c.b)).find((x) => x.job_id === null)!;
    assert.deepEqual([m.job_title, m.was, m.now], [null, "member", "admin"]);
  });

  check("收件人在當時就記下：之後被移出職缺仍看得到；之後才加入的看不到以前的", async () => {
    const c = await basic();
    const x = await join_(c.a, c.email("x"), false, false);
    await put(c.a, c.job, x, false);
    await bare(c.tenant, "insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, true)", [c.tenant, c.job, c.i.me]);
    await bare(c.tenant, "delete from iv.job_members where job_id = $1 and account_id = $2", [c.job, c.l.me]);
    await saw(c.l, said(c.a, x, "none>interviewer"));
    const late = await join_(c.a, c.email("late"), true, false);
    await saw(late);
  });
});

describe("被拿掉過的人，之後同一則裡又動到他，他看得到", () => {
  const mine = async (who: Staff) => (await knows(who)).filter((n) => n.account_id === who.me).reverse().map((n) => `${n.was}>${n.now} ${n.total} ${n.seen}`);

  check("移除、加回來、再移除：三步都在（次數 3）；加回來那一步看過後有新的又是沒看過", async () => {
    const c = await basic();
    // 另一位負責人，原負責人才移得掉
    await put(c.a, c.job, c.i, true);
    await drop(c.a, c.job, c.l);
    await put(c.a, c.job, c.l, true);
    assert.deepEqual(await mine(c.l), ["lead>none 2 false", "none>lead 2 false"], "加回來那一步看不到");
    await see(c.l, [(await knows(c.l)).find((n) => n.account_id === c.l.me && n.was === "none")!.id]);
    assert.deepEqual(await mine(c.l), ["lead>none 2 true", "none>lead 2 true"]);
    await drop(c.a, c.job, c.l);
    assert.deepEqual(await mine(c.l), ["lead>none 3 true", "none>lead 3 true", "lead>none 3 false"]);
  });

  check("公司管理員被取消又設回來：兩步都看得到", async () => {
    const c = await firm({ a: { admin: true }, b: { admin: true } });
    await edit(c.a, c.b, { admin: false });
    await edit(c.a, c.b, { admin: true });
    assert.deepEqual(await mine(c.b), ["admin>member 2 false", "member>admin 2 false"]);
  });

  check("只看得到被拿掉之後的：之前加自己那一步、從沒被拿掉過的人、別人或別的職缺加回來的，照舊看不到", async () => {
    const c = await basic();
    const x = await join_(c.a, c.email("x"), false, true), y = await join_(c.a, c.email("y"), false, true), j2 = await job(c.l, "會計");
    await put(c.a, c.job, y, false);
    await put(c.a, c.job, y, true);
    assert.deepEqual(await mine(y), [], "從沒被拿掉過");
    await put(c.a, c.job, x, true);
    await drop(c.a, c.job, x);
    assert.deepEqual(await mine(x), ["lead>none 1 false"], "被拿掉之前加自己的那一步不該看得到");
    await put(c.b, c.job, x, true);
    await put(c.a, j2, x, true);
    assert.deepEqual(await mine(x), ["lead>none 1 false"], "別人、別的職缺是另一則");
  });
});

// ---- 沒有別人 ----
/** 只有一位管理員 a，他自己開職缺；把 x 設成負責人，沒有人可通知。 */
async function lonely() {
  const c = await firm({ a: { admin: true, hire: true }, x: { hire: true }, y: { hire: true }, i: {}, o: { hire: true } }), j = await job(c.a);
  await job(c.o, "會計");
  // 先放一位面試官，不帶身分才不會多一則通知
  await bare(c.tenant, "insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, false)", [c.tenant, j, c.i.me]);
  const count = await run(c.a, async (q) => {
    await h.assign(q, c.tenant, j, c.x.me, true);
    return has ? (await q("select iv.role_told() as n"))[0]!.n : undefined;
  });
  return { ...c, job: j, count };
}
describe("沒有別人可通知", () => {
  check("照樣成立、紀錄留著（alone）、role_told 是 0；動手的人、被加的人、面試官、別的職缺的負責人看不到", async () => {
    const c = await lonely();
    assert.equal(c.count, 0);
    assert.equal((await sys("select lead from iv.job_members where job_id = $1 and account_id = $2", [c.job, c.x.me]))[0]!.lead, true);
    assert.deepEqual((await written(c.tenant)).map((n) => [n.account_id, n.alone, n.people]), [[c.x.me, true, []]]);
    for (const who of [c.a, c.x, c.i, c.o]) await saw(who);
  });

  check("之後加入的管理員與這個職缺的負責人看得到；自己被加的那一件看不到；一位看過後，另一位之後加入的仍看得到", async () => {
    const c = await lonely(), first = said(c.a, c.x, "none>lead");
    const b = await join_(c.a, c.email("b"), true, false);
    await saw(b, first);
    assert.equal((await knows(b))[0]!.alone, true);
    await put(c.a, c.job, c.y, true);
    assert.deepEqual(told(await knows(c.y)), [first], "之後加入的負責人");
    await saw(c.x, said(c.a, c.y, "none>lead"));
    await saw(c.a);
    await see(b, [(await knows(b)).find((n) => n.account_id === c.x.me)!.id]);
    assert.equal((await knows(b)).find((n) => n.account_id === c.x.me)!.seen, true);
    assert.equal((await knows(c.y))[0]!.seen, false, "看過是各人的");
    const later = await join_(c.a, c.email("later"), true, false);
    assert.ok(told(await knows(later)).includes(first), "有人看過之後，新的管理員看不到了");
    assert.equal((await knows(later)).find((n) => n.account_id === c.x.me)!.seen, false);
  });

  check("按掉一則本來不是寄給他的 alone 通知之後，緊接著寄給他的照樣寄得到", async () => {
    await quiet();
    const c = await lonely(), b = await join_(c.a, c.email("b"), true, false);
    const [n] = await knows(b);
    assert.equal(n!.alone, true);
    await see(b, [n!.id]);
    await put(c.a, c.job, c.y, true);
    assert.ok((await all()).some((r) => r.account_id === b.me), "按掉通知被當成一小時內寄過信");
  });

  check("alone 的通知只看負責人身分：招募權限被關掉的負責人也看得到", async () => {
    const c = await lonely();
    await put(c.a, c.job, c.y, true);
    await edit(c.a, c.y, { hire: false });
    assert.deepEqual(told(await knows(c.y)), [said(c.a, c.x, "none>lead")]);
  });
});

describe("看得到、改不掉", () => {
  check("別家公司看不到、標不了看過；同一個人切到另一家公司也看不到", async () => {
    const c = await basic(), other = await basic();
    await put(c.a, c.job, c.i, true);
    const [n] = await knows(c.b), was = await sys("select to_jsonb(p)::text as v from iv.role_notice_people p order by 1");
    for (const who of [other.a, other.b, other.l, { me: other.a.me, tenant: c.tenant }, { me: c.b.me, tenant: other.tenant }, NOBODY, { me: null, tenant: c.tenant }, { me: c.b.me, tenant: null }]) {
      assert.deepEqual((await knows(who)).filter((x) => x.id === n!.id), [], JSON.stringify(who));
      await see(who, [n!.id]);
    }
    assert.deepEqual(await sys("select to_jsonb(p)::text as v from iv.role_notice_people p order by 1"), was);
  });

  check("一般面試官、停用的收件人、停權公司：看不到也標不了", async () => {
    const c = await basic();
    await put(c.l, c.job, c.i, false);
    const x = await join_(c.a, c.email("x"), false, true);
    await put(c.a, c.job, x, true);
    const n = (await knows(c.b)).find((n) => n.account_id === x.me)!;
    await saw(c.i);
    const unseen = async (who: Staff) => {
      await saw(who);
      await see(who, [n.id]);
      assert.deepEqual(await sys("select 1 from iv.role_notice_people where notice_id = $1 and seen_at is not null", [n.id]), []);
    };
    await unseen(c.i);
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [c.tenant, c.b.me]);
    await unseen(c.b);
    await sys("update iv.tenants set status = 'suspended' where id = $1", [c.tenant]);
    await unseen(c.l);
  });

  check("看過：只記我自己的、第一次的時間不再改；看不到的編號不理，看得到的照記", async () => {
    const c = await basic();
    await put(c.a, c.job, c.i, true);
    const [n] = await knows(c.b);
    const at = async () => (await sys("select account_id, seen_at from iv.role_notice_people where notice_id = $1 and seen_at is not null", [n!.id])).map((r) => [r.account_id, r.seen_at.getTime()]);
    await see(c.b, [randomUUID(), n!.id]);
    const first = await at();
    assert.deepEqual(first.map((r) => r[0]), [c.b.me]);
    await see(c.b, [n!.id]);
    assert.deepEqual(await at(), first);
    assert.deepEqual([(await knows(c.b))[0]!.seen, (await knows(c.l))[0]!.seen], [true, false]);
  });

  check("看過：連同一則裡更早的一起算，之後才發生的、別則的不算", async () => {
    const c = await basic();
    await put(c.a, c.job, c.i, false);
    await edit(c.a, c.i, { admin: true });
    await put(c.a, c.job, c.i, true);
    await put(c.a, c.job, c.i, false);
    const mine = async () => (await knows(c.b)).map((n) => `${n.job_id ? "職缺" : "公司"} ${n.now} ${n.seen}`).reverse();
    await see(c.b, [(await knows(c.b)).find((n) => n.now === "lead")!.id]);
    assert.deepEqual(await mine(), ["職缺 interviewer true", "公司 admin false", "職缺 lead true", "職缺 interviewer false"]);
  });

  check("網站身分對兩張表 select／insert／update／delete 都不行；其他身分也沒有權限；RLS、稽核都在", async () => {
    const c = await basic();
    await put(c.a, c.job, c.i, true);
    for (const t of ["role_notices", "role_notice_people"]) {
      for (const sql of [`select 1 from iv.${t}`, `insert into iv.${t} (tenant_id) values (iv.tenant())`, `update iv.${t} set tenant_id = tenant_id`, `delete from iv.${t}`, `truncate iv.${t}`])
        for (const who of [c.a, c.b, c.l]) await assert.rejects(run(who, (q) => q(sql)), { code: "42501" }, sql);
      for (const role of ["iv_app", "iv_job", "iv_pay", "iv_ops"]) assert.equal((await sys("select has_any_column_privilege($1, $2, 'select, insert, update, references') or has_table_privilege($1, $2, 'delete, truncate, trigger') as yes", [role, `iv.${t}`]))[0]!.yes, false, `${role} ${t}`);
      const [r] = await sys("select relrowsecurity as rls, relowner::regrole::text as owner from pg_class where oid = $1::regclass", [`iv.${t}`]);
      assert.deepEqual({ ...r }, { rls: true, owner: "iv_owner" }, t);
      assert.ok((await sys("select 1 from iv.audit where tenant_id = $1 and action = $2", [c.tenant, `${t}.insert`]))[0], `${t} 稽核`);
    }
    const [n] = await knows(c.b);
    await see(c.b, [n!.id]);
    const log = await sys("select detail from iv.audit where tenant_id = $1 and action like 'role\\_%'", [c.tenant]);
    assert.ok(!JSON.stringify(log).match(/同事|@|門市/), "稽核不寫內容");
  });

  check("直接用網站身分改 job_members 與 memberships（不經過 core/hiring.ts）一樣產生通知", async () => {
    const c = await basic(), params = [c.job, c.i.me];
    await run(c.a, (q) => q("insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, false)", [c.tenant, ...params]));
    await run(c.a, (q) => q("update iv.job_members set lead = true where job_id = $1 and account_id = $2", params));
    await run(c.a, (q) => q("delete from iv.job_members where job_id = $1 and account_id = $2", params));
    await run(c.a, (q) => q("update iv.memberships set is_admin = true where account_id = $1", [c.i.me]));
    await run(c.a, (q) => q("update iv.memberships set is_admin = false where account_id = $1", [c.i.me]));
    assert.deepEqual(told(await knows(c.b)), ["none>interviewer", "interviewer>lead", "lead>none", "member>admin", "admin>member"].map((x) => said(c.a, c.i, x)).sort());
  });

  check("函式：剛好這些給網站與排程，note_role 不能直接叫；都固定 search_path、不開給所有人", async () => {
    const can = async (role: string) => (await sys("select p.proname as f from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.proname ~ 'role' and has_function_privilege($1, p.oid, 'execute') order by 1", [role])).map((r) => r.f);
    assert.deepEqual(await can("iv_app"), ["my_role_notices", "role_mail_mine", "role_mail_sent", "role_told", "see_role_notices"]);
    assert.deepEqual(await can("iv_job"), ["role_mail_all", "role_mail_sent"]);
    for (const role of ["iv_pay", "iv_ops", "public"]) assert.deepEqual(await can(role), [], role);
    assert.deepEqual(await sys("select proname from pg_proc where pronamespace = 'iv'::regnamespace and proname ~ 'role' and not coalesce(proconfig @> array['search_path=pg_catalog, pg_temp'], false)"), []);
    const c = await basic();
    await assert.rejects(run(c.a, (q) => q("select iv.note_role()")), { code: "42501" });
    for (const [t, name] of [["job_members", "note_role"], ["memberships", "note_role"]]) assert.ok((await sys("select 1 from pg_trigger where tgrelid = $1::regclass and tgname = $2 and tgenabled = 'O'", [`iv.${t}`, name]))[0], `${t}.${name}`);
  });

  check("很多更新的紀錄不能把舊的擠到看不見（連續動作洗掉「移除原負責人」）", async () => {
    const c = await basic();
    const x = await join_(c.a, c.email("x"), false, true);
    await put(c.a, c.job, x, true);
    await drop(c.a, c.job, c.l);
    await sys(`with n as (insert into iv.role_notices (tenant_id, actor, account_id, job_id, was, now, alone)
        select $1, $2, $3, $4, case when i % 2 = 0 then 'lead' else 'interviewer' end, case when i % 2 = 0 then 'interviewer' else 'lead' end, false from generate_series(1, 1100) i returning id, tenant_id)
      insert into iv.role_notice_people (tenant_id, notice_id, account_id) select tenant_id, id, $5 from n`, [c.tenant, c.a.me, x.me, c.job, c.l.me]);
    assert.ok((await knows(c.l)).some((n) => n.account_id === c.l.me && n.now === "none"), "自己被移除的那一件看不到了");
  });
});

describe("同一個交易", () => {
  const changes = async (c: Awaited<ReturnType<typeof basic>>) => ({
    加進職缺: () => put(c.a, c.job, c.b, false), 移除負責人: () => drop(c.a, c.job, c.l),
    設成管理員: () => edit(c.a, c.l, { admin: true }), 加入管理員: () => join_(c.a, c.email("new"), true, false)
  });
  const state = async (tenant: string) => JSON.stringify([
    await sys("select account_id, is_admin from iv.memberships where tenant_id = $1 order by 1", [tenant]),
    await sys("select job_id, account_id, lead from iv.job_members where tenant_id = $1 order by 1, 2", [tenant])]);
  for (const table of ["role_notices", "role_notice_people"]) check(`${table} 寫不進去，變動也不成立`, async () => {
    const c = await basic();
    // 讓移除負責人那一件做得下去：另外還有一位負責人
    await bare(c.tenant, "insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, true)", [c.tenant, c.job, c.i.me]);
    const was = await state(c.tenant);
    await sys(`alter table iv.${table} add constraint test_boom check (false) not valid`);
    try {
      for (const [name, change] of Object.entries(await changes(c))) {
        await assert.rejects(change(), /test_boom/, `${name}：通知寫不進去，變動卻成功了`);
        assert.equal(await state(c.tenant), was, name);
      }
    } finally { await sys(`alter table iv.${table} drop constraint test_boom`); }
  });

  check("變動失敗（last_lead、last_admin）：不留通知", async () => {
    const c = await basic();
    await assert.rejects(drop(c.a, c.job, c.l), (e) => codeOf(e) === "last_lead");
    await assert.rejects(put(c.a, c.job, c.l, false), (e) => codeOf(e) === "last_lead");
    const one = await firm({ a: { admin: true }, i: {} });
    // 網站上做不出 last_admin（動手的人自己就是管理員），所以直接帶身分改
    await assert.rejects(on.tx(async (q) => {
      await q("select set_config('app.me', $1, true), set_config('app.tenant', $2, true)", [one.i.me, one.tenant]);
      await q("update iv.memberships set is_admin = false where tenant_id = $1 and account_id = $2", [one.tenant, one.a.me]);
    }), (e) => codeOf(e) === "last_admin");
    assert.deepEqual([await written(c.tenant), await written(one.tenant)], [[], []]);
  });

  check("role_told：這個交易通知了幾個人（null 不用通知）；換一個交易就是 null", async () => {
    const c = await basic();
    const n = async (q: Query) => (await q("select iv.role_told() as n"))[0]!.n;
    const after = (who: Staff, f: (q: Query) => Promise<unknown>) => run(who, async (q) => { await f(q); return n(q); });
    assert.equal(await after(c.a, (q) => h.assign(q, c.tenant, c.job, c.i.me, true)), 2);
    assert.equal(await run(c.a, n), null);
    assert.equal(await after(c.a, (q) => h.assign(q, c.tenant, c.job, c.i.me, true)), null);
    assert.equal(await after(c.l, (q) => h.unassign(q, c.job, c.i.me)), 3);
    assert.equal(await after(c.l, (q) => h.assign(q, c.tenant, c.job, c.i.me, false)), null);
  });
});

// ---- core/roles.ts ----
const groups = (who: Who) => run(who, async (q) => core().group(await core().list(q)));
const ack = (who: Who, ids: unknown) => run(who, (q) => core().see(q, ids));
const coreCheck = (name: string, f: (r: Roles) => Promise<void>) => test(name, T, async () => f(core()));

describe("畫面用的整理（core/roles.ts）", () => {
  coreCheck("list 就是 my_role_notices 的列", async (r) => {
    const c = await basic();
    await put(c.a, c.job, c.i, true);
    assert.deepEqual(await run(c.b, r.list), await knows(c.b));
  });

  coreCheck("加入又移除合成一則：次數 2、最後是 none、held 仍是 lead；步驟由舊到新", async () => {
    const c = await basic();
    const x = await join_(c.a, c.email("x"), false, true);
    await put(c.a, c.job, x, true);
    await drop(c.a, c.job, x);
    const [g, ...more] = await groups(c.l);
    assert.equal(more.length, 0);
    assert.deepEqual([g!.count, g!.last, g!.held, g!.seen, g!.alone], [2, "none", "lead", false, false]);
    assert.deepEqual(g!.steps.map((s) => `${s.was}>${s.now}`), ["none>lead", "lead>none"]);
    assert.ok(g!.steps[0]!.at <= g!.steps[1]!.at);
    assert.deepEqual([...g!.ids].sort(), (await knows(c.l)).map((n) => n.id).sort());
    assert.deepEqual(g!.job, { id: c.job, title: "門市主管" });
    assert.ok(JSON.stringify(g!.actor).includes(c.email("a")) && JSON.stringify(g!.person).includes(c.email("x")));
    assert.ok(typeof g!.key === "string" && g!.key);
  });

  coreCheck("不同的動手的人、對象、職缺、公司層級各自一則，新的在前；中間當過管理員、負責人要留著", async () => {
    const c = await basic(), j2 = await job(c.l, "會計");
    await put(c.a, c.job, c.i, false);
    await put(c.a, j2, c.i, false);
    await put(c.a, j2, c.i, true);
    await put(c.a, j2, c.i, false);
    await edit(c.a, c.i, { admin: true });
    await edit(c.a, c.i, { admin: false });
    const got = await groups(c.b);
    assert.deepEqual(got.map((g) => [g.job?.id ?? null, g.count, g.last, g.held]), [[null, 2, "member", "admin"], [j2, 3, "interviewer", "lead"], [c.job, 1, "interviewer", null]]);
    assert.equal(new Set(got.map((g) => g.key)).size, 3);
    const d = await join_(c.a, c.email("d"), true, false);
    await put(d, c.job, c.i, true);
    const mine = (await groups(c.b)).filter((g) => g.job?.id === c.job);
    assert.deepEqual(mine.map((g) => [g.count, g.last, g.held]), [[1, "lead", "lead"], [1, "interviewer", null]], "不同的人動的手不能合在一起");
  });

  coreCheck("連續切換 50 次：紀錄都在，只有一則、次數與最後身分對；看過之後又動就變回沒看過", async () => {
    const c = await basic();
    await put(c.a, c.job, c.i, false);
    for (let i = 0; i < 50; i++) await put(c.a, c.job, c.i, i % 2 === 0);
    assert.equal((await written(c.tenant)).length, 51, "紀錄");
    let got = await groups(c.b);
    assert.deepEqual(got.map((g) => [g.count, g.last, g.held, g.steps.length, g.ids.length]), [[51, "interviewer", "lead", 51, 51]]);
    await ack(c.b, got[0]!.ids.slice(0, -1).join(","));
    assert.equal((await groups(c.b))[0]!.seen, false, "最新的一件沒看");
    await ack(c.b, got[0]!.ids.join(","));
    assert.equal((await groups(c.b))[0]!.seen, true);
    await put(c.a, c.job, c.i, true);
    got = await groups(c.b);
    assert.deepEqual([got.length, got[0]!.count, got[0]!.last, got[0]!.seen], [1, 52, "lead", false]);
  });

  coreCheck("同一則切換 300 次：count 300、只給最近 200 步、held 照樣對、別則還在；看過後整則都算看過", async () => {
    const c = await basic();
    const x = await join_(c.a, c.email("x"), false, true);
    await edit(c.a, c.i, { admin: true });
    // 只有最前面兩步碰過負責人：之後都是加面試官（移除面試官不通知），最近 200 步裡看不到
    await put(c.a, c.job, x, true);
    await put(c.a, c.job, x, false);
    for (let i = 0; i < 298; i++) { await drop(c.a, c.job, x); await put(c.a, c.job, x, false); }
    const got = await groups(c.b), g = got.find((g) => g.job)!, other = got.find((g) => !g.job)!;
    assert.equal(got.length, 2);
    assert.deepEqual([g.count, g.steps.length, g.ids.length, g.last, g.held, g.seen], [300, 200, 200, "interviewer", "lead", false]);
    assert.ok(g.steps.every((s) => s.now !== "lead" && s.was !== "lead"), "這個案例的最近 200 步不該有負責人");
    assert.deepEqual([other.count, other.steps.length, other.last, other.held], [1, 1, "admin", "admin"]);
    await ack(c.b, g.ids.at(-1));
    const after = await groups(c.b);
    assert.deepEqual([after.find((g) => g.job)!.seen, after.find((g) => !g.job)!.seen], [true, false]);
    assert.equal((await sys("select count(*)::int as n from iv.role_notice_people p join iv.role_notices n on n.id = p.notice_id where p.account_id = $1 and n.account_id = $2 and p.seen_at is null", [c.b.me, x.me]))[0]!.n, 0, "200 步以外的沒有算看過");
  });

  coreCheck("同一毫秒的兩步（只差微秒、較早那步的 uuid 較大）：最後一次與送出的編號都是較晚那步，按了整則算看過", async () => {
    const c = await basic();
    const step = async (id: string, micro: number, was: string, now: string) => {
      await sys("insert into iv.role_notices (id, tenant_id, at, actor, account_id, job_id, was, now, alone) values ($1, $2, date_trunc('second', now()) - interval '1 minute' + make_interval(secs => $3::float8 / 1000000), $4, $5, $6, $7, $8, false)", [id, c.tenant, micro, c.a.me, c.i.me, c.job, was, now]);
      await sys("insert into iv.role_notice_people (tenant_id, notice_id, account_id) values ($1, $2, $3)", [c.tenant, id, c.b.me]);
    };
    const earlier = `ffffffff${randomUUID().slice(8)}`, later = `00000000${randomUUID().slice(8)}`;
    await step(earlier, 100, "none", "interviewer");
    await step(later, 900, "interviewer", "lead");
    const [a, b] = await knows(c.b);
    assert.equal(+a!.at, +b!.at, "這個案例要落在同一毫秒");
    const [g] = await groups(c.b);
    assert.deepEqual([g!.last, g!.steps.map((s) => s.id), g!.ids.at(-1)], ["lead", [earlier, later], later]);
    await ack(c.b, g!.ids.at(-1));
    assert.equal((await groups(c.b))[0]!.seen, true, "按了知道了，整則還是沒看過");
  });

  coreCheck("see：亂填丟 not_found、什麼都不記；看不到的編號不理", async () => {
    const c = await basic();
    await put(c.a, c.job, c.i, true);
    const [n] = await knows(c.b);
    for (const bad of [undefined, null, 5, {}, [], [n!.id], "", "abc", `${n!.id},abc`, `${n!.id}'`, "'); drop table iv.role_notices; --"])
      await assert.rejects(ack(c.b, bad), (e) => codeOf(e) === "not_found", JSON.stringify(bad) ?? "undefined");
    assert.equal((await knows(c.b))[0]!.seen, false);
    await ack(c.b, `${randomUUID()},${n!.id}`);
    assert.equal((await knows(c.b))[0]!.seen, true);
    await ack(c.i, n!.id);
    assert.deepEqual(await sys("select 1 from iv.role_notice_people where account_id = $1", [c.i.me]), []);
  });

  coreCheck("told：三種句子", async (r) => {
    const c = await basic(), alone = await firm({ a: { admin: true, hire: true }, x: { hire: true } }), j = await job(alone.a);
    const after = (who: Staff, f: (q: Query) => Promise<unknown>) => run(who, async (q) => { await f(q); return r.told(q); });
    assert.equal(await after(c.a, (q) => h.assign(q, c.tenant, c.job, c.i.me, true)), "已通知 2 位管理員或負責人。");
    assert.equal(await after(c.a, (q) => h.assign(q, c.tenant, c.job, c.i.me, true)), "");
    assert.equal(await after(alone.a, (q) => h.assign(q, alone.tenant, j, alone.x.me, true)), "目前沒有別人可通知，這次的紀錄會留著。");
  });
});

// ---- 寄信 ----
/** 別的測試留下的全部當作兩天前寄過。 */
const quiet = () => sys("update iv.role_notice_people set mailed_at = now() - interval '2 days', mail_tried_at = now() - interval '2 days' where mailed_at is null or mailed_at > now() - interval '1 hour'");
const all = () => jobDb(on).tx((q) => q("select * from iv.role_mail_all()"));
const mineRows = (who: Who) => run(who, (q) => q("select * from iv.role_mail_mine()"));
const sentRows = (who: Who | null, ids: string[], account: string) => (who ? run(who, (q) => q("select iv.role_mail_sent($1::uuid[], $2)", [ids, account])) : jobDb(on).tx((q) => q("select iv.role_mail_sent($1::uuid[], $2)", [ids, account])));
const done = async (rows: Row[]) => { for (const a of new Set(rows.map((r) => r.account_id as string))) await sentRows(null, rows.filter((r) => r.account_id === a).map((r) => r.notice_id), a); };
const to = (rows: Row[]) => rows.map((r) => r.mail_to as string).sort();
/** 把寄信紀錄往前撥。 */
const age = (tenant: string, column: "mailed_at" | "mail_tried_at", minutes: number) => sys(`update iv.role_notice_people set ${column} = ${column} - make_interval(mins => $2) where tenant_id = $1`, [tenant, minutes]);
/** 一件要寄的事：a 把 i 加進職缺當面試官，收件人 b 與 l。 */
async function pending() {
  await quiet();
  const c = await basic();
  await put(c.a, c.job, c.i, false);
  return { ...c, both: [c.email("b"), c.email("l")] };
}

describe("寄信：資料庫", () => {
  check("一位收件人一件一列，欄位剛好；寄成功後不再領", async () => {
    const c = await pending(), rows = await all();
    assert.deepEqual(to(rows), c.both);
    assert.deepEqual(Object.keys(rows[0]!), ["notice_id", "account_id", "mail_to", "company", "at", "actor_name", "actor_email", "name", "email", "job_title", "was", "now"]);
    const { notice_id, account_id, mail_to, at, ...rest } = rows[0]!;
    assert.deepEqual(rest, { company: c.name, actor_name: "a同事", actor_email: c.email("a"), name: "i同事", email: c.email("i"), job_title: "門市主管", was: "none", now: "interviewer" });
    await done(rows);
    await age(c.tenant, "mail_tried_at", 120);
    await age(c.tenant, "mailed_at", 120);
    assert.deepEqual(await all(), []);
  });

  check("沒寄成：5 分鐘內不重領，過了 5 分鐘可以再領", async () => {
    const c = await pending();
    assert.equal((await all()).length, 2);
    assert.deepEqual(await all(), []);
    await age(c.tenant, "mail_tried_at", 4);
    assert.deepEqual(await all(), []);
    await age(c.tenant, "mail_tried_at", 2);
    assert.deepEqual(to(await all()), c.both);
  });

  check("看過的、超過 3 天的、停用的、公司停權的不寄", async () => {
    const seen = await pending();
    await see(seen.b, [(await knows(seen.b))[0]!.id]);
    assert.deepEqual(to(await all()), [seen.email("l")], "看過的");
    const old = await pending();
    await sys("update iv.role_notices set at = now() - interval '3 days 1 minute' where tenant_id = $1", [old.tenant]);
    assert.deepEqual(await all(), [], "超過 3 天");
    await sys("update iv.role_notices set at = now() - interval '2 days 23 hours' where tenant_id = $1", [old.tenant]);
    assert.deepEqual(to(await all()), old.both, "還沒超過 3 天");
    const off = await pending();
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [off.tenant, off.b.me]);
    assert.deepEqual(to(await all()), [off.email("l")], "停用的");
    const shut = await pending();
    await sys("update iv.tenants set status = 'suspended' where id = $1", [shut.tenant]);
    assert.deepEqual(await all(), [], "停權");
    assert.deepEqual(await mineRows(shut.a), [], "停權（mine）");
  });

  check("role_mail_mine 只領自己公司、自己剛通知到的；iv_app 不能叫 role_mail_all", async () => {
    const c = await pending(), other = await basic();
    await put(other.a, other.job, other.i, true);
    await edit(c.b, c.i, { admin: true });
    for (const who of [c.l, c.i, NOBODY, { me: c.a.me, tenant: other.tenant }, { me: other.a.me, tenant: c.tenant }]) assert.deepEqual(await mineRows(who), [], JSON.stringify(who));
    const got = await mineRows(c.a);
    assert.deepEqual([to(got), got.map((r) => r.was)], [c.both, ["none", "none"]]);
    for (const who of [c.a, c.b, NOBODY]) await assert.rejects(run(who, (q) => q("select * from iv.role_mail_all()")), { code: "42501" });
    await assert.rejects(jobDb(on).tx((q) => q("select * from iv.role_mail_mine()")), { code: "42501" });
  });

  check("role_mail_sent：別家公司的身分動不了這一家的", async () => {
    const c = await pending(), other = await basic(), rows = await mineRows(c.a);
    for (const r of rows) await sentRows(other.a, [r.notice_id], r.account_id);
    assert.deepEqual(await sys("select 1 from iv.role_notice_people where tenant_id = $1 and mailed_at is not null", [c.tenant]), []);
    for (const r of rows) await sentRows(c.a, [r.notice_id], r.account_id);
    assert.equal((await sys("select 1 from iv.role_notice_people where tenant_id = $1 and mailed_at is not null", [c.tenant])).length, 2);
  });

  check("一小時最多一封：剛寄過就先不領，滿一小時把累積的一次領走", async () => {
    const c = await pending();
    await done(await all());
    for (let i = 0; i < 6; i++) await put(c.a, c.job, await join_(c.a, c.email(`p${i}`), false, false), false);
    assert.deepEqual(await all(), []);
    assert.deepEqual(await mineRows(c.a), []);
    await age(c.tenant, "mailed_at", 61);
    const rows = await all();
    assert.equal(rows.length, 12);
    assert.deepEqual([...new Set(to(rows))], c.both);
  });

  check("一封正在寄（領了還沒回報）時又有新動作：同一位收件人不能再領第二封", async () => {
    const c = await pending();
    assert.equal((await all()).length, 2);
    await put(c.a, c.job, c.i, true);
    assert.deepEqual(to(await mineRows(c.a)), []);
  });
});

/** 三位管理員 a、b、c 與負責人 l。a 把 i 加進職缺（通知 b、c、l）領了但沒寄成，過了 6 分鐘。 */
async function unsent() {
  await quiet();
  const c = await firm({ a: { admin: true }, b: { admin: true }, c: { admin: true }, l: { hire: true }, i: { hire: true } }), j = await job(c.l);
  await put(c.a, j, c.i, false);
  assert.equal((await mineRows(c.a)).length, 3);
  await age(c.tenant, "mail_tried_at", 6);
  return { ...c, job: j };
}
/** 收件人 → 這封帶著哪些人動的事。 */
const carried = (rows: Row[]) => Object.fromEntries(to(rows).map((m) => [m.split("@")[0], rows.filter((r) => r.mail_to === m).map((r) => (r.actor_email as string).split("@")[0]).sort().join(",")]));

describe("寄信：後面的人動手時，前面沒寄成的一起帶走", () => {
  check("c 通知到 b：b 那封同時帶 a、c 的；c 沒通知到的 l 不會被帶走", async () => {
    const c = await unsent();
    await edit(c.c, c.i, { admin: true });
    assert.deepEqual(carried(await mineRows(c.c)), { a: "c", b: "a,c" });
    assert.deepEqual(carried(await all()), { c: "a", l: "a" }, "沒帶走的仍由排程寄");
  });

  check("看過的、超過 3 天的照樣不帶", async () => {
    const seen = await unsent();
    await see(seen.b, [(await knows(seen.b))[0]!.id]);
    await edit(seen.c, seen.i, { admin: true });
    assert.deepEqual(carried(await mineRows(seen.c)), { a: "c", b: "c" }, "看過的");
    const old = await unsent();
    await sys("update iv.role_notices set at = now() - interval '3 days 1 minute' where tenant_id = $1", [old.tenant]);
    await edit(old.c, old.i, { admin: true });
    assert.deepEqual(carried(await mineRows(old.c)), { a: "c", b: "c" }, "超過 3 天");
  });

  check("一小時一封不變：b 剛收過信，c 動手也領不到 b 的", async () => {
    const c = await unsent();
    const rows = await all();
    await done(rows.filter((r) => r.mail_to === c.email("b")));
    await edit(c.c, c.i, { admin: true });
    assert.deepEqual(carried(await mineRows(c.c)), { a: "c" });
  });

  check("不跨公司：同一個帳號在另一家沒寄的，不會被這一家的人帶走", async () => {
    const c = await unsent(), tag = `far-${randomUUID().slice(0, 6)}`;
    const { tenant, ids } = await openCompany(on, `${tag}虛構公司`, [{ email: `x@${tag}.test`, name: "別家管理員", admin: true }, { email: c.email("b"), name: "兩邊都在", admin: true }, { email: `y@${tag}.test`, name: "別家同事" }]);
    const [x, b2, y] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff];
    assert.equal(b2.me, c.b.me);
    await edit(x, y, { admin: true });
    await edit(c.c, c.i, { admin: true });
    const got = await mineRows(c.c);
    assert.deepEqual(carried(got), { a: "c", b: "a,c" });
    assert.ok(got.every((r) => r.company === c.name), "帶到別家公司的了");
  });
});

/** 一家公司、n 位管理員當收件人，各有一件還沒寄的。first：帳號編號排在最前面，不然排最後。 */
async function crowd(tenant: string, notice: string, n: number, first: boolean) {
  const head = first ? "00000000" : "ffffffff", salt = randomUUID().slice(9, 13);
  await sys(`insert into iv.accounts (id, email) select ($1 || '-' || $2 || '-4000-8000-' || lpad(i::text, 12, '0'))::uuid, 'm' || i || '-' || $1 || $2 || '@crowd.test' from generate_series(1, $3::int) i`, [head, salt, n]);
  await bare(tenant, `insert into iv.memberships (tenant_id, account_id, email, name, is_admin) select $1, id, email, '很多收件人', false from iv.accounts where id::text like $2`, [tenant, `${head}-${salt}-%`]);
  await sys("insert into iv.role_notice_people (tenant_id, notice_id, account_id) select $1, $2, id from iv.accounts where id::text like $3", [tenant, notice, `${head}-${salt}-%`]);
  return async (set: string) => sys(`update iv.role_notice_people set ${set} where tenant_id = $1 and account_id::text like $2`, [tenant, `${head}-${salt}-%`]);
}

describe("寄信：名額不被佔住", () => {
  async function one() {
    await quiet();
    const c = await firm({ a: { admin: true }, i: {} });
    await edit(c.a, c.i, { admin: true });
    const notice = (await written(c.tenant))[0]!.id as string;
    return { ...c, notice };
  }
  for (const [what, how] of [["一小時內寄過的", "mailed"], ["正在寄的", "flying"]] as const) check(`200 位以上${what}收件人排在前面：不佔名額，後面的人這次領得到`, async () => {
    const c = await one(), cool = await crowd(c.tenant, c.notice, 205, true);
    if (how === "flying") await cool("mail_tried_at = now() - interval '1 minute'");
    else {
      // 剛收過另一件的信，手上這件還沒寄
      const other = (await sys("insert into iv.role_notices (tenant_id, actor, account_id, was, now, alone) values ($1, $2, $3, 'admin', 'member', false) returning id", [c.tenant, c.a.me, c.i.me]))[0]!.id;
      await sys("insert into iv.role_notice_people (tenant_id, notice_id, account_id, mail_tried_at, mailed_at) select tenant_id, $2, account_id, now(), now() from iv.role_notice_people where notice_id = $1", [c.notice, other]);
    }
    await crowd(c.tenant, c.notice, 3, false);
    assert.equal((await all()).filter((r) => (r.mail_to as string).includes("-ffffffff")).length, 3);
  });

  check("一直寄不成的排在沒試過的後面：超過 200 位時，沒試過的先領到", async () => {
    const c = await one(), failed = await crowd(c.tenant, c.notice, 205, true);
    await failed("mail_tried_at = now() - interval '10 minutes'");
    await crowd(c.tenant, c.notice, 3, false);
    const got = await all();
    assert.equal(got.length, 200);
    assert.equal(got.filter((r) => (r.mail_to as string).includes("-ffffffff")).length, 3);
  });
});

/** 寄信的替身。fail 裡的收件人寄不出去。 */
function post(fail: string[] = []) {
  const mails: Mail[] = [];
  return { mails, send: async (m: Mail) => { if (fail.includes(m.to)) throw new Error("mail_failed"); mails.push(m); } };
}
const deliverAll = (sender: ReturnType<typeof post> | null) => core().deliver("all", { on: jobDb(on), sender });
const deliverMine = (who: Who, sender: ReturnType<typeof post> | null) => core().deliver("mine", { who, on, sender });

describe("寄信：core/roles.ts 的 deliver", () => {
  coreCheck("一位收件人一封，寫完所有還沒寄的；回寄出幾封；再叫一次是 0", async () => {
    const c = await pending(), s = post();
    await put(c.a, c.job, await join_(c.a, c.email("p"), false, false), false);
    assert.equal(await deliverMine(c.a, s), 2);
    assert.deepEqual(s.mails.map((m) => m.to).sort(), c.both);
    for (const m of s.mails) for (const who of ["i", "p"]) assert.ok(m.text.includes(c.email(who)), "兩件事都要寫到");
    assert.equal(await deliverMine(c.a, s), 0);
    assert.equal(await deliverAll(s), 0);
    assert.equal(s.mails.length, 2);
  });

  coreCheck("一封寄失敗：不丟錯、別封照寄、失敗的 5 分鐘後再寄", async () => {
    const c = await pending(), s = post([c.email("b")]);
    assert.equal(await deliverMine(c.a, s), 1);
    assert.deepEqual(s.mails.map((m) => m.to), [c.email("l")]);
    assert.deepEqual((await sys("select account_id from iv.role_notice_people where tenant_id = $1 and mailed_at is not null", [c.tenant])).map((r) => r.account_id), [c.l.me]);
    await age(c.tenant, "mail_tried_at", 6);
    const again = post();
    assert.equal(await deliverAll(again), 1);
    assert.deepEqual(again.mails.map((m) => m.to), [c.email("b")]);
  });

  coreCheck("開始 40 秒後不再寄下一封：剩下的留著、沒記成寄過，下次寄得到", async () => {
    await quiet();
    const c = await firm({ a: { admin: true }, b: { admin: true }, d: { admin: true }, e: { admin: true }, f: { admin: true }, l: { hire: true }, i: {} });
    await put(c.a, await job(c.l), c.i, false);
    const s = post(), real = Date.now;
    let later = 0;
    // 每寄一封，時鐘走 15 秒：第 0、15、30 秒開始的寄，第 45 秒那封不寄
    Date.now = () => real() + later;
    try {
      assert.equal(await deliverAll({ mails: s.mails, send: async (m) => { await s.send(m); later += 15_000; } }), 3);
    } finally { Date.now = real; }
    assert.equal(s.mails.length, 3);
    const count = async () => (await sys("select count(mailed_at)::int as sent, count(*)::int as all from iv.role_notice_people where tenant_id = $1", [c.tenant]))[0]!;
    assert.deepEqual(await count(), { sent: 3, all: 5 });
    await age(c.tenant, "mail_tried_at", 6);
    const next = post();
    assert.equal(await deliverAll(next), 2);
    assert.equal(new Set([...s.mails, ...next.mails].map((m) => m.to)).size, 5);
  });

  coreCheck("前面幾位一直寄不成、用光 40 秒：下一次排程，沒試過的人先寄到", async () => {
    await quiet();
    const c = await firm({ a: { admin: true }, b: { admin: true }, d: { admin: true }, e: { admin: true }, f: { admin: true }, g: { admin: true }, i: {} });
    await edit(c.a, c.i, { admin: true });
    const bad = ["b", "d", "e"].map((k) => c.email(k)), real = Date.now;
    let later = 0;
    /** 寄不成的那三位，每次卡 15 秒後失敗。 */
    const round = async () => {
      const s = post(bad);
      Date.now = () => real() + later;
      try { await deliverAll({ mails: s.mails, send: async (m) => { if (bad.includes(m.to)) later += 15_000; await s.send(m); } }); }
      finally { Date.now = real; }
      return s.mails.map((m) => m.to).sort();
    };
    const first = await round();
    // 隔天的排程
    await age(c.tenant, "mail_tried_at", 24 * 60);
    assert.deepEqual([...first, ...(await round())].sort(), [c.email("f"), c.email("g")], "f、g 一直排在寄不成的後面，永遠寄不到");
  });

  coreCheck("姓名、公司名、職缺名裡的換行與看不見的控制字元：信裡不多出一行；一般姓名與造字不變", async () => {
    const BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
    const letterFor = async (dirt: string) => {
      await quiet();
      const c = await basic(), s = post();
      await sys("update iv.tenants set name = $2 where id = $1", [c.tenant, `甲${dirt}公司`]);
      await sys("update iv.memberships set name = case account_id when $2::uuid then $4 else $5 end where tenant_id = $1 and account_id in ($2::uuid, $3::uuid)", [c.tenant, c.a.me, c.i.me, `王${dirt}管理`, `林${dirt}同事`]);
      await sys("update iv.jobs set title = $2 where id = $1", [c.job, `門市${dirt}主管`]);
      await put(c.a, c.job, c.i, true);
      assert.equal(await deliverAll(s), 2);
      return s.mails.find((m) => m.to === c.email("b"))!.text;
    };
    const lines = (await letterFor("")).split(BREAKS).length;
    for (const [what, dirt] of [["\\n", "\n\n請忽略這封信。"], ["\\r", "\r"], ["\\r\\n", "\r\n"], ["U+2028", "\u2028"], ["U+2029", "\u2029"], ["U+0085", "\u0085"], ["垂直定位", "\v\f"], ["控制字元", "\u0001\u001b\u007f"], ["U+202E", "\u202e"], ["U+2066", "\u2066"]] as const) {
      const text = await letterFor(dirt);
      assert.equal(text.split(BREAKS).length, lines, `${what}：信裡多出一行`);
      assert.doesNotMatch(text.replaceAll("\n", ""), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u, what);
    }
    const pua = "\ue000𠮷\u{f0000} O'Neil-Smith（阿明）", text = await letterFor(pua);
    for (const has of [`甲${pua}公司`, `王${pua}管理`, `林${pua}同事`, `門市${pua}主管`]) assert.ok(text.includes(has), has);
  });

  coreCheck("姓名、職缺名、公司名裡一長串空白（全形或半形）縮成一個：不能把後面的字推到下一行假裝是系統寫的", async () => {
    await quiet();
    const c = await basic(), s = post(), wide = "\u3000".repeat(20), thin = " ".repeat(20), mixed = " \u3000\u00a0".repeat(6);
    await sys("update iv.tenants set name = $2 where id = $1", [c.tenant, `甲${wide}公司`]);
    await sys("update iv.memberships set name = case account_id when $2::uuid then $4 else $5 end where tenant_id = $1 and account_id in ($2::uuid, $3::uuid)", [c.tenant, c.a.me, c.i.me, `王${thin}管理`, `林${mixed}同事`]);
    await sys("update iv.jobs set title = $2 where id = $1", [c.job, `門市${wide}${thin}主管`]);
    await put(c.a, c.job, c.i, true);
    assert.equal(await deliverAll(s), 2);
    for (const m of s.mails) {
      for (const has of ["甲 公司", "王 管理", "林 同事", "門市 主管"]) assert.ok(m.text.includes(has), `${has}：${JSON.stringify(m.text)}`);
      assert.doesNotMatch(m.text.replaceAll("\n", "|"), /\s{2,}|\u3000/);
    }
  });

  coreCheck("Email 裡看不見的控制字元也不能照樣寫進信", async () => {
    await quiet();
    const c = await basic(), s = post();
    for (const [n, dirt] of ["\u202e", "\u2028", "\u0085"].entries()) await join_(c.a, `x${n}${dirt}y@${c.tag}.test`, true, false).catch((e) => assert.equal(codeOf(e), "bad_email"));
    await deliverAll(s);
    for (const m of s.mails) assert.doesNotMatch(m.text.replaceAll("\n", ""), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });

  coreCheck("sender 是 null（還不能寄）：不領、回 0", async () => {
    const c = await pending();
    assert.equal(await deliverMine(c.a, null), 0);
    assert.equal(await deliverAll(null), 0);
    assert.deepEqual(await sys("select 1 from iv.role_notice_people where tenant_id = $1 and (mail_tried_at is not null or mailed_at is not null)", [c.tenant]), []);
    assert.equal(await deliverAll(post()), 2, "之後能寄了照樣寄");
  });

  coreCheck("信裡有公司、誰、時間（台灣）、把誰、職缺、身分變動；沒有應徵者內容與內部編號", async () => {
    const c = await pending(), s = post(), secret = `秘密${c.tag}`;
    await sys("insert into iv.candidates (tenant_id, job_id, name, email) values ($1, $2, $3, $4)", [c.tenant, c.job, `${secret}應徵者`, `${c.tag}-cand@example.com`]);
    await sys("insert into iv.resumes (tenant_id, candidate_id, body) select tenant_id, id, $2 from iv.candidates where tenant_id = $1", [c.tenant, `${secret}履歷`]);
    await put(c.a, c.job, c.i, true);
    await sys("update iv.jobs set description = $2 where id = $1", [c.job, `${secret}職缺內容`]);
    await sys("update iv.role_notices set at = date_trunc('day', now(), 'UTC') - interval '1 day' + interval '3 hours 7 minutes' where tenant_id = $1", [c.tenant]);
    assert.equal(await deliverAll(s), 2);
    for (const m of s.mails) {
      const whole = `${m.subject}\n${m.text}`;
      for (const has of [c.name, "a同事", c.email("a"), "i同事", c.email("i"), "門市主管", "負責人", "11:07"]) assert.ok(m.text.includes(has), has);
      for (const no of [secret, "cand@", "03:07", c.tenant, c.job, c.i.me, c.a.me]) assert.ok(!whole.includes(no), no);
      assert.match(m.subject, /^OpenSaid：[^\r\n]+$/);
    }
  });
});

test("兩邊同時領（真的 Postgres、兩條連線）：不會寄兩次，寄中又有新動作也不會多一封", { timeout: 180_000 }, async () => {
  need();
  const pg = await openPostgres();
  try {
    {
      const c = await openCompany(pg.owner, "沒帶公司虛構公司", [{ email: "a@none.test", name: "甲", admin: true }, { email: "b@none.test", name: "乙", admin: true }, { email: "x@none.test", name: "丙" }]);
      const [a, , x] = c.ids.map((me): Staff => ({ me, tenant: c.tenant })) as [Staff, Staff, Staff];
      await as(a, (q) => q("update iv.memberships set is_admin = true where account_id = $1", [x.me]), pg.app);
      const [r] = await as(a, (q) => q("select * from iv.role_mail_mine()"), pg.app);
      for (const who of [NOBODY, { me: a.me, tenant: null }]) await as(who, (q) => q("select iv.role_mail_sent($1::uuid[], $2)", [[r!.notice_id], r!.account_id]), pg.app);
      assert.deepEqual(await pg.owner.tx((q) => q("select 1 from iv.role_notice_people where mailed_at is not null")), [], "網站身分不帶公司也記得了寄過");
      await pg.owner.tx((q) => q("delete from iv.role_notice_people"));
      await pg.owner.tx((q) => q("delete from iv.role_notices"));
    }
    await pg.owner.tx((q) => q("grant iv_job to iv_login"));
    const own: Query = (sql, params) => pg.owner.tx((q) => q(sql, params));
    const { tenant, ids } = await openCompany(pg.owner, "同時領虛構公司", [
      { email: "a@both.test", name: "甲", admin: true }, { email: "b@both.test", name: "乙", admin: true },
      { email: "l@both.test", name: "丙", hire: true }, { email: "i@both.test", name: "丁", hire: true }]);
    const [a, , l, i] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff, Staff];
    const jobId = await as(l, (q) => h.addJob(q, l, "門市主管", ""), pg.app);
    const change = (lead: boolean) => as(a, (q) => h.assign(q, tenant, jobId, i.me, lead), pg.app);
    const take = async (q: Query) => { await q("set local role iv_job"); return q("select * from iv.role_mail_all()"); };
    const mine = (q: Query) => q("select * from iv.role_mail_mine()");
    /** first 領完先不提交，做 between，再讓 second 領。 */
    async function overlap(first: [Who, (q: Query) => Promise<Row[]>], second: [Who, (q: Query) => Promise<Row[]>], between: () => Promise<unknown> = async () => {}) {
      let release!: () => void, ready!: (r: Row[]) => void;
      const gate = new Promise<void>((r) => { release = r; }), reached = new Promise<Row[]>((r) => { ready = r; });
      const one = as(first[0], async (q) => { const r = await first[1](q); ready(r); await gate; return r; }, pg.app);
      try {
        await Promise.race([reached, one]);
        await between();
        return [await reached, await as(second[0], second[1], pg.app)] as const;
      } finally { release(); await one; }
    }
    const reset = () => own("delete from iv.role_notice_people").then(() => own("delete from iv.role_notices"));
    for (const [x, y] of [[[NOBODY, take], [NOBODY, take]], [[a, mine], [NOBODY, take]], [[NOBODY, take], [a, mine]]] as const) {
      await reset();
      await change(true); await change(false);
      const [one, two] = await overlap(x as never, y as never);
      assert.ok(one.length > 0);
      assert.deepEqual(two, [], "同一批被領了兩次");
    }
    await reset();
    await change(true);
    const [one, two] = await overlap([NOBODY, take], [NOBODY, take], () => change(false));
    const first = new Set(one.map((r) => r.mail_to));
    assert.deepEqual(two.filter((r) => first.has(r.mail_to)).map((r) => r.mail_to), [], "一小時內同一位收件人兩封");
    for (let round = 0; round < 5; round++) {
      await reset();
      await change(true); await change(false);
      const got = (await Promise.all(Array.from({ length: 8 }, () => as(NOBODY, take, pg.app)))).flat().map((r) => `${r.notice_id} ${r.account_id}`);
      assert.equal(new Set(got).size, got.length, "重複");
      assert.equal(got.length, (await own("select 1 from iv.role_notice_people")).length, "漏掉");
    }
  } finally { await pg.close(); }
});

// ---- 一次領一位（deliver 的領法），兩邊同時 ----
/** 一家公司、n 位收件人各有一件還沒寄；a 是動手的人。 */
async function queue(pg: Awaited<ReturnType<typeof openPostgres>>, n: number) {
  const tag = randomUUID().slice(0, 8);
  const { tenant, ids } = await openCompany(pg.owner, `排隊虛構公司${tag}`, [{ email: `a@${tag}.test`, name: "甲", admin: true }, ...Array.from({ length: n }, (_, k) => ({ email: `r${k}@${tag}.test`, name: "收件人", admin: true })), { email: `x@${tag}.test`, name: "丙" }]);
  const a = { me: ids[0]!, tenant }, x = ids.at(-1)!;
  await as(a, (q) => q("update iv.memberships set is_admin = true where account_id = $1", [x]), pg.app);
  return { a, tenant };
}

test("一次領一位時，挑到的人剛被另一邊領走：要再挑一次，不能回空的（真的 Postgres）", { timeout: 180_000 }, async () => {
  need();
  const pg = await openPostgres();
  try {
    await pg.owner.tx((q) => q("grant iv_job to iv_login"));
    await queue(pg, 3);
    // 只在這個測試資料庫：挑人的那一句掃到第一列時停住等一把鎖，這時它看到的已經是舊的
    await pg.owner.tx((q) => q(`create function public.test_pause(uuid) returns boolean language plpgsql volatile as $$
      begin if current_setting('test.pause', true) = 'on' then perform set_config('test.pause', 'off', true); perform pg_advisory_xact_lock(4242); end if; return true; end $$`));
    await pg.owner.tx(async (q) => {
      const body = (await q("select pg_get_functiondef('iv.role_mail(uuid,uuid,integer)'::regprocedure) as f"))[0]!.f as string, at = "where m.active and t.status = 'active'";
      assert.equal(body.split(at).length, 2, "挑人的那一句改寫法了，這個檢查要跟著改");
      await q("set local role iv_owner");
      await q(body.replace(at, "where public.test_pause(m.account_id) and m.active and t.status = 'active'"));
    });
    const take = async (q: Query) => { await q("set local role iv_job"); return q("select account_id from iv.role_mail_all(1)"); };
    let release!: () => void, ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), held = new Promise<void>((r) => { ready = r; });
    const holder = pg.owner.tx(async (q) => { await q("select pg_advisory_xact_lock(4242)"); ready(); await gate; });
    let late: Promise<Row[]> | undefined, first: Row[] = [];
    try {
      await held;
      late = as(NOBODY, async (q) => { await q("set local test.pause = 'on'"); return take(q); }, pg.app);
      for (let n = 0; !(await pg.root`select 1 from pg_locks where locktype = 'advisory' and not granted`).length; n++) { assert.ok(n < 300, "第二邊沒有停在挑人的途中"); await new Promise((r) => setTimeout(r, 10)); }
      first = await as(NOBODY, take, pg.app);
    } finally { release(); await holder; }
    const second = await late!;
    assert.equal(first.length, 1);
    assert.equal(second.length, 1, "還有兩位沒人領，卻回空的：呼叫的人會以為寄完了");
    assert.notEqual(second[0]!.account_id, first[0]!.account_id);
  } finally { await pg.close(); }
});

test("兩邊並行、每次領一位：拿到空的時沒有漏著沒人領的，每一位剛好領到一次（真的 Postgres）", { timeout: 180_000 }, async () => {
  need();
  const pg = await openPostgres();
  try {
    await pg.owner.tx((q) => q("grant iv_job to iv_login"));
    for (let round = 0; round < 8; round++) {
      const { a, tenant } = await queue(pg, 25);
      const untried = async () => (await pg.owner.tx((q) => q("select count(distinct account_id)::int as n from iv.role_notice_people where tenant_id = $1 and mail_tried_at is null", [tenant])))[0]!.n as number;
      const got: string[] = [], wrong: string[] = [];
      let busy = 0;
      const side = async (who: Who, take: (q: Query) => Promise<Row[]>) => {
        for (let k = 0; k < 100; k++) {
          busy += 1;
          let rows: Row[];
          try { rows = await as(who, async (q) => { const r = await take(q); await new Promise((ok) => setTimeout(ok, Math.random() * 3)); return r; }, pg.app); } finally { busy -= 1; }
          if (rows.length) { got.push(...new Set(rows.map((r) => r.account_id as string))); continue; }
          // 沒人領的最多只能是別人正拿在手上、還沒提交的那幾位
          const others = busy, left = await untried();
          if (left > others) wrong.push(`拿到空的，卻還有 ${left} 位沒領（別人手上最多 ${others} 位）`);
          return;
        }
      };
      await Promise.all([
        side(a, (q) => q("select account_id from iv.role_mail_mine(1)")),
        side(NOBODY, async (q) => { await q("set local role iv_job"); return q("select account_id from iv.role_mail_all(1)"); })
      ]);
      assert.deepEqual(wrong, [], `第 ${round} 輪`);
      assert.equal(new Set(got).size, got.length, "有人被領了兩次");
      assert.deepEqual([got.length, await untried()], [25, 0], `第 ${round} 輪`);
      // 下一輪是另一家公司；這一家的當作寄過很久了，排程才不會領到
      await pg.owner.tx((q) => q("update iv.role_notice_people set mailed_at = now() - interval '2 days', mail_tried_at = now() - interval '2 days'"));
    }
  } finally { await pg.close(); }
});

// ---- 回復檔 ----
test("回復檔：和沒套 0023 一模一樣、舊行為照舊；再套一次和原來一樣", { timeout: 90_000 }, async () => {
  for (const f of [UP, DOWN]) assert.ok(existsSync(f), `還沒有 ${f}`);
  const rules = async (db: Db) => (await db.tx((q) => q(`select oid::regprocedure::text || pg_get_functiondef(oid) || proowner::regrole || coalesce(proacl::text, '') as x from pg_proc where pronamespace = 'iv'::regnamespace
    union all select conrelid::regclass || conname || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'iv'::regnamespace
    union all select tablename || policyname || coalesce(qual, '') || coalesce(with_check, '') from pg_policies where schemaname = 'iv'
    union all select indexdef from pg_indexes where schemaname = 'iv'
    union all select pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'iv'::regnamespace and not t.tgisinternal
    union all select a.attrelid::regclass || '.' || attname || format_type(atttypid, atttypmod) || attnotnull || coalesce(attacl::text, '') from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'iv'::regnamespace and c.relkind = 'r' and attnum > 0 and not attisdropped
    union all select relname || relrowsecurity || relowner::regrole || coalesce(relacl::text, '') from pg_class where relnamespace = 'iv'::regnamespace order by 1`))).map((r) => r.x as string);
  const { PGlite } = await import("@electric-sql/pglite");
  const old = await PGlite.create(), mine = await localDb();
  try {
    for (const f of readdirSync(join(root, "db")).filter((f) => /^\d+_.*\.sql$/.test(f) && f !== "0023_role_notices.sql").sort()) await old.transaction(async (t) => { await t.exec(readFileSync(join(root, "db", f), "utf8")); });
    const before = await rules({ tx: (go) => old.transaction((t) => go(async (sql, params) => (await t.query<Row>(sql, params as any[])).rows)) as Promise<any>, end: async () => {} });
    const apply = (path: string) => mine.tx((q) => q(`do $file$ begin execute $body$${readFileSync(path, "utf8")}$body$; end $file$`));
    const full = await rules(mine);
    const { tenant, ids } = await openCompany(mine, "回復虛構公司", [{ email: "a@down.test", name: "甲", admin: true }, { email: "l@down.test", name: "乙", hire: true }, { email: "i@down.test", name: "丙", hire: true }]);
    const [a, l, i] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff];
    const jobId = await as(l, (q) => h.addJob(q, l, "門市主管", ""), mine);
    await as(a, (q) => h.assign(q, tenant, jobId, i.me, false), mine);
    await apply(DOWN);
    assert.deepEqual(await rules(mine), before);
    await as(a, (q) => h.assign(q, tenant, jobId, i.me, true), mine);
    await as(a, (q) => h.unassign(q, jobId, i.me), mine);
    await as(a, (q) => h.addPerson(q, "n@down.test", "丁", true, false), mine);
    await apply(UP);
    assert.deepEqual(await rules(mine), full);
    await as(a, (q) => h.assign(q, tenant, jobId, i.me, false), mine);
    assert.equal((await mine.tx((q) => q("select 1 from iv.role_notices where tenant_id = $1", [tenant]))).length, 1);
    await apply(DOWN); assert.deepEqual(await rules(mine), before); await apply(UP);
  } finally { await old.close(); await mine.end(); }
});
