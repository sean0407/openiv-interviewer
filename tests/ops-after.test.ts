// PB4：回應送出之後，錯誤通知仍然寫得完，而且不拖慢回應；平台的記錄只有固定代碼。約定見 CONTRACT.md「錯誤通知」。寫功能的人不能改 tests/ops*。
// 這裡假裝平台：回應一送出就停掉程序，只等 after()（或它底下的 waitUntil）登記過的工作。真的平台要在上線時另外看一次。
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import { inspect } from "node:util";
import type { Db } from "../core/db.ts";
import { clean, firm, openOps, part, type World } from "./ops-kit.ts";

/** scope：request 是在要求裡；error 是網址自己丟錯之後（這時 after() 不能用，只剩 waitUntil）；null 是排程腳本，兩個都沒有。 */
type Platform = { scope: "request" | "error" | null; held: Promise<unknown>[] };
const g = globalThis as unknown as { afterStub: Platform } & Record<symbol, unknown>;
g.afterStub = { scope: null, held: [] };
const STUB = `export function after(task) {
  const p = globalThis.afterStub;
  if (p.scope !== "request") throw new Error("after was called outside a request scope");
  p.held.push(typeof task === "function" ? new Promise((r) => setTimeout(r, 0)).then(task) : task);
}`;
registerHooks({ resolve: (name, context, next) => (/^next\/server(\.js)?$/.test(name) ? { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true } : next(name, context)) });
g[Symbol.for("@next/request-context")] = { get: () => (g.afterStub.scope ? { waitUntil: (p: Promise<unknown>) => { g.afterStub.held.push(p); } } : undefined) };

type Fake = { send(m: unknown): Promise<void>; mode: "ok" | "fail" | "hang"; mails: unknown[] };
type Mod = { fakeSender(): Fake; use(a: { to: string | null; sender: Fake | null; on: Db; now: () => number; wait?: number } | null): void; tell(code: string, no?: string): Promise<void>; idle(): Promise<void> };
let w: World, m: Mod;
const said: string[] = [], real = { error: console.error, warn: console.warn, log: console.log };
before(async () => {
  w = await openOps(); m = await part<Mod>("core/alert.ts", "fakeSender", "use", "tell", "idle");
  for (const k of ["error", "warn", "log"] as const) console[k] = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 9 }))).join(" ")); };
}, { timeout: 60_000 });
after(async () => { Object.assign(console, real); m?.use(null); await w?.close(); });
beforeEach(async () => { w.need(); await w.sys("delete from iv.alerts"); said.length = 0; });
const counts = async () => Object.fromEntries((await w.sys("select code, count from iv.alerts order by code")).map((r) => [r.code, r.count]));

/** 送出回應：run 做完時，通知用的資料庫還卡著。之後只等平台登記過的，不叫 idle()。 */
async function respond(scope: "request" | "error", run: () => Promise<unknown>) {
  let free!: () => void, opened = 0;
  const gate = new Promise<void>((r) => { free = r; }), p = (g.afterStub = { scope, held: [] } as Platform);
  m.use({ to: "ops@example.com", sender: null, on: { end: async () => {}, tx: async (f) => { opened++; await gate; return w.app.tx(f); } }, now: Date.now, wait: 8000 });
  let took: number, early: Record<string, number>;
  try {
    const from = Date.now();
    await run();
    took = Date.now() - from;
    p.scope = null; // 回應送出了
    early = await counts();
  } finally { free(); }
  const n = p.held.length;
  await Promise.all(p.held);
  const rows = await counts(), left = await Promise.race([m.idle().then(() => false), new Promise((r) => setTimeout(r, 0, true))]);
  return { took, early, held: n, rows, left, opened };
}
const lead = async () => (await firm(w)).lead;
const failAi = async (on: Db = w.app, spend = 0) => {
  const { aiWith } = await import("../core/ai.ts"), who = await lead();
  return () => aiWith(async (_c, pay) => { pay(spend); return { text: "應徵者說的秘密" }; }, on)
    .ask({ who, purpose: "standard", system: "系統秘密", material: [], schema: { json: { type: "object", properties: {} }, parse: () => { throw new Error("應徵者說的秘密 ming@example.com"); } } }).then(() => assert.fail("沒有測到"), () => {});
};
const lateOrder = async () => {
  const { ENV, payModule } = await import("./pay-kit.ts"), pay = await payModule(), f = await firm(w);
  await w.sys("update iv.pay_state set swept_at = null");
  const none: Db = { end: async () => {}, tx: async () => assert.fail("還沒下單就不該用到收款的連線") };
  return { f, run: async () => assert.deepEqual(await pay.buy({ on: w.app, sys: none, config: pay.payConfig(ENV), fetch: (async () => { throw new Error("虛構秘密"); }) as typeof fetch, now: Date.now, sales: true, wrong: null }, f.admin, { plan: "pack20", carrier: "ecpay" }), { ok: false, code: "pay_stopped" }) };
};

describe("回應送出之後", () => {
  const boom = (code: string) => Object.assign(new Error("虛構秘密 ming@example.com"), { code });
  const ways: [string, string, "request" | "error", () => Promise<() => Promise<unknown>>][] = [
    ["資料庫連不上", "db_down", "request", async () => { const { codeOf } = await import("../core/errors.ts"); return async () => codeOf(boom("57P01")); }],
    ["資料庫出錯", "db_error", "request", async () => { const { codeOf } = await import("../core/errors.ts"); return async () => codeOf(boom("22P02")); }],
    ["AI 兩次都失敗", "ai_failed", "request", () => failAi()],
    ["驗證信沒寄出", "mail_failed", "request", async () => {
      const s = await import("../core/signup.ts"), { mailTo, taxId } = await import("./signup-kit.ts");
      return async () => assert.ok((await s.start({ mailer: { send: async () => { throw new Error("no"); } }, limits: { hit: () => true }, ip: null, on: w.app }, { company: "虛構秘密公司", tax: taxId(), email: mailTo(), name: "王小明" })).ok);
    }],
    ["排程停了還有人下單", "sweep_stopped", "request", async () => (await lateOrder()).run],
    ["有一頁打不開", "page_error", "error", async () => {
      const { onRequestError } = await part<{ onRequestError: (...a: unknown[]) => Promise<void> }>("instrumentation.ts", "onRequestError");
      return async () => {
        process.env.NEXT_RUNTIME = "nodejs";
        try { await onRequestError(new Error("王小明"), { path: "/c/secret-token" }, {}); } finally { delete process.env.NEXT_RUNTIME; }
      };
    }]
  ];
  for (const [what, code, scope, make] of ways) test(`${what}（${code}）：不等通知就回應；程序在回應後停掉，通知也已經交給平台等到寫完`, { timeout: 60_000 }, async () => {
    const r = await respond(scope, await make());
    assert.ok(r.opened > 0, "沒有測到：通知沒有用到資料庫");
    assert.deepEqual(r.early, {}, "沒有測到：回應之前就寫好了");
    assert.ok(r.took < 3000, `回應等了通知 ${r.took} 毫秒`);
    assert.ok(r.held > 0, "沒有交給平台，回應之後就停掉了");
    assert.deepEqual(r.rows, { [code]: 1 }, "平台等的那幾件做完了，通知還沒寫進資料庫");
    assert.equal(r.left, false, "還有沒交給平台的工作");
  });

  test("寄送服務卡住：次數先寫進資料庫，平台也不會一直等", { timeout: 60_000 }, async () => {
    const sender = m.fakeSender(), p = (g.afterStub = { scope: "request", held: [] } as Platform);
    sender.mode = "hang";
    m.use({ to: "ops@example.com", sender, on: w.app, now: Date.now, wait: 300 });
    const from = Date.now();
    void m.tell("db_error");
    p.scope = null;
    assert.ok(p.held.length > 0);
    await Promise.all(p.held);
    assert.ok(Date.now() - from < 3000, "平台等太久");
    assert.deepEqual(await counts(), { db_error: 1 });
  });
  test("不在要求裡（排程腳本）：不出錯、照樣記，也不多印東西", { timeout: 60_000 }, async () => {
    g.afterStub = { scope: null, held: [] };
    m.use({ to: null, sender: null, on: w.app, now: Date.now });
    await m.tell("db_error");
    assert.deepEqual([await counts(), said], [{ db_error: 1 }, []]);
  });
});

describe("平台的記錄", () => {
  /** 通知的資料庫整個壞掉：記錄是最後的依據。 */
  const dead = () => { g.afterStub = { scope: "request", held: [] }; m.use({ to: null, sender: null, on: { end: async () => {}, tx: async () => { throw new Error("connection lost to 虛構秘密"); } }, now: Date.now, wait: 300 }); };
  const only = (code: string) => {
    const mine = said.filter((x) => x.includes(code));
    assert.equal(mine.length, 1, `要剛好一行：${JSON.stringify(said)}`);
    assert.match(mine[0]!, new RegExp(`^\\[[a-z]+\\] ${code}$`), "只能有固定的字與代碼");
  };
  test("AI 失敗：通知寫不進去時，記錄裡也剛好有一行 ai_failed，沒有題目、回答與錯誤內容", { timeout: 60_000 }, async () => {
    const run = await failAi();
    dead();
    await run();
    await m.idle();
    only("ai_failed");
    clean("記錄", said, ["秘密", "ming@", "connection lost", "系統"]);
  });
  test("排程停了：記錄裡剛好有一行 sweep_stopped，沒有公司與訂單內容", { timeout: 60_000 }, async () => {
    const { f, run } = await lateOrder();
    dead();
    await run();
    await m.idle();
    only("sweep_stopped");
    clean("記錄", said, ["秘密", ...f.secrets]);
  });
  test("成功、取消、到上限的不印", { timeout: 60_000 }, async () => {
    const { aiWith } = await import("../core/ai.ts"), who = await lead();
    dead();
    const ask = (signal?: AbortSignal) => aiWith(async (_c, pay) => { pay(1); return {}; }, w.app).ask({ who, purpose: "standard", system: "s", material: [], schema: { json: { type: "object", properties: {} }, parse: () => "好" }, signal });
    await ask();
    await ask(AbortSignal.abort()).catch(() => {});
    await w.sys("update iv.tenants set ai_limit_micro_usd = 0 where id = $1", [who.tenant]);
    await ask().then(() => assert.fail("沒有測到"), () => {});
    assert.deepEqual(said.filter((x) => x.includes("ai_failed")), []);
  });
});
