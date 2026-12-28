// PB8 的資料庫：操作紀錄、查詢與遮住、代為退款、停用、AI 費用、權限。約定見 CONTRACT.md「營運工具」。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import postgres from "postgres";
import { as, localDb, type Db } from "../core/db.ts";

import { act, begin, clean, DAY, firm, hold, HOUR, log, openOps, order, paid, patient, type Firm, type World } from "./ops-kit.ts";
import { refused, settle, sqlFile } from "./quota-kit.ts";

let w: World;
before(async () => { w = await openOps(); }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { w.need(); await f(); });
/** 被這個代碼拒絕。給人看的句子另外在 ops-cli 查，這裡只看資料庫。 */
const no = async (p: Promise<unknown>, code: string) => {
  const { error } = await settle(p);
  assert.ok(error, `應該被拒絕（${code}），卻成功了`);
  assert.equal(error.message, code);
};
const denied = { code: "42501" };
const refund = (on: Db, no: string) => act(on, "refund", no, "ops_refund($1, $2)", [no]);
const company = (on: Db, key: string, active: boolean) => act(on, `company.${active ? "start" : "stop"}`, key, "ops_set_company($1, $2, $3)", [key, active]);
const member = (on: Db, key: string, active: boolean) => act(on, `member.${active ? "start" : "stop"}`, key, "ops_set_member($1, $2, $3)", [key, active]);
const sees = async (who: Firm["admin"]) => (await as(who, (q) => q("select id from iv.jobs"), w.app)).length;

describe("誰進得去", () => {
  check("營運身分只有這些函式、沒有資料表；網站與收款身分一個都不能執行，也切不過去", async () => {
    const f = await firm(w), [r] = await w.sys(`select array(select p.proname::text from pg_proc p where p.pronamespace = 'iv'::regnamespace and has_function_privilege('iv_ops', p.oid, 'execute') order by 1) as functions,
      array(select c.relname::text from pg_class c where c.relnamespace = 'iv'::regnamespace and c.relkind = 'r' and (has_any_column_privilege('iv_ops', c.oid, 'select, insert, update') or has_table_privilege('iv_ops', c.oid, 'delete, truncate, trigger'))) as tables`);
    const mine = ["ops_ai_cost", "ops_begin", "ops_company", "ops_end", "ops_gone", "ops_history", "ops_orders", "ops_people", "ops_refund", "ops_settle_refund", "ops_set_company", "ops_set_member", "ops_status", "ops_switch"];
    assert.deepEqual(r!.functions, [...mine, "pay_close_deleted", "pay_close_refund", "pay_invoice_by_hand", "pay_invoice_ecpay", "pay_set_auth", "pay_stuck"].sort());
    assert.deepEqual(r!.tables, []);
    const theirs = await w.sys("select p.proname from pg_proc p where p.pronamespace = 'iv'::regnamespace and (p.proname like 'ops\\_%' or p.proname in ('pay_refund_go', 'pay_refund_why')) and (has_function_privilege('iv_app', p.oid, 'execute') or has_function_privilege('iv_pay', p.oid, 'execute'))");
    assert.deepEqual(theirs, []);
    for (const who of [f.admin, f.lead, { me: null, tenant: null }]) {
      for (const sql of ["select iv.ops_begin('orders', null, null)", "select * from iv.ops_log", "select * from iv.ops_switches", "select * from iv.alerts", "update iv.ops_switches set stopped = false", "insert into iv.ops_switches values ('ai', false)", "set local role iv_ops"])
        await assert.rejects(as(who, (q) => q(sql), w.app), denied, sql);
    }
    for (const sql of ["select 1 from iv.ops_log", "select 1 from iv.tenants", "select 1 from iv.candidates", "select 1 from iv.lines", "update iv.ops_switches set stopped = true", "select iv.pay_refund_go(gen_random_uuid(), gen_random_uuid(), now(), true)", "select iv.ops_use(gen_random_uuid(), null, null)", "set local role iv_app", "set local role iv_owner"])
      await assert.rejects(w.sean.tx((q) => q(sql)), denied, sql);
  });
});

describe("操作紀錄", () => {
  check("沒有先留下紀錄就不能做：隨便一個編號、同一個交易、別人的、過 10 分鐘的、別的動作、別的對象、用過的", async () => {
    const f = await firm(w), a = await paid(w, f), b = await paid(w, f);
    const go = (on: Db, run: string, key = a.no) => on.tx((q) => q("select iv.ops_refund($1, $2)", [run, key]));
    await no(go(w.sean, randomUUID()), "ops_run");
    await no(w.sean.tx(async (q) => { const [r] = await q("select run from iv.ops_begin('refund', $1, '客服要求')", [a.no]); await q("select iv.ops_refund($1, $2)", [r!.run, a.no]); }), "ops_run");
    const { run } = await begin(w.sean, "refund", a.no);
    await no(go(w.amy, run), "ops_run");
    await no(go(w.sean, run, b.no), "ops_run");
    await no(go(w.sean, (await begin(w.sean, "orders", a.no)).run), "ops_run");
    await no(w.sean.tx((q) => q("select iv.ops_set_company($1, $2, false)", [run, f.tax])), "ops_run");
    // 紀錄改不了，所以直接放一筆 11 分鐘前的
    const old = randomUUID();
    await w.sys("insert into iv.ops_log (run, at, who, in_tx, action, target, reason) values ($1, now() - interval '11 minutes', 'ops_sean', '3', 'refund', $2, '舊的')", [old, a.no]);
    await no(go(w.sean, old), "ops_run");
    assert.deepEqual([(await order(w, a.id)).status, (await order(w, b.id)).status], ["paid", "paid"]);
    await go(w.sean, run);
    await no(go(w.sean, run), "ops_run");
    await no(w.sean.tx((q) => q("select * from iv.ops_orders($1, $2)", [run, a.no])), "ops_run");
  });
  check("成功留兩列：誰、何時、哪一筆、原因、結果；失敗的開始那一列還在，結果記代碼", async () => {
    const f = await firm(w), a = await paid(w, f, 8 * DAY), b = await paid(w, f);
    const { run } = await begin(w.sean, "refund", a.no, "客戶打電話來");
    await no(w.sean.tx((q) => q("select iv.ops_refund($1, $2)", [run, a.no])), "refund_late");
    assert.deepEqual((await log(w, run)).map((r) => [r.who, r.action, r.target, r.reason, r.code]), [["ops_sean", "refund", a.no, "客戶打電話來", null]], "失敗之後，開始的紀錄不能不見");
    const end = (on: Db, r: string, code: string) => on.tx(async (q) => (await q("select iv.ops_end($1, $2) as ok", [r, code]))[0]!.ok as boolean);
    assert.equal(await end(w.amy, run, "done"), false, "別人不能替我寫結果");
    assert.equal(await end(w.sean, run, "refund_late"), true);
    assert.equal(await end(w.sean, run, "done"), false, "結果只能寫一次");
    assert.deepEqual((await log(w, run)).map((r) => r.code), [null, "refund_late"]);
    const two = await begin(w.amy, "refund", b.no, "重複購買");
    await w.amy.tx((q) => q("select iv.ops_refund($1, $2)", [two.run, b.no]));
    const rows = await log(w, two.run);
    assert.deepEqual(rows.map((r) => [r.who, r.target, r.code]), [["ops_amy", b.no, null], ["ops_amy", b.no, "done"]], "做完和紀錄要在同一個交易");
    for (const r of rows) assert.ok(Math.abs(r.at.getTime() - Date.now()) < 60_000);
    // 結果只收代碼，不收句子
    const three = await begin(w.sean, "orders", b.no);
    await end(w.sean, three.run, "王小明 a@example.com");
    assert.equal((await log(w, three.run))[1]!.code, "unavailable");
  });
  check("紀錄誰都改不了、刪不掉，連資料庫擁有者也一樣", async () => {
    await begin(w.sean, "status", null);
    const n = (await log(w)).length;
    for (const sql of ["update iv.ops_log set reason = '改'", "delete from iv.ops_log", "truncate iv.ops_log"]) {
      await assert.rejects(w.sean.tx((q) => q(sql)), denied, sql);
      await no(w.sys(sql), "audit_is_append_only");
    }
    assert.equal((await log(w)).length, n);
  });
  check("要理由的動作沒寫理由、理由裡有 Email 或號碼：不能做，但留下紀錄，而且不存那段文字", async () => {
    const f = await firm(w), a = await paid(w, f), bad: [string | null, string][] = [
      [null, "bad_reason"], ["   ", "bad_reason"], ["\u200b\u3000", "bad_reason"], ["長".repeat(501), "bad_reason"],
      ["請找 ming@example.com", "reason_private"], ["請找 ming＠example.com", "reason_private"], ["電話 0912-345-678", "reason_private"], ["電話 (02) 2345 6789", "reason_private"], ["電話０９１２３４５６７８", "reason_private"], ["統編 12345675", "reason_private"],
      ...["0912-34-5678", "0912/345/678", "0912–345–678", "0912_345_678", "0912—345—678", "0912·345·678", "0912,345,678", "0912、345、678", "0912 - 345 - 678", "09 12 34 56 78", "0912\u200b345\u200b678", "0912\n345\n678", "+886 912 345 678", "0912x345x678", "(04)2345#6789",
        "1234.5675", "1234/56/75", "12,345,675", "2027-03-03-345678", "2027-13-45 678", "IV000000000912345678"].map((x): [string, string] => [`請回電 ${x} 謝謝`, "reason_private"])
    ];
    for (const action of ["refund", "orders.reveal", "company.stop", "company.start", "company.reveal", "member.stop", "member.start", "ai.stop", "ai.start", "signup.stop", "signup.start", "close-refund", "set-auth", "invoice-ecpay", "invoice-hand", "settle-refund"])
      assert.equal((await begin(w.sean, action, a.no, null)).code, "bad_reason", `${action} 一定要理由`);
    for (const [reason, code] of bad) {
      const r = await begin(w.sean, "refund", a.no, reason);
      assert.equal(r.code, code, String(reason));
      assert.deepEqual((await log(w, r.run)).map((x) => [x.reason, x.code]), [[null, null], [null, code]]);
      await no(w.sean.tx((q) => q("select iv.ops_refund($1, $2)", [r.run, a.no])), "ops_run");
    }
    // 全是數字的訂單編號最像電話；真的有這張訂單才收
    const digits = `IV${String(Date.now()).padStart(18, "7")}`;
    await w.sys("insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, created_by) values ($1, $2, 'pack20', 20, 2490, $3, '虛構買受人', 'ecpay', $4)", [f.tenant, digits, f.tax, f.admin.me]);
    for (const good of ["2027-03-03 客戶來電要求退款", "長".repeat(500), "重複購買 20 場，2027/3/3 與 2027/3/4 各一筆", "2026.12.31、2027.01.02 各付一次 NT$2,490、5,990 元", "2027-03-03 14:05 付 2490 元，14:20 又付 5990 元", `和 ${digits} 重複，保留 ${a.no}`, `${digits}、${a.no}：2,490 元付了 2 次`, "60 場買成 20 場，差 3,500 元"]) assert.equal((await begin(w.sean, "refund", a.no, good)).code, null, good);
    for (const action of ["orders", "company", "ai-cost", "status", "stuck", "log"]) assert.equal((await begin(w.sean, action, null, null)).code, null, `${action} 不必寫理由`);
    assert.equal((await begin(w.sean, "orders", a.no, "ming@example.com")).code, "reason_private", "可以不寫，寫了就要能用");
    assert.equal((await order(w, a.id)).status, "paid");
  });
  check("對象只記訂單編號與代號：統編換成公司代號；貼錯的 Email、電話、姓名都記成 unknown", async () => {
    const f = await firm(w), a = await paid(w, f), t = async (x: string | null) => (await log(w, (await begin(w.sean, "orders", x, null)).run))[0]!.target;
    assert.deepEqual([await t(a.no), await t(f.tax), await t(f.tenant.toUpperCase()), await t(`${f.tax}/${f.iv.me}`), await t(null)], [a.no, f.tenant, f.tenant, `${f.tenant}/${f.iv.me}`, null]);
    for (const x of ["ming@example.com", "0912345678", "王小明", f.name, "12345675", `${f.tax}/ming@example.com`, "IV000000000000000000"]) assert.equal(await t(x), "unknown", x);
    // 只認公司登記的統編：發票的買受統編好幾家可能填同一個
    await w.sys("update iv.tenants set tax_id = null where id = $1", [f.tenant]);
    assert.equal(await t(f.tax), "unknown");
    clean("操作紀錄", await log(w), [...f.secrets, "0912345678", "王小明"]);
  });
  check("看紀錄：新的在前，有結果也有原因；沒有結果的看得出來", async () => {
    const f = await firm(w), a = await paid(w, f);
    await begin(w.amy, "refund", a.no, "做到一半斷線");
    await refund(w.sean, a.no);
    const rows = await act(w.sean, "log", null, "ops_history($1, $2)", [2], null);
    assert.deepEqual(rows.map((r) => [r.who, r.action, r.target, r.code]), [["ops_sean", "refund", a.no, "done"], ["ops_amy", "refund", a.no, null]]);
  });
});

describe("斷線時，還在做的動作", () => {
  const end = (run: string, on: Db = w.sean) => on.tx(async (q) => (await q("select iv.ops_end($1, 'unavailable') as ok", [run]))[0]!.ok as boolean);
  const codes = async (run: string) => (await log(w, run)).map((r) => r.code);
  const status = async (f: Firm) => (await w.sys("select status from iv.tenants where id = $1", [f.tenant]))[0]!.status;
  check("還在等鎖時從另一條連線記「沒有做」：要等它結束，做完了就記不進去；公司與紀錄一致", async () => {
    const f = await firm(w), g = await firm(w), a = await paid(w, g);
    for (const [x, action, call, params, done] of [
      [f, "company.stop", "select iv.ops_set_company($1, $2, false)", f.tenant, async () => (await status(f)) === "suspended"],
      [g, "refund", "select iv.ops_refund($1, $2)", a.no, async () => (await order(w, a.id)).status === "refunding"]
    ] as const) {
      const { run } = await begin(w.sean, action, params), h = await hold(w, x.tenant);
      const doing = settle(patient(w.sean).tx((q) => q(call, [run, params])));
      await h.stuck();
      let told = false;
      const asked = settle(end(run)).finally(() => { told = true; });
      await new Promise((r) => setTimeout(r, 700));
      const early = told;
      await h.free();
      assert.equal((await doing).error?.message, undefined, "動作本來會做完");
      assert.equal(early, false, "沒有等動作結束就回答");
      assert.equal((await asked).value, false, "做完了還記成沒有做");
      assert.deepEqual([await done(), await codes(run)], [true, [null, "done"]]);
    }
  });
  check("等不到它結束：丟錯，什麼都不記；之後動作做完，紀錄就是做完", async () => {
    const f = await firm(w), { run } = await begin(w.sean, "company.stop", f.tenant), h = await hold(w, f.tenant);
    const doing = settle(patient(w.sean).tx((q) => q("select iv.ops_set_company($1, $2, false)", [run, f.tenant])));
    await h.stuck();
    const from = Date.now(), asked = await settle(end(run, patient(w.sean))), took = Date.now() - from, at = await codes(run);
    await h.free();
    assert.equal((await doing).error?.message, undefined);
    assert.ok(asked.error, `還沒結束就回答了 ${asked.value}`);
    assert.ok(took > 2000 && took < 10_000, `等了 ${took} 毫秒`);
    assert.deepEqual([at, await codes(run), await status(f)], [[null], [null, "done"], "suspended"]);
  });
  check("動作的連線真的被切斷：沒有做，記得到「沒有做」；同一個編號之後也不能再做", async () => {
    const f = await firm(w), { run } = await begin(w.sean, "company.stop", f.tenant), h = await hold(w, f.tenant);
    const one = postgres(w.url, { max: 1, prepare: false, onnotice: () => {} }), two = postgres(w.url, { max: 1, prepare: false, onnotice: () => {} });
    try {
      const pid = (await one`select pg_backend_pid() as pid`)[0]!.pid as number;
      const doing = settle(Promise.resolve(one.unsafe(`begin; set local role iv_ops; select iv.ops_set_company('${run}', '${f.tenant}', false); commit`)));
      await h.stuck();
      await two`select pg_terminate_backend(${pid})`;
      assert.ok((await doing).error);
      assert.equal(await end(run), true);
    } finally { await h.free(); await one.end({ timeout: 1 }); await two.end({ timeout: 1 }); }
    assert.deepEqual([await status(f), await codes(run)], ["active", [null, "unavailable"]]);
    await no(w.sean.tx((q) => q("select iv.ops_set_company($1, $2, false)", [run, f.tenant])), "ops_run");
  });
});

describe("查訂單與公司", () => {
  check("統編只比公司登記的：別家發票填同一個買受統編，也不會一起出來；會改資料的只認訂單編號", async () => {
    const f = await firm(w), other = await firm(w), mine = await paid(w, f), theirs = await paid(w, { ...other, tax: f.tax });
    assert.equal((await order(w, theirs.id)).tax_id, f.tax, "沒有測到：兩張的買受統編要一樣");
    for (const action of ["orders", "orders.reveal"]) {
      const rows = await act(w.sean, action, f.tax, "ops_orders($1, $2)", [f.tax]);
      assert.deepEqual(rows.map((r) => r.trade_no), [mine.no], action);
      clean(action, rows, other.secrets.filter((x) => x !== "虛構買受人"));
    }
    assert.deepEqual((await log(w)).slice(-2).map((r) => r.target), [f.tenant, f.tenant]);
    // 沒有公司登記這個統編：誰的都不給
    await w.sys("update iv.tenants set tax_id = null where id = $1", [f.tenant]);
    assert.deepEqual(await act(w.sean, "orders", f.tax, "ops_orders($1, $2)", [f.tax], null), []);
    await w.sys("update iv.tenants set tax_id = $2 where id = $1", [f.tenant, f.tax]);
    for (const action of ["refund", "close-refund", "set-auth", "invoice-ecpay", "invoice-hand", "settle-refund"])
      assert.deepEqual(await act(w.sean, action, f.tax, "ops_orders($1, $2)", [f.tax]), [], action);
  });
  check("用訂單編號或統編查得到；預設遮住個資，手機條碼永遠不給", async () => {
    const f = await firm(w), other = await firm(w), a = await paid(w, f, 2 * DAY), b = await paid(w, f, DAY, "pack60");
    await paid(w, other);
    const [one] = await act(w.sean, "orders", a.no, "ops_orders($1, $2)", [a.no], null);
    assert.deepEqual([one!.trade_no, one!.company, one!.plan, one!.credits, one!.amount, one!.status, one!.invoice, one!.refund_block], [a.no, f.tenant, "pack20", 20, 2490, "paid", "todo", null]);
    const all = await act(w.sean, "orders", f.tax, "ops_orders($1, $2)", [f.tax], null);
    assert.deepEqual(all.map((r) => r.trade_no), [b.no, a.no], "新的在前，沒有別家的");
    clean("遮住的訂單", all, [...f.secrets, "/AB+1-.9"]);
    for (const k of ["company_name", "tax_id", "buyer_name", "email"]) assert.match(all[0]![k], /^.\*\*\*$/, k);
    await w.sys("update iv.tenants set name = '短' where id = $1", [other.tenant]);
    assert.equal((await act(w.sean, "orders", other.tax, "ops_orders($1, $2)", [other.tax], null))[0]!.company_name, "***", "太短的整個遮住");
    const [full] = await act(w.sean, "orders.reveal", a.no, "ops_orders($1, $2)", [a.no]);
    const email = (await w.sys("select email from iv.memberships where tenant_id = $1 and account_id = $2", [f.tenant, f.admin.me]))[0]!.email;
    assert.deepEqual([full!.company_name, full!.tax_id, full!.buyer_name, full!.email], [f.name, f.tax, "虛構買受人", email]);
    clean("完整的訂單", full, ["/AB+1-.9"]);
    assert.deepEqual(await act(w.sean, "orders", "IV000000000000000000", "ops_orders($1, $2)", ["IV000000000000000000"], null), []);
  });
  check("不能退的寫出原因：超過 7 天、用過、已經在退", async () => {
    const f = await firm(w), g = await firm(w), late = await paid(w, f, 7 * DAY + HOUR), used = await paid(w, g);
    const { id } = await g.planned();
    await w.sys("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values ($1, 'use', -1, $2)", [g.tenant, id]);
    const why = async (n: string) => (await act(w.sean, "orders", n, "ops_orders($1, $2)", [n], null))[0]!.refund_block;
    assert.deepEqual([await why(late.no), await why(used.no)], ["refund_late", "refund_used"]);
    const fine = await paid(w, f);
    await refund(w.sean, fine.no);
    assert.equal(await why(fine.no), "refund_state");
  });
  check("公司與成員：預設遮住，看完整的要理由；不會帶出職缺、應徵者", async () => {
    const f = await firm(w, 7);
    const [c] = await act(w.sean, "company", f.tax, "ops_company($1, $2)", [f.tax], null);
    assert.deepEqual([c!.company, c!.status, Number(c!.interviews_left)], [f.tenant, "active", 7]);
    const people = await act(w.sean, "company", f.tax, "ops_people($1, $2)", [f.tax], null);
    assert.deepEqual(people.map((p) => p.account).sort(), [f.admin, f.lead, f.other, f.onJob, f.iv].map((p) => p.me).sort());
    assert.equal(people[0]!.account, f.admin.me, "管理員在前面");
    clean("遮住的公司與成員", [c, people], f.secrets);
    const [full] = await act(w.sean, "company.reveal", f.tax, "ops_company($1, $2)", [f.tax]);
    assert.deepEqual([full!.name, full!.tax_id], [f.name, f.tax]);
    const seen = await act(w.sean, "company.reveal", f.tax, "ops_people($1, $2)", [f.tax]);
    assert.ok(seen.every((p) => /@/.test(p.email)));
  });
});

describe("代為退款", () => {
  check("付款 7 天內、完全沒用過：場次收回、變成退款中，排程馬上領得到；理由寫進那張訂單", async () => {
    const f = await firm(w), a = await paid(w, f, 6 * DAY + 23 * HOUR);
    assert.equal(await f.sum(), 20);
    assert.equal((await refund(w.sean, a.no))[0]!.ops_refund, "refunding");
    const o = await order(w, a.id);
    assert.deepEqual([o.status, o.tried_at, o.closings.length, o.closings[0].result, o.closings[0].by, o.closings[0].reason], ["refunding", null, 1, "refund", "ops_sean", "客服要求"]);
    assert.equal(await f.sum(), 0);
    // 沒有人去問過綠界，所以 tried_at 是空的，排程下一次就輪到
    const next = await w.sys("select trade_no from iv.pay_next(now(), 'refund')");
    assert.deepEqual(next.map((r) => r.trade_no), [a.no]);
    await w.sys("select iv.pay_refunded($1, now())", [a.id]);
    assert.equal((await order(w, a.id)).status, "refunded");
  });
  check("規則和客戶自己退一樣：超過 7 天、用過一場、進行中還沒扣、沒付款、退過的，都不能退", async () => {
    const f = await firm(w), late = await paid(w, f, 7 * DAY + 60_000);
    await no(refund(w.sean, late.no), "refund_late");
    const g = await firm(w), used = await paid(w, g), { id } = await g.planned();
    await w.sys("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values ($1, 'use', -1, $2)", [g.tenant, id]);
    await no(refund(w.sean, used.no), "refund_used");
    const h = await firm(w), live = await paid(w, h), p = await h.planned();
    await as(h.iv, (q) => q("select iv.start_interview($1, 'room')", [p.id]), w.app);
    await no(refund(w.sean, live.no), "refund_used");
    const k = await firm(w), done = await paid(w, k);
    await refund(w.sean, done.no);
    await no(refund(w.sean, done.no), "refund_state");
    assert.equal(await k.sum(), 0, "場次只收回一次");
    await no(refund(w.sean, "IV000000000000000000"), "not_found");
    const wait = `IV${"A".repeat(18)}`;
    await w.sys("insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, created_by) values ($1, $2, 'pack20', 20, 2490, $3, '虛構買受人', 'ecpay', $4)", [f.tenant, wait, f.tax, f.admin.me]);
    await no(refund(w.sean, wait), "refund_state");
    for (const [x, n] of [[f, 20], [g, 19], [h, 20]] as const) assert.equal(await x.sum(), n);
  });
  check("先買的那一包用過了，後來又買一包：先買的不能退，後買的可以；不能只看剩幾場", async () => {
    const f = await firm(w), first = await paid(w, f, 2 * DAY), { id } = await f.planned();
    await w.sys("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values ($1, 'use', -1, $2)", [f.tenant, id]);
    const second = await paid(w, f, DAY);
    await no(refund(w.sean, first.no), "refund_used");
    await refund(w.sean, second.no);
    assert.equal(await f.sum(), 19);
  });
  check("營運的帳號與理由不會跟著客戶的退款回到網站", async () => {
    const f = await firm(w), a = await paid(w, f);
    await refund(w.sean, a.no);
    const { run } = await begin(w.sean, "close-refund", a.no);
    await w.sys("update iv.pay_orders set refund_at = now() - interval '1 hour' where id = $1", [a.id]);
    await w.sean.tx(async (q) => { await q("select iv.pay_close_refund($1, false, '後台查過沒退', now())", [a.no]); await q("select iv.ops_end($1, 'done')", [run]); });
    assert.equal((await order(w, a.id)).closings.length, 2);
    const got = await as(f.admin, (q) => q("select * from iv.pay_refund($1, now())", [a.id]), w.app);
    clean("回給網站的", got, ["ops_sean", "客服要求", "後台查過沒退"]);
  });
  check("停權的公司也能退；客戶和營運同時按，只有一個成功", async () => {
    const f = await firm(w), a = await paid(w, f), b = await paid(w, f, HOUR);
    const both = await Promise.all([settle(refund(w.sean, a.no)), settle(as(f.admin, (q) => q("select iv.pay_refund($1, now())", [a.id]), w.app))]);
    assert.deepEqual(both.map((r) => r.error?.message ?? "ok").sort(), ["ok", "refund_state"]);
    assert.equal(await f.sum(), 20);
    await company(w.sean, f.tax, false);
    await refund(w.sean, b.no);
    assert.equal(await f.sum(), 0);
  });
  check("客戶自己退的規則沒有變：別家公司、不是管理員、停權的都不行；管理員可以", async () => {
    const f = await firm(w), g = await firm(w), a = await paid(w, f);
    const own = (who: Firm["admin"]) => as(who, (q) => q("select status, closings from iv.pay_refund($1, now())", [a.id]), w.app);
    const why = async (who: Firm["admin"]) => (await as(who, (q) => q("select iv.pay_refund_block($1, now()) as x", [a.id]), w.app))[0]!.x;
    for (const who of [f.lead, f.iv, { me: g.admin.me, tenant: f.tenant }]) { await refused(own(who), "forbidden"); assert.equal(await why(who), "forbidden"); }
    await refused(own(g.admin), "not_found");
    assert.deepEqual([await why(g.admin), await why(f.admin)], ["not_found", null]);
    assert.deepEqual(await own(f.admin), [{ status: "refunding", closings: [] }]);
    assert.notEqual((await order(w, a.id)).tried_at, null, "客戶自己退的當場就送");
  });
});

describe("停用與恢復", () => {
  check("公司：一停用，每個成員、桌面 App 馬上進不去；資料一筆不少；恢復後照舊", async () => {
    const f = await firm(w, 3), other = await firm(w), token = randomUUID();
    await f.planned();
    await w.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, iv.hash($3))", [f.tenant, f.iv.me, token]);
    const app = async () => (await as({ me: null, tenant: null }, (q) => q("select account_id from iv.device($1)", [token]), w.app)).length;
    const size = async () => (await w.sys("select (select count(*) from iv.jobs where tenant_id = $1) + (select count(*) from iv.candidates where tenant_id = $1) + (select count(*) from iv.interviews where tenant_id = $1) + (select count(*) from iv.memberships where tenant_id = $1 and active) + (select count(*) from iv.quota_ledger where tenant_id = $1) as n", [f.tenant]))[0]!.n;
    const all = [f.admin, f.lead, f.other, f.onJob], before = await size();
    for (const who of all) assert.ok((await sees(who)) > 0);
    assert.equal(await app(), 1);
    await company(w.sean, f.tax, false);
    for (const who of all) assert.equal(await sees(who), 0, "停用後還看得到");
    assert.equal(await app(), 0);
    assert.deepEqual(await as(f.admin, (q) => q("select * from iv.my_tenants()"), w.app), []);
    assert.equal(await size(), before, "資料不能少");
    assert.ok((await sees(other.admin)) > 0, "別家不受影響");
    await no(company(w.sean, f.tax, false), "ops_same");
    await company(w.amy, f.tenant, true);
    for (const who of all) assert.ok((await sees(who)) > 0);
    await no(company(w.sean, f.tax, true), "ops_same");
    await no(company(w.sean, "00000000", false), "not_found");
    assert.deepEqual((await w.sys("select actor, detail from iv.audit where tenant_id = $1 and action = 'tenants.ops'", [f.tenant])).length, 2, "公司自己的稽核也看得到");
  });
  check("成員：只停這一個人；公司的管理員不能自己打開；恢復回到停用前的樣子", async () => {
    const f = await firm(w), key = `${f.tax}/${f.lead.me}`, row = async () => (await w.sys("select active from iv.memberships where tenant_id = $1 and account_id = $2", [f.tenant, f.lead.me]))[0]!.active;
    await member(w.sean, key, false);
    assert.equal(await sees(f.lead), 0);
    assert.ok((await sees(f.admin)) > 0);
    const byAdmin = (active: boolean) => as(f.admin, (q) => q("update iv.memberships set active = $3, name = '改名' where tenant_id = $1 and account_id = $2", [f.tenant, f.lead.me, active]), w.app);
    await no(byAdmin(true), "member_stopped");
    await byAdmin(false);
    assert.equal(await row(), false);
    await no(member(w.sean, key, false), "ops_same");
    await no(act(w.sean, "company", f.tax, "ops_people($1, $2)", [key], null), "ops_run");
    assert.equal((await act(w.sean, "company", f.tax, "ops_people($1, $2)", [f.tax], null)).find((x) => x.account === f.lead.me)!.stopped, true);
    await member(w.sean, key, true);
    assert.equal(await row(), true);
    assert.ok((await sees(f.lead)) > 0);
    await no(member(w.sean, key, true), "ops_same");
    // 公司自己先停用的，營運停了又恢復，還是停用
    await byAdmin(false);
    await member(w.sean, key, false);
    await member(w.sean, key, true);
    assert.equal(await row(), false);
    await byAdmin(true);
    assert.equal(await row(), true, "營運放手之後，公司自己可以打開");
  });
  check("唯一的管理員不能停；別家公司的人對不上；同一個人在別家公司照常", async () => {
    const f = await firm(w), g = await firm(w);
    await no(member(w.sean, `${f.tax}/${f.admin.me}`, false), "last_admin");
    await no(member(w.sean, `${f.tax}/${g.admin.me}`, false), "not_found");
    assert.ok((await sees(f.admin)) > 0);
    await w.sys("insert into iv.memberships (tenant_id, account_id, email, name, is_admin) select $1, account_id, email, name, true from iv.memberships where tenant_id = $2 and account_id = $3", [g.tenant, f.tenant, f.lead.me]);
    await member(w.sean, `${f.tax}/${f.lead.me}`, false);
    assert.equal(await sees(f.lead), 0);
    assert.ok((await sees({ me: f.lead.me, tenant: g.tenant })) > 0);
  });
});

describe("AI 費用", () => {
  check("每家公司、每日加總，只有數字與公司代號；日期範圍兩頭都算，最多 92 天", async () => {
    const f = await firm(w), g = await firm(w), put = (t: string, day: string, n: number, purpose = "score") => w.sys("insert into iv.ai_usage (tenant_id, day, purpose, micro_usd) values ($1, $2, $3, $4)", [t, day, purpose, n]);
    for (const [t, d, n] of [[f.tenant, "2025-01-01", 100], [f.tenant, "2025-01-01", 23], [f.tenant, "2025-01-31", 5], [g.tenant, "2025-01-01", 7], [g.tenant, "2025-02-01", 999]] as const) await put(t, d, n);
    const cost = (from: string, to: string) => act(w.sean, "ai-cost", `${from}..${to}`, "ops_ai_cost($1, $2, $3)", [from, to], null);
    const rows = await cost("2025-01-01", "2025-01-31");
    assert.deepEqual(rows.map((r) => [r.company, Number(r.micro_usd), Number(r.calls)]), [[f.tenant, 123, 2], [g.tenant, 7, 1], [f.tenant, 5, 1]]);
    assert.deepEqual(Object.keys(rows[0]!).sort(), ["calls", "company", "day", "micro_usd"]);
    assert.equal((await cost("2025-01-01", "2025-04-02")).length, 4);
    for (const [a, b] of [["2025-01-01", "2025-04-03"], ["2025-01-02", "2025-01-01"]] as const) await no(cost(a, b), "bad_range");
  });
});

test("回復檔：套用再回復，函式、欄位、權限、觸發器和原本一模一樣；有操作紀錄就拒絕", { timeout: 60_000 }, async () => {
  w.need();
  const on = await localDb(), run = (sql: string) => on.tx(async (q) => { for (const part of split(sql)) await q(part); });
  const shape = async () => JSON.stringify(await on.tx((q) => q(`select 'f' as k, p.oid::regprocedure::text as n, pg_get_functiondef(p.oid) || coalesce(p.proacl::text, '') as d from pg_proc p where p.pronamespace = 'iv'::regnamespace
    union all select 'c', c.relname || '.' || a.attname, format_type(a.atttypid, a.atttypmod) || a.attnotnull || coalesce(a.attacl::text, '') from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'iv'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
    union all select 't', t.tgrelid::regclass::text || t.tgname, pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'iv'::regnamespace and not t.tgisinternal
    union all select 'r', relname, relacl::text from pg_class where relnamespace = 'iv'::regnamespace and relkind = 'r' order by 1, 2`)));
  try {
    const up = readFileSync(sqlFile("0011_ops.sql"), "utf8"), down = readFileSync(sqlFile("rollback/0011_ops.sql"), "utf8");
    await run(down);
    const without = await shape();
    assert.ok(!/ops_begin|ops_switches|switch_on|ops_was_active|iv\.alert/.test(without), "還有 0011 的東西");
    await run(up);
    const with11 = await shape();
    await run(down);
    assert.equal(await shape(), without);
    await run(up);
    await on.tx((q) => q("select iv.ops_begin('status', null, null)"));
    await assert.rejects(run(down), /ops_log_exist/);
    assert.equal(await shape(), with11);
  } finally { await on.end(); }
});
/** PGlite 一次只收一句：照分號切開，$$ 裡的不切。 */
function split(sql: string): string[] {
  const out: string[] = [];
  let now = "", inside = false;
  for (const line of sql.split("\n")) {
    if (!inside && /^\s*--/.test(line)) continue;
    now += `${line}\n`;
    if ((line.match(/\$\$/g)?.length ?? 0) % 2) inside = !inside;
    if (!inside && /;\s*(--.*)?$/.test(line)) { out.push(now); now = ""; }
  }
  return out;
}
