// 錯誤通知在回應送出之後也要做完：每一次都登記給平台等；連平台記錄都要有一行只有代碼的。約定見 CONTRACT.md「錯誤通知」。
// 平台與 Next 的要求環境是替身，資料庫是真的 Postgres；不寄信、不連外。
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type * as Alert from "../core/alert.ts";
import type { Db } from "../core/db.ts";
import { codeOf, UserError } from "../core/errors.ts";
import { ops } from "../scripts/ops.ts";
import { failing, firm, HOUR, log, openOps, order, paid, type World } from "./ops-kit.ts";
import { ENV, payModule } from "./pay-kit.ts";

// Next 啟動時會先放好這個，after() 才認得是哪一個要求；要在載入 Next 與 core/alert.ts 之前
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;
const { workAsyncStorage } = await import("next/dist/server/app-render/work-async-storage.external.js");
const { workUnitAsyncStorage } = await import("next/dist/server/app-render/work-unit-async-storage.external.js");
const alert: typeof Alert = await import("../core/alert.ts"), { aiWith } = await import("../core/ai.ts");

const PLATFORM = Symbol.for("@next/request-context"), holder = globalThis as unknown as Record<symbol, unknown>;
let w: World;
const said: string[] = [], real = console.error;
before(async () => { w = await openOps(); w.need(); console.error = (...a: unknown[]) => { said.push(a.join(" ")); }; }, { timeout: 60_000 });
after(async () => { console.error = real; await w?.close(); });
afterEach(async () => { delete holder[PLATFORM]; await alert.idle(); alert.use(null); });

const rows = () => w.sys("select code, count, orders from iv.alerts order by code");
/** 每次 0.1 秒才寫得完的資料庫：回應早就送出了。 */
const slow = (): Db => ({ end: async () => {}, tx: async (run) => { await new Promise((r) => setTimeout(r, 100)); return w.app.tx(run); } });
async function start(more: Partial<Alert.Alerts> = {}) {
  await w.sys("delete from iv.alerts");
  said.length = 0;
  const sender = alert.fakeSender();
  alert.use({ to: "ops@example.com", sender, on: slow(), now: Date.now, wait: 1000, ...more });
  return sender;
}
/** 在一個要求裡執行：回傳登記給 after() 的工作。 */
function inRequest(f: () => void): Promise<unknown>[] {
  const jobs: Promise<unknown>[] = [];
  workAsyncStorage.run({ afterContext: { after: (job: Promise<unknown>) => jobs.push(job) } } as never, () => workUnitAsyncStorage.run({ type: "request" } as never, f));
  return jobs;
}

test("要求裡的錯誤：馬上回去，工作登記給 after()；平台等完時已經寫進資料庫，也寄了", { timeout: 30_000 }, async () => {
  const sender = await start(), from = Date.now();
  const jobs = inRequest(() => { codeOf(new TypeError("x")); void alert.tell("ai_failed"); codeOf(new UserError("forbidden")); });
  assert.ok(Date.now() - from < 80, "使用者在等通知");
  assert.equal(jobs.length, 2, "兩個錯誤各登記一次；規則拒絕的不算");
  assert.deepEqual(await rows(), []);
  await Promise.all(jobs);
  assert.deepEqual((await rows()).map((r) => r.code), ["ai_failed", "db_error"]);
  assert.ok(sender.mails.length > 0);
});
test("先寫進資料庫才寄信：寄信卡住時，次數已經在資料庫裡", { timeout: 30_000 }, async () => {
  const kept: number[] = [];
  await start({ sender: { send: async () => { kept.push(...(await rows()).map((r) => r.count as number)); await new Promise(() => {}); } } });
  await Promise.all(inRequest(() => void alert.tell("ai_failed")));
  assert.deepEqual(kept, [1]);
  assert.deepEqual((await rows()).map((r) => r.count), [1], "沒寄成的留給排程");
});
test("Next 已經不給用 after() 的地方（onRequestError）：改請平台等；平台出錯也不影響網站", { timeout: 30_000 }, async () => {
  await start({ sender: null });
  const jobs: Promise<unknown>[] = [];
  holder[PLATFORM] = { get: () => ({ waitUntil: (p: Promise<unknown>) => jobs.push(p) }) };
  void alert.tell("page_error");
  assert.equal(jobs.length, 1);
  await jobs[0];
  assert.deepEqual((await rows()).map((r) => [r.code, r.count]), [["page_error", 1]]);
  holder[PLATFORM] = { get: () => { throw new Error("虛構秘密"); } };
  await alert.tell("page_error");
  delete holder[PLATFORM];
  await alert.tell("page_error"); // 完全沒有要求的環境：排程腳本與檢查
  assert.equal((await rows())[0]!.count, 3);
  assert.ok(!said.join().includes("虛構秘密"));
});
test("平台記錄各有一行只有代碼的：AI 沒成功、排程停了還有人下單", { timeout: 30_000 }, async () => {
  await start({ sender: null });
  const f = await firm(w), schema = { json: { type: "object", properties: {} }, parse: () => { throw new Error("應徵者說的話"); } };
  await assert.rejects(aiWith(async () => ({}), w.app).ask({ who: f.lead, purpose: "standard", system: "s", material: [], schema }));
  assert.deepEqual(said, ["[ai] ai_failed"]);
  said.length = 0;
  await w.sys("update iv.pay_state set swept_at = null");
  await w.owner.tx((q) => q("grant iv_pay to current_user with inherit false, set true"));
  const m = await payModule(), sys: Db = { end: async () => {}, tx: (run) => w.owner.tx(async (q) => { await q("set local role iv_pay"); return run(q); }) };
  assert.deepEqual(await m.buy({ on: w.app, sys, config: m.payConfig(ENV), fetch: (async () => { throw new Error("no"); }) as typeof fetch, now: Date.now, sales: true, wrong: null }, f.admin, { plan: "pack20", carrier: "ecpay" }), { ok: false, code: "pay_stopped" });
  assert.deepEqual(said, ["[pay] sweep_stopped"]);
});
test("資料庫壞掉、又沒有寄送服務：記在記憶體的，資料庫好了之後補記，次數與訂單編號不少，也只補一次", { timeout: 30_000 }, async () => {
  const f = await firm(w), one = await paid(w, f), two = await paid(w, f);
  let on = failing(w.app, /./), at = Date.now();
  await start({ sender: null, on: { end: async () => {}, tx: (run) => on.tx(run) }, now: () => at });
  for (const no of [one.no, two.no, one.no]) await alert.tell("pay_error", no);
  assert.deepEqual(await rows(), []);
  on = w.app;
  at += HOUR;
  await alert.flush();
  await alert.flush();
  assert.deepEqual((await rows()).map((r) => [r.code, r.count, [...r.orders].sort()]), [["db_down", 3, []], ["pay_error", 3, [one.no, two.no].sort()]]);
});
test("只看會改什麼：真的做一次再取消，訂單、場次、通知都沒變，也沒有連出去", { timeout: 30_000 }, async () => {
  const sender = await start(), f = await firm(w), o = await paid(w, f), web = globalThis.fetch;
  const state = async () => JSON.stringify([await order(w, o.id), await w.sys("select * from iv.quota_ledger where tenant_id = $1 order by id", [f.tenant]), await w.sys("select * from iv.pay_invoices where order_id = $1", [o.id]), await w.sys("select stopped from iv.ops_switches order by name"), await rows()]);
  const was = await state();
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("no"); }) as typeof fetch;
  try {
    for (const args of [["refund", o.no], ["company-stop", f.tax], ["ai", "stop"], ["invoice-ecpay", o.no]]) {
      const n = (await log(w)).length, lines: string[] = [];
      assert.equal(await ops([...args, "--reason", "other"], { on: w.sean, say: (l) => lines.push(l) }), 0, lines.join("\n"));
      assert.match(lines.join("\n"), /還沒有做/);
      assert.deepEqual((await log(w)).slice(n).map((r) => r.code), [null, "preview"]);
    }
  } finally { globalThis.fetch = web; }
  assert.equal(await state(), was);
  assert.deepEqual([calls, sender.mails.length], [0, 0]);
});
test("頁面打不開：平台記錄剛好一行 [page] page_error，沒有錯誤內容與網址；通知寫不進資料庫也有；不是 nodejs 不印", { timeout: 30_000 }, async () => {
  const { onRequestError } = (await import("../instrumentation.ts")) as unknown as { onRequestError: (...a: unknown[]) => Promise<void> };
  const { log: out, warn } = console, was = process.env.NEXT_RUNTIME;
  const open = async (runtime: string | undefined, more: Partial<Alert.Alerts> = {}) => {
    await start({ sender: null, ...more });
    if (runtime === undefined) delete process.env.NEXT_RUNTIME; else process.env.NEXT_RUNTIME = runtime;
    await onRequestError(new Error("虛構秘密王小明"), { path: "/c/secret-token" }, { routePath: "/c/[token]" });
    await alert.idle();
    for (const secret of ["虛構秘密", "王小明", "secret-token", "/c/"]) assert.ok(!said.join("\n").includes(secret), `記錄裡有 ${secret}`);
    return [...said];
  };
  console.log = console.warn = console.error;
  try {
    assert.deepEqual(await open("nodejs"), ["[page] page_error"]);
    assert.deepEqual((await rows()).map((r) => [r.code, r.count]), [["page_error", 1]]);
    const dead: Db = { end: async () => {}, tx: async () => { throw new Error("connection lost to 虛構秘密"); } };
    assert.deepEqual((await open("nodejs", { on: dead })).filter((x) => x.includes("page_error")), ["[page] page_error"], "通知寫不進資料庫時");
    for (const runtime of ["edge", undefined]) assert.deepEqual(await open(runtime), [], String(runtime));
  } finally {
    Object.assign(console, { log: out, warn });
    if (was === undefined) delete process.env.NEXT_RUNTIME; else process.env.NEXT_RUNTIME = was;
  }
});
