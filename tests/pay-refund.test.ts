// PY2：退款、付款失敗、付到一半關掉，場次與訂單對得起來。
// 規則（CONTRACT.md「付款」）：綠界的付款時間起未滿 168 小時，而且那一筆買的場次完全沒用過，才能退，一律全額。
// 用掉的（含進行中還沒扣的）先算贈送的，再照付款先後算買的；輪到那一筆就算用過。
// 寫功能的人不能改 tests/pay*。
import assert from "node:assert/strict";
import { after, before, describe } from "node:test";
import { as } from "../core/db.ts";
import { startInterview } from "../core/quota.ts";
import type { Trade, Trouble } from "./pay-ecpay.ts";
import { checks, DAY, hold, HOUR, meet, MIN, no, openPay, overlap, PATH, type Pg, type World } from "./pay-kit.ts";
import { refused, settle } from "./quota-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); }, { timeout: 40000 });
after(() => pg?.close());
const check = checks(() => pg);
const start = (w: World, id: string) => as(w.c.iv, (q) => startInterview(q, id, "room"), pg.app);
/** 授權隔天早上 06:01（台灣）：這之後才能取消自動關帳 */
const morning = (at: number) => new Date(Math.floor((at + 8 * HOUR) / DAY + 1) * DAY - 2 * HOUR + MIN).toISOString();
/** 退款送出去的動作，照順序 */
type Reply = Record<string, any>;
const acts = (w: World) => w.ec.calls.filter((c) => c.path === PATH.act).map((c) => c.action).join("");

describe("能不能退", () => {
  for (const [state, want] of [["已授權", "N"], ["要關帳", "EN"], ["已關帳", "R"]] as const)
    check(`綠界那邊是「${state}」：全額退回，場次收回`, async (w) => {
      const o = await w.paid();
      if (state === "要關帳") w.until(morning(o.t.at));
      w.ec.settle(o.t, state);
      assert.deepEqual((await w.show(o.id)).refund, { ok: true });
      assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunded" });
      assert.equal(acts(w), want);
      await w.books(3, [[o, "refunded"]]);
      no((await w.show(o.id)).refund as { ok: boolean }, "refund_state");
    }, { credits: 3 });

  check("未滿 168 小時可以，超過就不行，畫面也說得出原因", async (w) => {
    const a = await w.paid(), b = await w.paid("pack60"), from = (await w.show(b.id)).paid_at!.getTime();
    w.ec.settle(a.t, "已關帳");
    w.ec.settle(b.t, "已關帳");
    w.until(new Date(from + 168 * HOUR - 10_000).toISOString());
    assert.deepEqual((await w.show(b.id)).refund, { ok: true });
    assert.ok((await w.refund(b.id)).ok);
    w.until(new Date(from + 168 * HOUR + 10_000).toISOString());
    no((await w.show(a.id)).refund as { ok: boolean }, "refund_late");
    no(await w.refund(a.id), "refund_late");
    await w.books(20, [[a, "paid"], [b, "refunded"]]);
  });
  check("7 天從綠界說的付款時間算，不是從收到通知算", async (w) => {
    const o = await w.order();
    w.ec.pay(o.t);
    w.later(2 * DAY);
    assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK");
    w.later(5 * DAY + MIN);
    no(await w.refund(o.id), "refund_late");
    await w.books(20, [[o, "paid"]]);
  });
  check("只用到贈送的：可以退，贈送剩下的還在", async (w) => {
    const o = await w.paid();
    await w.use();
    assert.deepEqual((await w.show(o.id)).refund, { ok: true });
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunded" });
    await w.books(2, [[o, "refunded"]]);
  }, { credits: 3 });
  check("贈送的 3 場剛好用完還可以退；再用一場就用到買的，不能退", async (w) => {
    const o = await w.paid();
    for (let i = 0; i < 3; i++) await w.use();
    assert.deepEqual((await w.show(o.id)).refund, { ok: true });
    await w.use();
    no((await w.show(o.id)).refund as { ok: boolean }, "refund_used");
    no(await w.refund(o.id), "refund_used");
    await w.books(19, [[o, "paid"]]);
    assert.equal(w.ec.asked(), 0, "不能退就不要去問綠界");
  }, { credits: 3 });
  check("沒有贈送的：用一場就不能退", async (w) => {
    const o = await w.paid();
    await w.use();
    no((await w.show(o.id)).refund as { ok: boolean }, "refund_used");
    no(await w.refund(o.id), "refund_used");
    await w.books(19, [[o, "paid"]]);
  });
  check("付款前就用掉的也先算贈送的：贈送 1 場早就用完，付款後再用一場就不能退", async (w) => {
    await w.use(w.now() - 3 * HOUR);
    const o = await w.paid();
    assert.deepEqual((await w.show(o.id)).refund, { ok: true });
    await w.use();
    no(await w.refund(o.id), "refund_used");
    await w.books(19, [[o, "paid"]]);
  }, { credits: 1 });
  check("進行中還沒扣的，沒有贈送就占買的：不能退；結束而且沒扣就又可以", async (w) => {
    const o = await w.paid(), { id } = await w.c.planned();
    await start(w, id);
    no(await w.refund(o.id), "refund_used");
    await w.sys("update iv.interviews set status = 'ended', ended_at = clock_timestamp() where id = $1", [id]);
    assert.ok((await w.refund(o.id)).ok);
    await w.books(0, [[o, "refunded"]]);
  });
  check("進行中的先占贈送：占得下可以退，退完餘額還夠付它；多一場占到買的就不能退", async (w) => {
    const a = await w.paid();
    await start(w, (await w.c.planned()).id);
    assert.deepEqual((await w.show(a.id)).refund, { ok: true });
    assert.ok((await w.refund(a.id)).ok);
    await w.books(1, [[a, "refunded"]]);
    w.later(MIN);
    const b = await w.paid();
    await start(w, (await w.c.planned()).id);
    no((await w.show(b.id)).refund as { ok: boolean }, "refund_used");
    no(await w.refund(b.id), "refund_used");
    await w.books(21, [[a, "refunded"], [b, "paid"]]);
  }, { credits: 1 });
  check("買兩筆才用：先算先付款的，不看哪張先下單；用完先付的才輪到後付的", async (w) => {
    const late = await w.order("pack60"), early = await w.order("pack20");
    await w.m.notify(w.d, w.ec.notice(w.ec.pay(early.t)));
    w.later(MIN);
    await w.m.notify(w.d, w.ec.notice(w.ec.pay(late.t)));
    await w.use();
    no((await w.show(early.id)).refund as { ok: boolean }, "refund_used");
    assert.deepEqual((await w.show(late.id)).refund, { ok: true });
    for (let i = 0; i < 19; i++) await w.use(w.now());
    assert.deepEqual((await w.show(late.id)).refund, { ok: true }, "20 場剛好是先付的那一筆");
    await w.use();
    for (const o of [early, late]) no(await w.refund(o.id), "refund_used");
    await w.books(59, [[early, "paid"], [late, "paid"]]);
  });
  check("先付的用過、後付的沒有：只退得了後付的", async (w) => {
    const a = await w.paid();
    await w.use();
    w.later(MIN);
    const b = await w.paid("pack60");
    no(await w.refund(a.id), "refund_used");
    assert.ok((await w.refund(b.id)).ok);
    await w.books(19, [[a, "paid"], [b, "refunded"]]);
  });
  check("先付的已經退掉：之後用的算在後付的那一筆", async (w) => {
    const a = await w.paid();
    w.later(MIN);
    const b = await w.paid("pack60");
    assert.ok((await w.refund(a.id)).ok);
    await w.use();
    no(await w.refund(b.id), "refund_used");
    await w.books(59, [[a, "refunded"], [b, "paid"]]);
  });
  check("沒付、失敗、逾時的訂單沒有東西可退", async (w) => {
    const a = await w.order(), b = await w.order(), c = await w.order();
    await w.m.notify(w.d, w.ec.notice(w.ec.decline(b.t)));
    await w.sys("update iv.pay_orders set status = 'expired' where id = $1", [c.id]);
    for (const o of [a, b, c]) no(await w.refund(o.id), "refund_state");
    await w.books(3, [[a, "pending"], [b, "failed"], [c, "expired"]]);
    assert.equal(w.ec.asked(), 0);
  }, { credits: 3 });
  check("退款後，付款成功的通知又送來、排程又跑：場次不會加回來", async (w) => {
    const o = await w.paid();
    await w.refund(o.id);
    assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK");
    w.later(HOUR);
    await w.sweep();
    await w.books(0, [[o, "refunded"]]);
  });
});

describe("同時發生", () => {
  check("退款剛收回場次、還沒提交，有人開場：開場要等，然後說場數不夠", async (w) => {
    const o = await w.paid(), { id } = await w.c.planned(), held = hold(w.d.on, "refund", w.c.tenant);
    const [a, b] = await overlap(pg, held, w.refund(o.id, w.c.admin, { on: held.db }), () => start(w, id));
    assert.equal(a.value?.ok, true);
    assert.equal(b.error?.message, "no_interviews_left");
    await w.books(0, [[o, "refunded"]]);
  });
  check("有人剛開場、還沒提交，管理員按退款：退款要等，然後說用過了", async (w) => {
    const o = await w.paid(), { id } = await w.c.planned(), held = hold(pg.app, "none", w.c.tenant);
    const [a, b] = await overlap(pg, held, as(w.c.iv, (q) => startInterview(q, id, "room"), held.db), () => w.refund(o.id));
    assert.equal(a.error, undefined);
    assert.deepEqual(b.value, { ok: false, code: "refund_used" });
    await w.books(20, [[o, "paid"]]);
  });
  check("同一筆按兩次，第二次在第一次提交前到：只退一次、只收回一次", async (w) => {
    const o = await w.paid();
    w.ec.settle(o.t, "已關帳");
    const held = hold(w.d.on, "refund", w.c.tenant);
    const [a] = await overlap(pg, held, w.refund(o.id, w.c.admin, { on: held.db }), () => w.refund(o.id));
    assert.equal(a.value?.ok, true);
    // 第二次剛好鎖著訂單時，第一次可以先回「處理中」，由排程送出
    w.later(HOUR);
    await w.sweep();
    assert.equal(acts(w), "R");
    await w.books(23, [[o, "refunded"]]);
  }, { credits: 23 });
  check("兩筆同時退，進行中的占著先付的那一筆：只退後付的，餘額不會變負", async (w) => {
    const a = await w.paid();
    w.later(MIN);
    const b = await w.paid(), { id } = await w.c.planned();
    await start(w, id);
    const at = meet(w.d.on, 2), got = await Promise.all([a, b].map((o) => w.refund(o.id, w.c.admin, { on: at() })));
    assert.deepEqual(got.map((r) => r.ok), [false, true]);
    assert.equal(await w.c.sum(), 20);
    assert.deepEqual([a.t.refunded, b.t.refunded], [0, 2490]);
  });
  check("等綠界回覆的時候：場次已經收回、不佔住資料庫；排程與再按一次都不會重送", async (w) => {
    const o = await w.paid(), { id } = await w.c.planned();
    w.ec.settle(o.t, "已關帳");
    w.ec.trouble(PATH.act, "hang");
    const going = settle(w.refund(o.id));
    await Promise.race([w.ec.hanging(), going.then((x) => assert.fail(`沒有送出退款：${JSON.stringify(x)}`))]);
    await refused(start(w, id), "no_interviews_left");
    await w.books(0, [[o, "refunding"]]);
    await w.sweep();
    await w.refund(o.id);
    assert.equal(acts(w), "R");
    w.ec.release();
    assert.equal((await going).value?.ok, true);
    w.later(HOUR);
    await w.sweep();
    assert.equal(acts(w), "R");
    await w.books(0, [[o, "refunded"]]);
  });
});

describe("綠界沒有順利回覆", () => {
  check("明確被拒：場次加回來、訂單還是已付款、發票不動；之後可以再退", async (w) => {
    const o = await w.paid();
    w.ec.settle(o.t, "已關帳");
    await w.sweep();
    w.ec.trouble(PATH.act, "refuse");
    no(await w.refund(o.id), "refund_failed");
    await w.books(23, [[o, "paid"]]);
    w.later(HOUR);
    await w.sweep();
    assert.equal([...w.ec.invoices.values()].filter((x) => !x.void && !x.allowances.length).length, 1, "沒退成，發票還要在");
    assert.equal(acts(w), "R");
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunded" });
    await w.books(3, [[o, "refunded"]]);
  }, { credits: 3 });

  for (const how of ["down", "lost", "garbage"] satisfies Trouble[])
    for (const [state, path] of [["已關帳", `${PATH.act}:R`], ["已授權", `${PATH.act}:N`], ["要關帳", `${PATH.act}:E`], ["要關帳", `${PATH.act}:N`], ["已關帳", PATH.detail]] as const)
      check(`${{ down: "送出前斷線", lost: "做完才斷線", garbage: "回覆看不懂" }[how]}（${state}，${path.split("/").at(-1)}）：先算處理中，場次不能用；排程做完，只退一次`, async (w) => {
        const o = await w.paid();
        w.ec.settle(o.t, state);
        w.ec.trouble(path, how);
        assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
        assert.equal(await w.c.sum(), 0);
        assert.equal((await w.show(o.id)).status, "refunding");
        // 已經開始的退款，過了 7 天還是要做完
        w.later(8 * DAY);
        await w.sweep();
        w.later(HOUR);
        await w.sweep();
        await w.books(0, [[o, "refunded"]]);
      });
  check("取消關帳成功、下一步被拒：錢還沒退，也不能當作沒退過；場次不加回來，排程做完", async (w) => {
    const o = await w.paid();
    w.ec.settle(o.t, "要關帳");
    w.until(morning(o.t.at));
    w.ec.trouble(`${PATH.act}:N`, "refuse");
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
    await w.books(0, [[o, "refunding"]]);
    w.later(HOUR);
    await w.sweep();
    await w.books(0, [[o, "refunded"]]);
  });
  check("20:15 到 20:30 綠界不收退款：先記下來，過了再送", async (w) => {
    const o = await w.paid();
    w.ec.settle(o.t, "已關帳");
    w.until("2027-03-03T20:20:00+08:00");
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
    await w.sweep();
    assert.equal(acts(w), "");
    w.until("2027-03-03T21:00:00+08:00");
    await w.sweep();
    assert.equal(acts(w), "R");
    await w.books(0, [[o, "refunded"]]);
  }, { at: "2027-03-03T12:00:00+08:00" });
  check("自動關帳後、授權隔天 06:00 前：不送 E，停在處理中；時間到由排程退完", async (w) => {
    const o = await w.paid();
    w.until("2027-03-03T21:00:00+08:00");
    w.ec.settle(o.t, "要關帳");
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
    w.until("2027-03-04T05:50:00+08:00");
    await w.sweep();
    assert.equal(acts(w), "");
    await w.books(0, [[o, "refunding"]]);
    w.until("2027-03-04T06:05:00+08:00");
    await w.sweep();
    assert.equal(acts(w), "EN");
    await w.books(0, [[o, "refunded"]]);
  }, { at: "2027-03-03T15:00:00+08:00" });
  check("明細看不懂：不送退款，停在處理中；看得懂了再做", async (w) => {
    const o = await w.paid();
    o.t.status = "沒看過的狀態";
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
    assert.equal(acts(w), "");
    o.t.status = "已授權";
    w.later(11 * MIN);
    await w.sweep();
    await w.books(0, [[o, "refunded"]]);
  });
  // 已關帳的退刷還沒實測，三種都是照文件的字樣加上實測看過的「多一筆負的」
  for (const [then, whole] of [["要關帳", "已關帳"], ["要關帳", "要關帳"], ["已關帳", "已關帳"]] as const)
    check(`退刷送到了但沒收到回覆，明細多一筆負的「${then}」、交易是「${whole}」：看得出已經退了，不再送任何動作`, async (w) => {
      const o = await w.paid();
      w.ec.settle(o.t, "已關帳");
      w.ec.trouble(PATH.act, "lost");
      assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
      o.t.close.at(-1)!.status = then;
      o.t.status = whole;
      w.later(DAY);
      for (let i = 0; i < 3; i++) { w.later(11 * MIN); await w.sweep(); }
      assert.equal(acts(w), "R");
      await w.books(0, [[o, "refunded"]]);
    });
  for (const word of ["Cancelled", "Canceled"])
    check(`放棄送到了但沒收到回覆，明細寫 ${word}（實測與文件的拼法不同，兩種都認）：已經退了`, async (w) => {
      const o = await w.paid();
      w.ec.trouble(PATH.act, "lost");
      assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
      w.ec.edit(PATH.detail, (v) => ({ ...v, RtnValue: { ...v.RtnValue, Status: word } }));
      w.later(11 * MIN);
      await w.sweep();
      assert.equal(acts(w), "N");
      await w.books(0, [[o, "refunded"]]);
    });

  /** 明細的樣子：交易狀態，加上每一筆關帳紀錄 */
  const looks = (Status: unknown, ...rows: [string, number][]) => (v: Reply): Reply => ({ ...v, RtnValue: { ...v.RtnValue, Status }, CloseData: rows.length ? rows.map(([s, n]) => ({ Status: s, Amount: n * v.RtnValue.Amount, DateTime: "2027/03/03 21:00:00" })) : {} });
  const cancelled = looks("Cancelled"), T = "To be captured", C = "Captured", X = "Operation canceled";
  const odd: [string, (v: Reply) => Reply][] = [
    // 有錯誤就不能看其他欄位，所以都帶著「已取消」
    ["還沒付成（實測的 10000185）", () => ({ RtnCode: 10000185, RtnMsg: "Cant not find the trade data" })],
    ["10000185，又帶著已取消", (v) => ({ ...cancelled(v), RtnCode: 10000185, RtnMsg: "Cant not find the trade data" })],
    ["10000185，沒有說明", (v) => ({ ...cancelled(v), RtnCode: 10000185 })],
    ...["error_nopay", "error_Stop", "error", null].map((m): [string, (v: Reply) => Reply] => [`錯誤訊息是 ${m}`, (v) => ({ ...cancelled(v), RtnMsg: m })]),
    ["沒有交易內容", () => ({ RtnMsg: "", RtnValue: null, CloseData: {} })],
    ["沒有授權單號", (v) => ({ ...cancelled(v), RtnValue: { ...cancelled(v).RtnValue, TradeID: 0 } })],
    ["沒有金額", (v) => ({ ...cancelled(v), RtnValue: { ...cancelled(v).RtnValue, Amount: null } })],
    ...([["是 null", null], ["沒有這一欄", undefined], ["是空字串", ""], ["是有內容的物件", { Status: T, Amount: 2490 }], ["裡面是 null", [null]], ["裡面沒有金額", [{ Status: T }]]] as const).map(([name, CloseData]): [string, (v: Reply) => Reply] => [`關帳紀錄${name}`, (v) => ({ ...cancelled(v), CloseData })]),
    ["銀行未授權完成", looks("Unauthorized")], ["沒看過的狀態", looks("Refunded")], ["沒有狀態", looks(undefined)], ["大小寫不同", looks("cancelled")],
    ["已關帳，沒有紀錄", looks(C)], ["已取消，還有關帳紀錄", looks("Cancelled", [C, 1])], ["已授權，還有要關帳的紀錄", looks("Authorized", [T, 1])], ["交易與紀錄不一致", looks(C, [T, 1])], ["紀錄是沒看過的字", looks(C, ["Settled", 1])],
    ["已關帳兩筆都是正的", looks(C, [C, 1], [C, 1])], ["退刷兩筆", looks(C, [C, 1], [T, -1], [T, -1])], ["只有負的", looks(C, [C, -1])], ["負的在前面", looks(C, [C, -1], [C, 1])], ["退刷那一筆被取消", looks(C, [C, 1], [X, -1])],
    // 實測看過，是有人在後台退刷；結帳後會變怎樣還不知道，先給人看
    ["還沒關帳就被退刷", looks(T, [T, 1], [T, -1])]
  ];
  for (const [name, how] of odd)
    check(`明細認不得（${name}）：不猜，不送任何動作，不當成已退也不當成沒退；看得懂了再退`, async (w) => {
      const o = await w.paid();
      w.ec.edit(PATH.detail, how);
      const lines = await w.said(async () => assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" }));
      assert.ok(lines.some((x) => x.includes(o.t.no) && /detail_(missing|unreadable|unknown_state)/.test(x)), lines.join("\n"));
      w.later(11 * MIN);
      assert.deepEqual((await w.sweep()).stuck, []);
      assert.equal(acts(w), "");
      await w.books(0, [[o, "refunding"]]);
      w.ec.edit(PATH.detail);
      w.later(11 * MIN);
      await w.sweep();
      assert.equal(acts(w), "N");
      await w.books(0, [[o, "refunded"]]);
    });
  for (const [name, how] of [
    ["授權單號", (v) => ({ ...v, RtnValue: { ...v.RtnValue, TradeID: v.RtnValue.TradeID + 1 } })], ["金額", (v) => ({ ...v, RtnValue: { ...v.RtnValue, Amount: 5990 } })],
    ["授權時間", (v) => ({ ...v, RtnValue: { ...v.RtnValue, AuthTime: "2020/01/02 06:52:00" } })], ["關帳紀錄的金額", (v) => ({ ...looks(C, [C, 1], [T, -1])(v), CloseData: [{ Status: C, Amount: 2490 }, { Status: T, Amount: -1000 }] })]
  ] as [string, (v: Reply) => Reply][])
    for (const state of ["已授權", "已取消"])
      check(`明細的${name}和訂單對不上（${state}）：不送任何動作、不當成退完，馬上列進清單；人確認後結案`, async (w) => {
        const o = await w.paid();
        o.t.status = state;
        w.ec.edit(PATH.detail, how);
        assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
        assert.deepEqual((await w.sweep()).stuck.map((s) => [s.kind, s.trade_no]), [["auth", o.t.no]]);
        w.later(11 * MIN);
        await w.sweep();
        assert.equal(acts(w), "");
        await w.books(0, [[o, "refunding"]]);
        w.later(6 * MIN);
        await w.close(o.t, true);
        assert.equal((await w.show(o.id)).status, "refunded");
      });
});

describe("沒有授權單號", () => {
  /** 靠查詢成立、綠界沒給授權單號 */
  async function noAuth(w: World) {
    const o = await w.order();
    w.ec.bare();
    w.ec.pay(o.t);
    w.later(11 * MIN);
    await w.sweep();
    assert.deepEqual([(await w.row(o)).status, (await w.row(o)).auth_no], ["paid", null]);
    return o;
  }
  const refunding = async (w: World, o: { id: string }) => assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
  const list = async (w: World) => (await w.m.sweep(w.d))?.stuck.map((s) => [s.kind, s.trade_no]);
  check("只靠查詢成立的訂單：退款時用訂單編號向綠界要授權單號，照樣全額退回", async (w) => {
    const o = await noAuth(w);
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunded" });
    assert.equal(w.ec.count(PATH.detail), 1);
    assert.equal((await w.row(o)).auth_no, String(o.t.auth));
    await w.books(0, [[o, "refunded"]]);
  });
  for (const how of ["refuse", "down", "garbage"] satisfies Trouble[])
    check(`一時要不到授權單號（${how}）：收下退款、停在處理中，沒送過任何動作；之後要到就由排程退完`, async (w) => {
      const o = await noAuth(w);
      w.ec.trouble(PATH.detail, how, 2);
      await refunding(w, o);
      for (let i = 0; i < 2; i++) {
        await w.books(0, [[o, "refunding"]]);
        assert.equal(acts(w), "");
        w.later(11 * MIN);
        await w.sweep();
      }
      await w.books(0, [[o, "refunded"]]);
    });
  check("退款處理中才到的通知：先補上授權單號，排程照樣退完", async (w) => {
    const o = await noAuth(w);
    w.ec.trouble(PATH.detail, "refuse");
    await refunding(w, o);
    assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK");
    assert.equal((await w.row(o)).auth_no, String(o.t.auth));
    w.later(11 * MIN);
    await w.sweep();
    await w.books(0, [[o, "refunded"]]);
  });
  check("一直要不到：1 小時後列進清單通知人；人補上授權單號，查得到明細時排程就退完；誰補的、理由留紀錄", async (w) => {
    const o = await noAuth(w);
    w.ec.trouble(PATH.detail, "refuse", 99);
    await refunding(w, o);
    w.later(50 * MIN);
    assert.deepEqual(await list(w), []);
    w.later(11 * MIN);
    assert.deepEqual(await list(w), [["auth", o.t.no]]);
    for (const bad of ["", "abc", "0", "1234567890123"]) await refused(w.setAuth(o.t, bad), "pay_mismatch");
    await refused(w.setAuth({ ...o.t, no: "NOSUCHORDER0000001" }, "1"), "not_found");
    await refused(w.setAuth(o.t, String(o.t.auth), " "), "reason_code");
    await w.setAuth(o.t, String(o.t.auth));
    await refused(w.setAuth(o.t, String(o.t.auth)), "auth_state");
    assert.deepEqual((await w.closings(o)).map((x) => [x.by, x.result, x.reason, x.auth_no, x.was]), [["iv_boss", "auth_no", "已經在綠界後台核對過", String(o.t.auth), null]]);
    w.ec.calm();
    w.later(11 * MIN);
    await w.sweep();
    await w.books(0, [[o, "refunded"]]);
    await refused(w.setAuth(o.t, "777"), "auth_state");
  });
  // 查明細與退款都用訂單編號，授權單號只拿來核對：綠界給了重複的也只動到那一筆
  for (const [state, action] of [["已授權", "N"], ["已關帳", "R"]] as const)
    check(`兩張同金額、差幾分鐘的付款，綠界給了同一個授權單號（${state}）：退哪一張就只退那一張，另一張照常，之後也退得掉`, async (w) => {
      const a = await w.order(), b = await w.order();
      b.t.auth = a.t.auth;
      for (const o of [a, b]) { assert.equal(await w.m.notify(w.d, w.ec.notice(w.ec.pay(o.t))), "1|OK"); w.later(3 * MIN); }
      assert.deepEqual([(await w.row(a)).auth_no, (await w.row(b)).auth_no], [String(a.t.auth), String(a.t.auth)], "沒有測到重複");
      for (const o of [a, b]) w.ec.settle(o.t, state);
      const sent = () => w.ec.calls.filter((c) => c.path === PATH.act).map((c) => [c.action, c.ref]);
      assert.deepEqual(await w.refund(b.id), { ok: true, status: "refunded" });
      assert.deepEqual(sent(), [[action, b.t.no]]);
      await w.books(20, [[a, "paid"], [b, "refunded"]]);
      w.later(HOUR);
      await w.sweep();
      await w.books(20, [[a, "paid"], [b, "refunded"]]);
      assert.deepEqual(await w.refund(a.id), { ok: true, status: "refunded" });
      assert.deepEqual(sent(), [[action, b.t.no], [action, a.t.no]]);
      await w.books(0, [[a, "refunded"], [b, "refunded"]]);
    });
  check("別張訂單已經有的授權單號不能補，前面補零也一樣；不留紀錄", async (w) => {
    const other = await w.paid(), o = await noAuth(w);
    for (const taken of [String(other.t.auth), `00${other.t.auth}`]) await refused(w.setAuth(o.t, taken), "auth_taken");
    assert.deepEqual([(await w.row(o)).auth_no, await w.closings(o)], [null, []]);
  });
  check("兩個人同時把同一個授權單號補到兩張訂單：後到的要等，然後被拒", async (w) => {
    const a = await noAuth(w), b = await noAuth(w), held = hold(w.ops, "none", w.c.tenant, /pay_set_auth/);
    const set = (t: typeof a.t, on = w.ops) => on.tx((q) => q("select iv.pay_set_auth($1, '4321', 'ecpay_checked', $2)", [t.no, new Date(w.now())]));
    const [x, y] = await overlap(pg, held, set(a.t, held.db), () => set(b.t));
    assert.deepEqual([x.error, y.error?.message], [undefined, "auth_taken"]);
    assert.deepEqual([(await w.row(a)).auth_no, (await w.row(b)).auth_no], ["4321", null]);
  });
  check("補成別筆付款的（那筆已經退過）：和這張訂單的明細對不上就停在退款中、馬上列進清單，不當成退完；更正後才退這一筆", async (w) => {
    const x = await w.order(), o = await noAuth(w);
    w.ec.pay(x.t);
    x.t.status = "已取消";
    await w.setAuth(o.t, String(x.t.auth), "other");
    await refunding(w, o);
    assert.equal(acts(w), "");
    assert.deepEqual(await list(w), [["auth", o.t.no]]);
    assert.equal((await w.show(o.id)).status, "refunding");
    // 剛用原本的單號送過，要等它有結果
    await refused(w.setAuth(o.t, String(o.t.auth)), "refund_busy");
    w.later(6 * MIN);
    await refused(w.setAuth(o.t, String(o.t.auth), ""), "reason_code");
    await w.setAuth(o.t, String(o.t.auth), "our_error");
    assert.deepEqual((await w.closings(o)).map((c) => [c.reason, c.auth_no, c.was]), [["其他", String(x.t.auth), null], ["我們弄錯了", String(o.t.auth), String(x.t.auth)]]);
    const now = await w.d.sys.tx((q) => q("select kind from iv.pay_stuck($1)", [new Date(w.now())]));
    assert.deepEqual(now.filter((s) => s.kind === "auth"), [], "更正之後就不用再通知人");
    w.later(11 * MIN);
    assert.deepEqual((await list(w)).filter(([kind]) => kind !== "invoice"), []);
    assert.equal(acts(w), "N");
    assert.deepEqual([(await w.show(o.id)).status, o.t.refunded, x.t.refunded], ["refunded", o.t.amount, 0]);
  });
  /** 明細變成已經退了的樣子 */
  const gone = (w: World, t: Trade, how: "已取消" | "已退刷") => {
    if (how === "已取消") return void Object.assign(t, { status: "已取消", close: [] });
    w.ec.settle(t, "已關帳");
    t.close.push({ ...t.close.at(-1)!, amount: `-${t.amount}` });
  };
  /** 同一天、同金額、已經退了的別筆。我們這邊記的是失敗，排程這段時間不會去查它 */
  const another = async (w: World, how: "已取消" | "已退刷") => {
    const x = await w.order();
    await w.m.notify(w.d, w.ec.notice(w.ec.decline(x.t)));
    gone(w, w.ec.pay(x.t), how);
    return x;
  };
  for (const how of ["已取消", "已退刷"] as const) {
    check(`人工補成同一天、同金額、${how}的別筆：不當成退完、不送任何動作，馬上列進清單；人確認後結案`, async (w) => {
      const x = await another(w, how), o = await noAuth(w);
      await w.setAuth(o.t, String(x.t.auth), "other");
      const lines = await w.said(() => refunding(w, o));
      assert.ok(lines.some((l) => l.includes(o.t.no) && l.includes("auth_no_differs")), lines.join("\n"));
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await list(w), [["auth", o.t.no]]);
        await w.books(0, [[o, "refunding"]]);
        w.later(11 * MIN);
      }
      assert.equal(acts(w), "");
      await w.close(o.t, true, "ecpay_checked");
      assert.deepEqual([(await w.show(o.id)).status, await w.c.sum(), (await w.closings(o)).map((c) => c.result)], ["refunded", 0, ["auth_no", "refunded"]]);
      w.later(11 * MIN);
      assert.deepEqual((await list(w))?.filter(([kind]) => kind !== "invoice"), []);
      assert.equal(acts(w), "");
    });
    check(`人工補錯成${how}的別筆：更正成對的單號，排程就退這一筆`, async (w) => {
      const x = await another(w, how), o = await noAuth(w);
      await w.setAuth(o.t, String(x.t.auth), "other");
      await refunding(w, o);
      w.later(6 * MIN);
      await w.setAuth(o.t, String(o.t.auth), "our_error");
      w.later(11 * MIN);
      await w.sweep();
      assert.equal(acts(w), "N");
      await w.books(0, [[o, "refunded"]]);
    });
    for (const from of ["通知", "用訂單編號查到", "晚到的通知"] as const)
      check(`綠界自己給的授權單號（${from}），明細顯示${how}：就是退完了，不必等人`, async (w) => {
        const o = from === "通知" ? await w.paid() : await noAuth(w);
        if (from === "晚到的通知") {
          w.ec.trouble(PATH.detail, "refuse");
          await refunding(w, o);
          assert.equal(await w.m.notify(w.d, w.ec.notice(o.t)), "1|OK");
          w.later(11 * MIN);
        }
        gone(w, o.t, how);
        if (from === "晚到的通知") await w.sweep();
        else assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunded" });
        assert.deepEqual([acts(w), (await w.show(o.id)).status, await w.c.sum()], ["", "refunded", 0]);
        assert.deepEqual((await list(w))?.filter(([kind]) => kind !== "invoice"), []);
      });
  }
  check("沒有授權單號，明細的金額又對不上：不把那個單號存起來，停手並馬上列進清單", async (w) => {
    const o = await noAuth(w);
    w.ec.edit(PATH.detail, (v) => ({ ...v, RtnValue: { ...v.RtnValue, Amount: 5990 } }));
    await refunding(w, o);
    assert.deepEqual(await list(w), [["auth", o.t.no]]);
    assert.deepEqual([(await w.row(o)).auth_no, acts(w)], [null, ""]);
  });
  check("人工補的單號是對的，退款送到了但沒收到回覆：看不出是不是這一筆，一樣停下來等人結案，不再送", async (w) => {
    const o = await noAuth(w);
    await w.setAuth(o.t, String(o.t.auth));
    w.ec.trouble(PATH.act, "lost");
    await refunding(w, o);
    w.later(11 * MIN);
    const lines = await w.said(async () => assert.deepEqual(await list(w), [["auth", o.t.no]]));
    assert.ok(lines.some((l) => l.includes(o.t.no) && l.includes("auth_by_hand")), lines.join("\n"));
    w.later(11 * MIN);
    await w.sweep();
    assert.equal(acts(w), "N");
    w.later(6 * MIN);
    await w.close(o.t, true);
    await w.books(0, [[o, "refunded"]]);
  });
  check("明細顯示已經退了的回報：不是最後一次的不記；不在退款中的不收", async (w) => {
    const o = await noAuth(w), seen = async (tries: number) => (await w.d.sys.tx((q) => q("select iv.pay_refund_seen($1, $2, $3) as yes", [o.id, tries, new Date(w.now())])))[0]!.yes;
    await w.setAuth(o.t, String(o.t.auth));
    await refused(seen(0), "refund_state");
    w.ec.trouble(PATH.detail, "down");
    await refunding(w, o);
    const { tries } = await w.row(o);
    assert.equal(await seen(tries - 1), false);
    assert.equal((await w.row(o)).auth_bad_at, null);
    assert.equal(await seen(tries), false);
    assert.ok((await w.row(o)).auth_bad_at);
    assert.equal((await w.show(o.id)).status, "refunding");
  });
  // 文件 9088 與早上的實測都是 24 小時制；下午的還沒實測，舊的明細（文件 2894）範例是「2016/5/12 下午 07:09:17」，兩種都要認。差 20 小時是同一筆；上午、下午或 12 點算錯 12 小時，就會變成差 32 小時
  for (const [name, at, off] of [["下午 7 點", "2027-03-03T15:09:17+08:00", -20], ["中午 12 點", "2027-03-03T16:30:00+08:00", 20], ["凌晨 12 點", "2027-03-03T04:30:00+08:00", 20], ["上午 9 點", "2027-03-03T13:05:00+08:00", 20]] as const)
    for (const half of [true, false])
      check(`明細的授權時間是${half ? "上午、下午（月、日不補零）" : " 24 小時制"}，${name}：算得對，照退`, async (w) => {
        const o = await w.paid();
        o.t.at += off * HOUR;
        if (half) w.ec.half();
        assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunded" });
        await w.books(0, [[o, "refunded"]]);
      }, { at });
  // 小時可能沒補零。上午、下午看錯，或當成 24 小時制，就會變成差超過 1 天
  for (const [text, at] of [["2027/3/3 下午 7:09:17", "2027-03-04T15:00:00+08:00"], ["2027/3/4 上午 7:09:17", "2027-03-03T10:00:00+08:00"], ["2027/3/3 7:09:17", "2027-03-04T05:00:00+08:00"], ["2027/03/03 0:09:17", "2027-03-03T23:00:00+08:00"]] as const)
    check(`明細的授權時間小時只有一位數（${text}）：算得對，照退`, async (w) => {
      const o = await w.paid();
      w.ec.authTime(text);
      assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunded" });
      await w.books(0, [[o, "refunded"]]);
    }, { at });
  check("上午、下午的格式一樣看得出是別筆的：差超過 1 天就停手", async (w) => {
    const o = await w.paid();
    o.t.at -= 26 * HOUR;
    w.ec.half();
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
    assert.equal(acts(w), "");
  });
  for (const text of ["", "2027/3/3", "2027/3/3 晚上 07:09:17", "2027/3/3 下午 13:09:17", "2027/3/3 下午 007:09:17", "2027/3/3 下午 0:09:17", "2027/2/30 10:00:00", "2027/13/3 10:00:00", "2027/3/3 25:00:00", "3/3/2027 10:00:00", "2027/3/3 10:00:00 PM"])
    check(`明細的授權時間看不懂（${text || "空的"}）：不猜，不送任何動作，停在退款中並記下原因；看得懂了再退`, async (w) => {
      const o = await w.paid();
      w.ec.authTime(text);
      const lines = await w.said(async () => assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" }));
      assert.equal(acts(w), "");
      assert.ok(lines.some((x) => x.includes(o.t.no) && x.includes("auth_time_unreadable")), lines.join("\n"));
      w.ec.authTime(`2027/3/3 上午 10:00:00`);
      w.later(11 * MIN);
      await w.sweep();
      await w.books(0, [[o, "refunded"]]);
    }, { at: "2027-03-03T10:00:00+08:00" });
  for (const [hours, status] of [[23, "refunded"], [25, "refunding"]] as const)
    check(`明細的授權時間和付款時間差 ${hours} 小時：${status === "refunded" ? "算同一筆，照退" : "不算同一筆，不送任何動作"}`, async (w) => {
      const o = await w.paid();
      o.t.at -= hours * HOUR;
      assert.deepEqual(await w.refund(o.id), { ok: true, status });
      assert.equal(acts(w), status === "refunded" ? "N" : "");
    });
  check("綠界自己給的授權單號不能改：只有人工補的才能更正", async (w) => {
    const o = await w.paid();
    w.later(6 * MIN);
    await refused(w.setAuth(o.t, "888"), "auth_state");
    w.ec.trouble(PATH.detail, "down");
    assert.deepEqual(await w.refund(o.id), { ok: true, status: "refunding" });
    w.later(6 * MIN);
    await refused(w.setAuth(o.t, "888"), "auth_state");
    assert.deepEqual([(await w.row(o)).auth_no, await w.closings(o)], [String(o.t.auth), []]);
  });
  check("授權單號只能由營運用函式更正：直接改資料、沒有留紀錄的都不行", async (w) => {
    const o = await w.paid();
    await refused(w.sys("update iv.pay_orders set auth_no = '777' where id = $1", [o.id]), "append_only");
    await refused(w.sys("update iv.pay_orders set auth_no = null where id = $1", [o.id]), "append_only");
  });
  check("一直要不到，人在後台直接退了：結案就好，之後不再送", async (w) => {
    const o = await noAuth(w);
    w.ec.trouble(PATH.detail, "refuse", 99);
    await refunding(w, o);
    w.later(6 * MIN);
    await w.close(o.t, true);
    w.later(11 * MIN);
    await w.sweep();
    assert.deepEqual([acts(w), (await w.show(o.id)).status, await w.c.sum()], ["", "refunded", 0]);
  });
  check("人正在補、還沒提交時通知剛好到：要等，只留先到的那一個", async (w) => {
    const o = await noAuth(w), held = hold(w.ops, "none", w.c.tenant, /pay_set_auth/);
    const [a, b] = await overlap(pg, held, held.db.tx((q) => q("select iv.pay_set_auth($1, '4322', 'ecpay_checked', $2)", [o.t.no, new Date(w.now())])), () => w.m.notify(w.d, w.ec.notice(o.t)));
    assert.deepEqual([a.error, b.value], [undefined, "1|OK"]);
    assert.equal((await w.row(o)).auth_no, "4322");
  });
  check("還沒付款的不能補授權單號", async (w) => {
    const o = await w.order();
    await refused(w.setAuth(o.t, "1"), "auth_state");
    assert.deepEqual(await w.closings(o), []);
  });
});
