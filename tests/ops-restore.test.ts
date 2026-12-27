// PB3 備份還原演練：在本機的真 Postgres 備份，還原到另一個空的資料庫，逐項核對。步驟見 tests/ops/RESTORE.md。寫功能的人不能改 tests/ops*。
// 真的 Neon 演練在上線前另外做；這裡證明的是「備份裡的東西夠、還原之後權限與隔離都還在」。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { closeCandidates, deleteCandidate } from "../core/closing.ts";
import { as, type Db } from "../core/db.ts";
import { saveLines, startInterview } from "../core/quota.ts";
import { act, asOps, firm, openOps, order, paid, stop, type World } from "./ops-kit.ts";
import { backup, redo, restore, shape, since, type Manifest } from "./ops/backup.ts";
import { line, openPostgres, settle } from "./quota-kit.ts";

const T = { timeout: 120_000 };
let w: World, home: string, n = 0;
before(async () => { w = await openOps(); home = mkdtempSync(join(tmpdir(), "iv-backup-")); }, T);
after(async () => { await w?.close(); if (home) rmSync(home, { recursive: true, force: true }); });
const folder = () => join(home, `b${++n}`);
/** 每一次還原都到另一台全新的 Postgres。 */
async function fresh(f: (to: Awaited<ReturnType<typeof openPostgres>>) => Promise<void>) { const to = await openPostgres(); try { await f(to); } finally { await to.close(); } }
const many = async (on: Db, tables: string[]) => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await on.tx((q) => q(`select count(*)::int as n from iv.${t}`)))[0]!.n as number])));
/** 用過各種功能的一家公司：面試、逐字稿、同意、付款、退款、AI 用量、操作紀錄。 */
async function busy() {
  const f = await firm(w, 3), a = await paid(w, f), b = await paid(w, f), { id, candidate } = await f.planned();
  await as(f.iv, (q) => startInterview(q, id, "room"), w.app);
  await as(f.iv, (q) => saveLines(q, f.iv, id, [line("換行\n引號 \" ' 逗號, 反斜線 \\ 括號 ( ) 😀 NULL {}"), line("第二句")]), w.app);
  await act(w.sean, "refund", b.no, "ops_refund($1, $2)", [b.no]);
  await w.sys("insert into iv.ai_usage (tenant_id, purpose, micro_usd) values ($1, 'score', 1234)", [f.tenant]);
  return { ...f, a, b, interview: id, candidate };
}

test("備份、還原到空資料庫一次成功：每張表的筆數與內容、權限、公司隔離、只加不改都一致；時間記下來", T, async (t) => {
  w.need();
  const f = await busy(), g = await busy(), from = Date.now(), dir = folder(), m = await backup(w.owner, dir), took = Date.now() - from, all = Object.keys(m.tables);
  assert.deepEqual(all, (await w.sys("select relname::text as t from pg_class where relnamespace = 'iv'::regnamespace and relkind = 'r' order by 1")).map((r) => r.t), "有表沒有備份到");
  for (const x of ["lines", "consents", "quota_ledger", "pay_orders", "pay_invoices", "audit", "ops_log"]) assert.ok(m.tables[x]!.rows > 0, `${x} 沒有資料，等於沒有測到`);
  for (const x of readdirSync(dir)) assert.equal(statSync(join(dir, x)).mode & 0o077, 0, "別的帳號讀得到備份");
  await fresh(async (to) => {
    const start = Date.now();
    await restore(to.owner, dir);
    t.diagnostic(`備份 ${took} 毫秒，還原與核對 ${Date.now() - start} 毫秒，${Object.values(m.tables).reduce((x, y) => x + y.rows, 0)} 筆`);
    const sys = (sql: string, p?: unknown[]) => to.owner.tx((q) => q(sql, p));
    const was = await many(w.owner, all), now = await many(to.owner, all);
    assert.deepEqual(now, was);
    // 不靠 restore() 自己的核對：兩邊逐列比
    for (const x of all) if (x !== "ops_switches") { const read = (on: Db) => on.tx(async (q) => { await q("set local timezone to 'UTC'"); return (await q(`select t::text as x from iv.${x} t order by 1`)).map((r) => r.x); }); assert.deepEqual(await read(to.owner), await read(w.owner), x); }
    assert.equal(await to.owner.tx(shape), await w.owner.tx(shape), "函式、權限、RLS 或觸發器不一樣");
    assert.deepEqual(await sys("select tgname from pg_trigger t join pg_class c on c.oid = tgrelid where c.relnamespace = 'iv'::regnamespace and tgenabled <> 'O'"), [], "有觸發器還關著");
    // 公司隔離：每個人在兩邊看到的一樣，看不到別家
    for (const who of [f.admin, f.lead, f.iv, g.admin, g.lead]) for (const x of ["jobs", "candidates", "interviews", "lines", "memberships"]) {
      const sees = async (on: Db) => (await as(who, (q) => q(`select tenant_id from iv.${x}`), on)).map((r) => r.tenant_id);
      const rows = await sees(to.app);
      assert.ok(rows.every((y) => y === who.tenant), `${x} 看到別家的`);
      assert.equal(rows.length, (await sees(w.app)).length, x);
    }
    assert.ok((await as(f.iv, (q) => q("select 1 from iv.lines"), to.app)).length === 2);
    // 只加不改、扣場、流水號都照常
    for (const x of ["audit", "quota_ledger", "ops_log", "consents"]) assert.match((await settle(sys(`truncate iv.${x} cascade`))).error?.message ?? "", /append_only|audit_is_append_only/, x);
    const p = await as(f.lead, (q) => q("insert into iv.candidates (tenant_id, job_id, name, email) values ($1, $2, '還原後的人', 'after@example.com') returning id", [f.tenant, f.job]), to.app);
    assert.equal(p.length, 1);
    const seq = async (on: Db) => Number((await on.tx((q) => q("select max(seq) as n from iv.consents")))[0]!.n), top = await seq(to.owner);
    await as(f.lead, (q) => q("select iv.withdraw_for($1, 'transcript')", [f.candidate]), to.app);
    assert.ok((await seq(to.owner)) > top, "撤回的號碼比舊的同意小，撤回不算數");
    assert.equal((await as(f.lead, (q) => q("select iv.consented($1, 'transcript') as x", [f.candidate]), to.app))[0]!.x, false);
    // 兩個開關都是停止，由人確認過再開
    assert.deepEqual((await as({ me: null, tenant: null }, (q) => q("select iv.switch_on('ai') as a, iv.switch_on('signup') as s"), to.app))[0], { a: false, s: false });
    const ops = asOps((await to.login("ops_sean", "iv_ops")).db);
    await stop({ ...w, sean: ops }, "ai", false);
    assert.equal((await as(f.lead, (q) => q("select iv.ai_state() as x"), to.app))[0]!.x, "on");
  });
});

test("備份途中網站照常寫入：備份是同一個時間點，帳本和訂單對得起來", T, async () => {
  w.need();
  const f = await firm(w), a = await paid(w, f);
  let late: Promise<unknown> | undefined;
  // 讀到一半時多一張付款、退一張舊的
  const during: Db = { end: async () => {}, tx: (run) => w.owner.tx((q) => run(async (sql, p) => { const r = await q(sql, p); if (!late && /from iv\.audit /.test(sql)) { late = (async () => { await paid(w, f); await act(w.sean, "refund", a.no, "ops_refund($1, $2)", [a.no]); })(); await late; } return r; })) };
  const dir = folder(), m = await backup(during, dir);
  assert.ok(late, "沒有測到");
  assert.notEqual(m.tables.pay_orders!.rows, (await many(w.owner, ["pay_orders"])).pay_orders);
  await fresh(async (to) => {
    await restore(to.owner, dir);
    const [r] = await to.owner.tx((q) => q("select (select sum(amount)::int from iv.quota_ledger where tenant_id = $1) as left, (select sum(credits)::int from iv.pay_orders where tenant_id = $1 and status = 'paid') as paid", [f.tenant]));
    assert.deepEqual(r, { left: 20, paid: 20 });
  });
  assert.equal((await order(w, a.id)).status, "refunding");
});

test("不該還原的一律拒絕，而且什麼都不留：不是空的、檔案壞了、少一個檔、備份沒做完、版本不同", T, async () => {
  w.need();
  await busy();
  const dir = folder();
  await backup(w.owner, dir);
  await assert.rejects(backup(w.owner, dir), /EEXIST/, "不能蓋掉舊的備份");
  await assert.rejects(restore(w.owner, dir), /not empty/);
  await fresh(async (to) => {
    const empty = async () => { const now = await many(to.owner, ["tenants", "audit", "ops_log", "lines"]); assert.deepEqual(Object.values(now), [0, 0, 0, 0]); assert.equal((await to.owner.tx((q) => q("select count(*)::int as n from iv.pay_state")))[0]!.n, 1); };
    const file = (x: string) => join(dir, x), was = new Map(["lines.json", "manifest.json"].map((x) => [x, readFileSync(file(x), "utf8")]));
    const spoil = async (x: string, text: string | null, why: RegExp) => { if (text === null) rmSync(file(x)); else writeFileSync(file(x), text); await assert.rejects(restore(to.owner, dir), why); await empty(); writeFileSync(file(x), was.get(x)!); };
    await spoil("lines.json", was.get("lines.json")!.replace("第二句", "第三句"), /damaged/);
    await spoil("lines.json", JSON.stringify((JSON.parse(was.get("lines.json")!) as string[]).slice(1)), /damaged/);
    await spoil("lines.json", null, /ENOENT/);
    await spoil("manifest.json", null, /ENOENT/);
    await to.owner.tx((q) => q("alter table iv.lines disable row level security"));
    await assert.rejects(restore(to.owner, dir), /schema differs/, "權限不一樣的資料庫不能用");
    await empty();
    await to.owner.tx((q) => q("alter table iv.lines enable row level security"));
    await restore(to.owner, dir);
  });
});

test("備份之後刪掉的人、撤回的同意、作廢的連結與裝置、停用的成員，還原後補做，不會又回來；重複執行沒有影響", T, async () => {
  w.need();
  const f = await busy(), kept = await busy(), other = (await f.planned()).candidate, again = (await f.planned()).candidate, dir = folder();
  await w.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, iv.hash('t1'))", [f.tenant, f.iv.me]);
  await w.sys("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [f.tenant, other, f.onJob.me]);
  const m: Manifest = await backup(w.owner, dir);
  // 和網站一樣：先結案（進行中的那一場一起結束），再打姓名刪除
  assert.equal(await as(f.lead, (q) => closeCandidates(q, [f.candidate], [f.interview]), w.app), 1);
  await as(f.lead, (q) => deleteCandidate(q, f.candidate, "林測試"), w.app);
  assert.equal((await w.sys("select 1 from iv.candidates where id = $1", [f.candidate])).length, 0);
  await as(f.lead, async (q) => { await q("select iv.withdraw_for($1, 'transcript')", [other]); await q("select iv.withdraw_for($1, 'transcript')", [again]); }, w.app);
  // 撤回之後又重新同意的，以最後一次為準
  await w.sys("insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) select tenant_id, candidate_id, item, true, notice_id from iv.consents where candidate_id = $1 limit 1", [again]);
  await w.sys("update iv.invites set revoked_at = now() where candidate_id = $1 and revoked_at is null", [other]);
  await w.sys("update iv.devices set revoked_at = now() where tenant_id = $1", [f.tenant]);
  await as(f.lead, async (q) => { await q("delete from iv.assignments where candidate_id = $1 and account_id = $2", [other, f.onJob.me]); await q("delete from iv.job_members where job_id = $1 and account_id = $2", [f.job, f.onJob.me]); }, w.app);
  await w.sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [f.tenant, f.other.me]);
  await w.sys("update iv.tenants set status = 'suspended' where id = $1", [kept.tenant]);
  const list = await since(w.owner, m.at);
  assert.deepEqual([list.deleted, list.withdrawn], [[f.candidate], [{ candidate: other, item: "transcript" }]]);
  await fresh(async (to) => {
    await restore(to.owner, dir);
    const see = async () => (await to.owner.tx((q) => q(`select (select count(*)::int from iv.candidates where id = $1) as gone, (select count(*)::int from iv.lines where interview_id = $5) as lines,
      (select granted from iv.consents where candidate_id = $2 and item = 'transcript' order by seq desc limit 1) as other, (select granted from iv.consents where candidate_id = $3 and item = 'transcript' order by seq desc limit 1) as again,
      (select count(*)::int from iv.invites where candidate_id = $2 and revoked_at is null) as links, (select count(*)::int from iv.devices where tenant_id = $4 and revoked_at is null) as devices,
      (select count(*)::int from iv.memberships where tenant_id = $4 and not active) as off, (select status from iv.tenants where id = $6) as company,
      (select count(*)::int from iv.job_members where job_id = $7 and account_id = $8) + (select count(*)::int from iv.assignments where candidate_id = $2 and account_id = $8) as access,
      (select count(*)::int from iv.candidates) as people, (select count(*)::int from iv.consents) as consents`, [f.candidate, other, again, f.tenant, f.interview, kept.tenant, f.job, f.onJob.me])))[0]!;
    const back = await see();
    assert.deepEqual([back.gone, back.lines, back.other, back.links, back.devices, back.off, back.company, back.access], [1, 2, true, 1, 1, 0, "active", 2], "沒有測到：還原後應該先倒退回去");
    await redo(to.owner, list);
    const now = await see();
    assert.deepEqual([now.gone, now.lines, now.other, now.again, now.links, now.devices, now.off, now.company, now.access, now.people], [0, 0, false, true, 0, 0, 1, "suspended", 0, back.people - 1]);
    await redo(to.owner, list);
    assert.deepEqual(await see(), now);
  });
});

test("還原步驟寫成文件：誰做、多久、先停什麼、補做什麼、檔案怎麼保管", () => {
  const at = new URL("./ops/RESTORE.md", import.meta.url);
  assert.ok(existsSync(at));
  const text = readFileSync(at, "utf8");
  for (const x of [/分鐘/, /signup stop/, /ai stop/, /PAY_SALES/, /撤回/, /刪/, /綠界/, /Neon/, /演練/, /保留/]) assert.match(text, x);
});
