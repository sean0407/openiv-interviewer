// PY5：付款後開發票、退款作廢或折讓；發票服務失敗不影響付款結果，會重試而且不重開；統編與載具格式。
// 發票的欄位規則由替身逐格檢查（pay-ecpay.ts）。寫功能的人不能改 tests/pay*。
import assert from "node:assert/strict";
import { after, before, describe } from "node:test";
import type { Trouble } from "./pay-ecpay.ts";
import { checks, DAY, HOUR, no, openPay, PATH, type Pg, type World } from "./pay-kit.ts";
import { settle } from "./quota-kit.ts";
import { taxId } from "./signup-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); }, { timeout: 40000 });
after(() => pg?.close());
const check = checks(() => pg);
const all = (w: World) => [...w.ec.invoices.values()];
const only = (w: World) => { assert.equal(w.ec.invoices.size, 1, "發票張數"); return all(w)[0]!; };
const later = async (w: World, ms = HOUR) => { w.later(ms); await w.sweep(); };

describe("開立", () => {
  check("付款後開一張：公司統編、含稅總額、存進綠界載具並寄給購買的管理員", async (w) => {
    const o = await w.paid();
    await w.sweep();
    const x = only(w), d = x.data;
    assert.deepEqual([x.amount, d.CustomerIdentifier, d.CarrierType, d.CarrierNum ?? "", d.Print, d.Donation, d.TaxType, d.InvType], [2490, w.tax, "1", "", "0", "0", "1", "07"]);
    assert.equal(d.CustomerEmail, (await w.sys("select email from iv.memberships where tenant_id = $1 and account_id = $2", [w.c.tenant, w.c.admin.me]))[0]!.email);
    assert.deepEqual((await w.show(o.id)).invoice, { status: "issued", number: x.number });
    for (let i = 0; i < 3; i++) await later(w);
    only(w);
    assert.equal(w.ec.count(PATH.issue), 1);
  });
  check("60 場是 5,990；兩筆訂單各開各的", async (w) => {
    await w.paid("pack60");
    await w.paid("pack20");
    await w.sweep();
    assert.deepEqual(all(w).map((x) => x.amount).sort(), [2490, 5990]);
  });
  check("沒付、付款失敗、模擬付款：不開", async (w) => {
    await w.order();
    await w.m.notify(w.d, w.ec.notice(w.ec.decline((await w.order()).t)));
    await w.m.notify(w.d, w.ec.notice(w.ec.pay((await w.order()).t), { SimulatePaid: "1" }));
    await w.sweep();
    assert.equal(w.ec.count(PATH.issue), 0);
  });
  check("手機條碼：格式對才能下單，送出去一字不差", async (w) => {
    for (const barcode of ["", undefined, "ABC1234", "/ABC123", "/ABC12345", "/ABC_123", "/ABC 123", "/中文12345", "/ABC123\n", 1, {}]) no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "mobile", barcode }), "bad_carrier");
    for (const carrier of ["", "paper", "3", undefined, "__proto__"]) no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier }), "bad_carrier");
    await w.paid("pack20", { carrier: "mobile", barcode: "/AB+1-.9" });
    await w.sweep();
    const d = only(w).data;
    assert.deepEqual([d.CarrierType, d.CarrierNum, d.CustomerIdentifier, d.Donation], ["3", "/AB+1-.9", w.tax, "0"]);
  });
  check("公司已有統編：用註冊時的，不看瀏覽器送來的", async (w) => {
    await w.paid("pack20", { tax: taxId() });
    await w.sweep();
    assert.equal(only(w).data.CustomerIdentifier, w.tax);
  });
  check("公司還沒有統編：要填，而且檢查碼要對", async (w) => {
    for (const tax of [undefined, "", "1234567", "123456789", "00000000", "12345678", "ABCDEFGH"]) no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay", tax }), "bad_tax_id");
    const tax = taxId();
    await w.paid("pack20", { tax });
    await w.sweep();
    assert.equal(only(w).data.CustomerIdentifier, tax);
  }, { tax: null });
});

describe("發票服務出問題", () => {
  check("服務完全沒有回應：付款照樣成立、馬上回 1|OK，場次能用", async (w) => {
    w.ec.trouble(PATH.issue, "hang");
    w.ec.trouble(PATH.find, "hang");
    const o = await w.order();
    const said = await Promise.race([w.m.notify(w.d, w.ec.notice(w.ec.pay(o.t))), new Promise((r) => { setTimeout(r, 8000, "等發票等太久").unref(); })]);
    assert.equal(said, "1|OK");
    await w.books(20, [[o, "paid"]]);
    const sweeping = settle(w.sweep());
    await w.ec.hanging();
    await w.use(); // 等的時候不佔住公司
    w.ec.release();
    assert.equal((await sweeping).error, undefined);
    await later(w);
    only(w);
    assert.equal((await w.show(o.id)).invoice!.status, "issued");
  });
  for (const how of ["down", "refuse", "garbage", "lost"] satisfies Trouble[])
    check(`${{ down: "連不上", refuse: "傳輸成功但開立失敗", garbage: "回覆看不懂", lost: "開好了但沒收到回覆" }[how]}：付款不受影響，重試後剛好一張`, async (w) => {
      w.ec.trouble(PATH.issue, how, 2);
      const o = await w.paid();
      await w.sweep();
      await w.books(20, [[o, "paid"]]);
      assert.deepEqual((await w.show(o.id)).invoice, { status: "todo", number: null });
      for (let i = 0; i < 4; i++) await later(w, DAY);
      const x = only(w);
      assert.deepEqual((await w.show(o.id)).invoice, { status: "issued", number: x.number });
      assert.equal(new Set(w.ec.calls.filter((c) => c.path === PATH.issue).map((c) => c.ref)).size, 1, "重試要用同一個自訂編號");
      const n = w.ec.calls.length;
      await later(w, DAY);
      assert.equal(w.ec.calls.length, n, "開好了就不要再問");
    });
  check("兩個排程同時跑：還是一張", async (w) => {
    const o = await w.paid();
    await Promise.all([w.sweep(), w.sweep(), w.sweep()]);
    await later(w);
    assert.deepEqual((await w.show(o.id)).invoice, { status: "issued", number: only(w).number });
  });
  check("一張開不成，不影響另一張", async (w) => {
    const a = await w.paid();
    w.ec.trouble(PATH.issue, "down", 1);
    await w.sweep();
    const b = await w.paid("pack60");
    w.ec.trouble(PATH.issue, "refuse", 1);
    await later(w);
    await later(w, DAY);
    for (const o of [a, b]) assert.equal((await w.show(o.id)).invoice!.status, "issued");
    assert.equal(w.ec.invoices.size, 2);
  });
});

describe("退款之後的發票", () => {
  check("退款成立就作廢，只作廢一次", async (w) => {
    const o = await w.paid();
    await w.sweep();
    await w.refund(o.id);
    await w.sweep();
    for (let i = 0; i < 2; i++) await later(w);
    const x = only(w);
    assert.deepEqual([x.void, x.allowances], [true, []]);
    assert.deepEqual((await w.show(o.id)).invoice, { status: "void", number: x.number });
    assert.equal(w.ec.count(PATH.void), 1);
  });
  check("還沒開就退款：不再開", async (w) => {
    const o = await w.paid();
    w.ec.trouble(PATH.issue, "down", 99);
    await w.sweep();
    await w.refund(o.id);
    w.ec.calm();
    for (let i = 0; i < 3; i++) await later(w, DAY);
    assert.ok(all(w).every((x) => x.void), "退款的訂單還有有效的發票");
    assert.ok(["none", "void"].includes((await w.show(o.id)).invoice!.status));
  });
  check("其實開好了只是沒收到回覆，接著退款：要找出那一張並作廢", async (w) => {
    const o = await w.paid();
    w.ec.trouble(PATH.issue, "lost");
    await w.sweep();
    assert.equal(w.ec.invoices.size, 1);
    await w.refund(o.id);
    for (let i = 0; i < 3; i++) await later(w, DAY);
    assert.equal(only(w).void, true);
    assert.equal((await w.show(o.id)).invoice!.status, "void");
  });
  for (const how of ["down", "refuse", "lost"] satisfies Trouble[])
    check(`作廢時${{ down: "連不上", refuse: "被拒", lost: "沒收到回覆" }[how]}：退款照樣成立，之後作廢成功，不會另外折讓`, async (w) => {
      const o = await w.paid();
      await w.sweep();
      w.ec.trouble(PATH.void, how, 2);
      assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunded" });
      await w.sweep();
      await w.books(0, [[o, "refunded"]]);
      for (let i = 0; i < 4; i++) await later(w, HOUR * 6);
      const x = only(w);
      assert.deepEqual([x.void, x.allowances.length, (await w.show(o.id)).invoice!.status], [true, 0, "void"]);
    }, { at: "2027-03-02T10:00:00+08:00" });

  // 期限：單數月 13 日 23:59:59 之後，前兩個月的發票不能作廢，要改開折讓
  for (const [name, until, status] of [["13 日 23:50", "2027-03-13T23:50:00+08:00", "void"], ["14 日 0:05", "2027-03-14T00:05:00+08:00", "allowance"]] as const)
    check(`2 月的發票，退款後到 3 月 ${name} 才連得上：${status === "void" ? "作廢" : "全額折讓"}`, async (w) => {
      const o = await w.paid();
      await w.sweep();
      w.until("2027-03-05T10:00:00+08:00");
      for (const path of [PATH.void, PATH.allow, PATH.find]) w.ec.trouble(path, "down", 99);
      await w.refund(o.id);
      await w.sweep();
      w.ec.calm();
      w.until(until);
      await w.sweep();
      const x = only(w);
      assert.deepEqual([x.void, x.allowances], status === "void" ? [true, []] : [false, [2490]]);
      assert.deepEqual((await w.show(o.id)).invoice, { status, number: x.number });
    }, { at: "2027-02-27T10:00:00+08:00" });
  check("11、12 月的發票跨年：1 月 14 日起改開折讓；折讓沒收到回覆也只開一次", async (w) => {
    const o = await w.paid();
    await w.sweep();
    w.until("2028-01-05T10:00:00+08:00");
    for (const path of [PATH.void, PATH.find]) w.ec.trouble(path, "down", 99);
    await w.refund(o.id);
    await w.sweep();
    w.ec.calm();
    w.until("2028-01-14T09:00:00+08:00");
    w.ec.trouble(PATH.allow, "lost");
    await w.sweep();
    for (let i = 0; i < 3; i++) await later(w, DAY);
    assert.deepEqual([only(w).void, only(w).allowances], [false, [2490]]);
    assert.equal((await w.show(o.id)).invoice!.status, "allowance");
  }, { at: "2027-12-30T10:00:00+08:00" });
});
