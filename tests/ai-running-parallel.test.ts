// 很多人同時請 AI：最多送幾個、會不會超過上限（db/0020_ai_running.sql、core/ai.ts）。真的 Postgres、很多條連線。一個一個來的在 ai-running.test.ts。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { as, type Db } from "../core/db.ts";
import { door, EACH, model, off, openRunning, SEATS, until, type Running } from "./ai-running-kit.ts";
import { settle, type Step } from "./quota-kit.ts";

let w: Running;
/** 先把 24 條連線都開好：邊開邊問的話，開好的時間有先後，就不是真的同時。 */
const ready = () => Promise.all(Array.from({ length: 24 }, () => w.near.tx((q) => q("select pg_sleep(0.05)"))));
before(async () => { w = await openRunning(); }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { w.need(); await f(); });
const start: Step<string | null> = async (q) => (await q("select iv.ai_start($1) as x", [randomUUID()]))[0]!.x as string | null;
const tally = (all: unknown[]) => all.reduce<Record<string, number>>((n, x) => ({ ...n, [String(x)]: (n[String(x)] ?? 0) + 1 }), {});

check("60 個同時問：真的送出去的剛好 10 個，其他都是 busy；回完之後位子全部空出來，又能再問", async () => {
  const c = await w.firm(), wait = door(), m = model(w.near, async () => { await wait.gate; return { ok: 1 }; }, 1000), people = [c.iv, c.lead, c.onJob, c.other];
  let over = 0;
  await ready();
  const all = Array.from({ length: 60 }, (_, i) => settle(m.ask(people[i % 4]!)).finally(() => { over++; }));
  try {
    await until("其他 50 個沒有馬上說 busy", () => over >= 50 || m.sent > SEATS);
    assert.deepEqual([m.sent, over, await c.held()], [SEATS, 50, SEATS]);
  } finally { wait.open(); }
  const r = await Promise.all(all);
  assert.equal(r.filter((x) => x.value === 1).length, SEATS);
  for (const x of r) if (x.error) assert.ok(off("busy")(x.error), `應該是 busy：${x.error.message}`);
  assert.deepEqual([await c.spent(), await c.held()], [SEATS * 1000, 0]);
  assert.equal(await m.ask(c.iv), 1);
});
check("上限只剩一點點：同時問 20 個，只有一個送出，其他 busy；只多花那一次的費用", async () => {
  const limit = 5_000_000, c = await w.firm(limit, limit - 10), wait = door(), m = model(w.near, async () => { await wait.gate; return { ok: 1 }; }, EACH);
  let over = 0;
  await ready();
  const all = Array.from({ length: 20 }, () => settle(m.ask(c.iv)).finally(() => { over++; }));
  try { await until("其他 19 個沒有馬上說 busy", () => over >= 19 || m.sent > 1); assert.equal(m.sent, 1); } finally { wait.open(); }
  for (const x of await Promise.all(all)) if (x.error) assert.ok(off("busy")(x.error), x.error.message);
  assert.equal(await c.spent(), limit - 10 + EACH);
  await assert.rejects(m.ask(c.iv), off("limit"));
});
check("一直問到用完：每次不超過 0.2 美元時，總額超過上限不到一次的費用；每次多一點時，只多出同時那幾個各自多的", async () => {
  for (const [limit, cost] of [[5 * EACH + 1, EACH], [12 * EACH, EACH], [15 * EACH + 50_000, EACH], [12 * EACH, EACH * 1.25]] as const) {
    const c = await w.firm(limit), m = model(w.app, async () => { await new Promise((r) => setTimeout(r, 5)); return { ok: 1 }; }, cost);
    let done = false;
    // 12 個人各自一直按：busy 就再按，用完就停
    await Promise.all(Array.from({ length: 12 }, async () => { while (!done) { const { error } = await settle(m.ask(c.iv)); if (!error) continue; if (off("limit")(error)) done = true; else assert.ok(off("busy")(error), error.message); } }));
    const spent = await c.spent();
    // 最後一個送出時，已用的加上別人各算 0.2 美元還沒到上限，別人最多 9 個
    assert.ok(spent >= limit && spent < limit + cost + (SEATS - 1) * (cost - EACH), `上限 ${limit}、每次 ${cost}，花了 ${spent}`);
    assert.deepEqual([m.sent * cost, await c.held()], [spent, 0]);
  }
});
check("好幾個程式、各自的連線一起搶：還是只有 10 個；別家同時搶，各算各的", async () => {
  const c = await w.firm(), d = await w.firm(), ways: Db[] = [w.app, ...(await Promise.all(Array.from({ length: 8 }, () => w.program()))).map((p) => p.db)];
  const go = (f: typeof c) => Promise.all(Array.from({ length: 45 }, (_, i) => w.start(f.iv, undefined, ways[i % ways.length])));
  assert.deepEqual((await Promise.all([go(c), go(d)])).map(tally), [{ on: SEATS, busy: 35 }, { on: SEATS, busy: 35 }]);
  assert.deepEqual([await c.held(), await d.held()], [SEATS, SEATS]);
});
check("第一個還沒提交，第二個要等它，再照它的結果算；第一個取消了就輪到第二個", async () => {
  for (const fail of [false, true]) {
    const c = await w.firm(EACH), r = await w.inTurn([c.iv, start], [c.lead, start], fail);
    assert.deepEqual([r.second.value, await c.held()], [fail ? "on" : "busy", 1]);
  }
});
check("送出的程式被砍掉：位子留著，4 分鐘後自己空出來", async () => {
  const c = await w.firm(EACH), p = await w.program();
  assert.equal(await w.start(c.iv, undefined, p.db), "on");
  await p.kill();
  assert.equal(await w.start(c.lead), "busy");
  await c.older("4 minutes 1 second");
  assert.deepEqual(tally((await w.together(Array.from({ length: 8 }, () => [c.lead, start] as [typeof c.lead, typeof start]))).map((x) => x.value ?? x.error)), { on: 1, busy: 7 }, "空出來的只有一個位子");
});

// 順序是做出來的，不靠運氣：把 iv.ai_used 換成「算完先停住」的版本（數字和原本一樣），停住的時候另一條連線記費用、還位子，再放行。做完換回來
check("讀完用量、還沒數位子的時候，另一個剛記完費用、還了位子：不能多送一個", async () => {
  const limit = 5 * EACH, c = await w.firm(limit, limit - 10), run = randomUUID(), KEY = 20_260_020;
  assert.equal(await w.start(c.iv, run), "on");
  const owned = (sql: string) => w.owner.tx(async (q) => { await q("set local role iv_owner"); await q(sql); });
  const [old] = await w.sys("select pg_get_functiondef('iv.ai_used(uuid, boolean)'::regprocedure) as f, prosrc as body from pg_proc where oid = 'iv.ai_used(uuid, boolean)'::regprocedure");
  await owned(`create or replace function iv.ai_used(p_tenant uuid, p_today boolean) returns bigint language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $f$
    declare v bigint := (${old!.body}); begin perform pg_advisory_xact_lock_shared(${KEY}); return v; end $f$`);
  const wait = door(), locked = door();
  const held = w.owner.tx(async (q) => { await q("select pg_advisory_xact_lock($1)", [KEY]); locked.open(); await wait.gate; });
  try {
    await Promise.race([locked.gate, held]);
    const second = settle(w.start(c.lead));
    await until("沒有測到：ai_start 沒有停在算用量的地方", async () => (await w.sys("select 1 from pg_locks where locktype = 'advisory' and not granted")).length > 0);
    let back = false;
    const first = settle((async () => { await as(c.iv, (q) => q("select iv.add_ai_usage('score', $1)", [EACH]), w.app); await w.done(c.iv, run); })()).finally(() => { back = true; });
    // 記好、還好了；或是它也要排隊等 ai_start，那也算擋住了
    await until("費用沒有記好，也沒有在排隊", async () => back || (await w.sys("select 1 from pg_locks where locktype <> 'advisory' and not granted")).length > 0);
    wait.open();
    const got = await second;
    assert.equal((await first).error, undefined);
    assert.equal(await c.spent(), limit - 10 + EACH, "前提：上限已經用完");
    assert.ok(got.value === "limit" || got.value === "busy", `已經用完，卻又放行：${got.value ?? got.error?.message}`);
    assert.equal(await c.held(), 0);
  } finally { wait.open(); await held.catch(() => {}); await owned(old!.f as string); }
  assert.equal(await w.start(c.lead), "limit");
});
