// PY1：付款成功才加場次；重複與同時到的通知只加一次；竄改金額、訂單、商店編號或偽造檢查碼都拒絕；漏掉的用查詢補上。
// 另外：只有管理員能買、公司之間看不到、金額以伺服器為準、紀錄不含卡號與金鑰（每一條最後都查，見 pay-kit.ts 的 done）。
// 寫功能的人不能改 tests/pay*。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { as, type Db } from "../core/db.ts";
import { startInterview } from "../core/quota.ts";
import { form, mac, signed, SHOP, type Fields } from "./pay-ecpay.ts";
import { broken, checks, DAY, hold, HOUR, meet, MIN, no, openPay, overlap, PATH, payModule, world, type Pg } from "./pay-kit.ts";
import { refused, settle } from "./quota-kit.ts";
import { taxId } from "./signup-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); }, { timeout: 40000 });
after(() => pg?.close());
const check = checks(() => pg);

test("替身的檢查碼和另外用 Python 照文件算的一樣（編的金鑰）", () => {
  assert.equal(mac({ MerchantID: "9900001", TradeDesc: "面試 (20) 場!*~'x", ItemName: "a-b_c.d#e+f", auth_code: "K7Q2X9", amount: "2490", CustomField1: "" }), "E2BDA204499B166A6B8D746ABE5DD97DDDC41069B4C812C059CF38A3C86C401F");
});

describe("下單", () => {
  check("兩種方案：20 場 2,490、60 場 5,990，送去綠界的金額與場數正確，編號不重複", async (w) => {
    assert.deepEqual({ ...w.m.PLANS }, { pack20: { credits: 20, amount: 2490 }, pack60: { credits: 60, amount: 5990 } });
    const all = [await w.order("pack20"), await w.order("pack60"), await w.order("pack20")];
    assert.deepEqual(all.map((o) => o.t.amount), [2490, 5990, 2490]);
    assert.equal(new Set(all.map((o) => o.t.no)).size, 3);
    for (const { t } of all) {
      assert.equal(new URL(t.fields.ReturnURL!).href, "https://pay.example.com/pay/notify");
      assert.equal(new URL(t.fields.ClientBackURL!).href, "https://pay.example.com/pay");
    }
    assert.deepEqual((await w.m.orders(w.d, w.c.admin)).map((o) => [o.trade_no, o.plan, o.credits, o.amount, o.status]).sort(), all.map((o, i) => [o.t.no, i === 1 ? "pack60" : "pack20", i === 1 ? 60 : 20, o.t.amount, "pending"]).sort());
    assert.equal(await w.c.sum(), 0, "還沒付就加了場次");
  });
  check("瀏覽器另外送金額、場數、公司、狀態：一律不看", async (w) => {
    const other = await world(pg);
    const o = await w.order("pack20", { amount: 1, TotalAmount: "1", credits: 999, tenant: other.c.tenant, tenant_id: other.c.tenant, status: "paid", price: 1 });
    assert.equal(o.t.amount, 2490);
    assert.equal((await w.show(o.id)).credits, 20);
    assert.deepEqual(await other.m.orders(other.d, other.c.admin), []);
  });
  check("沒有的方案：不成立訂單", async (w) => {
    for (const plan of ["", "pack21", "PACK20", "__proto__", "constructor", "toString", null, undefined, 20, ["pack20"], {}]) no(await w.m.buy(w.d, w.c.admin, { plan, carrier: "ecpay" }), "bad_plan");
    assert.deepEqual(await w.m.orders(w.d, w.c.admin), []);
  });
  check("一家公司一小時內最多 5 筆待付款，請他稍後再試；過了一小時就可以買，不必等逾時，別家公司不受影響", async (w) => {
    for (let i = 0; i < 5; i++) await w.order();
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay" }), "too_many_orders");
    assert.match(w.m.say("too_many_orders"), /5 筆.*20 筆.*稍後再試/);
    await (await world(pg)).order();
    w.later(HOUR + MIN);
    await w.order();
    assert.equal((await w.m.orders(w.d, w.c.admin)).filter((o) => o.status === "pending").length, 6);
    w.later(DAY + HOUR);
    await w.sweep();
    await w.order();
    assert.equal((await w.m.orders(w.d, w.c.admin)).filter((o) => o.status === "expired").length, 6);
  });
  check("一家公司 24 小時內沒付成的（待付款、失敗、逾時合計）最多 20 筆：超過請他稍後再試，還沒問綠界；付成的不算，別家公司不受影響，滿 24 小時就可以再買", async (w) => {
    const buy = () => w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay" });
    await w.paid();
    for (let i = 0; i < 20; i++) {
      if (i && i % 5 === 0) w.later(HOUR + MIN);
      const o = await w.order();
      if (i % 3 === 1) await w.m.notify(w.d, w.ec.notice(w.ec.decline(o.t)));
      if (i % 3 === 2) await w.sys("update iv.pay_orders set status = 'expired' where id = $1", [o.id]);
    }
    for (const wait of [HOUR + MIN, 19 * HOUR]) {
      w.later(wait);
      await w.alive();
      const n = w.ec.calls.length;
      no(await buy(), "too_many_orders");
      assert.equal(w.ec.calls.length, n, "不能買還去問綠界");
      await (await world(pg)).order();
    }
    w.later(HOUR);
    await w.order();
    assert.equal((await w.m.orders(w.d, w.c.admin)).length, 22);
  });
  check("只有在職的公司管理員能買、能看訂單", async (w) => {
    const o = await w.paid();
    const off = await w.c.person({ is_admin: true, active: false }), stranger = await world(pg);
    for (const who of [w.c.lead, w.c.iv, w.c.onJob, off, { me: stranger.c.admin.me, tenant: w.c.tenant }]) {
      no(await w.m.buy(w.d, who, { plan: "pack20", carrier: "ecpay" }), "forbidden");
      await refused(w.m.orders(w.d, who), "forbidden");
      const r = await w.refund(o.id, who);
      assert.ok(!r.ok && ["forbidden", "not_found"].includes(r.code));
    }
    assert.equal((await w.m.orders(w.d, w.c.admin)).length, 1);
    await w.books(20, [[o, "paid"]]);
  });
  check("購買的管理員 Email 超過 80 字：下單時就擋，不會付了錢才開不出發票；80 字可以", async (w) => {
    const email = (n: number) => `${"a".repeat(n - 12)}@example.com`, set = (n: number) => w.sys("update iv.memberships set email = $3 where tenant_id = $1 and account_id = $2", [w.c.tenant, w.c.admin.me, email(n)]);
    await set(81);
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay" }), "buyer_email_too_long");
    assert.deepEqual(await w.m.orders(w.d, w.c.admin), []);
    await set(80);
    await w.paid();
    await w.sweep();
    assert.equal([...w.ec.invoices.values()][0]!.data.CustomerEmail, email(80));
  });
  check("兩家公司互相看不到訂單，也退不了對方的", async (w) => {
    const b = await world(pg), mine = await w.paid(), theirs = await b.paid("pack60");
    assert.deepEqual((await w.m.orders(w.d, w.c.admin)).map((o) => o.id), [mine.id]);
    assert.deepEqual((await b.m.orders(b.d, b.c.admin)).map((o) => o.id), [theirs.id]);
    no(await w.refund(theirs.id), "not_found");
    for (const id of ["", "x", null, "00000000-0000-4000-8000-000000000000"]) no(await w.refund(id), "not_found");
    await w.books(20, [[mine, "paid"]]);
    await b.books(60, [[theirs, "paid"]]);
    await b.done();
  });
  check("還沒開放購買（沒有設定）：不能買，通知不收，舊訂單還看得到；還有沒做完的，排程就不能說做完", async (w) => {
    const o = await w.order(), d = { ...w.d, config: null };
    no(await w.m.buy(d, w.c.admin, { plan: "pack20", carrier: "ecpay" }), "pay_off");
    assert.notEqual(await w.m.notify(d, w.ec.notice(w.ec.pay(o.t))), "1|OK");
    w.later(HOUR);
    const done = async () => (await w.m.sweep(d))?.done;
    assert.equal(await done(), false, "還有人在付款");
    assert.equal((await w.m.orders(d, w.c.admin)).length, 1);
    assert.equal(w.ec.asked(), 0);
    await w.books(0, [[o, "pending"]]);
    assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.pay(o.t))), "1|OK");
    assert.equal(await done(), false, "發票還沒開");
    await w.sweep();
    assert.equal(await done(), true, "都做完了");
    w.ec.trouble(PATH.detail, "down");
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
    assert.equal(await done(), false, "還在退款");
    w.later(HOUR);
    w.ec.trouble(PATH.void, "down");
    await w.sweep();
    assert.equal((await w.show(o.id)).status, "refunded");
    assert.equal(await done(), false, "發票還沒作廢");
    w.later(DAY);
    await w.sweep();
    assert.equal(await done(), true);
    assert.equal((await w.m.sweep({ ...d, on: broken(w.d.on, /./) }))?.done, false, "資料庫連不上時不能當作沒有");
  });
  check("手機條碼不存在、統編檢查碼不對：付款前就擋，說得清楚，不成立訂單；改對了就能買", async (w) => {
    await w.alive();
    w.ec.wrong("/ZZZZZZZ");
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "mobile", barcode: "/ZZZZZZZ" }), "barcode_unknown");
    assert.match(w.m.say("barcode_unknown"), /查不到這個手機條碼.*沒有扣款/);
    const o = await w.order("pack20", { carrier: "mobile", barcode: "/AB+1-.9" });
    assert.equal((await w.row(o)).barcode, "/AB+1-.9");
    assert.deepEqual([w.ec.count(PATH.code), w.ec.count(PATH.tax)], [2, 2]);
    w.ec.wrong(w.tax!);
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay" }), "tax_id_unknown");
    assert.match(w.m.say("tax_id_unknown"), /統一編號.*沒有扣款/);
    assert.equal((await w.m.orders(w.d, w.c.admin)).length, 1);
  });
  check("公司沒有登記統編：檢核的是填的那一個", async (w) => {
    const tax = taxId();
    await w.order("pack20", { tax: ` ${tax} `, buyer: "虛構買受人" });
    assert.deepEqual(w.ec.calls.filter((c) => c.path === PATH.tax).map((c) => c.ref), [tax]);
    w.ec.wrong(tax);
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay", tax, buyer: "虛構買受人" }), "tax_id_unknown");
  }, { tax: null });
  check("統編檢核連不上、財政部維護中、回得看不懂、查不到公司名稱：照格式收下", async (w) => {
    w.ec.treasury("down");
    await w.order();
    w.ec.treasury("ok");
    for (const how of ["down", "garbage", "refuse"] as const) { w.ec.trouble(PATH.tax, how); await w.order("pack20", { carrier: "mobile", barcode: "/AB+1-.9" }); }
    assert.deepEqual([w.ec.count(PATH.code), w.ec.count(PATH.tax)], [3, 4]);
  });
  // 實測（2026-12-28）：不存在的手機條碼，綠界照樣開得成發票，所以只有這裡擋得住
  check("手機條碼一定要檢核過、確定存在才放行：問不到、看不懂、暫停中都不成立訂單，請他稍後再試或改選綠界載具", async (w) => {
    await w.alive();
    const buy = (carrier = "mobile") => w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier, barcode: "/AB+1-.9" });
    w.ec.treasury("down");
    no(await buy(), "barcode_unchecked");
    w.ec.treasury("ok");
    for (const how of ["down", "garbage", "refuse"] as const) { w.ec.trouble(PATH.code, how); no(await buy(), "barcode_unchecked"); }
    for (const v of [{ RtnCode: 1, RtnMsg: "" }, { RtnCode: 1, RtnMsg: "", IsExist: null }, { RtnCode: 1, RtnMsg: "", IsExist: "" }, { RtnCode: 2019001, RtnMsg: "手機條碼為8碼", IsExist: "Y" }]) { w.ec.edit(PATH.code, () => v); no(await buy(), "barcode_unchecked"); }
    assert.match(w.m.say("barcode_unchecked"), /沒有扣款.*稍後再試.*綠界載具/);
    assert.deepEqual(await w.m.orders(w.d, w.c.admin), []);
    assert.equal((await buy("ecpay")).ok, true);
    w.ec.edit(PATH.code);
    assert.equal((await buy()).ok, true);
  });
  check("格式不對、沒有權限：不去問，也不算次數；選綠界載具就不驗證條碼", async (w) => {
    await w.alive();
    const buy = (who = w.c.admin, more: Record<string, unknown> = {}) => w.m.buy(w.d, who, { plan: "pack20", carrier: "mobile", barcode: "/AB+1-.9", ...more });
    for (let i = 0; i < 6; i++) { no(await buy(w.c.admin, { barcode: "/abc" }), "bad_carrier"); no(await buy(w.c.admin, { plan: "pack21" }), "bad_plan"); no(await buy(w.c.lead), "forbidden"); }
    assert.equal(w.ec.calls.length, 0);
    await w.order("pack20", { carrier: "ecpay", barcode: "/AB+1-.9" });
    assert.deepEqual([w.ec.count(PATH.tax), w.ec.count(PATH.code)], [1, 0]);
  });
  check("每家公司一小時最多驗證 10 次：超過就請他稍後再試，不去問、不成立訂單；別家不受影響，過一小時又可以", async (w) => {
    await w.alive();
    w.ec.wrong("/ZZZZZZZ");
    const buy = () => w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "mobile", barcode: "/ZZZZZZZ" });
    for (let i = 0; i < 10; i++) { no(await buy(), "barcode_unknown"); w.later(MIN); }
    await w.alive();
    const n = w.ec.calls.length;
    no(await buy(), "check_limit");
    assert.match(w.m.say("check_limit"), /稍後再試.*沒有扣款/);
    assert.equal(w.ec.calls.length, n, "超過了就不能再問");
    await (await world(pg)).order();
    assert.equal((await w.m.orders(w.d, w.c.admin)).length, 0);
    w.later(HOUR - 9 * MIN);
    await w.order();
  });
  check("驗證次數用完後改選綠界載具：不再問綠界，照格式收下；格式、檢查碼與訂單上限照舊，手機條碼照擋", async (w) => {
    await w.alive();
    w.ec.treasury("down");
    const buy = (more: Record<string, unknown>) => w.m.buy(w.d, w.c.admin, { plan: "pack20", barcode: "/AB+1-.9", buyer: "虛構買受人", ...more }), tax = taxId();
    for (let i = 0; i < 10; i++) no(await buy({ carrier: "mobile", tax }), "barcode_unchecked");
    w.ec.treasury("ok");
    const n = w.ec.calls.length;
    no(await buy({ carrier: "mobile", tax }), "check_limit");
    no(await buy({ carrier: "ecpay", tax: "12345678" }), "bad_tax_id");
    no(await buy({ carrier: "other", tax }), "bad_carrier");
    assert.deepEqual(await w.m.orders(w.d, w.c.admin), []);
    for (let i = 0; i < 5; i++) assert.equal((await buy({ carrier: "ecpay", tax })).ok, true);
    no(await buy({ carrier: "ecpay", tax }), "too_many_orders");
    no(await buy({ carrier: "mobile", tax }), "too_many_orders");
    assert.equal(w.ec.calls.length, n, "超過了就不能再問");
  }, { tax: null });
  check("手機條碼檢核回得看不懂：記一行固定的代碼，沒有條碼也沒有綠界的原文；查得到、查不到都不用記", async (w) => {
    await w.alive();
    const buy = async () => (await w.said(() => w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "mobile", barcode: "/AB+1-.9" }))).filter((x) => x.includes("手機條碼"));
    for (const v of [{ RtnCode: 2019001, RtnMsg: "手機條碼為8碼 /AB+1-.9", IsExist: "" }, { RtnCode: 1, RtnMsg: "" }, { RtnCode: 1, RtnMsg: "", IsExist: "/AB+1-.9" }]) {
      w.ec.edit(PATH.code, () => v);
      assert.deepEqual(await buy(), ["[pay] check 下單前的手機條碼 barcode_unreadable"]);
    }
    for (const IsExist of ["N", "Y"]) { w.ec.edit(PATH.code, () => ({ RtnCode: 1, RtnMsg: "", IsExist })); assert.deepEqual(await buy(), []); }
  });
  check("第 10 次同時按兩下：只有一個能去問，另一個請他稍後再試", async (w) => {
    await w.alive();
    w.ec.wrong("/ZZZZZZZ");
    const buy = (on = w.d.on) => w.m.buy({ ...w.d, on }, w.c.admin, { plan: "pack20", carrier: "mobile", barcode: "/ZZZZZZZ" });
    for (let i = 0; i < 9; i++) no(await buy(), "barcode_unknown");
    const held = hold(w.d.on, "none", w.c.tenant, /pay_check\(/);
    const [a, b] = await overlap(pg, held, buy(held.db), () => buy());
    assert.deepEqual([a.value, b.value], [{ ok: false, code: "barcode_unknown" }, { ok: false, code: "check_limit" }]);
  });
  check("驗證時綠界回 403：30 分鐘內不再驗證，綠界載具照賣、手機條碼先不收；退款與發票照常，不跟著停", async (w) => {
    const paid = await w.paid(), mobile = () => w.order("pack20", { carrier: "mobile", barcode: "/AB+1-.9" });
    w.ec.trouble(PATH.tax, "403");
    await w.order();
    const n = w.ec.calls.length;
    await w.order();
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "mobile", barcode: "/AB+1-.9" }), "barcode_unchecked");
    assert.equal(w.ec.calls.length, n, "暫停中不能再驗證");
    await w.sweep();
    assert.equal(w.ec.count(PATH.issue), 1, "發票照開");
    assert.deepEqual(await w.refund(paid.id), { ok: true, status: "refunded" });
    w.later(31 * MIN);
    await mobile();
    assert.deepEqual([w.ec.count(PATH.tax), w.ec.count(PATH.code)], [3, 1]);
  });
  check("暫停驗證時沒有去問，就不算次數", async (w) => {
    await w.alive();
    w.ec.wrong("/ZZZZZZZ");
    w.ec.trouble(PATH.tax, "403");
    for (let i = 0; i < 4; i++) await w.order();
    w.later(31 * MIN);
    const buy = () => w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "mobile", barcode: "/ZZZZZZZ" });
    for (let i = 0; i < 9; i++) no(await buy(), "barcode_unknown");
    no(await buy(), "check_limit");
  });
  check("綠界要求全部暫停時：下單不驗證，綠界載具照賣、手機條碼先不收", async (w) => {
    await w.paid();
    w.ec.trouble(PATH.issue, "403");
    await w.sweep();
    const n = w.ec.calls.length;
    await w.order();
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "mobile", barcode: "/AB+1-.9" }), "barcode_unchecked");
    assert.equal(w.ec.calls.length, n);
  });
  check("等檢核回覆的時候不佔住資料庫：同公司照樣能下單", async (w) => {
    await w.alive();
    w.ec.trouble(PATH.tax, "hang");
    const going = settle(w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay" }));
    await Promise.race([w.ec.hanging(), going.then((x) => assert.fail(`沒有檢核：${JSON.stringify(x)}`))]);
    await w.order();
    w.ec.release();
    assert.equal((await going).value?.ok, true);
  });
});

describe("通知", () => {
  check("付款成功才加場次；使用者先回來看到的是待付款", async (w) => {
    const a = await w.order("pack20"), b = await w.order("pack60");
    w.ec.pay(a.t);
    await w.books(0, [[a, "pending"], [b, "pending"]]); // 人先回來，通知還沒到
    assert.equal(await w.m.notify(w.d, w.ec.notice(a.t)), "1|OK");
    await w.books(20, [[a, "paid"], [b, "pending"]]);
    assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.pay(b.t))), "1|OK"); // 通知先到，人後回來
    await w.books(80, [[a, "paid"], [b, "paid"]]);
    assert.ok(Math.abs((await w.show(a.id)).paid_at!.getTime() - a.t.at) < 1000, "付款時間要用綠界說的");
  }, { credits: 0 });
  check("同一個通知再送 4 次：每次都回 1|OK，只加一次", async (w) => {
    const o = await w.paid();
    for (let i = 0; i < 4; i++) { w.later(10 * MIN); assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK"); }
    await w.books(23, [[o, "paid"]]);
  }, { credits: 3 });
  check("第一個通知還沒存好，第二個就到：只加一次，兩個都回 1|OK", async (w) => {
    const o = await w.order(), body = w.ec.notice(w.ec.pay(o.t)), held = hold(w.d.sys, "purchase", w.c.tenant);
    const [a, b] = await overlap(pg, held, w.m.notify({ ...w.d, sys: held.db }, body), () => w.m.notify(w.d, body));
    assert.deepEqual([a.value, b.value], ["1|OK", "1|OK"]);
    await w.books(20, [[o, "paid"]]);
  });
  check("三個通知同時開始：只加一次", async (w) => {
    const o = await w.order(), body = w.ec.notice(w.ec.pay(o.t)), at = meet(w.d.sys, 3);
    assert.deepEqual(await Promise.all([0, 1, 2].map(() => w.m.notify({ ...w.d, sys: at() }, body))), ["1|OK", "1|OK", "1|OK"]);
    await w.books(20, [[o, "paid"]]);
  });
  check("通知存到一半，排程剛好也查到已付款：只加一次", async (w) => {
    const o = await w.order(), body = w.ec.notice(w.ec.pay(o.t)), held = hold(w.d.sys, "purchase", w.c.tenant);
    w.later(HOUR);
    const [a, b] = await overlap(pg, held, w.m.notify({ ...w.d, sys: held.db }, body), () => w.sweep(), false);
    assert.deepEqual([a.value, b.error], ["1|OK", undefined]);
    await w.sweep();
    await w.books(20, [[o, "paid"]]);
  });
  check("存不進資料庫：不回 1|OK，綠界再送時補上", async (w) => {
    const o = await w.order(), body = w.ec.notice(w.ec.pay(o.t));
    const broken: Db = { end: async () => {}, tx: (run) => w.d.sys.tx(async (q) => { await run(q); throw Object.assign(new Error("connection lost"), { code: "08006" }); }) };
    assert.notEqual(await w.m.notify({ ...w.d, sys: broken }, body), "1|OK");
    await w.books(0, [[o, "pending"]]);
    assert.equal(await w.m.notify(w.d, body), "1|OK");
    await w.books(20, [[o, "paid"]]);
  });
  check("竄改或偽造的通知：全部不收，訂單與場次不變，也不說原因", async (w) => {
    const o = await w.order("pack20"), big = await w.order("pack60"), { t } = o;
    w.ec.pay(t);
    const news = w.ec.news(t), ok = signed(news), body = form(ok), without = (k: string) => { const { [k]: _, ...rest } = ok; return form(rest); };
    const bodies: Record<string, string> = {
      "金額改成 1 元，沒有重簽": form({ ...ok, TradeAmt: "1" }),
      "換成別的訂單，沒有重簽": form({ ...ok, MerchantTradeNo: big.t.no }),
      "換商店編號，沒有重簽": form({ ...ok, MerchantID: "9900009" }),
      "失敗改成成功，沒有重簽": form({ ...signed(w.ec.news(t, { RtnCode: "10100248" })), RtnCode: "1" }),
      "多塞一格": form({ ...ok, Extra: "1" }),
      "少一格": without("TradeNo"),
      "同一格出現兩次": `${body}&TradeAmt=1`,
      "沒有檢查碼": without("CheckMacValue"),
      "空的檢查碼": form({ ...ok, CheckMacValue: "" }),
      "別的金鑰簽的": form(signed(news, { key: "OtherKey00000001", iv: SHOP.iv })),
      "空金鑰簽的": form(signed(news, { key: "", iv: "" })),
      // 以下檢查碼是對的，內容和訂單不符
      "簽對但金額少": w.ec.notice(t, { TradeAmt: "1" }),
      "簽對但金額多": w.ec.notice(t, { TradeAmt: "5990" }),
      "簽對但金額不是數字": w.ec.notice(t, { TradeAmt: "2490abc" }),
      "20 場的錢，60 場的訂單": w.ec.notice(t, { MerchantTradeNo: big.t.no }),
      "簽對但商店編號不同": w.ec.notice(t, { MerchantID: "9900009" }),
      "簽對但沒有這張訂單": w.ec.notice(t, { MerchantTradeNo: "NOSUCHORDER0000001" }),
      "空的": "", "亂碼": "%E0%A4%A&&&===", "JSON": JSON.stringify(ok), "太大": `${body}&x=${"a".repeat(2_000_000)}`
    };
    for (const [name, b] of Object.entries(bodies)) {
      const said = await w.m.notify(w.d, b);
      assert.ok(!/1\|OK/i.test(said), name);
      assert.ok(said.length < 100 && !said.includes(t.no) && !/2490|9900001/.test(said), `${name}：回覆說太多`);
      await w.books(0, [[o, "pending"], [big, "pending"]]);
    }
    assert.equal(await w.m.notify(w.d, body), "1|OK", "真的那一份之後照樣收");
    await w.books(20, [[o, "paid"], [big, "pending"]]);
  });
  check("模擬付款（SimulatePaid=1）：回 1|OK，但不加場次", async (w) => {
    const o = await w.order();
    w.ec.pay(o.t);
    assert.equal(await w.m.notify(w.d, w.ec.notice(o.t, { SimulatePaid: "1" })), "1|OK");
    await w.books(0, [[o, "pending"]]);
  });
  check("付款失敗：不加場次；結果未定的代碼不算失敗也不算成功", async (w) => {
    const a = await w.order(), b = await w.order();
    assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.decline(a.t))), "1|OK");
    assert.equal(await w.m.notify(w.d, w.ec.notice(b.t, { RtnCode: "10300066" })), "1|OK");
    await w.books(3, [[a, "failed"], [b, "pending"]]);
  }, { credits: 3 });
  check("失敗之後又成功：以成功為準；成功之後才到的失敗：不改", async (w) => {
    const o = await w.order(), lost = w.ec.notice(o.t);
    await w.m.notify(w.d, lost);
    await w.books(0, [[o, "failed"]]);
    assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.pay(o.t))), "1|OK");
    assert.equal(await w.m.notify(w.d, lost), "1|OK");
    await w.books(20, [[o, "paid"]]);
  });
  check("下單後管理員被停用、公司被停權：錢收了，場次照加", async (w) => {
    const o = await w.order();
    await w.c.person({ is_admin: true });
    await w.sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [w.c.tenant, w.c.admin.me]);
    await w.c.suspend();
    assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.pay(o.t))), "1|OK");
    assert.equal(await w.c.sum(), 20);
  });
});

describe("漏掉的通知用查詢補上", () => {
  check("10 分鐘內不查；之後查到已付款就加場次，付款時間用綠界的；通知再到也不重複加", async (w) => {
    const o = await w.order(), at = w.ec.pay(o.t).at;
    w.later(5 * MIN);
    await w.sweep();
    assert.equal(w.ec.count(PATH.query), 0, "太早查");
    w.later(HOUR);
    await w.sweep();
    await w.books(20, [[o, "paid"]]);
    assert.ok(Math.abs((await w.show(o.id)).paid_at!.getTime() - at) < 1000, "付款時間");
    assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK");
    await w.sweep();
    await w.books(20, [[o, "paid"]]);
  });
  check("付到一半關掉：沒有場次；兩次查詢至少隔 10 分鐘；過了一天算逾時，之後 12 小時才再查一次，滿 7 天就不查", async (w) => {
    const o = await w.order();
    w.later(11 * MIN);
    await w.sweep();
    w.later(MIN);
    await w.sweep();
    assert.equal(w.ec.count(PATH.query), 1, "查得太密，綠界會擋（403）");
    await w.books(0, [[o, "pending"]]);
    w.later(DAY + HOUR);
    await w.sweep();
    await w.books(0, [[o, "expired"]]);
    const n = w.ec.count(PATH.query);
    w.later(11 * HOUR);
    await w.sweep();
    assert.equal(w.ec.count(PATH.query), n, "逾時後不到 12 小時又查");
    w.later(2 * HOUR);
    await w.sweep();
    await w.sweep();
    assert.equal(w.ec.count(PATH.query), n + 1);
    await w.books(0, [[o, "expired"]]);
    w.later(6 * DAY);
    await w.sweep();
    assert.equal(w.ec.count(PATH.query), n + 1, "下單超過 7 天還在查");
    assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.pay(o.t))), "1|OK"); // 真的付了，晚到也要算
    await w.books(20, [[o, "paid"]]);
  });
  for (const [name, wait] of [["失敗", 0], ["逾時", DAY + HOUR]] as const)
    check(`已經算${name}，其實後來付了、通知又漏掉：7 天內查到就加場次，只加一次；通知再到也一樣`, async (w) => {
      const o = await w.order();
      if (wait) { w.later(wait); await w.sweep(); } else await w.m.notify(w.d, w.ec.notice(o.t));
      await w.books(0, [[o, wait ? "expired" : "failed"]]);
      const at = w.ec.pay(o.t).at;
      w.later(13 * HOUR);
      await Promise.all([w.sweep(), w.sweep()]);
      await w.books(20, [[o, "paid"]]);
      assert.ok(Math.abs((await w.show(o.id)).paid_at!.getTime() - at) < 1000, "付款時間用綠界的，退款期限才對");
      assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK");
      w.later(13 * HOUR);
      await w.sweep();
      await w.books(20, [[o, "paid"]]);
      assert.equal(w.ec.invoices.size, 1);
    });
  check("回頭查失敗的、逾時的，排在退款與待付款後面，不會占掉它們的時間", async (w) => {
    const lost = [await w.order(), await w.order(), await w.order()], back = await w.paid();
    for (const o of lost) await w.m.notify(w.d, w.ec.notice(w.ec.decline(o.t)));
    w.ec.settle(back.t, "已關帳");
    w.ec.trouble(PATH.detail, "down");
    assert.deepEqual(await w.refund(back.id), { ok: true, status: "refunding" });
    w.later(13 * HOUR);
    const fresh = await w.order();
    w.ec.pay(fresh.t);
    w.later(HOUR);
    const from = w.ec.calls.length;
    await w.sweep();
    const refs = w.ec.calls.slice(from).filter((c) => ([PATH.query, PATH.detail, PATH.act] as string[]).includes(c.path)).map((c) => (c.path === PATH.query ? (c.ref === fresh.t.no ? "待付款" : "回頭查") : "退款"));
    assert.deepEqual(refs.filter((x, i) => x !== refs[i - 1]), ["退款", "待付款", "回頭查"]);
    assert.equal(refs.filter((x) => x === "回頭查").length, 3);
    await w.books(20, [[back, "refunded"], [fresh, "paid"], ...lost.map((o) => [o, "failed"] as [typeof o, "failed"])]);
  });
  check("回頭查失敗的、逾時的，按公司輪流：別家先累積了 20 筆，這家只有一筆、排在最後，下一次排程就輪到", async (w) => {
    const other = await world(pg), theirs: string[] = [];
    for (let i = 0; i < 20; i++) {
      if (i && i % 5 === 0) w.later(HOUR + MIN);
      const x = await w.order("pack20", {}, other.c.admin);
      await w.m.notify(w.d, w.ec.notice(w.ec.decline(x.t)));
      theirs.push(x.t.no);
    }
    const o = await w.order();
    await w.m.notify(w.d, w.ec.notice(w.ec.decline(o.t)));
    const round = async () => {
      const from = w.ec.calls.length;
      await w.sweep();
      const refs = w.ec.calls.slice(from).filter((c) => c.path === PATH.query).map((c) => c.ref);
      assert.ok(refs.includes(o.t.no), "這一次排程沒有輪到只有一筆的公司");
      assert.ok(refs.some((x) => theirs.includes(x!)), "累積很多筆的也要繼續查");
    };
    w.later(13 * HOUR);
    await round();
    await w.books(0, [[o, "failed"]]);
    for (let i = 0; i < 3; i++) { w.later(11 * MIN); await w.sweep(); }
    w.ec.pay(o.t);
    w.later(12 * HOUR);
    await round();
    await w.books(20, [[o, "paid"]]);
  });
  check("待付款愈久查得愈慢：下單一小時內每 10 分鐘，之後每小時", async (w) => {
    await w.order();
    for (let i = 0; i < 24; i++) { w.later(11 * MIN); await w.sweep(); }
    const n = w.ec.count(PATH.query);
    assert.ok(n >= 7 && n <= 10, `4 個多小時問了 ${n} 次`);
  });
  // 授權單號：文件對「查詢訂單會不會回」的說法不一，實測（2026-12-28）會回，兩種都要能用
  check("查詢的回覆有授權單號就存起來", async (w) => {
    const o = await w.order();
    w.ec.pay(o.t);
    w.later(11 * MIN);
    await w.sweep();
    assert.equal((await w.row(o)).auth_no, String(o.t.auth));
    await w.books(20, [[o, "paid"]]);
  });
  check("靠查詢成立的沒有授權單號：晚到的通知要補上，不多加場次；補過就不能再被改掉", async (w) => {
    const o = await w.order();
    w.ec.bare();
    w.ec.pay(o.t);
    w.later(11 * MIN);
    await w.sweep();
    assert.deepEqual([(await w.row(o)).status, (await w.row(o)).auth_no], ["paid", null]);
    // 沒有驗證過的不能拿來補
    assert.notEqual(await w.m.notify(w.d, form({ ...signed(w.ec.news(o.t)), gwsr: "777" })), "1|OK");
    assert.equal((await w.row(o)).auth_no, null);
    assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK");
    assert.equal((await w.row(o)).auth_no, String(o.t.auth));
    assert.equal(await w.m.notify(w.d, w.ec.notice(o.t, { gwsr: "777" })), "1|OK");
    assert.equal((await w.row(o)).auth_no, String(o.t.auth));
    await w.books(20, [[o, "paid"]]);
  });
  check("查到沒有成立：算失敗，不加場次", async (w) => {
    const o = await w.order();
    w.ec.decline(o.t);
    w.later(HOUR);
    await w.sweep();
    await w.books(0, [[o, "failed"]]);
  });
  check("查詢的回覆被改過、金額或訂單不符：不加場次；之後正常的回覆才加", async (w) => {
    const o = await w.order(), other = await w.order("pack60");
    w.ec.pay(o.t);
    const twists: [Fields, boolean][] = [[{ TradeAmt: "2490", TradeStatus: "1", MerchantID: "9900009" }, false], [{ TradeAmt: "1" }, false], [{ MerchantTradeNo: other.t.no }, false], [{ TradeNo: "1" }, true], [{ CheckMacValue: "" }, true]];
    for (const [f, forged] of twists) {
      w.ec.twist(f, forged);
      w.later(HOUR);
      await w.sweep();
      await w.books(0, [[o, "pending"], [other, "pending"]]);
    }
    w.ec.twist({});
    w.later(HOUR);
    await w.sweep();
    await w.books(20, [[o, "paid"], [other, "pending"]]);
  });
  check("一筆查不到，不影響另一筆；下次再補上", async (w) => {
    const [a, b, c] = [await w.order(), await w.order(), await w.order()];
    for (const o of [a, b, c]) w.ec.pay(o.t);
    w.ec.trouble(`${PATH.query}#${a.t.no}`, "down");
    w.ec.trouble(`${PATH.query}#${b.t.no}`, "garbage");
    w.later(HOUR);
    await w.sweep();
    await w.books(20, [[a, "pending"], [b, "pending"], [c, "paid"]]);
    w.later(HOUR);
    await w.sweep();
    await w.books(60, [[a, "paid"], [b, "paid"], [c, "paid"]]);
  });
  check("等綠界回覆時不佔住資料庫：同公司照樣能開場，通知照樣收", async (w) => {
    const o = await w.order(), { id } = await w.c.planned();
    w.ec.pay(o.t);
    w.later(HOUR);
    w.ec.trouble(PATH.query, "hang");
    const sweeping = settle(w.sweep());
    await Promise.race([w.ec.hanging(), sweeping.then(() => assert.fail("排程沒有去查"))]);
    await as(w.c.iv, (q) => startInterview(q, id, "room"), pg.app);
    assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK");
    w.ec.release();
    assert.equal((await sweeping).error, undefined);
    await w.books(23, [[o, "paid"]]);
  }, { credits: 3 });
});

describe("權限在資料庫", () => {
  check("網站身分加不了場次、改不了訂單，也不能執行會加場次的函式", async (w) => {
    const o = await w.order(), denied = { code: "42501" };
    for (const sql of [
      `insert into iv.quota_ledger (tenant_id, kind, amount) values ('${w.c.tenant}', 'purchase', 20)`,
      "update iv.pay_orders set status = 'paid'", "update iv.pay_orders set amount = 1", "delete from iv.pay_orders", "update iv.pay_invoices set status = 'none'", "delete from iv.pay_invoices", "set local role iv_pay"
    ]) await assert.rejects(as(w.c.admin, (q) => q(sql), pg.app), denied, sql);
    // 會寫「買了場次」的函式，網站身分一個都不能執行；而且真的有這種函式
    const f = await w.sys("select p.proname, has_function_privilege('iv_app', p.oid, 'execute') as site, has_function_privilege('iv_pay', p.oid, 'execute') as pay from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.prosrc ~ '''purchase'''");
    assert.ok(f.some((x) => x.pay), "收款身分要有加場次的函式");
    assert.deepEqual(f.filter((x) => x.site).map((x) => x.proname), []);
    for (const who of [w.c.lead, w.c.iv]) assert.deepEqual(await as(who, (q) => q("select 1 from iv.pay_orders"), pg.app), []);
    assert.equal((await as(w.c.admin, (q) => q("select id from iv.pay_orders"), pg.app))[0]!.id, o.id);
  });
  check("收款身分只能執行函式：沒有任何一張表的權限，看不到應徵者，也不能登入別的身分", async (w) => {
    assert.deepEqual(await w.sys(`select c.relname from pg_class c where c.relnamespace = 'iv'::regnamespace and c.relkind in ('r', 'v')
      and (has_any_column_privilege('iv_pay', c.oid, 'select, insert, update') or has_table_privilege('iv_pay', c.oid, 'delete, truncate'))`), []);
    for (const role of ["iv_app", "iv_owner"]) assert.equal((await w.sys("select pg_has_role('iv_pay', $1, 'member') as yes", [role]))[0]!.yes, false);
    const [r] = await w.sys("select rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolcanlogin as wide from pg_roles where rolname = 'iv_pay'");
    assert.equal(r!.wide, false);
  });
});

test("每個代碼都有給人看的中文句子；不能退的原因說得清楚", async () => {
  const { say } = await payModule(), other = say("no_such_code");
  for (const code of ["barcode_unchecked", "pay_off", "bad_plan", "bad_carrier", "bad_tax_id", "forbidden", "not_found", "too_many_orders", "pay_stopped", "bad_buyer_name", "buyer_email_too_long", "refund_busy", "bad_reason", "pay_mismatch", "refund_late", "refund_used", "refund_state", "refund_failed", "sales_off", "barcode_unknown", "tax_id_unknown", "check_limit", "auth_state", "auth_taken", "invoice_state", "invoice_busy"]) {
    assert.match(say(code), /[一-鿿]{4}/, code);
    assert.notEqual(say(code), other, code);
  }
  assert.match(say("refund_late"), /7 ?天/);
  assert.match(say("refund_used"), /用過|使用/);
  assert.match(say("pay_stopped"), /暫時/);
  assert.match(say("bad_buyer_name"), /抬頭.*60/s);
  assert.match(say("buyer_email_too_long"), /Email.*80/s);
});
