// 還原之後的「公司停止使用」（scripts/restore*）：備份之後才刪掉、取消、要求刪除的公司，和刪除後才收到的錢。約定見 tests/ops/RESTORE.md 與 CONTRACT.md「公司停止使用」。
// 真的 Postgres；紀錄檔用只屬於 iv_journal 的身分寫。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Db, Query } from "../core/db.ts";
import * as l from "../core/leave.ts";
import { decide, install, main, open, redo, shut } from "../scripts/restore.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { journal, keyOf, readJournal } from "../scripts/restore-journal.ts";
import { KEY, leaveKit } from "./leave-kit.ts";
import { clean, openOps, type Pg, type World } from "./ops-kit.ts";
import { openPostgres } from "./quota-kit.ts";

const T = { timeout: 170_000 };
let w: World, home: string, reader: Db, n = 0;
const reads = async (on: Db): Promise<Db> => { await on.tx((q) => q("grant iv_journal to current_user with inherit false, set true")); return { end: async () => {}, tx: (run) => on.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) }; };
const jobs = (on: Db) => on.tx((q) => q("grant iv_job to current_user with inherit false, set true"));
before(async () => { w = await openOps(); home = mkdtempSync(join(tmpdir(), "iv-leave-")); await w.owner.tx(install); reader = await reads(w.owner); await jobs(w.owner); }, T);
after(async () => { await w?.close(); if (home) rmSync(home, { recursive: true, force: true }); });
const path = (x: string) => join(home, `${x}${++n}`);
const k = leaveKit(() => w.owner, () => w.app);
type Kit = typeof k;
async function fresh(f: (to: Pg, sys: Query, kit: Kit) => Promise<void>) {
  const to = await openPostgres();
  try { await f(to, (sql, params) => to.owner.tx((q) => q(sql, params)), leaveKit(() => to.owner, () => to.app)); } finally { await to.close(); }
}
const stopped = () => new Date(Date.now() - 120_000), all = (more = {}) => ({ stopped: stopped(), damaged: null, yes: true, key: KEY, ...more });
const codes = (r: { problems: { code: string; id?: string }[] }) => r.problems.map((p) => (p.id ? `${p.code} ${p.id}` : p.code)).sort();
const cancel = (x: { admin: { me: string; tenant: string } }) => k.run(x.admin, l.cancel);
const no = async (id: string) => (await k.sys("select trade_no from iv.pay_orders where id = $1", [id]))[0]!.trade_no as string;
const pay = async (id: string, ecpay: string) => k.sys("select iv.pay_paid($1, 2490, $2, null, now())", [await no(id), ecpay]);
/** 沒付成的舊訂單：公司刪了之後，綠界還可能通知付款成功。 */
const old = (x: { tenant: string; admin: { me: string; tenant: string } }) => k.buy(x, { status: "expired", bill: null });
/** 刪除要求的樣子，時間到微秒。 */
const asks = (q: Query, tenant: string) => q("select id::text, asked_at::text, due_at::text, canceled_at::text, done_at::text, mark from iv.leavings where tenant_id = $1 order by due_at", [tenant]);
const orders = (q: Query, ids: string[]) => q("select o.id, o.status, o.gone_open, o.ecpay_no, o.paid_at::text, o.refunded_at::text, (select jsonb_agg(c -> 'result') from jsonb_array_elements(o.closings) c where c ->> 'result' like 'deleted%') as how, v.status as bill, v.number, v.issued_at::text from iv.pay_orders o left join iv.pay_invoices v on v.order_id = o.id where o.id = any($1) order by o.id", [ids]);
const stateOf = async (q: Query, tenant: string) => (await q("select status from iv.tenants where id = $1", [tenant]))[0]?.status as string | undefined;

test("備份之後刪掉的公司不會整家回來：刪完的、刪到一半的再刪乾淨；還在等的照原本的到期日等；取消的不會被刪；刪除後收到的錢和處理結果都在，一場都沒有多", T, async () => {
  w.need();
  const [gone, half, keep] = [await k.full(), await k.full(), await k.full()], [back, wait, twice] = [await k.small(), await k.small(), await k.small()], file = path("journal"), dir = path("copy");
  const late = [await old(gone), await old(gone), await old(gone)] as const, unseen = await old(gone);
  await k.asks(back); await k.asks(twice);
  await journal(reader, file, "new"); await backup(w.owner, dir);

  // ---- 備份之後 ----
  await cancel(back); await k.asks(wait);
  await cancel(twice); await k.asks(twice);
  await k.asks(gone); await k.due(gone); while ((await k.once()).more);
  assert.equal(await stateOf(k.sys, gone.tenant), "deleted");
  await k.asks(half); await k.due(half); await k.once(1);
  assert.equal(await stateOf(k.sys, half.tenant), "deleting", "沒有測到刪到一半");
  for (const [i, id] of late.entries()) await pay(id, `E9LATE${i}${n}`);
  await k.sys("select iv.pay_close_deleted($1, true, null, null, 'ecpay_checked', now())", [await no(late[1])]);
  await k.sys("select iv.pay_close_deleted($1, false, 'AB12345678', now() - interval '3 minutes', 'ecpay_checked', now())", [await no(late[2])]);
  await journal(reader, file);
  const text = readFileSync(file, "utf8"), [mark] = await k.sys("select mark from iv.leavings where tenant_id = $1", [gone.tenant]);
  assert.ok(mark!.mark);
  clean("紀錄檔", text, [gone.tag, gone.tax, half.tag, back.name, wait.name, "leave.test", mark!.mark as string, KEY, "綠界後台"]);
  // 後來從資料庫消失了也不會被當成取消
  assert.equal((await journal(reader, file)).added, 0);
  const kinds = readJournal(file)!.facts.filter((x) => x.kind.startsWith("leave") || x.kind.startsWith("gone")).map(keyOf);
  for (const [kind, tenant] of [["leave_deleted", gone.tenant], ["leave_deleted", half.tenant], ["leave_canceled", back.tenant], ["leave_canceled", twice.tenant], ["leave_asked", twice.tenant], ["leave_asked", wait.tenant]]) assert.ok(kinds.some((x) => x.startsWith(`${kind}:${tenant}:`)), `沒有記到 ${kind}`);
  const was = { orders: await orders(k.sys, [...late, unseen]), wait: await asks(k.sys, wait.tenant), back: await asks(k.sys, back.tenant), twice: await asks(k.sys, twice.tenant), gone: await asks(k.sys, gone.tenant), keep: await k.counts(keep.tenant) };

  await fresh(async (to, sys, kit) => {
    await restore(to.owner, dir, shut);
    for (const x of [gone, half]) assert.equal(await stateOf(sys, x.tenant), "active", "沒有測到：還原會整家回來");
    // 沒有密鑰：說得出是哪幾家
    const see = await redo(to.owner, file, all({ yes: false, key: null }));
    assert.deepEqual(codes(see), [gone, half, wait, twice].map((x) => `leave_mark ${x.tenant}`).sort());
    assert.equal(await stateOf(sys, gone.tenant), "active", "只看就刪了");
    const r = await redo(to.owner, file, all());
    assert.deepEqual([r.problems, r.todo, r.applied, r.window], [[], [], true, null]);
    assert.deepEqual([r.done.leave_deleted, r.done.leave_canceled, r.done.leave_asked, r.done.gone_paid, r.done.gone_refunded, r.done.gone_kept], [2, 2, 2, 3, 1, 1]);
    await kit.wiped(gone); await kit.wiped(half);
    assert.deepEqual(await sys("select name, tax_id, status from iv.tenants where id = any($1)", [[gone.tenant, half.tenant]]), [1, 2].map(() => ({ name: "已刪除的公司", tax_id: null, status: "deleted" })));
    assert.deepEqual({ orders: await orders(sys, [...late, unseen]), wait: await asks(sys, wait.tenant), back: await asks(sys, back.tenant), twice: await asks(sys, twice.tenant), gone: await asks(sys, gone.tenant) }, { orders: was.orders, wait: was.wait, back: was.back, twice: was.twice, gone: was.gone }, "和出事前不一樣");
    const now = await kit.counts(keep.tenant);
    assert.deepEqual({ ...now, audit: 0, consents: 0 }, { ...was.keep, audit: 0, consents: 0 }, "沒事的公司被動到了");
    const once = JSON.stringify([await kit.all(gone.tenant), await kit.all(wait.tenant), await kit.all(back.tenant), await kit.all(twice.tenant)]);
    const again = await redo(to.owner, file, all());
    assert.deepEqual([again.done, again.problems], [{}, []]);
    assert.equal(JSON.stringify([await kit.all(gone.tenant), await kit.all(wait.tenant), await kit.all(back.tenant), await kit.all(twice.tenant)]), once, "重複執行不能有影響");
    await open(to.owner, null, file);
    // 開放之後，刪除的排程不會多刪一家；沒記到的舊訂單付了錢，也不會變成場次
    await jobs(to.owner);
    assert.deepEqual(await kit.once(), { deleted: 0, waiting: 0, failed: 0, more: false, codes: [] });
    for (const x of [back, wait, twice, keep]) assert.equal(await stateOf(sys, x.tenant), "active");
    await sys("select iv.pay_paid($1, 2490, $2, null, now())", [await no(unseen), `E9SEEN${n}`]);
    assert.deepEqual((await sys("select trade_no from iv.pay_stuck(now()) where kind = 'deleted'")).map((x) => x.trade_no).sort(), [await no(late[0]), await no(unseen)].sort());
    assert.deepEqual(await sys("select 1 from iv.quota_ledger where tenant_id = $1", [gone.tenant]), []);
    // 接著記，下一次出事也還知道
    await journal(await reads(to.owner), file);
    const next = readJournal(file)!.facts.map(keyOf);
    for (const x of kinds.filter((y) => !y.startsWith("leave_canceled") && !y.includes("leave_asked"))) assert.ok(next.includes(x), `第二次出事時就不知道了：${x}`);
    assert.ok(next.some((x) => x.startsWith(`leave_canceled:${back.tenant}:`)));
  });
});

test("刪不掉的那一家：說出是哪一家，別家照刪；寫理由也不能開放，處理好再補做一次才行", T, async () => {
  w.need();
  while ((await k.once()).more); // 前一項留下、刪到一半的先刪完
  const [a, b] = [await k.small(), await k.small()], file = path("journal"), dir = path("copy");
  await journal(reader, file, "new"); await backup(w.owner, dir);
  for (const x of [a, b]) { await k.asks(x); await k.due(x); }
  while ((await k.once()).more);
  await journal(reader, file);
  await fresh(async (to, sys) => {
    await restore(to.owner, dir, shut);
    await sys("create table public.holds (job uuid references iv.jobs (id))");
    await sys("insert into public.holds select id from iv.jobs where tenant_id = $1", [a.tenant]);
    const r = await redo(to.owner, file, all());
    assert.deepEqual([codes(r), r.applied, r.done.leave_deleted], [[`leave_left ${a.tenant}`], true, 1]);
    assert.deepEqual([await stateOf(sys, a.tenant), await stateOf(sys, b.tenant)], ["active", "deleted"]);
    for (const reason of [null, "verified"]) await assert.rejects(open(to.owner, reason, file), /leave_left/);
    await sys("drop table public.holds");
    assert.deepEqual((await redo(to.owner, file, all())).problems, []);
    assert.equal(await stateOf(sys, a.tenant), "deleted");
    await open(to.owner, null, file);
  });
});

test("沒有記到的那一段：印出從什麼時候到什麼時候；還在等待刪除的每一家都列出來先問，不能直接開放", T, async () => {
  w.need();
  const x = await k.small(), y = await k.small(), plain = await k.small(), file = path("journal"), dir = path("copy");
  await k.asks(x);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await k.asks(y); await journal(reader, file);
  const covered = readJournal(file)!.covered!, at = new Date();
  await cancel(x); // 沒有記到
  await fresh(async (to, sys) => {
    await restore(to.owner, dir, shut);
    const mine = (r: { problems: { code: string; id?: string }[] }) => codes(r).filter((c) => [x, y, plain].some((z) => c.includes(z.tenant)));
    const r = await redo(to.owner, file, all({ stopped: at }));
    assert.ok(codes(r).includes("journal_gap"));
    assert.deepEqual(mine(r), [`leave_gap ${x.tenant}`, `leave_gap ${y.tenant}`].sort());
    assert.deepEqual(r.window, { from: covered, to: at.toISOString() });
    await assert.rejects(open(to.owner, null, file), /has_problems/);
    // 紀錄檔整個不見：從還原到的時間算起
    const [last] = await sys("select iv_restore.utc(max(at)) as at from iv.audit where at < (select min(at) from iv_restore.log where action = 'close')");
    const none = await redo(to.owner, join(home, "nowhere"), all({ yes: false }));
    assert.ok(mine(none).includes(`leave_gap ${x.tenant}`)); assert.ok(none.window!.from! <= last!.at && none.window!.from);
    const out: string[] = [], was = { ...process.env };
    try {
      process.env.JOURNAL_FILE = file; process.env.RESTORE_DATABASE_URL = "postgres://boss:test-only@branch.example.com/iv";
      assert.equal(await main(["redo", "--stopped", at.toISOString(), "--damaged", "none"], (s) => { out.push(s); }, async () => ({ tx: (f) => to.owner.tx(f), end: async () => {} })), 1);
      await main(["status"], (s) => { out.push(s); }, async () => ({ tx: (f) => to.owner.tx(f), end: async () => {} }));
    } finally { process.env = was; }
    assert.equal(out.filter((s) => s.includes(`不知道的空窗：${covered} 到 ${at.toISOString()}`)).length, 2, out.join("\n"));
    assert.match(out.join("\n"), /leave_gap .*sweep/);
  });
});

test("誤操作：開始壞之後才刪的公司要有人決定，說不刪就當作取消、之後排程也不會刪，刪除後收到的錢仍不變成場次；取消一定照做，不能選", T, async () => {
  w.need();
  const [wrong, right, early, regret, fresh_] = [await k.small(), await k.small(), await k.small(), await k.small(), await k.small()], file = path("journal"), dir = path("copy"), money = await old(wrong);
  await k.asks(regret);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await k.asks(early); await k.due(early); while ((await k.once()).more);
  await k.asks(wrong); await journal(reader, file); // 要求是壞掉之前，刪是之後
  const damaged = new Date(); await sleep(20);
  await k.asks(right); await k.asks(fresh_);
  await k.due(wrong); await k.due(right); while ((await k.once()).more);
  await cancel(regret); await pay(money, `E9WRONG${n}`);
  await journal(reader, file);
  const item = (kind: string, x: { tenant: string }) => keyOf(readJournal(file)!.facts.filter((y) => y.kind === kind && y.id.startsWith(x.tenant)).at(-1)!);
  await fresh(async (to, sys, kit) => {
    await restore(to.owner, dir, shut);
    // 剛剛才停的，最後一分鐘一定算空窗；這裡只看這幾家
    const five = [wrong, right, early, regret, fresh_], ask = all({ stopped: new Date(), damaged }), see = await redo(to.owner, file, ask);
    assert.equal(see.applied, false);
    assert.deepEqual(see.todo.map(keyOf).sort(), [item("leave_deleted", wrong), item("leave_deleted", right), item("leave_asked", fresh_)].sort());
    assert.deepEqual(see.auto.map(keyOf), [item("leave_canceled", regret)]);
    await assert.rejects(decide(to.owner, file, "no", [item("leave_canceled", regret)], "verified"), /bad_item/);
    await assert.rejects(decide(to.owner, file, "no", [item("gone_paid", { tenant: await no(money) })], "verified"), /bad_item/);
    await decide(to.owner, file, "no", [item("leave_deleted", wrong), item("leave_asked", fresh_)], "verified");
    await decide(to.owner, file, "yes", [item("leave_deleted", right)], "verified");
    const r = await redo(to.owner, file, ask);
    assert.deepEqual([r.applied, codes(r).filter((c) => five.some((x) => c.includes(x.tenant)) || c.includes("gone")), r.todo], [true, [], []], "說不刪的還在等");
    assert.deepEqual([await stateOf(sys, wrong.tenant), await stateOf(sys, right.tenant), await stateOf(sys, early.tenant)], ["active", "deleted", "deleted"]);
    await open(to.owner, "verified", file);
    await jobs(to.owner);
    await sys("update iv.leavings set asked_at = asked_at - interval '30 days', due_at = due_at - interval '30 days' where canceled_at is null and done_at is null");
    await kit.once();
    for (const x of [wrong, regret, fresh_]) assert.equal(await stateOf(sys, x.tenant), "active", "說不刪、取消了的被排程刪掉");
    assert.deepEqual((await orders(sys, [money])).map((o) => [o.status, o.gone_open]), [["paid", true]]);
    assert.deepEqual(await sys("select 1 from iv.quota_ledger where order_id = $1", [money]), [], "變成可以用的場次了");
    assert.ok((await sys("select 1 from iv.quota_ledger where tenant_id = $1", [wrong.tenant])).length);
  });
});

test("平常：最後一筆稽核跟著公司刪掉了，紀錄檔照樣接得下去；還原過的舊資料庫仍然不給接", T, async () => {
  w.need();
  const x = await k.small(), file = path("journal"), dir = path("copy");
  await k.asks(x); await k.due(x);
  await backup(w.owner, dir);
  await k.sys("update iv.memberships set name = '改名' where tenant_id = $1 and account_id = $2", [x.tenant, x.admin.me]);
  await journal(reader, file, "new");
  const { audit } = readJournal(file)!.marks.at(-1)!;
  while ((await k.once()).more);
  assert.deepEqual(await k.sys("select 1 from iv.audit where id = $1", [audit]), [], "沒有測到");
  assert.ok((await journal(reader, file)).added > 0);
  await fresh(async (to) => {
    await restore(to.owner, dir, async (q) => { await install(q); });
    await assert.rejects(journal(await reads(to.owner), file), /database_went_back/);
  });
});

test("開始壞之後才刪完、還沒決定、這裡又刪不掉的公司：一定列出來，不能當成沒事就開放；決定要刪還是刪不掉，說得出代碼", T, async () => {
  w.need();
  while ((await k.once()).more);
  const a = await k.small(), file = path("journal"), dir = path("copy");
  await journal(reader, file, "new"); await backup(w.owner, dir); await journal(reader, file);
  const damaged = new Date(); await sleep(20);
  await k.asks(a); await k.due(a); while ((await k.once()).more);
  await journal(reader, file);
  const item = keyOf(readJournal(file)!.facts.find((x) => x.kind === "leave_deleted" && x.id.startsWith(a.tenant))!);
  await fresh(async (to, sys) => {
    await restore(to.owner, dir, shut);
    await sys("create table public.holds (job uuid references iv.jobs (id))");
    await sys("insert into public.holds select id from iv.jobs where tenant_id = $1", [a.tenant]);
    const ask = all({ stopped: new Date(), damaged }), see = await redo(to.owner, file, ask);
    assert.deepEqual([see.applied, see.todo.map(keyOf)], [false, [item]], "刪不掉的沒有列出來，會以為沒事");
    for (const reason of [null, "verified"]) await assert.rejects(open(to.owner, reason, file), /no_redo/);
    await decide(to.owner, file, "yes", [item], "verified");
    const r = await redo(to.owner, file, ask), left = r.problems.filter((p) => p.code === "leave_left");
    assert.deepEqual([r.applied, left], [true, [{ code: "leave_left", id: a.tenant, state: "23503" }]]);
    await assert.rejects(open(to.owner, "verified", file), /leave_left/);
    const out: string[] = [], was = { ...process.env };
    try {
      process.env.RESTORE_DATABASE_URL = "postgres://boss:test-only@branch.example.com/iv";
      await main(["status"], (s) => { out.push(s); }, async () => ({ tx: (f) => to.owner.tx(f), end: async () => {} }));
    } finally { process.env = was; }
    assert.ok(out.join("\n").includes(`leave_left ${a.tenant}（23503）`), out.join("\n"));
    clean("輸出", out.join("\n"), [a.name, "holds", "jobs"]);
    await sys("drop table public.holds");
    assert.deepEqual((await redo(to.owner, file, ask)).problems.filter((p) => p.code === "leave_left"), []);
    assert.equal(await stateOf(sys, a.tenant), "deleted");
    await open(to.owner, "verified", file);
    // 萬一公司還是回來了：沒有人說不刪，開放後第一次記也不能當成取消
    for (const x of ["alter table iv.tenants disable trigger user", "alter table iv.leavings disable trigger user"]) await sys(x);
    await sys("update iv.tenants set status = 'active' where id = $1", [a.tenant]); await sys("delete from iv.leavings where tenant_id = $1", [a.tenant]);
    await journal(await reads(to.owner), file);
    assert.ok(readJournal(file)!.facts.map(keyOf).includes(item), "刪完的紀錄被當成取消了");
  });
});

test("還原到還沒開發票的時候：那張可能早就開好了。補做後先查再開；補記退款的也要查，不能當成沒開過", T, async () => {
  w.need();
  while ((await k.once()).more);
  const [gone, back] = [await k.small(), await k.small()], file = path("journal"), dir = path("copy");
  const [a, b] = [await k.buy(gone, { bill: "todo" }), await k.buy(back, { bill: "todo" })];
  await journal(reader, file, "new"); await backup(w.owner, dir);
  for (const id of [a, b]) await k.sys("update iv.pay_invoices set status = 'issued', number = $2, issued_at = now() where order_id = $1", [id, `CD${String(++n).padStart(8, "0")}`]);
  await k.sys("update iv.pay_orders set status = 'refunded', refund_at = now(), refunded_at = now() where id = $1", [b]);
  await k.asks(gone); await k.due(gone); while ((await k.once()).more);
  await journal(reader, file);
  await fresh(async (to, sys) => {
    await restore(to.owner, dir, shut);
    // 已付款、場次夠收回，才會自己補成退完
    await sys("insert into iv.quota_ledger (tenant_id, kind, amount, order_id) select tenant_id, 'purchase', credits, id from iv.pay_orders o where id = $1 and not exists (select 1 from iv.quota_ledger l where l.order_id = o.id)", [b]);
    assert.equal((await redo(to.owner, file, all())).applied, true);
    assert.equal(await stateOf(sys, gone.tenant), "deleted");
    assert.equal((await sys("select status from iv.pay_orders where id = $1", [b]))[0]!.status, "refunded");
    const work: Record<string, unknown> = {};
    for (;;) { const [x] = await sys("select order_id, work, tries, email from iv.pay_invoice_next(now())"); if (!x) break; work[x.order_id as string] = [x.work, (x.tries as number) > 1]; }
    assert.deepEqual([work[a], work[b]], [["issue", true], ["cancel", true]], "沒有先查綠界有沒有開過");
  });
});

test("刪除後收到、先收下後來又退的：備份停在付款前、收下前、退款前都補得回來，收下和退款兩筆紀錄都在、發票作廢；只收下的不會變退款，再補一次不變", T, async () => {
  w.need();
  while ((await k.once()).more);
  const x = await k.small(), file = path("journal"), dir = path("copy");
  const ids = [await old(x), await old(x), await old(x), await old(x), await old(x)] as const, [before, open_, kept, only, left] = ids;
  await k.asks(x); await k.due(x); while ((await k.once()).more);
  const close = async (id: string, back: boolean) => k.sys(`select iv.pay_close_deleted($1, ${back}, $2, ${back ? "null" : "now() - interval '3 minutes'"}, 'ecpay_checked', now())`, [await no(id), back ? null : `EF${String(++n).padStart(8, "0")}`]);
  for (const id of [open_, kept, only, left]) await pay(id, `E9KEEP${++n}`);
  await close(kept, false); await close(left, false);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await pay(before, `E9KEEP${++n}`);
  for (const id of [before, open_, only]) await close(id, false);
  await journal(reader, file);
  for (const id of [before, open_, kept]) await close(id, true);
  await journal(reader, file);
  // 處理的時間也要一樣，到微秒
  const see = async (q: Query) => [await orders(q, [...ids]), await q("select o.id, c ->> 'result' as how, ((c ->> 'at')::timestamptz)::text as at from iv.pay_orders o, jsonb_array_elements(o.closings) with ordinality e (c, i) where o.id = any($1) and c ->> 'result' like 'deleted%' order by o.id, i", [[...ids]])];
  const was = await see(k.sys), of = (rows: Record<string, unknown>[], id: string) => rows.find((r) => r.id === id)!;
  for (const id of [before, open_, kept]) assert.deepEqual([of(was[0]!, id).status, of(was[0]!, id).bill, of(was[0]!, id).how], ["refunded", "void", ["deleted_kept", "deleted_refunded"]], "沒有測到");
  await fresh(async (to, sys, kit) => {
    await restore(to.owner, dir, shut);
    const r = await redo(to.owner, file, all());
    assert.deepEqual([r.problems, r.applied, r.done.gone_paid, r.done.gone_kept, r.done.gone_refunded], [[], true, 1, 3, 3]);
    assert.deepEqual(await see(sys), was, "和出事前不一樣");
    const once = JSON.stringify(await kit.all(x.tenant)), again = await redo(to.owner, file, all());
    assert.deepEqual([again.done, again.problems], [{}, []]);
    assert.equal(JSON.stringify(await kit.all(x.tenant)), once, "重複執行不能有影響");
    assert.deepEqual(await sys("select 1 from iv.quota_ledger where tenant_id = $1", [x.tenant]), []);
    assert.deepEqual((await sys("select trade_no from iv.pay_stuck(now())")).filter((s) => s.trade_no === before), []);
    await open(to.owner, null, file);
    const keys = () => readJournal(file)!.facts.map(keyOf).filter((y) => y.startsWith("gone")).sort(), had = keys();
    await journal(await reads(to.owner), file);
    assert.deepEqual(keys(), had, "下一次出事時就不知道了");
  });
});

test("很大的公司：一批刪不完就接著刪到完，不算刪不動；一直說還有剩的到上限就停，列成沒刪完，處理好再補做", T, async () => {
  w.need();
  while ((await k.once()).more);
  const a = await k.small(), file = path("journal"), dir = path("copy");
  // 一批最多 200 位應徵者、約 2 萬列
  await k.sys("insert into iv.candidates (tenant_id, job_id, name, email) select c.tenant_id, c.job_id, '虛構的人', 'p' || i || '@example.com' from iv.candidates c, generate_series(1, 450) i where c.id = $1", [a.meet.candidate]);
  await k.sys("insert into iv.audit (tenant_id, action, target) select $1::uuid, 'jobs.update', i::text from generate_series(1, 45000) i", [a.tenant]);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await k.asks(a); await k.due(a);
  for (;;) { const r = await k.once(); assert.deepEqual([r.failed, r.codes], [0, []]); if (!r.more) break; }
  assert.equal(await stateOf(k.sys, a.tenant), "deleted");
  await journal(reader, file);
  const was = await asks(k.sys, a.tenant);
  await fresh(async (to, sys, kit) => {
    await restore(to.owner, dir, shut);
    const real = (await sys("select pg_get_functiondef('iv.leave_purge(uuid, integer)'::regprocedure) as x"))[0]!.x as string;
    await sys("create or replace function iv.leave_purge(p_tenant uuid, p_limit integer) returns boolean language sql set search_path = pg_catalog, pg_temp as 'select false'");
    assert.deepEqual((await redo(to.owner, file, all())).problems, [{ code: "leave_left", id: a.tenant, state: "P0001" }]);
    await assert.rejects(open(to.owner, "verified", file), /leave_left/);
    await sys(real);
    const r = await redo(to.owner, file, all());
    assert.deepEqual([r.problems, r.done.leave_deleted], [[], 1]);
    assert.equal(await stateOf(sys, a.tenant), "deleted");
    assert.deepEqual(await asks(sys, a.tenant), was);
    // 補回原本的刪除時間，會多一筆稽核；都沒有人
    assert.deepEqual((await kit.log(a.tenant)).map((x) => [x.actor, x.action]), [[null, "tenants.purge"], [null, "leavings.update"]]);
    assert.deepEqual((await redo(to.owner, file, all())).done, {});
    await open(to.owner, null, file);
  });
});
