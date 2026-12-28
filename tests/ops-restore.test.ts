// PB3 備份還原演練：在本機的真 Postgres 備份，還原到另一個空的資料庫，逐項核對。步驟見 tests/ops/RESTORE.md。寫功能的人不能改 tests/ops*。
// 真的 Neon 演練在上線前另外做；這裡證明的是「備份裡的東西夠、還原之後權限與隔離都還在」。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { as, type Db } from "../core/db.ts";
import { saveLines, startInterview } from "../core/quota.ts";
import { act, asOps, firm, openOps, order, paid, stop, type World } from "./ops-kit.ts";
import { shut } from "../scripts/restore.ts";
import { backup, restore, shape } from "../scripts/restore-copy.ts";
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
    await restore(to.owner, dir, shut);
    t.diagnostic(`備份 ${took} 毫秒，還原與核對 ${Date.now() - start} 毫秒，${Object.values(m.tables).reduce((x, y) => x + y.rows, 0)} 筆`);
    const sys = (sql: string, p?: unknown[]) => to.owner.tx((q) => q(sql, p));
    const was = await many(w.owner, all), now = await many(to.owner, all);
    assert.deepEqual(now, was);
    // 不靠 restore() 自己的核對：兩邊逐列比
    for (const x of all) if (x !== "ops_switches") { const read = (on: Db) => on.tx(async (q) => { await q("set local timezone to 'UTC'"); return (await q(`select t::text as x from iv.${x} t order by 1`)).map((r) => r.x); }); assert.deepEqual(await read(to.owner), await read(w.owner), x); }
    assert.equal(await to.owner.tx(shape), await w.owner.tx(shape), "函式、權限、RLS 或觸發器不一樣");
    assert.deepEqual(await sys("select tgname from pg_trigger t join pg_class c on c.oid = tgrelid where c.relnamespace = 'iv'::regnamespace and tgenabled <> 'O'"), [], "有觸發器還關著");
    // 還原好的資料庫是關著的：網站的身分什麼都讀不到。補做與開放在 tests/ops-restore-redo.test.ts，這裡直接打開來比權限
    await assert.rejects(as(f.lead, (q) => q("select 1 from iv.candidates"), to.app), /permission denied for schema iv/);
    await to.owner.tx(async (q) => { await q("set local role iv_owner"); await q("grant usage on schema iv to iv_app, iv_pay, iv_job"); });
    assert.deepEqual(await sys("select x::text as x from pg_namespace, unnest(nspacl) x where nspname = 'iv' order by 1"), await w.sys("select x::text as x from pg_namespace, unnest(nspacl) x where nspname = 'iv' order by 1"), "開放之後的權限和原本不一樣");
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
    await restore(to.owner, dir, shut);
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
  await assert.rejects(restore(w.owner, dir, shut), /not empty/);
  await fresh(async (to) => {
    const empty = async () => { const now = await many(to.owner, ["tenants", "audit", "ops_log", "lines"]); assert.deepEqual(Object.values(now), [0, 0, 0, 0]); assert.equal((await to.owner.tx((q) => q("select count(*)::int as n from iv.pay_state")))[0]!.n, 1); };
    const file = (x: string) => join(dir, x), was = new Map(["lines.json", "manifest.json"].map((x) => [x, readFileSync(file(x), "utf8")]));
    const spoil = async (x: string, text: string | null, why: RegExp) => { if (text === null) rmSync(file(x)); else writeFileSync(file(x), text); await assert.rejects(restore(to.owner, dir, shut), why); await empty(); writeFileSync(file(x), was.get(x)!); };
    await spoil("lines.json", was.get("lines.json")!.replace("第二句", "第三句"), /damaged/);
    await spoil("lines.json", JSON.stringify((JSON.parse(was.get("lines.json")!) as string[]).slice(1)), /damaged/);
    await spoil("lines.json", null, /ENOENT/);
    await spoil("manifest.json", null, /ENOENT/);
    await to.owner.tx((q) => q("alter table iv.lines disable row level security"));
    await assert.rejects(restore(to.owner, dir, shut), /schema differs/, "權限不一樣的資料庫不能用");
    await empty();
    await to.owner.tx((q) => q("alter table iv.lines enable row level security"));
    await restore(to.owner, dir, shut);
  });
});

test("還原步驟寫成文件：誰做、多久、先停什麼、補做什麼、檔案怎麼保管", () => {
  const at = new URL("./ops/RESTORE.md", import.meta.url);
  assert.ok(existsSync(at));
  const text = readFileSync(at, "utf8");
  for (const x of [/分鐘/, /signup stop/, /ai stop/, /PAY_SALES/, /撤回/, /刪/, /綠界/, /Neon/, /演練/, /保留/, /結案/, /停用/, /JOURNAL_FILE/, /redo --stopped .* --damaged/, /補不了/, /重新核對/, /面試結束/, /職缺結束/, /不可以再對舊資料庫下任何營運指令/, /settle-refund/, /open --yes <新資料庫的主機名>/, /-pooler/]) assert.match(text, x);
});
