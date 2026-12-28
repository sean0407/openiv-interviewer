// PY5：付款後開發票、退款作廢或折讓；發票服務失敗不影響付款結果，會重試而且不重開；統編與載具格式。
// 發票的欄位規則由替身逐格檢查（pay-ecpay.ts）。寫功能的人不能改 tests/pay*。
import assert from "node:assert/strict";
import { after, before, describe } from "node:test";
import type { Trouble } from "./pay-ecpay.ts";
import { checks, DAY, hold, HOUR, MIN, no, openPay, overlap, PATH, type Pg, type World } from "./pay-kit.ts";
import { refused, settle } from "./quota-kit.ts";
import { taxId } from "./signup-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); }, { timeout: 40000 });
after(() => pg?.close());
const check = checks(() => pg);
const all = (w: World) => [...w.ec.invoices.values()];
const only = (w: World) => { assert.equal(w.ec.invoices.size, 1, "發票張數"); return all(w)[0]!; };
const later = async (w: World, ms = HOUR) => { w.later(ms); await w.sweep(); };

describe("開立", () => {
  check("付款後開一張：公司統編、抬頭是公司名稱、含稅總額、存進綠界載具並寄給購買的管理員", async (w) => {
    const o = await w.paid();
    await w.sweep();
    const x = only(w), d = x.data;
    assert.deepEqual([x.amount, d.CustomerIdentifier, d.CarrierType, d.CarrierNum ?? "", d.Print, d.Donation, d.TaxType, d.InvType], [2490, w.tax, "1", "", "0", "0", "1", "07"]);
    assert.equal(d.CustomerName, w.c.name);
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
  check("公司已有統編：統編與抬頭都用註冊時的，不看瀏覽器送來的", async (w) => {
    await w.paid("pack20", { tax: taxId(), buyer: "別的抬頭" });
    await w.sweep();
    assert.deepEqual([only(w).data.CustomerIdentifier, only(w).data.CustomerName], [w.tax, w.c.name]);
  });
  check("公司還沒有統編：要填，而且檢查碼要對", async (w) => {
    for (const tax of [undefined, "", "1234567", "123456789", "00000000", "12345678", "ABCDEFGH"]) no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay", tax, buyer: "虛構買受人" }), "bad_tax_id");
    const tax = taxId();
    await w.paid("pack20", { tax, buyer: "虛構買受人" });
    await w.sweep();
    assert.deepEqual([only(w).data.CustomerIdentifier, only(w).data.CustomerName], [tax, "虛構買受人"]);
  }, { tax: null });
  check("另外填統編就一定要填抬頭：空白、看不見的字、控制字元、超過 60 字都不行，不幫忙截短，也不拿公司名稱代替", async (w) => {
    const buy = (buyer?: unknown) => w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay", tax: taxId(), buyer });
    for (const buyer of [undefined, null, "", "  ", "\u3000", "\u200b", "甲\u0007乙", "甲\n乙", "字".repeat(61), "字".repeat(101), 1, {}, ["甲"]]) no(await buy(buyer), "bad_buyer_name");
    assert.deepEqual(await w.m.orders(w.d, w.c.admin), []);
    const long = "字".repeat(60);
    await w.paid("pack20", { tax: taxId(), buyer: long });
    await w.sweep();
    assert.equal(only(w).data.CustomerName, long);
  }, { tax: null });
  check("抬頭有特殊符號：送到綠界一字不差", async (w) => {
    const buyer = `甲&乙 (股)公司 'A+B' "C" 100%~<d>*!`;
    await w.paid("pack20", { tax: taxId(), buyer });
    await w.sweep();
    assert.equal(only(w).data.CustomerName, buyer);
  }, { tax: null });
  check("登記的公司名稱超過 60 字：不截短，要買的人自己填抬頭，統編還是用登記的；剛好 60 字就直接用", async (w) => {
    const rename = (name: string) => w.sys("update iv.tenants set name = $1 where id = $2", [name, w.c.tenant]);
    await rename("長".repeat(61));
    no(await w.m.buy(w.d, w.c.admin, { plan: "pack20", carrier: "ecpay" }), "bad_buyer_name");
    await w.paid("pack20", { tax: taxId(), buyer: "長長公司" });
    await rename("長".repeat(60));
    await w.paid("pack60", { buyer: "不看這個" });
    // 下單之後公司改名，不影響已經下的訂單
    await rename("改過的名字");
    await w.sweep();
    assert.deepEqual(all(w).map((x) => [x.amount, x.data.CustomerIdentifier, x.data.CustomerName]).sort(), [[2490, w.tax, "長長公司"], [5990, w.tax, "長".repeat(60)]]);
  });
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

const CODE = "/ZZZZZZZ";
/** 用手機條碼付款；wrong：發票因為條碼被拒。實測只有格式錯才會拒（5000032），不存在的照開；這是萬一遇到時的退路 */
async function mobile(w: World, wrong = true) {
  const o = await w.paid("pack20", { carrier: "mobile", barcode: CODE });
  if (wrong) w.ec.spoil(CODE);
  return o;
}
const barcode = async (w: World, o: { id: string }) => (await w.row(o)).barcode as string | null;
const moved = async (w: World, o: { id: string }) => (await w.show(o.id)).moved;

describe("手機條碼開不成", () => {
  check("被拒 3 次而且條碼真的查不到：改存綠界載具開出來，畫面說得出來；只開一張，編號不變", async (w) => {
    const o = await mobile(w);
    await w.sweep();
    await later(w);
    assert.deepEqual([w.ec.invoices.size, await moved(w, o)], [0, false]);
    await later(w);
    await later(w);
    const x = only(w);
    assert.deepEqual([x.data.CarrierType, x.data.CarrierNum ?? "", x.data.CustomerIdentifier], ["1", "", w.tax]);
    assert.deepEqual([(await w.show(o.id)).invoice, await moved(w, o)], [{ status: "issued", number: x.number }, true]);
    assert.equal(new Set(w.ec.calls.filter((c) => c.path === PATH.issue).map((c) => c.ref)).size, 1);
  });
  check("條碼確定存在（別的原因被拒）：不換載具，之後照手機條碼開", async (w) => {
    const o = await mobile(w, false);
    w.ec.trouble(PATH.issue, "refuse", 5);
    for (let i = 0; i < 8; i++) await later(w, 4 * HOUR);
    assert.deepEqual([only(w).data.CarrierType, only(w).data.CarrierNum, await moved(w, o)], ["3", CODE, false]);
  });
  check("只是連不上，不算條碼的問題：不換載具", async (w) => {
    const o = await mobile(w, false);
    w.ec.trouble(PATH.issue, "down", 5);
    for (let i = 0; i < 8; i++) await later(w, 4 * HOUR);
    assert.deepEqual([only(w).data.CarrierNum, await moved(w, o)], [CODE, false]);
  });
  check("再驗證時綠界回 403：只停驗證，發票照樣開出來", async (w) => {
    const o = await mobile(w), other = await w.paid("pack60");
    w.ec.trouble(PATH.issue, "down");
    w.ec.trouble(PATH.code, "403");
    for (let i = 0; i < 6; i++) await later(w);
    for (const x of [o, other]) assert.equal((await w.show(x.id)).invoice!.status, "issued");
    assert.equal(w.ec.invoices.size, 2);
  });
});

describe("營運處理發票", () => {
  check("改用綠界載具重開：排程馬上開出來；誰、理由留紀錄；已經改過、已經開好的不能再改", async (w) => {
    const o = await mobile(w);
    await w.sweep();
    await refused(w.toEcpay(o.t), "invoice_busy");
    w.later(6 * MIN);
    await refused(w.toEcpay(o.t, " "), "reason_code");
    await refused(w.toEcpay({ ...o.t, no: "NOSUCHORDER0000001" }), "not_found");
    await w.toEcpay(o.t);
    await refused(w.toEcpay(o.t), "invoice_state");
    await w.sweep();
    assert.deepEqual([only(w).data.CarrierType, await moved(w, o)], ["1", true]);
    assert.deepEqual((await w.closings(o)).map((x) => [x.by, x.result, x.reason]), [["iv_boss", "invoice_ecpay", "手機條碼不能用"]]);
    w.later(6 * MIN);
    await refused(w.toEcpay(o.t), "invoice_state");
    assert.equal((await w.closings(o)).length, 1);
  });
  check("本來就是綠界載具、還沒付款、已經退款的，不能改載具", async (w) => {
    const plain = await w.paid(), unpaid = await w.order(), back = await mobile(w, false);
    assert.ok((await w.refund(back.id)).ok);
    for (const o of [plain, unpaid, back]) { await refused(w.toEcpay(o.t), "invoice_state"); assert.deepEqual(await w.closings(o), []); }
  });
  check("已人工開立：記下號碼，排程不再開；誰、理由留紀錄", async (w) => {
    const o = await w.paid();
    w.ec.trouble(PATH.issue, "down", 99);
    await w.sweep();
    await refused(w.byHand(o.t, "issued", "YY12345678"), "invoice_busy");
    w.later(6 * MIN);
    await refused(w.byHand(o.t, "issued", null), "pay_mismatch");
    await assert.rejects(w.byHand(o.t, "issued", "12345678"), { code: "23514" });
    await refused(w.byHand(o.t, "issued", "YY12345678", ""), "reason_code");
    for (const status of ["void", "allowance"]) await refused(w.byHand(o.t, status, null), "invoice_state");
    for (const status of ["none", "todo", ""]) await refused(w.byHand(o.t, status, "YY12345678"), "pay_mismatch");
    await w.byHand(o.t, "issued", "YY12345678");
    await refused(w.byHand(o.t, "issued", "YY12345679"), "invoice_state");
    w.ec.calm();
    const n = w.ec.count(PATH.issue);
    for (let i = 0; i < 3; i++) await later(w, DAY);
    assert.deepEqual([w.ec.count(PATH.issue), w.ec.invoices.size], [n, 0]);
    assert.deepEqual((await w.show(o.id)).invoice, { status: "issued", number: "YY12345678" });
    assert.deepEqual((await w.closings(o)).map((x) => [x.by, x.result, x.reason]), [["iv_boss", "invoice_issued", "已經在綠界後台核對過"]]);
  });
  for (const [status, label] of [["void", "作廢"], ["allowance", "折讓"]] as const)
    check(`已人工${label}：退款之後才能記，排程不再處理`, async (w) => {
      const o = await w.paid();
      await w.sweep();
      w.later(6 * MIN);
      await refused(w.byHand(o.t, status, null), "invoice_state");
      w.ec.trouble(PATH.find, "down", 99);
      assert.ok((await w.refund(o.id)).ok);
      await w.sweep();
      w.later(6 * MIN);
      await w.byHand(o.t, status, null);
      const n = w.ec.calls.length;
      for (let i = 0; i < 2; i++) await later(w, DAY);
      assert.equal(w.ec.calls.length, n);
      assert.equal((await w.show(o.id)).invoice!.status, status);
    });
  check("排程剛領走發票、還沒提交時，人說已經開好：要等，然後說剛送出；不會有兩張", async (w) => {
    const o = await w.paid(), held = hold(w.d.sys, "none", w.c.tenant, /pay_invoice_next/);
    const [a, b] = await overlap(pg, held, w.m.sweep({ ...w.d, sys: held.db }), () => w.byHand(o.t, "issued", "YY12345678"));
    assert.equal(a.error, undefined);
    assert.ok(["invoice_busy", "invoice_state"].includes(b.error?.message ?? ""), String(b.error ?? "沒有擋下"));
    assert.deepEqual([(await w.show(o.id)).invoice!.number, await w.closings(o)], [only(w).number, []]);
  });
});

describe("手機條碼用完就清掉", () => {
  check("發票開好、過了 7 天退款期才清；7 天內還在；發票與統編不動，也不能再改成別的", async (w) => {
    const o = await mobile(w, false);
    await w.sweep();
    await later(w, 7 * DAY - 2 * MIN);
    assert.equal(await barcode(w, o), CODE);
    await later(w, 4 * MIN);
    assert.equal(await barcode(w, o), null);
    const row = await w.row(o);
    assert.deepEqual([row.carrier, row.tax_id, row.status, (await w.show(o.id)).invoice!.number], ["mobile", w.tax, "paid", only(w).number]);
    await refused(w.sys("update iv.pay_orders set barcode = '/AAAAAAA' where id = $1", [o.id]), "append_only");
  });
  check("發票還沒開成就不清，過了 7 天也一樣", async (w) => {
    const o = await mobile(w, false);
    w.ec.trouble(PATH.issue, "down", 99);
    for (let i = 0; i < 3; i++) await later(w, 5 * DAY);
    assert.equal(await barcode(w, o), CODE);
  });
  check("退款而且發票作廢好就清；還沒作廢不清", async (w) => {
    const o = await mobile(w, false);
    await w.sweep();
    assert.ok((await w.refund(o.id)).ok);
    w.ec.trouble(PATH.void, "down");
    await w.sweep();
    assert.equal(await barcode(w, o), CODE);
    await later(w);
    await w.sweep();
    assert.deepEqual([(await w.show(o.id)).invoice!.status, await barcode(w, o)], ["void", null]);
  });
  check("沒付成的（失敗、逾時）：下單滿 30 天清掉，29 天還在；待付款與發票沒開的不受影響", async (w) => {
    const buy = () => w.order("pack20", { carrier: "mobile", barcode: CODE }), failed = await buy(), expired = await buy();
    await w.m.notify(w.d, w.ec.notice(w.ec.decline(failed.t)));
    w.ec.trouble(PATH.issue, "down", 999);
    const paid = await mobile(w, false);
    await later(w, 25 * HOUR);
    assert.deepEqual([(await w.show(failed.id)).status, (await w.show(expired.id)).status], ["failed", "expired"]);
    await later(w, 28 * DAY + 10 * HOUR);
    for (const o of [failed, expired, paid]) assert.equal(await barcode(w, o), CODE, "還沒滿 30 天");
    const pending = await buy();
    await later(w, 14 * HOUR);
    assert.deepEqual([await barcode(w, failed), await barcode(w, expired), await barcode(w, paid), await barcode(w, pending)], [null, null, CODE, CODE]);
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
  // 實測（2026-12-28）：已經折讓完的再折讓，回 2000035；沒折讓過的發票，剩餘可折讓是全額
  for (const [name, path, how, sent] of [
    ["回 2000035，但查到的剩餘不是 0", PATH.find, (v) => ({ ...v, IIS_Remain_Allowance_Amt: 2490 }), true],
    ["回 2000035，但查不到剩餘多少", PATH.find, (v) => ({ ...v, IIS_Remain_Allowance_Amt: null }), true],
    ["剩餘是 0，但回的是別的錯誤", PATH.allow, () => ({ RtnCode: 5000004, RtnMsg: "超過可折讓金額，無法折讓" }), true],
    ["剩餘是全額，回的是別的錯誤", PATH.allow, () => ({ RtnCode: 1999999, RtnMsg: "該發票可折讓的金額已經為 0 元" }), false]
  ] as [string, string, (v: Record<string, any>) => Record<string, any>, boolean][])
    check(`折讓沒收到成功的回覆（${name}）：不當成折讓好了；看得出做成了才算，只折讓一次`, async (w) => {
      const o = await w.paid();
      await w.sweep();
      w.ec.trouble(PATH.void, "down", 99);
      await w.refund(o.id);
      await w.sweep();
      w.until("2027-03-14T09:00:00+08:00");
      if (sent) { w.ec.trouble(PATH.allow, "lost"); await w.sweep(); assert.deepEqual(only(w).allowances, [2490]); }
      w.ec.edit(path, how);
      for (let i = 0; i < 3; i++) await later(w, 4 * HOUR);
      assert.equal((await w.show(o.id)).invoice!.status, "issued");
      w.ec.edit(path);
      await later(w, 4 * HOUR);
      assert.equal((await w.show(o.id)).invoice!.status, "allowance");
      assert.deepEqual([only(w).allowances, only(w).void], [[2490], false]);
    }, { at: "2027-02-27T10:00:00+08:00" });
  check("公司刪了、沒有 Email 可以通知：綠界已經折讓完的直接記好，不再送、不會卡住", async (w) => {
    const o = await w.paid();
    await w.sweep();
    w.until("2027-03-05T10:00:00+08:00");
    for (const path of [PATH.void, PATH.allow, PATH.find]) w.ec.trouble(path, "down", 99);
    await w.refund(o.id); await w.sweep(); w.ec.calm();
    w.until("2027-03-14T00:05:00+08:00"); await w.sweep();
    assert.deepEqual(only(w).allowances, [2490]);
    // 還原後：資料庫變回還沒折讓，下單的人也拿掉了
    for (const x of ["disable", "enable"]) {
      for (const t of ["pay_orders", "pay_invoices"]) await w.sys(`alter table iv.${t} ${x} trigger user`);
      if (x === "disable") { await w.sys("update iv.pay_orders set created_by = null where id = $1", [o.id]); await w.sys("update iv.pay_invoices set status = 'issued', tries = 0, tried_at = null where order_id = $1", [o.id]); }
    }
    w.ec.trouble(PATH.allow, "refuse", 99);
    await later(w);
    assert.equal((await w.sys("select status from iv.pay_invoices where order_id = $1", [o.id]))[0]!.status, "allowance");
    assert.deepEqual(only(w).allowances, [2490]);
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
