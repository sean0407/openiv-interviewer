// 兩個人真的同時改：真的 Postgres、多條連線、網站身分。PGlite 一次只跑一個交易，測不出「先比對再寫入」中間的空隙。
// 做法：第一個交易寫完先不提交，第二個交易這時才開始，等它卡住（或跑完）再放行。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type postgres from "postgres";
import { fakeAi } from "../core/ai.ts";
import { as, type Db, type Query, type Row } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import * as s from "../core/standards.ts";
import { drafted, kit, reply, skills } from "./jobs-kit.ts";
import { openPostgres } from "./quota-kit.ts";
import { put, wire } from "./wire.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>;
let root: postgres.Sql, owner: Db, app: Db;
const connect = (username: string, max: number) => pg.link(username, { max, prepare: true, connection: { lock_timeout: 4000, statement_timeout: 5000 } });
before(async () => {
  pg = await openPostgres();
  root = pg.root;
  owner = wire(connect("iv_boss", 4));
  app = wire(connect("iv_login", 8));
}, { timeout: 20000 });
after(() => pg?.close());

const k = kit(() => owner, () => app);
type Step = (q: Query) => Promise<unknown>;
/** 第二個人的結果：有沒有存，以及拒絕的代碼 */
async function race(who: s.Staff, first: Step, second: Step) {
  let release!: () => void, ready!: () => void;
  const gate = new Promise<void>((r) => { release = r; }), reached = new Promise<void>((r) => { ready = r; });
  const a = as(who, async (q) => { const r = await first(q); ready(); await gate; return r; }, app);
  let b: Promise<{ ok: boolean; code: string }> | undefined;
  try {
    await Promise.race([reached, a]);
    let done = false;
    b = as(who, second, app).then((r) => ({ ok: (r as { ok?: boolean }).ok !== false, code: "" }), (e) => ({ ok: false, code: codeOf(e) })).finally(() => { done = true; });
    for (let i = 0; i < 300 && !done; i++) {
      if ((await root`select 1 from pg_stat_activity where datname = ${pg.database} and wait_event_type = 'Lock'`).length) break;
      await sleep(10);
    }
  } finally {
    release();
  }
  assert.notEqual((await a as { ok?: boolean }).ok, false, "第一個人要存得進去");
  return b!;
}
const beaten = (r: { ok: boolean; code: string }, codes = ["changed"]) => assert.ok(!r.ok && codes.includes(r.code), `第二個人應該被擋下：${JSON.stringify(r)}`);
const T = { timeout: 10000 };

test("連線層：兩種走法都一樣，切不成身分一定丟出原本的錯，不管後面有沒有查詢；沒做完的寫入照樣退回", T, async () => {
  const login = connect("iv_login", 2), boss = connect("iv_boss", 2);
  for (const away of [false, true]) {
    const site = wire(login, away), on = wire(boss, away);
    for (const step of [async () => {}, (q: Query) => q("select 1"), (q: Query) => q("select 1").catch(() => {})]) await assert.rejects(site.tx(async (q) => { await q("set local role iv_owner"); await step(q); }), { code: "42501" });
    assert.equal((await as({ me: null, tenant: null }, (q) => q("select current_user as u, current_setting('app.me') as me"), site))[0]!.u, "iv_app");
    await assert.rejects(on.tx(async (q) => { await q("insert into iv.tenants (name) values ('退回測試')"); throw new Error("中途失敗"); }), /中途失敗/);
  }
  assert.deepEqual(await k.sys("select 1 from iv.tenants where name = '退回測試'"), []);
  // 值寫進句子和當成參數送，資料庫看到的一樣；沒有參數的句子一個字都不動
  const sql = "select $1::text as a, $2::text as b, $3::int as c, $4::boolean as d, $5::timestamptz as e, $6::text as f, $7::jsonb as g, $8::bigint as h, '$x' as i", given = ["單'引號\\反斜線 $2 $$", "", 3, true, new Date(1_767_000_000_123), null, '{"a":"b\'c"}', 9_007_199_254_740_993n];
  assert.deepEqual((await k.sys(sql, given))[0], [...(await root.unsafe(sql, given as any[]))][0]);
  assert.deepEqual(put("select '$1'", []), ["select '$1'", []]);
  assert.throws(() => put("select $1, $2", ["一個"]), /第 2 個/);
  assert.throws(() => put("select $1", ["一個", "兩個"]), /只用到 1 個/);
});

test("同一份草稿同時存：後面的被擋下，內容完整是前面那一份", T, async () => {
  const c = await k.company(), job = await k.job(c.lead), { rev } = await k.put(c.lead, job, skills(5, "原有"));
  beaten(await race(c.lead, (q) => s.save(q, c.lead, job, rev, skills(4, "先")), (q) => s.save(q, c.lead, job, rev, skills(6, "後"))));
  assert.deepEqual(await k.stored(job), [{ version: 1, status: "draft", skills: skills(4, "先") }]);
});

test("還沒有標準時同時存：只有一份", T, async () => {
  const c = await k.company(), job = await k.job(c.lead), { rev } = await k.board(c.lead, job);
  beaten(await race(c.lead, (q) => s.save(q, c.lead, job, rev, skills(4, "先")), (q) => s.save(q, c.lead, job, rev, skills(4, "後"))));
  assert.deepEqual(await k.stored(job), [{ version: 1, status: "draft", skills: skills(4, "先") }]);
});

test("一個在存、一個在定案：不會定案成沒看過的內容；反過來，定案後存不進去", T, async () => {
  for (const saveFirst of [true, false]) {
    const c = await k.company(), job = await k.job(c.lead), { rev } = await k.put(c.lead, job, skills(4, "原有"));
    const save: Step = (q) => s.save(q, c.lead, job, rev, skills(5, "新")), settle: Step = (q) => s.finalize(q, c.lead, job, rev);
    beaten(await (saveFirst ? race(c.lead, save, settle) : race(c.lead, settle, save)), ["changed", "standard_final"]);
    assert.deepEqual(await k.stored(job), [saveFirst ? { version: 1, status: "draft", skills: skills(5, "新") } : { version: 1, status: "final", skills: skills(4, "原有") }]);
  }
});

test("同時開新版本：只多一版", T, async () => {
  const c = await k.company(), job = await k.job(c.lead);
  await k.put(c.lead, job, skills());
  const { rev } = await k.settle(c.lead, job);
  const r = await race(c.lead, (q) => s.openVersion(q, c.lead, job, rev), (q) => s.openVersion(q, c.lead, job, rev));
  assert.ok(r.ok || r.code === "changed", r.code);
  assert.deepEqual(await k.stored(job), [{ version: 1, status: "final", skills: skills() }, { version: 2, status: "draft", skills: skills() }]);
});

test("好幾個人各自拿到 AI 草稿、同時存：只有一份完整的草稿", T, async () => {
  const c = await k.company(), job = await k.job(c.lead), { rev } = await k.board(c.lead, job);
  let i = 0;
  const ai = fakeAi(async () => { const mine = ++i; await sleep(30); return reply(4, `第${mine}次`); }, { db: app });
  const made = await Promise.all([1, 2, 3, 4].map(() => s.generate({ who: c.lead, jobId: job, ai, on: app })));
  assert.deepEqual(await k.stored(job), []);
  const got = await Promise.allSettled(made.map((m) => k.save(c.lead, job, rev, drafted(m))));
  assert.equal(got.filter((r) => r.status === "fulfilled" && r.value.ok).length, 1);
  for (const r of got) if (r.status === "rejected") assert.equal(codeOf(r.reason), "changed");
  const all = await k.stored(job);
  assert.equal(all.length, 1);
  assert.equal(all[0]!.skills.length, 4);
  assert.equal(new Set(all[0]!.skills.map((x) => x.name.slice(0, 3))).size, 1, "混到兩次的內容");
});
