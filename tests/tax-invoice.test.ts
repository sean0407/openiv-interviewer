// 統編被取消之後還沒開的發票，經過真的排程與綠界替身：送過的只查、一張都不再開。約定見 CONTRACT.md「統編被別人先註冊」。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before } from "node:test";
import { act } from "./ops-kit.ts";
import { checks, DAY, HOUR, openPay, PATH, type Pg, type World } from "./pay-kit.ts";
import { mailTo } from "./signup-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); }, { timeout: 60_000 });
after(() => pg?.close());
const check = checks(() => pg);
const release = (w: World) => act(w.ops, "tax.release", w.c.tenant, "ops_tax_release($1, $2, $3, $4)", [w.c.tenant, w.tax, mailTo()]);
const back = (w: World) => act(w.ops, "tax.set", w.c.tenant, "ops_tax_set($1, $2, $3)", [w.c.tenant, w.tax]);
const later = async (w: World, ms = HOUR) => { w.later(ms); return w.sweep(); };
const held = async (w: World, no: string) => (await w.sys("select kind from iv.pay_stuck($1) where trade_no = $2", [new Date(w.now()), no])).map((r) => r.kind);

check("開好了但沒收到回覆，接著統編被取消：照樣查得到、記得到，不會有第二張，也不再列", async (w) => {
  w.ec.trouble(PATH.issue, "lost", 1);
  const o = await w.paid();
  await w.sweep();
  assert.equal((await w.show(o.id)).invoice!.status, "todo");
  await release(w);
  assert.deepEqual(await held(w, o.t.no), ["held"]);
  await later(w);
  assert.equal(w.ec.invoices.size, 1);
  assert.deepEqual((await w.show(o.id)).invoice, { status: "issued", number: [...w.ec.invoices.values()][0]!.number });
  assert.equal(w.ec.count(PATH.issue), 1);
  assert.deepEqual(await held(w, o.t.no), []);
  // 記下來之後退款，照平常作廢
  assert.equal((await w.refund(o.id)).ok, true);
  await later(w);
  assert.equal((await w.show(o.id)).invoice!.status, "void");
});

check("送過但其實沒開成，或查的時候連不上：一直查、一張都不開，列在 stuck；不擋別張；還回去就開一張", async (w) => {
  w.ec.trouble(PATH.issue, "refuse", 1);
  const o = await w.paid();
  await w.sweep();
  await release(w);
  w.ec.trouble(PATH.find, "down", 1);
  const n = w.ec.count(PATH.issue), looked = w.ec.count(PATH.find);
  for (let i = 0; i < 6; i++) await later(w, DAY);
  assert.ok(w.ec.count(PATH.find) > looked + 1, "送過的要一直查");
  assert.deepEqual([w.ec.count(PATH.issue), w.ec.invoices.size, (await w.show(o.id)).invoice!.status, await held(w, o.t.no)], [n, 0, "todo", ["held"]]);
  await back(w);
  await later(w, DAY);
  assert.deepEqual([w.ec.invoices.size, (await w.show(o.id)).invoice!.status, await held(w, o.t.no)], [1, "issued", []]);
});

check("一次都沒送過的：不問綠界也不開。排程的回覆說得出種類；在後台用訂單編號當自訂編號開好，再記", async (w) => {
  const o = await w.paid();
  await release(w);
  const n = w.ec.calls.length;
  await w.sweep();
  const { stuck } = await later(w);
  assert.equal(w.ec.calls.length, n);
  assert.deepEqual(stuck.map((s) => [s.kind as string, s.trade_no]), [["held", o.t.no]]);
  await w.byHand(o.t, "issued", "JK00000001");
  assert.deepEqual([await held(w, o.t.no), (await w.show(o.id)).invoice], [[], { status: "issued", number: "JK00000001" }]);
});

check("查到的那一張已經在綠界作廢：不當成開好，留給人處理", async (w) => {
  w.ec.trouble(PATH.issue, "lost", 1);
  const o = await w.paid();
  await w.sweep();
  await release(w);
  [...w.ec.invoices.values()][0]!.void = true;
  await later(w); await later(w, DAY);
  assert.deepEqual([(await w.show(o.id)).invoice!.status, w.ec.count(PATH.issue), await held(w, o.t.no)], ["todo", 1, ["held"]]);
});
