// 還原後重做統編指令，兩個營運人員同時做（db/0019_tax.sql 的 iv.tax_turn）。約定見 CONTRACT.md「統編被別人先註冊」的「還原」；一個人照順序做的在 tests/ops-restore-tax.test.ts。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "../core/db.ts";
import { begin, firm, openOps, type World } from "./ops-kit.ts";
import { settle } from "./quota-kit.ts";
import { mailTo, taxId } from "./signup-kit.ts";
import { taxKit } from "./tax-kit.ts";

/** 重做清單整個資料庫只有一份，所以每一條檢查用自己的資料庫。 */
const check = (name: string, f: (w: World) => Promise<void>) => test(name, { timeout: 60_000 }, async () => { const w = await openOps(); try { await f(w); } finally { await w.close(); } });
/** 照順序放進重做清單，和 scripts/restore.ts 寫的一樣。 */
async function list(w: World, ...items: [kind: string, company: string][]) {
  const runs = items.map(() => randomUUID());
  for (const [i, [kind, company]] of items.entries()) await w.sys("insert into iv.tax_redo (run, company, kind, at) values ($1, $2, $3, now() - interval '1 day' + $4 * interval '1 second')", [runs[i], company, kind, i]);
  return runs as [string, string];
}
type Call = (on: Db) => Promise<unknown>;
/** 先留紀錄，回傳真的去做的那一步。 */
async function call(who: Db, action: "tax.release" | "tax.set", company: string, ...args: string[]): Promise<Call> {
  const { run } = await begin(who, action, company), all = [run, company, ...args];
  return (on) => on.tx((q) => q(`select iv.ops_${action.replace(".", "_")}(${all.map((_, i) => `$${i + 1}`).join(", ")})`, all));
}
async function start(who: Db): Promise<Call> {
  const { run } = await begin(who, "signup.start", "signup");
  return (on) => on.tx((q) => q("select iv.ops_switch($1, 'signup', false)", [run]));
}
/** sean 做完先不提交，amy 要等他，再放行。 */
async function both(w: World, first: Call, second: Call) {
  let go!: () => void, got!: () => void;
  const gate = new Promise<void>((r) => { go = r; }), reached = new Promise<void>((r) => { got = r; });
  const one = settle(first({ end: async () => {}, tx: (run) => w.sean.tx(async (q) => { const r = await run(q); got(); await gate; return r; }) }));
  await Promise.race([reached, one.then((r) => { if (r.error) throw r.error; })]);
  const two = settle(second(w.amy));
  try { for (let i = 0; !(await w.sys("select 1 from pg_locks where not granted")).length; i++) { assert.ok(i < 300, "第二個沒有等第一個"); await sleep(10); } } finally { go(); }
  return [(await one).error?.message ?? "好", (await two).error?.message ?? "好"];
}
const done = async (w: World) => (await w.sys("select cardinality(done_runs) as n from iv.tax_redo order by at")).map((r) => r.n);

check("取消的同一項、同樣的內容同時送：只做一次，不會用掉下一項", async (w) => {
  const f = await firm(w), mail = mailTo(), [one] = await list(w, ["release", f.tenant], ["release", f.tenant]);
  assert.deepEqual(await both(w, await call(w.sean, "tax.release", f.tenant, f.tax, mail, one), await call(w.amy, "tax.release", f.tenant, f.tax, mail, one)), ["好", "ops_same"]);
  assert.deepEqual(await done(w), [1, 0]);
});
check("改號碼的同一項、同樣的內容同時送：只做一次，不會用掉下一項", async (w) => {
  const f = await firm(w), right = taxId(), [one] = await list(w, ["set", f.tenant], ["set", f.tenant]);
  assert.deepEqual(await both(w, await call(w.sean, "tax.set", f.tenant, right, one), await call(w.amy, "tax.set", f.tenant, right, one)), ["好", "ops_same"]);
  assert.deepEqual([await done(w), await taxKit(() => w).taxOf(f.tenant)], [[1, 0], right]);
});
check("同一項、不同的 Email 同時送：後到的算改正，只有它的算數；一樣不會用掉下一項", async (w) => {
  const f = await firm(w), last = mailTo(), [one] = await list(w, ["release", f.tenant], ["release", f.tenant]);
  assert.deepEqual(await both(w, await call(w.sean, "tax.release", f.tenant, f.tax, mailTo(), one), await call(w.amy, "tax.release", f.tenant, f.tax, last, one)), ["好", "好"]);
  assert.deepEqual(await done(w), [2, 0]);
  assert.deepEqual(await w.sys("select email_hash = iv.hash($2) as last from iv.tax_claims where tenant_id = $1", [f.tenant, last]), [{ last: true }]);
});
check("公司不在這個資料庫的同一項同時送：一樣只算一次", async (w) => {
  const f = await firm(w), away = randomUUID(), mail = mailTo();
  await taxKit(() => w).release(f.tenant, f.tax, mailTo());
  const [one] = await list(w, ["release", away], ["release", away]);
  assert.deepEqual(await both(w, await call(w.sean, "tax.release", away, f.tax, mail, one), await call(w.amy, "tax.release", away, f.tax, mail, one)), ["好", "ops_same"]);
  assert.deepEqual(await done(w), [1, 0]);
});
for (const next of [true, false]) check(next ? "下一項先做：同時送的改正就不能改了" : "改正先做：同時送的下一項照常", async (w) => {
  const f = await firm(w), g = await firm(w), [one, two] = await list(w, ["release", f.tenant], ["release", g.tenant]);
  await (await call(w.sean, "tax.release", f.tenant, f.tax, mailTo(), one))(w.sean);
  const step = (who: Db) => call(who, "tax.release", g.tenant, g.tax, mailTo(), two), fix = (who: Db) => call(who, "tax.release", f.tenant, f.tax, mailTo(), one);
  assert.deepEqual(next ? await both(w, await step(w.sean), await fix(w.amy)) : await both(w, await fix(w.sean), await step(w.amy)), ["好", next ? "tax_redo_other" : "好"]);
  assert.deepEqual(await done(w), next ? [1, 1] : [2, 1]);
});
check("最後一項和恢復註冊同時：恢復會等它做完；恢復先的話，就不能再改", async (w) => {
  const f = await firm(w), [one] = await list(w, ["release", f.tenant]), redo = (who: Db) => call(who, "tax.release", f.tenant, f.tax, mailTo(), one);
  assert.deepEqual(await both(w, await redo(w.sean), await start(w.amy)), ["好", "好"]);
  const g = await firm(w), [last] = await list(w, ["release", g.tenant]), again = (who: Db) => call(who, "tax.release", g.tenant, g.tax, mailTo(), last);
  await (await again(w.sean))(w.sean);
  assert.deepEqual(await both(w, await start(w.sean), await again(w.amy)), ["好", "tax_redo_other"]);
});
