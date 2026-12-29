// 取消統編和註冊、下單、改正、停止使用同時發生。約定見 CONTRACT.md「統編被別人先註冊」。寫功能的人不能改這個檔。
// 檔名是 parallel，所以 tests/remote-verify.ts 也會在外部的 Postgres 上跑。其他的檢查在 tests/ops-tax.test.ts。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { as, type Db } from "../core/db.ts";
import * as l from "../core/leave.ts";
import { KEY } from "./leave-kit.ts";
import { begin, firm, openOps, type Firm, type World } from "./ops-kit.ts";
import { settle } from "./quota-kit.ts";
import { mailTo } from "./signup-kit.ts";
import { taxKit } from "./tax-kit.ts";

let w: World, has = false;
before(async () => { w = await openOps(); has = (await w.sys("select to_regclass('iv.tax_claims') is not null as ok"))[0]!.ok; }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { assert.ok(has, "還沒有 db/0019_tax.sql"); await f(); });
const t = taxKit(() => w);
/** 提交之前停住，直到 go()。 */
function stopped(db: Db) {
  let go!: () => void, got!: () => void;
  const gate = new Promise<void>((r) => { go = r; }), reached = new Promise<void>((r) => { got = r; });
  return { go, reached, db: { end: async () => {}, tx: (run) => db.tx(async (q) => { const r = await run(q); got(); await gate; return r; }) } as Db };
}
const stuck = async () => { for (let i = 0; !(await w.sys("select 1 from pg_locks where not granted")).length; i++) { assert.ok(i < 300, "第二個沒有等第一個"); await sleep(10); } };
/** first 做完先不提交，second 要卡住等它，再放行。 */
async function turns(on: Db, first: (on: Db) => Promise<unknown>, second: () => Promise<unknown>) {
  const a = stopped(on), one = settle(first(a.db));
  await Promise.race([a.reached, one.then((r) => { if (r.error) throw r.error; })]);
  const two = settle(second());
  try { await stuck(); } finally { a.go(); }
  return [(await one).error?.message ?? "好", (await two).error?.message ?? "好"];
}
const released = async (f: Firm, email: string) => { const { run } = await begin(w.sean, "tax.release", f.tenant); return (on: Db) => on.tx((q) => q("select iv.ops_tax_release($1, $2, $3, $4)", [run, f.tenant, f.tax, email])); };
const setTo = async (f: Firm, tax: string) => { const { run } = await begin(w.sean, "tax.set", f.tenant); return (on: Db) => on.tx((q) => q("select iv.ops_tax_set($1, $2, $3)", [run, f.tenant, tax])); };

check("取消的同時有人正在用同一個統編開通：等到之後一樣被拒絕，只有指定的 Email 開得了", async () => {
  for (const mine of [false, true]) {
    const f = await firm(w), real = mailTo(), token = await t.applied(f.tax, mine ? real : mailTo());
    const release = await released(f, real);
    assert.deepEqual(await turns(w.sean, release, () => t.open(token)), ["好", mine ? "好" : "tax_id_taken"]);
    assert.equal(!!(await t.holder(f.tax)), mine);
  }
});
check("取消的同時正在下單：先下單的留著；取消先的，下單被拒絕", async () => {
  await w.sys("update iv.pay_state set swept_at = now()");
  const pay = (f: Firm) => (on: Db) => as(f.admin, (q) => q("select iv.pay_start('pack20', 'ecpay', null, null, null, now())"), on);
  const a = await firm(w), one = await released(a, mailTo());
  assert.deepEqual(await turns(w.app, pay(a), () => one(w.sean)), ["好", "好"]);
  assert.deepEqual(await w.sys("select tax_id from iv.pay_orders where tenant_id = $1", [a.tenant]), [{ tax_id: a.tax }]);
  const b = await firm(w), two = await released(b, mailTo()), typed = () => as(b.admin, (q) => q("select iv.pay_start('pack20', 'ecpay', null, $1, '虛構買受人', now())", [b.tax]), w.app);
  assert.deepEqual(await turns(w.sean, two, typed), ["好", "tax_id_lost"]);
  assert.deepEqual(await w.sys("select 1 from iv.pay_orders where tenant_id = $1", [b.tenant]), []);
});
check("取消的同時另一家要登記同一個統編，或真正的公司剛好開通、這邊又要還回去：只有一家拿到", async () => {
  const f = await firm(w), g = await firm(w), release = await released(f, mailTo()), take = await setTo(g, f.tax);
  assert.deepEqual(await turns(w.sean, release, () => take(w.sean)), ["好", "tax_id_reserved"]);
  assert.deepEqual([await t.taxOf(g.tenant), await t.holder(f.tax)], [g.tax, undefined]);
  const h = await firm(w), real = mailTo();
  await t.release(h.tenant, h.tax, real);
  const token = await t.applied(h.tax, real), back = await setTo(h, h.tax);
  assert.deepEqual(await turns(w.app, (on) => t.open(token, on), () => back(w.sean)), ["好", "tax_id_held"]);
  const i = await firm(w), mail = mailTo();
  await t.release(i.tenant, i.tax, mail);
  const late = await t.applied(i.tax, mail), undo = await setTo(i, i.tax);
  assert.deepEqual(await turns(w.sean, undo, () => t.open(late)), ["好", "tax_id_taken"]);
  assert.equal(await t.holder(i.tax), i.tenant);
});
check("取消的同時管理員正在要求刪除公司：不管誰先，都不會留下害真正公司沒有試用的比對值", async () => {
  for (const first of ["ask", "release"]) {
    const f = await firm(w), release = await released(f, mailTo()), ask = (on: Db) => as(f.admin, (q) => l.ask(q, f.name, KEY), on);
    assert.deepEqual(first === "ask" ? await turns(w.app, ask, () => release(w.sean)) : await turns(w.sean, release, () => ask(w.app)), ["好", "好"]);
    assert.deepEqual(await w.sys("select mark from iv.leavings where tenant_id = $1", [f.tenant]), [{ mark: null }], first);
  }
});
check("同一個取消兩個人同時做：一個做完，另一個說已經是這樣", async () => {
  const f = await firm(w), real = mailTo(), one = await released(f, real), { run } = await begin(w.amy, "tax.release", f.tenant);
  assert.deepEqual(await turns(w.sean, one, () => w.amy.tx((q) => q("select iv.ops_tax_release($1, $2, $3, $4)", [run, f.tenant, f.tax, real]))), ["好", "ops_same"]);
});
