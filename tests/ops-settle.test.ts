// 營運指令 settle-refund：錢在綠界已經退了（或沒退），資料庫卻對不起來。只改資料庫，不送退款，場次不能多加也不能多扣。約定見 CONTRACT.md「備份與還原」。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { MESSAGES } from "../core/errors.ts";
import { ops } from "../scripts/ops.ts";
import { begin, clean, firm, log, openOps, order, paid, type Firm, type World } from "./ops-kit.ts";

let w: World;
before(async () => { w = await openOps(); }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { w.need(); await f(); });
const WHY = ["--reason", "綠界後台核對過"], AT = () => new Date(Date.now() - 60_000).toISOString();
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
    assert.deepEqual([now.status, now.ecpay_no, now.closings.at(-1).result, now.closings.at(-1).by, now.closings.at(-1).reason, await books(f)], ["refunded", o.ec, "settled_refunded", "ops_sean", "綠界後台核對過", was]);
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
