// 真的同時：取消與到期、兩個排程、開始面試、下單、退款、刪到一半斷線。真的 Postgres、多條連線、網站身分。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Query, Who } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import * as l from "../core/leave.ts";
import { KEY, leaveKit, NOBODY } from "./leave-kit.ts";
import { openPostgres, type Outcome } from "./quota-kit.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => {
  pg = await openPostgres();
  // 只為了測試：網站的登入帳號也能切成 iv_job 與 iv_pay，真的用好幾條連線跑
  await pg.owner.tx((q) => q("grant iv_job, iv_pay to iv_login"));
  await pg.owner.tx((q) => q("grant iv_job to iv_boss with inherit false, set true"));
}, { timeout: 120_000 });
after(() => pg?.close());
const k = leaveKit(() => pg.owner, () => pg.app);
const SLOW = { timeout: 180_000 }, ROUNDS = 5;
type Go = [Who, (q: Query) => Promise<unknown>];
type Co = Awaited<ReturnType<typeof k.small>>;
const won = (x: Outcome<unknown>, what: string) => { if (x.error) assert.fail(`${what} 應該成功：${x.error.message}`); };
const lost = (x: Outcome<unknown>, codes: string[], what: string) => { assert.ok(x.error, `${what} 應該被拒絕`); assert.ok(codes.includes(codeOf(x.error)), `${what} ${codeOf(x.error)} ${x.error!.message}`); };
const ran = (x: Outcome<unknown>) => { won(x, "排程"); return x.value as { deleted: number; waiting: number; failed: number; more: boolean; codes: string[] }; };

const ask = (x: Co, who = x.admin): Go => [who, (q) => l.ask(q, x.name, KEY)];
const cancel = (x: Co, who = x.second): Go => [who, l.cancel];
const run = (limit = 200): Go => [NOBODY, async (q) => { await q("set local role iv_job"); return (await q("select * from iv.leave_run($1)", [limit]))[0]; }];
const begin = (x: Co, mode = "room"): Go => [x.iv, (q) => q("select iv.start_interview($1, $2)", [x.meet.id, mode])];
const due = async () => { const x = await k.small(); await k.asks(x); await k.due(x); return x; };

test("取消和到期：先取消的就不刪；先開始刪的就不能取消；絕不會取消成功卻被刪", SLOW, async () => {
  const a = await due(), x = await pg.inTurn(cancel(a), run());
  won(x.first, "取消"); assert.equal(ran(x.second).deleted, 0); assert.equal(await k.status(a), "active");
  assert.equal((await k.counts(a.tenant)).candidates, 1);
  const b = await due(), y = await pg.inTurn(run(), cancel(b));
  assert.equal(ran(y.first).deleted, 1); lost(y.second, ["leave_started"], "取消"); assert.equal(await k.status(b), "deleted");
  const c = await due(), z = await pg.inTurn(run(), cancel(c), true);
  assert.ok(z.first.error); won(z.second, "排程整批退回之後的取消"); assert.equal(await k.status(c), "active");
  for (let i = 0; i < ROUNDS; i++) {
    const r = await due(), [e, s] = await pg.together([cancel(r), run()]);
    ran(s!);
    if (e!.error) lost(e!, ["leave_started", "forbidden"], "取消");
    assert.equal(await k.status(r), e!.error ? "deleted" : "active");
    assert.equal((await k.counts(r.tenant)).candidates, e!.error ? 0 : 1);
  }
});

test("兩位管理員同時要求只有一個成立；要求和取消不會留下兩個等待中的", SLOW, async () => {
  const x = await k.small(), a = await pg.inTurn(ask(x), ask(x, x.second));
  won(a.first, "要求"); lost(a.second, ["leave_asked"], "第二個");
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.small(), all = await pg.together([ask(r), ask(r, r.second), ask(r), ask(r, r.second)]);
    assert.equal(all.filter((o) => !o.error).length, 1);
    for (const o of all) if (o.error) lost(o, ["leave_asked"], "要求");
    const [c, d] = await pg.together([cancel(r), cancel(r, r.admin)]);
    assert.equal([c!, d!].filter((o) => !o.error).length, 1);
  }
});

test("要求刪除和開始面試（連手動）：先開始的照常；先要求的就開始不了", SLOW, async () => {
  for (const mode of ["room", "manual"]) {
    const a = await k.small(), x = await pg.inTurn(begin(a, mode), ask(a));
    won(x.first, "開始"); won(x.second, "要求");
    assert.equal((await k.sys("select status from iv.interviews where id = $1", [a.meet.id]))[0]!.status, "live");
    const b = await k.small(), y = await pg.inTurn(ask(b), begin(b, mode));
    won(y.first, "要求"); lost(y.second, ["company_leaving"], `開始 ${mode}`);
  }
});

test("要求刪除和下單：先要求的就買不了；先下單的，到期時會等付款有結果", SLOW, async () => {
  await k.sys("update iv.pay_state set swept_at = clock_timestamp()");
  const go = (x: Co): Go => [x.admin, (q) => q("select id from iv.pay_start('pack20', 'ecpay', null, '90000001', '抬頭', clock_timestamp())")];
  const a = await k.small(), x = await pg.inTurn(ask(a), go(a));
  won(x.first, "要求"); lost(x.second, ["company_leaving"], "下單");
  const b = await k.small(), y = await pg.inTurn(go(b), ask(b));
  won(y.first, "下單"); won(y.second, "要求"); await k.due(b);
  const got = await k.once(); assert.deepEqual([got.deleted, got.waiting, await k.status(b)], [0, 1, "active"]);
  await k.run(b.admin, l.cancel);
});

test("到期刪除和逾期訂單的付款通知：先入帳的就先不刪；先開始刪的，錢記下來、不給場次、列給營運", SLOW, async () => {
  const paid = (no: string): Go => [NOBODY, async (q) => { await q("set local role iv_pay"); return (await q("select iv.pay_paid($1, 2490, $2, '7', clock_timestamp()) as first", [no, `E${no}`]))[0]!.first; }];
  const late = async () => {
    const x = await k.small(), id = await k.buy(x, { status: "expired", bill: null });
    await k.asks(x); await k.due(x);
    return { x, id, no: (await k.sys("select trade_no from iv.pay_orders where id = $1", [id]))[0]!.trade_no as string };
  };
  const seen = async (id: string) => (await k.sys("select o.status, o.gone_open, (select count(*)::int from iv.quota_ledger where order_id = o.id) as credits, (select count(*)::int from iv.pay_invoices where order_id = o.id) as bills from iv.pay_orders o where o.id = $1", [id]))[0]!;
  const a = await late(), one = await pg.inTurn(paid(a.no), run());
  won(one.first, "入帳"); assert.deepEqual([ran(one.second).deleted, ran(one.second).waiting, await k.status(a.x)], [0, 1, "active"]);
  assert.deepEqual(await seen(a.id), { status: "paid", gone_open: false, credits: 1, bills: 1 });
  await k.run(a.x.admin, l.cancel);
  // 一批刪完；另一種是只刪了一批，還在刪
  for (const limit of [200, 1]) {
    const b = await late(); if (limit === 1) await k.interview(b.x);
    const two = await pg.inTurn(run(limit), paid(b.no));
    ran(two.first); won(two.second, "入帳"); assert.equal(two.second.value, true);
    assert.equal(await k.status(b.x), limit === 1 ? "deleting" : "deleted");
    await l.sweep(k.job(), 1);
    assert.deepEqual([await k.status(b.x), await seen(b.id)], ["deleted", { status: "paid", gone_open: true, credits: 0, bills: 0 }]);
  }
  const c = await late(), many = await pg.together([run(), paid(c.no), paid(c.no), paid(c.no)]);
  ran(many[0]!); assert.equal(many.slice(1).filter((o) => o.value === true).length, 1, "同時通知只記一次");
  const gone = await k.status(c.x) === "deleted";
  assert.deepEqual(await seen(c.id), { status: "paid", gone_open: gone, credits: gone ? 0 : 1, bills: gone ? 0 : 1 });
  if (!gone) await k.run(c.x.admin, l.cancel);
});

test("到期刪除和匯出、下載：先開始刪的，等到了也拿不到，不會再寫進帶帳號的稽核；先下載的，刪除等它做完", SLOW, async () => {
  const actors = async (tenant: string) => (await k.sys("select 1 from iv.audit where tenant_id = $1 and actor is not null and at > now() - interval '1 minute' and action like 'leave_exports.%'", [tenant])).length;
  const make = (x: Co): Go => [x.admin, (q) => l.makeExport(q, x.name)], load = (x: Co, id: string): Go => [x.admin, (q) => q("select n from iv.leave_part($1, 1)", [id])];
  for (const what of ["匯出", "下載"]) for (const limit of [200, 1]) {
    const x = await due(); if (limit === 1) await k.interview(x);
    const e = await k.run(x.admin, (q) => l.makeExport(q, x.name)), job = what === "匯出" ? make(x) : load(x, e.id), before = await actors(x.tenant);
    const got = await pg.inTurn(run(limit), job);
    ran(got.first); lost(got.second, ["forbidden"], `${what}，一批 ${limit} 位`);
    assert.equal(await actors(x.tenant), limit === 1 ? before : 0, "刪了才寫進稽核");
    await l.sweep(k.job(), null);
    assert.deepEqual((await k.log(x.tenant)).map((r) => [r.actor, r.action]), [[null, "tenants.purge"]]);
    const y = await due(), f = await k.run(y.admin, (q) => l.makeExport(q, y.name)), other = await pg.inTurn(what === "匯出" ? make(y) : load(y, f.id), run());
    won(other.first, what); assert.equal(ran(other.second).deleted, 1);
    assert.deepEqual((await k.log(y.tenant)).map((r) => [r.actor, r.action]), [[null, "tenants.purge"]]);
  }
});

test("一家鎖不到、一家太慢：都不擋後面的公司；留下代碼，不留訊息；下次先做好的；放開後就刪完", SLOW, async () => {
  const order = async (n: number) => { const all = []; for (let i = 0; i < n; i++) all.push(await due()); return all.sort((a, b) => (a.tenant < b.tenant ? -1 : 1)); };
  const code = async (x: Co) => (await k.sys("select failed_code from iv.leavings where tenant_id = $1", [x.tenant]))[0]!.failed_code;
  const go = (ms: number) => pg.app.tx(async (q) => { await q(`set local statement_timeout = ${ms}`); await q("set local lock_timeout = 0"); await q("set local role iv_job"); return (await q("select * from iv.leave_run()"))[0]!; });
  const [held, fine] = await order(2) as [Co, Co];
  let release!: () => void, locked!: () => void;
  const gate = new Promise<void>((r) => { release = r; }), ready = new Promise<void>((r) => { locked = r; });
  const holder = pg.owner.tx(async (q) => { await q("select 1 from iv.tenants where id = $1 for update", [held.tenant]); locked(); await gate; });
  try {
    await ready;
    const got = await go(60_000);
    assert.deepEqual([got.deleted, got.failed, got.more, got.codes], [1, 1, true, ["55P03"]]);
    assert.deepEqual([await k.status(fine), await k.status(held), await code(held)], ["deleted", "active", "55P03"]);
  } finally { release(); await holder; }
  assert.deepEqual(await l.sweep(k.job(), null), { deleted: 1, waiting: 0, failed: 0, done: true });
  assert.equal(await code(held), null);

  // 太慢：資料庫的時間上限到了會取消整句，那一家要記下來，別家在下一次呼叫做
  const [slow, next, last] = await order(3) as [Co, Co, Co];
  await k.sys(`create function iv.test_slow() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$ begin if old.tenant_id in ('${slow.tenant}', '${last.tenant}') then perform pg_sleep(600); end if; return old; end $$`);
  await k.sys("create trigger test_slow before delete on iv.jobs for each row execute function iv.test_slow()");
  try {
    const first = await go(3000);
    assert.deepEqual([first.deleted, first.failed, first.more, first.codes, await code(slow)], [0, 1, true, ["57014"], "57014"]);
    const second = await go(60_000);
    assert.deepEqual([second.deleted, second.more, await k.status(next)], [1, true, "deleted"], "好的要先做");
    const third = await go(3000);
    assert.deepEqual([third.deleted, third.failed, third.more, third.codes, await code(last)], [0, 2, true, ["57014"], "57014"], "兩家都還有小批可以試");
    const fourth = await go(3000), fifth = await go(3000);
    assert.deepEqual([fourth.deleted, fourth.failed, fourth.more, fourth.codes], [0, 2, true, ["57014"]], "另一家的小批還沒試");
    assert.deepEqual([fifth.deleted, fifth.failed, fifth.more, fifth.codes], [0, 2, false, ["57014"]], "每一家只試整批、小批各一次，不能一直繞");
    for (const x of [slow, last]) assert.equal((await k.counts(x.tenant)).candidates, 1, "整批退回");
  } finally { await k.sys("drop trigger test_slow on iv.jobs"); await k.sys("drop function iv.test_slow()"); }
  assert.deepEqual(await l.sweep(k.job(), null), { deleted: 2, waiting: 0, failed: 0, done: true });
});

test("付款卡住的公司：這一批還在刪別家時，不會被鎖著；取消、入帳照常", SLOW, async () => {
  const stuck = await k.small(); await k.buy(stuck, { status: "pending", bill: null }); await k.asks(stuck); await k.due(stuck);
  await k.sys("update iv.leavings set failed_at = now(), failed_code = '55P03' where tenant_id = $1", [stuck.tenant]);
  // 卡住的要先輪到：另一家的上次失敗時間排在後面
  const other = await due(); await k.sys("update iv.leavings set failed_at = now() + interval '1 second', failed_code = '55P03' where tenant_id = $1", [other.tenant]);
  let release!: () => void, did!: (v: { deleted: number; waiting: number }) => void;
  const gate = new Promise<void>((r) => { release = r; }), ready = new Promise<{ deleted: number; waiting: number }>((r) => { did = r; });
  const work = pg.app.tx(async (q) => { await q("set local role iv_job"); did((await q("select * from iv.leave_run()"))[0] as never); await gate; });
  try {
    const got = await Promise.race([ready, work.then(() => assert.fail("沒有跑到"))]);
    assert.deepEqual([got.deleted, got.waiting], [1, 1]);
    // 不等：有人鎖著就馬上丟 55P03
    await pg.owner.tx((q) => q("select 1 from iv.tenants where id = $1 for no key update nowait", [stuck.tenant]));
  } finally { release(); await work; }
  await k.run(stuck.admin, l.cancel);
  assert.equal(await k.status(other), "deleted");
});

test("兩個排程同時跑：每家只刪一次、只留一筆紀錄，不會卡死", SLOW, async () => {
  const all = [await due(), await due(), await due()], other = await k.small(), was = await k.all(other.tenant);
  let total = 0;
  for (let i = 0; i < 10; i++) {
    const got = (await pg.together([run(1), run(1), run(1)])).map(ran);
    for (const g of got) { total += g.deleted; assert.equal(g.failed, 0); }
    if (got.every((g) => !g.more)) break;
  }
  assert.equal(total, 3);
  for (const x of all) { assert.equal(await k.status(x), "deleted"); assert.equal((await k.log(x.tenant)).length, 1); }
  assert.deepEqual(await k.all(other.tenant), was);
});

test("刪到一半斷線：那一批整個不算，前面做好的留著；再叫就刪完，沒有殘留，別家沒事", SLOW, async () => {
  const x = await k.full(), other = await k.full(), was = await k.all(other.tenant);
  await k.asks(x as never); await k.due(x);
  const first = await k.once(1);
  assert.deepEqual([first.more, await k.status(x), (await k.counts(x.tenant)).candidates], [true, "deleting", 1]);
  const half = await k.all(x.tenant), p = await pg.program();
  // 切斷後不再送任何查詢：對已經斷的連線再寫，套件會在別的地方丟錯
  let did!: () => void;
  const reached = new Promise<void>((r) => { did = r; });
  const work = p.db.tx(async (q) => { await q("set local role iv_job"); await q("select * from iv.leave_run(200)"); did(); await new Promise(() => {}); }).then(() => "提交了", () => "斷了");
  assert.equal(await Promise.race([reached, work]), undefined);
  await p.kill();
  assert.deepEqual(await k.all(x.tenant), half, "斷線的那一批要整個退回");
  assert.deepEqual(await l.sweep(k.job(), null), { deleted: 1, waiting: 0, failed: 0, done: true });
  await k.wiped(x);
  assert.deepEqual(await k.all(other.tenant), was);
});

test("刪除公司和同一個人加入別家公司：帳號不會被刪掉", SLOW, async () => {
  const x = await due(), y = await k.small(), [who] = await k.sys("select email from iv.accounts where id = $1", [x.iv.me]);
  const add: Go = [y.admin, (q) => q("select iv.add_member($1, '新同事', false, false)", [who!.email])];
  const a = await pg.inTurn(add, run());
  won(a.first, "加入"); assert.deepEqual([ran(a.second).deleted, ran(a.second).failed], [1, 0], "等加入的人做完，再看他還在不在別家");
  await l.sweep(k.job(), null);
  assert.equal(await k.status(x), "deleted");
  assert.equal((await k.sys("select 1 from iv.memberships m join iv.accounts a on a.id = m.account_id where m.tenant_id = $1 and a.email = $2", [y.tenant, who!.email])).length, 1);
});
