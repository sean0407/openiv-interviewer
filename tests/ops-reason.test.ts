// 營運紀錄的理由只收固定代碼，沒有自由文字：紀錄永遠刪不掉，寫了人名，公司刪除之後還在。約定見 CONTRACT.md「營運工具」。寫功能的人不能改 tests/ops*。
// 檢查都直接叫資料庫的函式，不靠 scripts/ops.ts 先擋。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { MESSAGES } from "../core/errors.ts";
import { jobDb } from "./closing-kit.ts";
import { begin, clean, firm, log, openOps, order, paid, part, type World } from "./ops-kit.ts";

let w: World;
before(async () => { w = await openOps(); }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 120_000 }, async () => { w.need(); await f(); });
/** 理由不能是這些；other 也不能附說明。 */
const FREE = ["王小明要求退款", "客服要求", "Wang Xiaoming", "ming@example.com", "0912-345-678", "12345675", "other 王小明", "other: 王小明", "other\n王小明", " other", "Other", "customer_request,王小明", "", "   ", "長".repeat(501)];
const TICKETS = ["王小明", "ming@example.com", "CS 1024", " CS-1024", "CS-1024 ", "CS-1024\n", "CS_1024", "CS－1024", "", "C1" + "x".repeat(31), "wang-xiaoming", "0912-345-678", "0912345678", "12345675"];
const WRITES = ["refund", "company.stop", "company.start", "member.stop", "member.start", "member.unbind", "tax.release", "tax.set", "ai.stop", "ai.start", "signup.stop", "signup.start", "close-refund", "set-auth", "invoice-ecpay", "invoice-hand", "settle-refund", "close-deleted"];
const LOOKS = ["orders", "orders.reveal", "company", "company.reveal", "ai-cost", "status", "stuck", "log"];

check("自由文字、人名、Email：每一種指令都不收，只記代碼不存內容，那一次不能用，動作沒有發生", async () => {
  const f = await firm(w), a = await paid(w, f), was = await order(w, a.id);
  for (const action of [...WRITES, ...LOOKS]) for (const reason of FREE) {
    const r = await begin(w.sean, action, a.no, reason);
    assert.equal(r.code, "reason_code", `${action} 收了「${reason.slice(0, 20)}」`);
    assert.deepEqual((await log(w, r.run)).map((x) => [x.reason, x.code]), [[null, null], [null, "reason_code"]]);
  }
  const { run } = await begin(w.sean, "refund", a.no, FREE[0]!);
  await assert.rejects(w.sean.tx((q) => q("select iv.ops_refund($1, $2)", [run, a.no])), /ops_run/);
  const stop = await begin(w.sean, "company.stop", f.tenant, FREE[0]!);
  await assert.rejects(w.sean.tx((q) => q("select iv.ops_set_company($1, $2, false)", [stop.run, f.tenant])), /ops_run/);
  assert.deepEqual(await order(w, a.id), was);
  assert.equal((await w.sys("select status from iv.tenants where id = $1", [f.tenant]))[0]!.status, "active");
  // 電話要比到第 7 碼：紀錄裡的隨機編號和時間偶爾也會有「0912」
  clean("操作紀錄", await log(w), ["王小明", "客服要求", "Wang", "ming@", "0912-345", "0912345", "長長"]);
});

check("處理付款的函式直接叫也一樣：自由文字不收，訂單與發票都不變；收代碼，存的是固定的句子", async () => {
  const f = await firm(w), a = await paid(w, f);
  await w.sys("update iv.pay_orders set status = 'refunding', refund_at = now() where id = $1", [a.id]);
  const was = await order(w, a.id), bill = await w.sys("select * from iv.pay_invoices where order_id = $1", [a.id]);
  const calls = ["pay_close_refund($1, true, $2, now())", "pay_close_refund($1, false, $2, now())", "pay_set_auth($1, '999', $2, now())", "pay_invoice_ecpay($1, $2, now())", "pay_invoice_by_hand($1, 'issued', 'AB12345678', now(), $2, now())"];
  for (const call of calls) for (const reason of [null, ...FREE]) await assert.rejects(w.sean.tx((q) => q(`select iv.${call}`, [a.no, reason])), /reason_code|auth_state|invoice_state/, `${call} ${reason}`);
  assert.deepEqual([await order(w, a.id), await w.sys("select * from iv.pay_invoices where order_id = $1", [a.id])], [was, bill]);
  await assert.rejects(w.sean.tx((q) => q(`select iv.${calls[0]}`, [a.no, FREE[0]])), /reason_code/);
  await w.sean.tx((q) => q(`select iv.${calls[0]}`, [a.no, "ecpay_checked"]));
  const last = (await order(w, a.id)).closings.at(-1);
  assert.deepEqual([last.result, last.reason], ["refunded", "已經在綠界後台核對過"]);
});

check("資料庫擁有者直接寫紀錄也不收自由文字；代碼要是那個動作的", async () => {
  const put = (action: string, reason: string) => w.sys("insert into iv.ops_log (run, action, reason) values (gen_random_uuid(), $1, $2)", [action, reason]);
  for (const reason of ["王小明", "other 王小明", ""]) await assert.rejects(put("refund", reason), { code: "23514" });
  await assert.rejects(put("ai.stop", "duplicate"), { code: "23514" });
  assert.equal((await begin(w.sean, "ai.stop", "ai", "duplicate")).code, "reason_code");
  for (const action of [...WRITES, "orders.reveal", "company.reveal"]) {
    assert.equal((await begin(w.sean, action, null, null)).code, "reason_code", `${action} 一定要理由`);
    assert.equal((await begin(w.sean, action, null, "other")).code, null, action);
  }
});

check("內部單號：可以不給；只有英數與連字號、最長 32 字，要有數字，不能是 8 碼以上的號碼；不收的不存內容，動作不能做", async () => {
  const f = await firm(w), a = await paid(w, f);
  const start = async (ticket: string | null) => (await w.sean.tx((q) => q("select run, code from iv.ops_begin('refund', $1, 'customer_request', $2)", [a.no, ticket])))[0] as { run: string; code: string | null };
  for (const ticket of TICKETS) {
    const r = await start(ticket);
    assert.equal(r.code, "bad_ticket", `收了「${ticket}」`);
    assert.deepEqual((await w.sys("select ticket from iv.ops_log where run = $1", [r.run])).map((x) => x.ticket), [null, null]);
    await assert.rejects(w.sean.tx((q) => q("select iv.ops_refund($1, $2)", [r.run, a.no])), /ops_run/);
    await assert.rejects(w.sys("insert into iv.ops_log (run, action, ticket) values (gen_random_uuid(), 'refund', $1)", [ticket]), { code: "23514" });
  }
  assert.equal((await order(w, a.id)).status, "paid");
  for (const ticket of [null, "CS-1024", "7", "C1" + "x".repeat(30)]) {
    const r = await start(ticket); assert.equal(r.code, null, String(ticket));
    assert.equal((await w.sys("select ticket from iv.ops_log where run = $1", [r.run]))[0]!.ticket, ticket);
  }
});

check("指令：自由文字不做也不印出來，說得出能用哪些代碼；代碼、句子和資料庫的一樣；--ticket 記得進紀錄、log 看得到", async () => {
  const m = await part<typeof import("../scripts/ops.ts")>("scripts/ops.ts", "ops"), f = await firm(w), a = await paid(w, f);
  const go = async (...args: string[]) => { const out: string[] = []; const exit = await m.ops(args, { on: w.sean, say: (l) => { out.push(l); } }); return { exit, text: out.join("\n") }; };
  for (const more of [["--reason", "王小明要求"], ["--reason", "other 王小明"], ["--reason", "customer_request", "--ticket", "王小明"]]) {
    const r = await go("refund", a.no, ...more, "--yes");
    assert.equal(r.exit, 1); assert.ok(!r.text.includes("王小明"), "印出來了");
    assert.ok(r.text.includes(more.length > 2 ? MESSAGES.bad_ticket! : "customer_request"), r.text);
  }
  assert.equal((await order(w, a.id)).status, "paid");
  for (const [action, codes] of Object.entries(m.REASONS)) assert.deepEqual((await w.sys("select iv.ops_reasons($1) as x", [action]))[0]!.x, codes, action);
  assert.deepEqual(Object.keys(m.REASONS).sort(), [...WRITES, "orders.reveal", "company.reveal"].sort());
  for (const [code, text] of Object.entries(m.REASON)) assert.equal((await w.sys("select iv.ops_reason_text($1) as x", [code]))[0]!.x, text, code);
  assert.deepEqual([...new Set(Object.values(m.REASONS).flat())].sort(), Object.keys(m.REASON).sort());
  const help = await go("help"); for (const code of Object.keys(m.REASON)) assert.ok(help.text.includes(code), code);
  assert.equal((await go("refund", a.no, "--reason", "duplicate", "--ticket", "CS-1024", "--yes")).exit, 0);
  assert.deepEqual([(await order(w, a.id)).status, (await order(w, a.id)).closings.at(-1).reason], ["refunding", m.REASON.duplicate]);
  assert.match((await go("log", "3")).text, /duplicate.*CS-1024/);
});

check("公司刪除之後：操作紀錄還在，但每一筆都沒有自由文字；留著的付款處理紀錄也只有固定的句子", async () => {
  const f = await firm(w), a = await paid(w, f), late = `IV${"0".repeat(17)}A`;
  await w.sys("insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, created_by, status, created_at) values ($1, $2, 'pack20', 20, 2490, $3, '虛構買受人', 'ecpay', $4, 'expired', now() - interval '1 hour')", [f.tenant, late, f.tax, f.admin.me]);
  // 有人照舊的習慣寫人名，再改用代碼
  for (const reason of ["王小明要求停用", "abuse"]) {
    const { run, code } = await begin(w.sean, "company.stop", f.tenant, reason);
    if (!code) await w.sean.tx((q) => q("select iv.ops_set_company($1, $2, false)", [run, f.tenant]));
  }
  const back = await begin(w.sean, "company.start", f.tenant, "resolved");
  await w.sean.tx((q) => q("select iv.ops_set_company($1, $2, true)", [back.run, f.tenant]));
  await w.sys("update iv.pay_invoices set status = 'issued', number = 'AB00000001', issued_at = now() where order_id = $1", [a.id]);
  await w.sys("insert into iv.leavings (tenant_id, asked_by, asked_at, due_at) values ($1, $2, now() - interval '8 days', now() - interval '1 day')", [f.tenant, f.admin.me]);
  await w.sys("grant iv_job to current_user with inherit false, set true");
  while ((await jobDb(w.owner).tx((q) => q("select more from iv.leave_run()")))[0]!.more);
  assert.equal((await w.sys("select status from iv.tenants where id = $1", [f.tenant]))[0]!.status, "deleted");
  await w.sys("select iv.pay_paid($1, 2490, 'E9REASON', null, now())", [late]);
  await assert.rejects(w.sean.tx((q) => q("select iv.pay_close_deleted($1, true, null, null, '王小明說要退', now())", [late])), /reason_code/);
  await w.sean.tx((q) => q("select iv.pay_close_deleted($1, true, null, null, 'ecpay_checked', now())", [late]));
  const rows = await w.sys("select reason, ticket, action from iv.ops_log where target like $1 || '%'", [f.tenant]);
  assert.ok(rows.some((r) => r.reason === "abuse"));
  for (const r of rows) assert.ok(r.reason === null || /^[a-z_]{1,32}$/.test(r.reason), "還有自由文字");
  const kept = await w.sys("select o.closings from iv.pay_orders o where o.tenant_id = $1", [f.tenant]);
  assert.equal(kept.length, 2);
  clean("操作紀錄與付款", [await log(w), kept], ["王小明", "說要退"]);
  assert.deepEqual(kept.flatMap((o) => o.closings.map((c: { reason?: string }) => c.reason)).filter(Boolean), ["已經在綠界後台核對過"]);
});
