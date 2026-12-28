// 付款的營運：排程停了就不收新訂單、卡住的退款由營運人員結案、綠界要求暫停（403）、記錄帶訂單編號。約定見 CONTRACT.md「付款」。
// 寫功能的人不能改 tests/pay*。
import assert from "node:assert/strict";
import { after, before, describe } from "node:test";
import { as } from "../core/db.ts";
import type { Trouble } from "./pay-ecpay.ts";
import { broken, checks, DAY, hold, HOUR, MIN, no, openPay, overlap, PATH, type Pg, type World } from "./pay-kit.ts";
import { refused } from "./quota-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); }, { timeout: 40000 });
after(() => pg?.close());
const check = checks(() => pg);
const buy = (w: World) => w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay" });
const opens = async (w: World, what: string) => assert.ok((await buy(w)).ok, what);
const acts = (w: World) => w.ec.calls.filter((c) => c.path === PATH.act).map((c) => c.action).join("");

describe("排程停了就不收新訂單", () => {
  check("從來沒跑過、超過 60 分鐘沒跑完：不能下單，也不留下訂單；跑完一次就可以", async (w) => {
    await w.neverSwept();
    no(await buy(w), "pay_stopped");
    await w.sweep();
    await opens(w, "剛跑完");
    w.later(59 * MIN);
    await opens(w, "59 分鐘");
    w.later(2 * MIN);
    no(await buy(w), "pay_stopped");
    assert.equal((await w.m.orders(w.d, w.c.admin)).length, 2);
    await w.sweep();
    await opens(w, "又跑完一次");
  });
  check("停的時候：填錯的先說哪裡錯；付款通知、看訂單、退款照常", async (w) => {
    const a = await w.paid(), b = await w.order("pack60");
    w.ec.settle(a.t, "已關帳");
    await w.neverSwept();
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack21", carrier: "ecpay" }), "bad_plan");
    no(await buy(w), "pay_stopped");
    assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.pay(b.t))), "1|OK");
    assert.deepEqual((await w.show(a.id)).refund, { ok: true });
    assert.deepEqual(await w.refund(a.id), { ok: true, status: "refunded" });
    await w.books(60, [[a, "refunded"], [b, "paid"]]);
  });
  for (const how of ["down", "lost", "garbage", "refuse", "403"] satisfies Trouble[])
    check(`個別訂單與發票問不到（${how}）：還是算跑完`, async (w) => {
      await w.paid();
      w.ec.pay((await w.order()).t);
      w.later(11 * MIN);
      w.ec.trouble(PATH.query, how);
      w.ec.trouble(PATH.issue, how);
      await w.neverSwept();
      await w.sweep();
      assert.ok(w.ec.calls.length > 0);
      await opens(w, how);
    });
  check("暫停中跑的排程也算跑完", async (w) => {
    w.ec.pay((await w.order()).t);
    w.later(11 * MIN);
    w.ec.trouble(PATH.query, "403");
    await w.sweep();
    await w.neverSwept();
    await w.sweep();
    assert.equal(w.ec.asked(), 1);
    await opens(w, "暫停中");
  });
  check("做滿時間、還有沒做完的：也算跑完，剩下的下次做", async (w) => {
    const all = [await w.order(), await w.order(), await w.order()];
    for (const o of all) w.ec.pay(o.t);
    w.later(11 * MIN);
    await w.neverSwept();
    const slow = { ...w.d, fetch: (async (...a: Parameters<typeof fetch>) => { const r = await w.ec.fetch(...a); w.later(50_000); return r; }) as typeof fetch };
    await w.m.sweep(slow);
    assert.equal(w.ec.count(PATH.query), 1, "時間到了還在領");
    await opens(w, "做滿時間");
    for (let i = 0; i < 2; i++) await w.m.sweep(slow);
    assert.equal(await w.c.sum(), 60);
  });
  /** 退款沒有授權單號而且要取消關帳、發票要先查再開、待付款與逾時：每一種都是最花時間的情況 */
  const SLOW = { at: "2027-03-03T10:00:00+08:00" };
  async function busy(w: World) {
    const late = [await w.order(), await w.order()];
    w.later(25 * HOUR);
    for (let i = 0; i < 3; i++) { await w.sweep(); w.later(MIN); }
    const back = [await w.order(), await w.order(), await w.order()];
    for (const o of back) w.ec.pay(o.t);
    w.later(11 * MIN);
    await w.sweep();
    for (const o of late) assert.equal((await w.show(o.id)).status, "expired");
    w.until("2027-03-05T07:00:00+08:00");
    w.ec.trouble(PATH.detail, "down", back.length);
    for (const o of back) { w.ec.settle(o.t, "要關帳"); assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" }); }
    w.ec.trouble(PATH.issue, "down", 2);
    for (let i = 0; i < 2; i++) await w.paid();
    await w.sweep();
    w.later(2 * HOUR);
    await w.alive();
    return { late, back };
  }
  check("綠界每次都拖到快 10 秒才回：整次不超過 170 秒（平台 180 秒就強制停止），排程還是記得到跑完", async (w) => {
    for (let i = 0; i < 2; i++) { for (let k = 0; k < 5; k++) await w.order(); w.later(61 * MIN); }
    await busy(w);
    const slow = { ...w.d, fetch: (async (...a: Parameters<typeof fetch>) => { const r = await w.ec.fetch(...a); w.later(9900); return r; }) as typeof fetch }, n = w.ec.calls.length, from = w.now();
    assert.equal((await w.m.sweep(slow)).done, true);
    assert.ok(w.ec.calls.length - n >= 6, "太早停");
    assert.ok(w.now() - from <= 170_000, `用了 ${Math.round((w.now() - from) / 1000)} 秒`);
  }, SLOW);
  check("待付款再多：退款與發票先輪到，查待付款每次最多 10 筆，沒輪到的下次接著", async (w) => {
    const all = [];
    for (let i = 0; i < 3; i++) { for (let k = 0; k < 5; k++) all.push(await w.order()); w.later(61 * MIN); }
    const back = await w.paid(), bill = await w.paid("pack60");
    w.ec.trouble(PATH.detail, "down");
    assert.deepEqual(await w.refund(back.id), { ok: true, status: "refunding" });
    for (const o of all) w.ec.pay(o.t);
    w.later(11 * MIN);
    const n = w.ec.calls.length;
    await w.sweep();
    const seen = w.ec.calls.slice(n).map((c) => c.path), first = (path: string) => seen.indexOf(path);
    assert.ok(first(PATH.act) >= 0 && first(PATH.act) < first(PATH.issue) && first(PATH.issue) < first(PATH.query), seen.join(" "));
    const asked = seen.filter((p) => p === PATH.query).length;
    assert.ok(asked >= 5 && asked <= 10, `一次問了 ${asked} 筆`);
    assert.deepEqual([(await w.show(back.id)).status, (await w.show(bill.id)).invoice!.status], ["refunded", "issued"]);
    for (let i = 0; i < 2; i++) { w.later(11 * MIN); await w.sweep(); }
    await w.books(60 + 300, all.map((o) => [o, "paid"]));
  });
  check("每次查待付款都被 403：退款與發票還是做得完，不會一直輪不到", async (w) => {
    for (let i = 0; i < 4; i++) await w.order();
    const back = await w.paid(), bill = await w.paid("pack60");
    w.ec.trouble(PATH.detail, "down");
    await w.refund(back.id);
    w.ec.trouble(PATH.query, "403", 99);
    for (let i = 0; i < 2; i++) { w.later(31 * MIN); await w.sweep(); }
    assert.deepEqual([(await w.show(back.id)).status, (await w.show(bill.id)).invoice!.status], ["refunded", "issued"]);
  });
  check("停賣（PAY_SALES=off）：只停下單，不去問綠界；付款通知、退款、發票與排程照常", async (w) => {
    const a = await w.paid(), b = await w.order("pack60");
    await w.alive();
    const d = { ...w.d, sales: false }, n = w.ec.calls.length;
    no(await w.m.buy(d, w.c.admin, { plan: "pack20", carrier: "mobile", barcode: "/AB+1-.9" }), "sales_off");
    assert.match(w.m.say("sales_off"), /暫停購買.*沒有扣款/);
    assert.equal(w.ec.calls.length, n);
    assert.equal((await w.m.orders(d, w.c.admin)).length, 2);
    assert.equal(await w.m.notify(d, w.ec.notice(w.ec.pay(b.t))), "1|OK");
    assert.deepEqual(await w.m.refund(d, w.c.admin, a.id), { ok: true, status: "refunded" });
    assert.equal((await w.m.sweep({ ...d, wrong: "PAY_SALES must be on or off" })).done, false, "寫錯的值要讓人知道");
    assert.equal((await w.m.sweep(d)).done, true);
    await w.books(60, [[a, "refunded"], [b, "paid"]]);
    assert.equal((await w.show(b.id)).invoice!.status, "issued");
  });
  check("設定寫錯：不能下單、通知不收，舊訂單看得到；排程說沒做完，記錄只寫變數名稱", async (w) => {
    const o = await w.paid();
    await w.alive();
    const d = { ...w.d, config: null, sales: false, wrong: "ECPAY_HASH_KEY is missing" }, n = w.ec.calls.length;
    assert.equal((await w.m.buy(d, w.c.admin, { plan: "pack20", carrier: "ecpay" })).ok, false);
    assert.notEqual(await w.m.notify(d, w.ec.notice(o.t)), "1|OK");
    assert.equal((await w.m.orders(d, w.c.admin)).length, 1);
    await w.neverSwept();
    let r: Awaited<ReturnType<typeof w.m.sweep>>;
    const lines = (await w.said(async () => { r = await w.m.sweep(d); })).join("\n");
    assert.equal(r!?.done, false);
    assert.match(lines, /ECPAY_HASH_KEY/);
    assert.deepEqual([await w.swept(), w.ec.calls.length], [null, n]);
  });
  check("一筆的金額對不起來：不加場次，也不會讓所有公司都不能買", async (w) => {
    const o = await w.order();
    w.ec.pay(o.t);
    w.ec.twist({ TradeAmt: "1" });
    w.later(11 * MIN);
    await w.neverSwept();
    await w.sweep();
    await opens(w, "一筆對不起來");
    await w.books(0, [[o, "pending"]]);
  });
  for (const [name, what] of [["領訂單", /pay_next/], ["記付款", /pay_paid/], ["領發票", /pay_invoice_next/], ["記發票", /pay_invoice_done/], ["記跑完了", /pay_swept/], ["全部", /./]] as const)
    check(`資料庫出錯（${name}）：排程不丟錯，但不算跑完；修好後再跑就補上`, async (w) => {
      const a = await w.order(), b = await w.paid();
      w.ec.pay(a.t);
      w.later(11 * MIN);
      await w.neverSwept();
      await w.m.sweep({ ...w.d, sys: broken(w.d.sys, what) });
      assert.equal(await w.swept(), null);
      no(await buy(w), "pay_stopped");
      w.later(DAY);
      await w.sweep();
      await opens(w, "修好了");
      w.later(DAY);
      await w.sweep();
      await w.books(40, [[a, "paid"], [b, "paid"]]);
      assert.equal(w.ec.invoices.size, 2);
    });
});

/** 按了退款但卡住。sent：綠界其實退了，只是沒收到回覆。 */
async function stuck(w: World, sent: boolean) {
  const o = await w.paid();
  w.ec.settle(o.t, "已關帳");
  w.ec.trouble(PATH.act, sent ? "lost" : "down");
  assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
  await assert.rejects(w.books(0, [[o, "refunded"]]));
  return o;
}
const closings = async (w: World, id: string) => (await w.sys("select closings from iv.pay_orders where id = $1", [id]))[0]!.closings as Record<string, string>[];

describe("卡住的退款由營運人員結案", () => {
  check("查到真的退了：變已退款，場次不回來，發票照常作廢，不會再送一次退款", async (w) => {
    await w.paid();
    await w.sweep();
    w.later(MIN);
    const o = await stuck(w, true);
    w.later(6 * MIN);
    await w.close(o.t, true, "ecpay_checked");
    await w.books(20, [[o, "refunded"]]);
    for (let i = 0; i < 3; i++) { w.later(DAY); await w.sweep(); }
    assert.equal(acts(w), "R");
    assert.ok(["void", "none"].includes((await w.show(o.id)).invoice!.status));
    const [x, ...rest] = await closings(w, o.id);
    assert.deepEqual([rest.length, x!.result, x!.reason, x!.by], [0, "refunded", "已經在綠界後台核對過", "iv_boss"]);
    assert.ok(Math.abs(Date.parse(x!.at!) - (w.now() - 3 * DAY)) < 2 * HOUR);
  });
  check("查到一毛都沒退：回到已付款，場次加回來、能用，排程不會再送；再退又卡住可以再結，紀錄多一筆", async (w) => {
    const o = await stuck(w, false);
    assert.equal(await w.c.sum(), 3);
    w.later(6 * MIN);
    await w.close(o.t, false, "ecpay_checked");
    await w.books(23, [[o, "paid"]]);
    w.later(HOUR);
    await w.sweep();
    assert.equal(acts(w), "R");
    await w.books(23, [[o, "paid"]]);
    w.ec.trouble(PATH.act, "down");
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
    w.later(6 * MIN);
    await w.close(o.t, false, "other");
    await w.books(23, [[o, "paid"]]);
    assert.deepEqual((await closings(w, o.id)).map((x) => [x.result, x.reason]), [["not_refunded", "已經在綠界後台核對過"], ["not_refunded", "其他"]]);
  }, { credits: 3 });
  check("一定要說退了沒、寫理由；不是退款中的、已經結過的不能結", async (w) => {
    const o = await stuck(w, false), other = await w.paid();
    w.later(6 * MIN);
    for (const reason of [null, "", "   ", "\u3000", "\u200b", "客戶王小明要求"]) for (const done of [true, false]) await refused(w.close(o.t, done, reason), "reason_code");
    await refused(w.close(o.t, null), "pay_mismatch");
    await refused(w.close({ ...o.t, no: "NOSUCHORDER0000001" }, true), "not_found");
    await refused(w.close(other.t, false), "refund_state");
    await w.books(20, [[o, "refunding"], [other, "paid"]]);
    assert.deepEqual(await closings(w, o.id), []);
    await w.close(o.t, false, "other");
    for (const done of [true, false]) await refused(w.close(o.t, done), "refund_state");
    await w.books(40, [[o, "paid"], [other, "paid"]]);
    assert.equal((await closings(w, o.id)).length, 1);
  });
  check("5 分鐘內剛送出的不能結；排程又送一次就重新算 5 分鐘", async (w) => {
    const o = await stuck(w, false), busy = async () => { for (const done of [true, false]) await refused(w.close(o.t, done), "refund_busy"); };
    await busy();
    w.later(4 * MIN + 50_000);
    await busy();
    w.later(HOUR);
    w.ec.trouble(PATH.act, "down");
    await w.sweep();
    await busy();
    await w.books(0, [[o, "refunding"]]);
    w.later(5 * MIN + 10_000);
    await w.close(o.t, false);
    await w.books(20, [[o, "paid"]]);
  });
  check("退款正在等綠界回覆時結案：擋下；綠界接著說成功，錢退了、場次沒有加回來", async (w) => {
    const o = await w.paid();
    w.ec.settle(o.t, "已關帳");
    w.ec.trouble(PATH.act, "hang");
    const going = w.refund(o.id);
    await Promise.race([w.ec.hanging(), going.then(() => assert.fail("沒有送出退款"))]);
    await refused(w.close(o.t, false), "refund_busy");
    w.ec.release();
    assert.deepEqual(await going, { ok: true, status: "refunded" });
    await refused(w.close(o.t, false), "refund_state");
    await w.books(0, [[o, "refunded"]]);
  });
  check("剛好在記「綠界退好了」、還沒提交時，結案說沒退：要等，然後擋下，場次不加回來", async (w) => {
    const o = await stuck(w, true);
    w.later(6 * MIN);
    const held = hold(w.d.sys, "none", w.c.tenant);
    const [a, b] = await overlap(pg, held, held.db.tx((q) => q("select iv.pay_refunded($1, $2)", [o.id, new Date(w.now())])), () => w.close(o.t, false));
    assert.equal(a.error, undefined);
    assert.equal(b.error?.message, "refund_state");
    await w.books(0, [[o, "refunded"]]);
  });
  check("結案說沒退、還沒提交時排程剛好跑：不會把退款送出去", async (w) => {
    const o = await stuck(w, false);
    w.later(HOUR);
    const { ops, held } = opsHeld(w);
    const [a] = await overlap(pg, held, w.close(o.t, false, "ecpay_checked", ops), () => w.sweep(), false);
    assert.equal(a.error, undefined);
    w.later(HOUR);
    await w.sweep();
    assert.equal(acts(w), "R", "只有一開始斷線的那一次");
    await w.books(20, [[o, "paid"]]);
  });
  check("排程剛領走、還沒提交時結案說沒退：要等，然後說剛送出；退款照樣做完", async (w) => {
    const o = await stuck(w, false);
    w.later(HOUR);
    const held = hold(w.d.sys, "none", w.c.tenant);
    const [a, b] = await overlap(pg, held, w.m.sweep({ ...w.d, sys: held.db }), () => w.close(o.t, false));
    assert.equal(a.error, undefined);
    assert.ok(["refund_busy", "refund_state"].includes(b.error?.message ?? ""), String(b.error));
    await w.books(0, [[o, "refunded"]]);
  });
  check("兩個人同時結案、答案不同：只有先到的算", async (w) => {
    const o = await stuck(w, false);
    w.later(6 * MIN);
    const { ops, held } = opsHeld(w);
    const [a, b] = await overlap(pg, held, w.close(o.t, false, "ecpay_checked", ops), () => w.close(o.t, true, "customer_request"));
    assert.equal(a.error, undefined);
    assert.equal(b.error?.message, "refund_state");
    await w.books(20, [[o, "paid"]]);
    assert.equal((await closings(w, o.id)).length, 1);
  });
  check("網站、收款身分、別家公司的管理員都不能結案；營運身分也只有那幾個函式；補授權單號、處理發票也一樣只有營運可以", async (w) => {
    const o = await stuck(w, false), denied = { code: "42501" };
    w.later(6 * MIN);
    const call = "select iv.pay_close_refund($1, false, 'other', $2)", args = [o.t.no, new Date(w.now())];
    const { world } = await import("./pay-kit.ts"), other = await world(pg);
    for (const who of [w.c.admin, w.c.lead, other.c.admin]) {
      await assert.rejects(as(who, (q) => q(call, args), pg.app), denied);
      await assert.rejects(as(who, (q) => q("select * from iv.pay_stuck($1)", [new Date(w.now())]), pg.app), denied);
      for (const role of ["iv_ops", "iv_pay"]) await assert.rejects(as(who, (q) => q(`set local role ${role}`), pg.app), denied);
    }
    await assert.rejects(w.close(o.t, false, "other", w.d.sys), denied);
    for (const sql of ["select 1 from iv.pay_orders", "select 1 from iv.pay_state", "select 1 from iv.candidates", "select iv.pay_next(now(), 'refund')", "select iv.pay_invoice_to_ecpay(gen_random_uuid(), 1, now())", "select iv.pay_note(gen_random_uuid(), 'x', 'other', now())", "select iv.pay_refunded(gen_random_uuid(), now())", "select iv.pay_swept(now())"]) await assert.rejects(w.ops.tx((q) => q(sql)), denied, sql);
    for (const sql of ["select iv.pay_set_auth('X', '1', 'other', now())", "select iv.pay_invoice_ecpay('X', 'other', now())", "select iv.pay_invoice_by_hand('X', 'void', null, null, 'other', now())"]) {
      await assert.rejects(as(w.c.admin, (q) => q(sql), pg.app), denied, sql);
      await assert.rejects(w.d.sys.tx((q) => q(sql)), denied, sql);
      await refused(w.ops.tx((q) => q(sql)), "not_found");
    }
    await w.books(0, [[o, "refunding"]]);
  });
  check("營運的紀錄（帳號與理由）不會跟著退款或看訂單回到網站", async (w) => {
    const o = await stuck(w, false);
    w.later(6 * MIN);
    await w.close(o.t, false, "legal");
    const [row] = await as(w.c.admin, (q) => q("select t::text as x from iv.pay_refund($1, $2) t", [o.id, new Date(w.now())]), pg.app);
    for (const text of [row!.x as string, JSON.stringify(await w.m.orders(w.d, w.c.admin))]) assert.ok(!/法律要求|legal|iv_boss/.test(text), text);
    await assert.rejects(as(w.c.admin, (q) => q("select closings from iv.pay_orders"), pg.app), { code: "42501" });
    assert.equal((await w.closings(o)).length, 1);
  });
  check("卡超過 24 小時的退款與發票：排程的記錄寫出筆數與訂單編號，最久的在前；沒卡住的不列", async (w) => {
    const voided = await w.paid();
    w.ec.settle(voided.t, "已關帳");
    await w.sweep();
    assert.ok((await w.refund(voided.id)).ok);
    w.ec.trouble(PATH.find, "down", 999);
    w.ec.trouble(PATH.issue, "down", 999);
    w.later(MIN);
    const back = await w.paid();
    w.ec.trouble(PATH.detail, "down", 999);
    assert.deepEqual(await w.refund(back.id), { ok: true, status: "refunding" });
    w.later(MIN);
    const bill = await w.paid(), list = () => w.d.sys.tx((q) => q("select kind, trade_no from iv.pay_stuck($1)", [new Date(w.now())]));
    w.later(23 * HOUR);
    assert.deepEqual(await list(), []);
    w.later(2 * HOUR);
    const fine = await w.order();
    await w.sweep();
    assert.deepEqual(await list(), [{ kind: "invoice", trade_no: voided.t.no }, { kind: "refund", trade_no: back.t.no }, { kind: "invoice", trade_no: bill.t.no }]);
    assert.deepEqual(await w.ops.tx((q) => q("select kind, trade_no from iv.pay_stuck($1)", [new Date(w.now())])), await list());
    // 這一次沒有輪到任何一筆，印出來的只會是卡住的清單
    w.later(MIN);
    const n = w.ec.calls.length, lines = (await w.said(() => w.sweep())).join("\n");
    assert.equal(w.ec.calls.length, n);
    let rest = lines;
    for (const o of [voided, back, bill]) { assert.ok(lines.includes(o.t.no), "清單少一筆"); rest = rest.replaceAll(o.t.no, ""); }
    assert.ok(!lines.includes(fine.t.no));
    assert.match(rest, /(?<!\d)3(?!\d)/, "沒有寫筆數");
  });
});
/** 營運身分的連線，第一個寫進帳本的交易停在提交前 */
function opsHeld(w: World) {
  const held = hold(w.ops, "refund", w.c.tenant);
  return { held, ops: held.db };
}

describe("綠界回 403：停 30 分鐘", () => {
  check("排程遇到就停手，發票也不送；30 分鐘內怎麼跑都不問，時間到就全部補上", async (w) => {
    const all = [await w.order(), await w.order()], done = await w.paid("pack60");
    for (const o of all) w.ec.pay(o.t);
    w.later(11 * MIN);
    w.ec.trouble(PATH.query, "403");
    await w.sweep();
    assert.equal(w.ec.count(PATH.query), 1, "被擋了還在問");
    const n = w.ec.calls.length;
    const unpaid = await w.paid();
    for (let i = 0; i < 2; i++) { w.later(14 * MIN); await w.sweep(); }
    assert.equal(w.ec.calls.length, n, "不到 30 分鐘又問");
    // 暫停中照樣能下單、收通知
    const more = await w.order();
    assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.pay(more.t))), "1|OK");
    await w.books(100, [[done, "paid"], [unpaid, "paid"], [more, "paid"], ...all.map((o) => [o, "pending"] as [typeof o, "pending"])]);
    w.later(3 * MIN);
    await w.sweep();
    await w.books(140, all.map((o) => [o, "paid"]));
    w.later(11 * MIN);
    await w.sweep();
    assert.equal(w.ec.invoices.size, 5);
  });
  check("開發票遇到 403：一樣全部停；時間到再開，剛好一張", async (w) => {
    const a = await w.paid(), b = await w.paid();
    w.ec.trouble(PATH.issue, "403");
    await w.sweep();
    w.later(20 * MIN);
    await w.sweep();
    assert.equal(w.ec.asked(), 1);
    w.later(11 * MIN);
    await w.sweep();
    w.later(DAY);
    await w.sweep();
    assert.equal(w.ec.invoices.size, 2);
    for (const o of [a, b]) assert.equal((await w.show(o.id)).invoice!.status, "issued");
  });
  for (const path of [PATH.detail, PATH.act])
    check(`按退款時遇到（${path.split("/").at(-1)}）：算處理中，不當作沒退；暫停中再按別筆退款，記下來但不送出；時間到各退一次`, async (w) => {
      const a = await w.paid(), b = await w.paid();
      for (const o of [a, b]) w.ec.settle(o.t, "已關帳");
      w.ec.trouble(path, "403");
      assert.deepEqual(await w.refund(a.id), { ok: true, status: "refunding" });
      const n = w.ec.calls.length;
      w.later(20 * MIN);
      assert.deepEqual(await w.refund(b.id), { ok: true, status: "refunding" });
      no(await w.refund(b.id), "refund_state");
      await w.sweep();
      assert.equal(w.ec.calls.length, n, "暫停中還去問綠界");
      await w.books(3, [[a, "refunding"], [b, "refunding"]]);
      w.later(11 * MIN);
      await w.sweep();
      await w.books(3, [[a, "refunded"], [b, "refunded"]]);
      for (const o of [a, b]) assert.equal(w.ec.calls.filter((c) => c.path === PATH.act && c.ref === o.t.no).length, path === PATH.act && o === a ? 2 : 1);
      w.later(HOUR);
      await w.sweep();
      await w.books(3, [[a, "refunded"], [b, "refunded"]]);
    }, { credits: 3 });
  check("暫停中按的退款從來沒送出：營運人員可以馬上結成沒退，場次與錢都在", async (w) => {
    const a = await w.paid(), b = await w.paid();
    w.ec.trouble(PATH.detail, "403");
    await w.refund(a.id);
    await w.refund(b.id);
    await w.close(b.t, false, "other");
    w.later(HOUR);
    await w.sweep();
    await w.books(20, [[a, "refunded"], [b, "paid"]]);
  });
});

describe("記錄帶我方訂單編號", () => {
  check("查詢、退款、開發票、作廢失敗：都寫得出是哪一張", async (w) => {
    const about = async (what: string, no: string, f: () => Promise<unknown>) => {
      const lines = (await w.said(f)).filter((x) => x.trim());
      assert.ok(lines.length > 0, `${what}：沒有記錄`);
      assert.deepEqual(lines.filter((x) => !x.includes(no)), [], `${what}：有一行沒有訂單編號`);
    };
    const o = await w.order();
    w.later(11 * MIN);
    w.ec.trouble(PATH.query, "garbage");
    await about("查詢", o.t.no, () => w.sweep());
    await w.m.notify(w.d, w.ec.notice(w.ec.pay(o.t)));
    w.ec.trouble(PATH.issue, "refuse");
    await about("開發票", o.t.no, () => w.sweep());
    w.later(DAY);
    await w.sweep();
    w.ec.settle(o.t, "已關帳");
    w.ec.trouble(PATH.detail, "down");
    await about("退款", o.t.no, () => w.refund(o.id));
    w.later(HOUR);
    w.ec.trouble(PATH.void, "refuse");
    await about("作廢", o.t.no, () => w.sweep());
    await w.books(0, [[o, "refunded"]]);
  });
  check("外面送來的編號不照抄：沒有這張訂單就寫「沒有這張訂單」", async (w) => {
    const o = await w.order(), fake = "OUTSIDE0000000001";
    w.ec.pay(o.t);
    const signed = (await w.said(() => w.m.notify(w.d, w.ec.notice(o.t, { MerchantTradeNo: fake })))).join("\n");
    assert.match(signed, /沒有這張訂單/);
    const forged = (await w.said(() => w.m.notify(w.d, `MerchantTradeNo=${fake}&RtnCode=1&CheckMacValue=${"A".repeat(64)}`))).join("\n");
    for (const lines of [signed, forged]) assert.ok(!lines.includes(fake), "照抄了外面的編號");
  });
});
