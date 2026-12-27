// PY2：退款、付款失敗、付到一半關掉，場次與訂單對得起來。
// 規則（CONTRACT.md「付款」）：綠界的付款時間起未滿 168 小時，而且那一筆買的場次完全沒用過，才能退，一律全額。
// 用掉的（含進行中還沒扣的）先算贈送的，再照付款先後算買的；輪到那一筆就算用過。
// 寫功能的人不能改 tests/pay*。
import assert from "node:assert/strict";
import { after, before, describe } from "node:test";
import { as } from "../core/db.ts";
import { startInterview } from "../core/quota.ts";
import type { Trouble } from "./pay-ecpay.ts";
import { checks, DAY, hold, HOUR, meet, MIN, no, openPay, overlap, PATH, type Pg, type World } from "./pay-kit.ts";
import { refused, settle } from "./quota-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); }, { timeout: 40000 });
after(() => pg?.close());
const check = checks(() => pg);
const start = (w: World, id: string) => as(w.c.iv, (q) => startInterview(q, id, "room"), pg.app);
/** 退款送出去的動作，照順序 */
const acts = (w: World) => w.ec.calls.filter((c) => c.path === PATH.act).map((c) => c.action).join("");

describe("能不能退", () => {
  for (const [state, want] of [["已授權", "N"], ["要關帳", "EN"], ["已關帳", "R"]] as const)
    check(`綠界那邊是「${state}」：全額退回，場次收回`, async (w) => {
      const o = await w.paid();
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
    assert.equal(w.ec.calls.length, 0, "不能退就不要去問綠界");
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
    assert.equal(w.ec.calls.length, 0);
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
});
