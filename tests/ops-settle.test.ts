// 營運指令 settle-refund：錢在綠界已經退了（或沒退），資料庫卻對不起來。只改資料庫，不送退款，場次不能多加也不能多扣。約定見 CONTRACT.md「備份與還原」。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { as } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { ops } from "../scripts/ops.ts";
import { jobDb } from "./closing-kit.ts";
import { act, begin, clean, firm, log, openOps, order, paid, type Firm, type World } from "./ops-kit.ts";

let w: World;
before(async () => { w = await openOps(); }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { w.need(); await f(); });
const WHY = ["--reason", "ecpay_checked"], AT = () => new Date(Date.now() - 60_000).toISOString();
async function run(...args: string[]) { const out: string[] = []; const exit = await ops(["settle-refund", ...args], { on: w.sean, say: (l) => { out.push(l); } }); return { exit, text: out.join("\n") }; }
async function unpaid(f: Firm, status = "pending") {
  const no = `IV${randomUUID().replaceAll("-", "").slice(0, 18).toUpperCase()}`;
  const id = (await w.sys("insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, created_by, status, created_at) values ($1, $2, 'pack20', 20, 2490, $3, '虛構買受人', 'ecpay', $4, $5, now() - interval '1 hour') returning id", [f.tenant, no, f.tax, f.admin.me, status]))[0]!.id as string;
  return { id, no, ec: `E${no}`.slice(0, 20) };
}
/** 排程領不領得到這一張去送退款。 */
const queued = async (id: string) => (await w.sys("select 1 from iv.pay_orders where id = $1 and status = 'refunding'", [id])).length > 0;
const books = async (f: Firm) => (await w.sys("select count(*)::int as n, coalesce(sum(amount), 0)::int as sum from iv.quota_ledger where tenant_id = $1", [f.tenant]))[0]!;

check("待付款、失敗、逾時而錢退了：先看不會動；做了是退完、場次一場都不動，之後補查到已付款也不加", async () => {
  for (const status of ["pending", "failed", "expired"]) {
    const f = await firm(w, 3), o = await unpaid(f, status), args = [o.no, "refunded", o.ec, AT(), ...WHY], was = await books(f), before = await order(w, o.id);
    const see = await run(...args);
    assert.equal(see.exit, 0, see.text);
    for (const x of [o.no, "--yes", "不扣", "不會向綠界送退款", o.ec]) assert.ok(see.text.includes(x), `預覽沒有說 ${x}`);
    assert.deepEqual(await order(w, o.id), before, "預覽就改了");
    const go = await run(...args, "--yes");
    assert.equal(go.exit, 0, go.text);
    const now = await order(w, o.id);
    assert.deepEqual([now.status, now.ecpay_no, now.closings.at(-1).result, now.closings.at(-1).by, now.closings.at(-1).reason, await books(f)], ["refunded", o.ec, "settled_refunded", "ops_sean", "已經在綠界後台核對過", was]);
    assert.equal((await w.sys("select iv.pay_paid($1, 2490, $2, '1', now()) as first", [o.no, o.ec]))[0]!.first, false);
    assert.deepEqual([await books(f), (await order(w, o.id)).status], [was, "refunded"], "補查又加了場次");
    assert.deepEqual((await log(w)).slice(-2).map((r) => [r.action, r.target, r.code]), [["settle-refund", o.no, null], ["settle-refund", o.no, "done"]]);
    clean("印出來的", [see.text, go.text], f.secrets);
  }
});

check("已付款而錢退了：收回剛好這一包；不夠收回就不做，確定收不回來才只記退款；都不會排去送退款", async () => {
  const f = await firm(w, 3), a = await paid(w, f), kept = await run(a.no, "refunded-kept", ...WHY, "--yes");
  assert.equal(kept.exit, 1, "夠收回的不能少扣");
  assert.equal((await run(a.no, "refunded", ...WHY)).exit, 0);
  assert.equal(await f.sum(), 23);
  assert.equal((await run(a.no, "refunded", ...WHY, "--yes")).exit, 0);
  assert.deepEqual([(await order(w, a.id)).status, await f.sum(), await queued(a.id)], ["refunded", 3, false]);
  for (const x of ["refunded", "refunded-kept", "not-refunded"]) { const again = await run(a.no, x, ...WHY, "--yes"); assert.equal(again.exit, 1); assert.ok(again.text.includes(MESSAGES.refund_state!)); }
  assert.equal(await f.sum(), 3, "扣了兩次");

  const g = await firm(w), b = await paid(w, g), { id } = await g.planned();
  await w.sys("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values ($1, 'use', -1, $2)", [g.tenant, id]).catch(async () => { await w.sys("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'grant', -1)", [g.tenant]); });
  const left = await g.sum();
  assert.ok(left < 20, "沒有測到用掉的");
  for (const more of [[], ["--yes"]]) { const no = await run(b.no, "refunded", ...WHY, ...more); assert.equal(no.exit, 1); assert.ok(no.text.includes(MESSAGES.refund_used!)); }
  assert.deepEqual([(await order(w, b.id)).status, await g.sum()], ["paid", left]);
  assert.equal((await run(b.no, "refunded-kept", ...WHY, "--yes")).exit, 0);
  assert.deepEqual([(await order(w, b.id)).status, await g.sum(), await queued(b.id)], ["refunded", left, false]);
});

check("錢沒退：狀態與場次都不變，只多一筆紀錄；還在退的不收，要用 close-refund", async () => {
  const f = await firm(w), a = await paid(w, f), b = await unpaid(f);
  for (const [o, status] of [[a, "paid"], [b, "pending"]] as const) {
    const was = await books(f);
    assert.equal((await run(o.no, "not-refunded", ...WHY, "--yes")).exit, 0);
    const now = await order(w, o.id);
    assert.deepEqual([now.status, now.closings.at(-1).result, await books(f)], [status, "settled_not_refunded", was]);
  }
  await w.sys("update iv.pay_orders set status = 'refunding', refund_at = now() where id = $1", [a.id]);
  assert.ok((await run(a.no, "refunded", ...WHY, "--yes")).text.includes(MESSAGES.refund_state!));
});

check("抄錯的不收：沒給交易編號、別張用過的編號、未來的時間、已付款卻又給編號；沒理由也不做", async () => {
  const f = await firm(w), a = await paid(w, f), b = await unpaid(f), used = (await order(w, a.id)).ecpay_no as string;
  for (const args of [[b.no, "refunded"], [b.no, "refunded", used, AT()], [b.no, "refunded", b.ec, new Date(Date.now() + 3600_000).toISOString()], [b.no, "refunded", b.ec, new Date(Date.now() - 90 * 86400_000).toISOString()], [a.no, "refunded", b.ec, AT()]]) {
    const r = await run(...args, ...WHY, "--yes");
    assert.equal(r.exit, 1, args.join(" ")); assert.ok(r.text.includes(MESSAGES.pay_mismatch!), r.text);
  }
  for (const args of [[b.no], [b.no, "done"], [b.no, "refunded", b.ec], [b.no, "not-refunded", b.ec, AT()], [f.tax, "refunded"], [b.no, "refunded", b.ec, "昨天"]]) assert.equal((await run(...args, ...WHY, "--yes")).exit, 2, args.join(" "));
  assert.equal((await run(b.no, "refunded", b.ec, AT(), "--yes")).exit, 1);
  assert.deepEqual([(await order(w, a.id)).status, (await order(w, b.id)).status], ["paid", "pending"]);
  // 別的動作的紀錄不能拿來做這個
  const { run: other } = await begin(w.sean, "close-refund", b.no);
  await assert.rejects(w.sean.tx((q) => q("select iv.ops_settle_refund($1, $2, 'not-refunded', null, null)", [other, b.no])), /ops_run/);
});

/** 公司還有別包的場次，這一筆卻是沒加過場次的已付款：刪除後才收到的（gone），或已經決定收下的。 */
async function bare(f: Firm, gone: boolean) {
  const o = await unpaid(f, "expired");
  await w.sys("update iv.pay_orders set status = 'paid', ecpay_no = $2, paid_at = now(), gone_open = $3 where id = $1", [o.id, o.ec, gone]);
  return o;
}
test("沒加過場次的已付款：代為退款、公司自己退、settle-refund refunded 都不做，不能收回別包的場次", { timeout: 60_000 }, async () => {
  w.need();
  const f = await firm(w); await paid(w, f);
  for (const gone of [true, false]) {
    const o = await bare(f, gone), was = [await books(f), await order(w, o.id)], same = async (what: string) => assert.deepEqual([await books(f), await order(w, o.id)], was, `${gone} ${what}`);
    await assert.rejects(act(w.sean, "refund", o.no, "ops_refund($1, $2)", [o.no]), /refund_state/); await same("refund");
    await assert.rejects(as(f.admin, (q) => q("select * from iv.pay_refund($1, now())", [o.id]), w.app), /refund_state/); await same("自己退");
    assert.equal((await as(f.admin, (q) => q("select iv.pay_refund_block($1, now()) as x", [o.id]), w.app))[0]!.x, "refund_state");
    for (const x of gone ? ["refunded", "refunded-kept", "not-refunded"] : ["refunded"]) for (const more of [[], ["--yes"]]) {
      const r = await run(o.no, x, ...WHY, ...more);
      assert.equal(r.exit, 1, `${gone} ${x}`); assert.ok(r.text.includes(MESSAGES.refund_state!), r.text); await same(x);
    }
    if (!gone) { // 收下之後又在後台退的：只記退款，場次不動
      assert.equal((await run(o.no, "refunded-kept", ...WHY, "--yes")).exit, 0);
      assert.deepEqual([(await order(w, o.id)).status, await books(f)], ["refunded", was[0]]);
    }
  }
});
test("close-deleted：公司刪了才收到的錢，退了或收下；要理由、先看再做、留紀錄；一般訂單不收，打錯不連資料庫；stuck 說得出是哪一種", { timeout: 120_000 }, async () => {
  w.need();
  const go = async (...args: string[]) => { const out: string[] = []; const exit = await ops(args, { on: w.sean, say: (l) => { out.push(l); } }); return { exit, text: out.join("\n") }; };
  const f = await firm(w), [a, b] = [await unpaid(f, "expired"), await unpaid(f, "expired")], plain = await paid(w, await firm(w));
  await w.sys("insert into iv.leavings (tenant_id, asked_by, asked_at, due_at) values ($1, $2, now() - interval '8 days', now() - interval '1 day')", [f.tenant, f.admin.me]);
  await w.sys("grant iv_job to current_user with inherit false, set true");
  while ((await jobDb(w.owner).tx((q) => q("select more from iv.leave_run()")))[0]!.more);
  for (const o of [a, b]) await w.sys("select iv.pay_paid($1, 2490, $2, null, now())", [o.no, o.ec]);
  const listed = await go("stuck");
  for (const o of [a, b]) assert.match(listed.text, new RegExp(`種類：deleted（[^）]*close-deleted[^）]*）｜訂單：${o.no}`));
  const kept = ["kept", "AB12345678", "2027-03-03T14:05"], was = await order(w, a.id);
  for (const args of [[a.no, "refunded"], [b.no, ...kept]]) {
    const none = await go("close-deleted", ...args, "--yes"); assert.equal(none.exit, 1); assert.ok(none.text.includes(MESSAGES.reason_code!));
    const see = await go("close-deleted", ...args, ...WHY);
    assert.equal(see.exit, 0, see.text);
    for (const x of [args[0]!, "已付款", "不給場次", "不會向綠界送退款", "--yes"]) assert.ok(see.text.includes(x), `預覽沒有說 ${x}：${see.text}`);
  }
  assert.deepEqual(await order(w, a.id), was, "預覽就改了");
  assert.equal((await go("close-deleted", a.no, "refunded", ...WHY, "--yes")).exit, 0); assert.equal((await go("close-deleted", b.no, ...kept, ...WHY, "--yes")).exit, 0);
  const [x, y] = [await order(w, a.id), await order(w, b.id)];
  assert.deepEqual([x.status, x.gone_open, x.closings.at(-1).result, x.closings.at(-1).by, x.closings.at(-1).reason], ["refunded", false, "deleted_refunded", "ops_sean", "已經在綠界後台核對過"]);
  assert.deepEqual([y.status, y.gone_open, y.closings.at(-1).result], ["paid", false, "deleted_kept"]);
  assert.deepEqual(await w.sys("select number, issued_at from iv.pay_invoices where order_id = $1", [b.id]), [{ number: "AB12345678", issued_at: new Date("2027-03-03T14:05+08:00") }]);
  assert.deepEqual((await log(w)).slice(-2).map((r) => [r.action, r.target, r.code]), [["close-deleted", b.no, null], ["close-deleted", b.no, "done"]]);
  assert.equal((await books(f)).n, 0);
  // 收下之後才在後台退的：settle-refund 不會作廢發票，所以不收；再用一次 close-deleted，訂單變退款、發票變作廢，兩筆紀錄都在
  for (const how of ["refunded", "refunded-kept", "not-refunded"]) for (const more of [[], ["--yes"]]) { const r = await run(b.no, how, ...WHY, ...more); assert.equal(r.exit, 1, how); assert.ok(r.text.includes(MESSAGES.refund_state!), r.text); assert.deepEqual(await order(w, b.id), y, how); }
  const again = await go("close-deleted", b.no, "refunded", ...WHY); assert.equal(again.exit, 0, again.text); assert.match(again.text, /發票.*作廢/); assert.deepEqual(await order(w, b.id), y, "預覽就改了");
  assert.equal((await go("close-deleted", b.no, "refunded", ...WHY, "--yes")).exit, 0);
  const z = await order(w, b.id); assert.deepEqual([z.status, z.gone_open, z.closings.slice(-2).map((c: { result: string }) => c.result)], ["refunded", false, ["deleted_kept", "deleted_refunded"]]);
  assert.deepEqual(await w.sys("select status, number from iv.pay_invoices where order_id = $1", [b.id]), [{ status: "void", number: "AB12345678" }]);
  assert.equal((await books(f)).n, 0);
  for (const no of [a.no, b.no, plain.no]) { const r = await go("close-deleted", no, "refunded", ...WHY, "--yes"); assert.equal(r.exit, 1); assert.ok(r.text.includes(MESSAGES.refund_state!)); }
  for (const args of [[a.no], [a.no, "kept"], [a.no, "kept", "AB1", "2027-03-03T14:05"], [a.no, "kept", "AB12345678", "昨天"], [a.no, "refunded", "AB12345678", "2027-03-03T14:05"], [f.tax, "refunded"], [a.no, "not-refunded"]]) assert.equal((await go("close-deleted", ...args, ...WHY, "--yes")).exit, 2, args.join(" "));
});

test("刪除中、刪完的公司：訂單查得到，但名稱、統編、買受人、Email 都不帶出來；退款說的是現在不能退，不是場次用掉或付款資料不符；refunded-kept 不能把 stuck 弄成結不掉", { timeout: 120_000 }, async () => {
  w.need();
  const go = async (...args: string[]) => { const out: string[] = []; const exit = await ops(args, { on: w.sean, say: (l) => { out.push(l); } }); return { exit, text: out.join("\n") }; };
  const f = await firm(w), bought = await paid(w, f), late = await unpaid(f, "expired");
  await w.sys("insert into iv.leavings (tenant_id, asked_by, asked_at, due_at) values ($1, $2, now() - interval '8 days', now() - interval '1 day')", [f.tenant, f.admin.me]);
  await w.sys("grant iv_job to current_user with inherit false, set true");
  const check = async (what: string) => {
    for (const o of [bought, late]) {
      const was = await order(w, o.id);
      await assert.rejects(act(w.sean, "refund", o.no, "ops_refund($1, $2)", [o.no]), /refund_state/, what);
      for (const more of [[], ["--reveal", "--reason", "other"]]) {
        const r = await go("orders", o.no, ...more);
        assert.equal(r.exit, 0, r.text);
        for (const x of [o.no, "2490", "已刪除的公司"]) assert.ok(r.text.includes(x), `${what}：查不到 ${x}：${r.text}`);
        clean(`${what}的訂單`, r.text, [f.name, f.tax, f.tax[0] + "***", "虛構買受人", "虛***", ...f.secrets]);
      }
      assert.deepEqual(await order(w, o.id), was, what);
    }
    assert.equal((await run(late.no, "refunded-kept", ...WHY, "--yes")).exit, 1, what);
    assert.ok((await go("stuck")).text.includes(late.no), `${what}：stuck 裡不見了`);
  };
  await w.sys("update iv.tenants set status = 'deleting' where id = $1", [f.tenant]);
  await w.sys("select iv.pay_paid($1, 2490, $2, null, now())", [late.no, late.ec]);
  await check("刪除中");
  while ((await jobDb(w.owner).tx((q) => q("select more from iv.leave_run()")))[0]!.more);
  assert.equal((await w.sys("select status from iv.tenants where id = $1", [f.tenant]))[0]!.status, "deleted");
  await check("刪完");
  assert.equal((await go("close-deleted", late.no, "refunded", ...WHY, "--yes")).exit, 0);
  assert.ok(!(await go("stuck")).text.includes(late.no), "處理完了還列在 stuck");
});

test("刪除中、刪完的公司：用統編查不到；用公司代號或訂單編號查，要理由的那一種也不帶出名稱、統編、成員姓名與 Email", { timeout: 120_000 }, async () => {
  w.need();
  const go = async (...args: string[]) => { const out: string[] = []; const exit = await ops(args, { on: w.sean, say: (l) => { out.push(l); } }); return { exit, text: out.join("\n") }; };
  const f = await firm(w), o = await paid(w, f), names = ["虛構成員姓名"];
  await w.sys("update iv.memberships set name = $2 where tenant_id = $1", [f.tenant, names[0]]);
  assert.ok((await go("company", f.tax, "--reveal", "--reason", "other")).text.includes(f.name), "沒在刪的照常");
  await w.sys("insert into iv.leavings (tenant_id, asked_by, asked_at, due_at) values ($1, $2, now() - interval '8 days', now() - interval '1 day')", [f.tenant, f.admin.me]);
  await w.sys("update iv.tenants set status = 'deleting' where id = $1", [f.tenant]);
  const check = async (what: string) => {
    for (const more of [[], ["--reveal", "--reason", "other"]]) {
      for (const cmd of ["orders", "company"]) { const r = await go(cmd, f.tax, ...more); assert.ok(!r.text.includes(o.no) && !r.text.includes(f.tenant), `${what}：用統編還查得到 ${r.text}`); }
      for (const key of [f.tenant, o.no]) {
        const r = await go("company", key, ...more);
        assert.ok(r.text.includes(f.tenant) && r.text.includes("已刪除的公司"), r.text);
        clean(`${what}的公司`, r.text, [...f.secrets, ...names, f.name[0] + "***", f.tax[0] + "***"]);
      }
    }
  };
  await check("刪除中");
  await w.sys("grant iv_job to current_user with inherit false, set true");
  while ((await jobDb(w.owner).tx((q) => q("select more from iv.leave_run()")))[0]!.more);
  await check("刪完");
});
test("stuck 分得出公司刪除之前就付的、刪完之後才付的，和說不準的", { timeout: 120_000 }, async () => {
  w.need();
  const go = async (...args: string[]) => { const out: string[] = []; await ops(args, { on: w.sean, say: (l) => { out.push(l); } }); return out; };
  const f = await firm(w), [early, mid, late] = [await unpaid(f, "expired"), await unpaid(f, "expired"), await unpaid(f, "expired")];
  await w.sys("insert into iv.leavings (tenant_id, asked_by, asked_at, due_at) values ($1, $2, now() - interval '9 days', now() - interval '2 days')", [f.tenant, f.admin.me]);
  await w.sys("grant iv_job to current_user with inherit false, set true");
  while ((await jobDb(w.owner).tx((q) => q("select more from iv.leave_run()")))[0]!.more);
  for (const [o, ago] of [[early, "3 days"], [mid, "1 day"], [late, "0"]] as const) await w.sys("select iv.pay_paid($1, 2490, $2, null, clock_timestamp() - $3::text::interval)", [o.no, o.ec, ago]);
  const lines = await go("stuck"), line = (no: string) => lines.find((x) => x.includes(no)) ?? "";
  assert.match(line(early.no), /刪除之前就付了.*發票.*kept/); assert.match(line(late.no), /刪完之後才付/); assert.match(line(mid.no), /分不出/);
});
