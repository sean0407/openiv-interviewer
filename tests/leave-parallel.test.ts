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
const ran = (x: Outcome<unknown>) => { won(x, "排程"); return x.value as { deleted: number; waiting: number; failed: number; more: boolean }; };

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
  await assert.rejects(p.db.tx(async (q) => { await q("set local role iv_job"); await q("select * from iv.leave_run(200)"); await p.kill(); await q("select 1"); }));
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
