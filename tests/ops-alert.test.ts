// PB4 錯誤通知（core/alert.ts）：內容、合併、送不出去、接在哪些地方。約定見 CONTRACT.md「營運工具」。寫功能的人不能改 tests/ops*。
// 用真的 Postgres 與網站身分；寄送是替身，不會寄出任何信。
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { inspect } from "node:util";
import { AiOff, aiWith } from "../core/ai.ts";
import type { Db } from "../core/db.ts";
import { codeOf, messageOf, UserError } from "../core/errors.ts";
import * as s from "../core/signup.ts";
import { jobDb } from "./closing-kit.ts";
import { act, clean, failing, firm, HOUR, openOps, paid, part, stop, type World } from "./ops-kit.ts";
import { ENV, payModule } from "./pay-kit.ts";
import { mailTo, taxId } from "./signup-kit.ts";

type Mail = { to: string; subject: string; text: string };
type Fake = { send(m: Mail): Promise<void>; mails: Mail[]; mode: "ok" | "fail" | "hang" };
type Alerts = { to: string | null; sender: { send(m: Mail): Promise<void> } | null; on: Db; now: () => number; wait?: number };
type Mod = { fakeSender(): Fake; setup(env: Record<string, string | undefined>): { to: string | null; wrong: string | null }; use(a: Alerts | null): void; tell(code: string, no?: string): Promise<void>; flush(): Promise<void>; idle(): Promise<void> };
const mod = () => part<Mod>("core/alert.ts", "fakeSender", "setup", "use", "tell", "flush", "idle");
const TO = "ops@example.com", MIN = 60_000;

let w: World;
/** 這段時間程式印出來的 */
const said: string[] = [];
const real = console.error;
before(async () => { w = await openOps(); console.error = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 9 }))).join(" ")); }; }, { timeout: 60_000 });
after(async () => { console.error = real; await w?.close(); });
afterEach(async () => { try { const m = await mod(); await m.idle(); m.use(null); } catch { /* 還沒有這個檔 */ } });

/** 全新的通知：時鐘可以往後撥。 */
async function box(more: Partial<Alerts> = {}) {
  w.need();
  const m = await mod(), sender = m.fakeSender();
  await w.sys("delete from iv.alerts");
  said.length = 0;
  let at = Date.parse("2027-03-03T04:05:00Z"); // 台灣 12:05
  m.use({ to: TO, sender, on: w.app, now: () => at, wait: 300, ...more });
  return { m, sender, mails: sender.mails, later: (ms: number) => { at += ms; }, rows: () => w.sys("select code, count, orders, sent_at from iv.alerts order by code"), counts: async () => Object.fromEntries((await w.sys("select code, count from iv.alerts order by code")).map((r) => [r.code, r.count])) };
}
type Box = Awaited<ReturnType<typeof box>>;
const check = (name: string, f: (b: Box) => Promise<void>, more: Partial<Alerts> = {}) => test(name, { timeout: 60_000 }, async () => { const b = await box(more); await f(b); });
/** 代碼有沒有記到；接線的檢查用。 */
const got = async (b: Box, want: Record<string, number>) => { await b.m.idle(); assert.deepEqual(await b.counts(), want); };

describe("內容與合併", () => {
  check("第一次馬上寄一封：收件人從設定來，只有代碼、說明、次數、時間與訂單編號", async (b) => {
    const f = await firm(w), o = await paid(w, f);
    await b.m.tell("pay_error", o.no);
    assert.equal(b.mails.length, 1);
    const [m] = b.mails;
    assert.equal(m!.to, TO);
    for (const x of ["pay_error", o.no, "1", "2027-03-03", "12:05"]) assert.ok(m!.text.includes(x), `信裡沒有 ${x}：${m!.text}`);
    assert.match(m!.subject, /^OpenSaid 網站有錯誤：/);
    assert.match(`${m!.subject}${m!.text}`, /[一-鿿]{4,}/, "要有看得懂的說明");
    clean("通知", b.mails, f.secrets);
  });
  check("不認得的代碼記成 other；資料庫裡沒有的訂單編號丟掉：姓名、Email、錯誤原文進不了信與資料庫", async (b) => {
    const dirty = ["王小明", "ming@example.com", "他說前公司老闆很兇", `IV${"0".repeat(18)}`];
    for (const x of dirty) { await b.m.tell(x, x); b.later(HOUR); await b.m.tell("db_error", x); b.later(HOUR); }
    await b.m.tell("__proto__");
    await b.m.tell(undefined as unknown as string, { a: 1 } as unknown as string);
    assert.deepEqual((await b.rows()).map((r) => [r.code, r.orders]), [["db_error", []], ["other", []]]);
    assert.ok(b.mails.length >= 2);
    clean("通知、資料庫與記錄", [b.mails, await b.rows(), said], dirty);
  });
  check("同一種錯誤一小時只寄一封；滿一小時再寄，寫這段時間的總數與所有訂單", async (b) => {
    const f = await firm(w), one = await paid(w, f), two = await paid(w, f);
    await b.m.tell("pay_error", one.no);
    for (let i = 0; i < 30; i++) { b.later(MIN); await b.m.tell("pay_error", i % 2 ? one.no : two.no); }
    assert.equal(b.mails.length, 1, "洗版了");
    b.later(HOUR - 31 * MIN);
    await b.m.flush();
    assert.equal(b.mails.length, 1, "還沒滿一小時");
    b.later(MIN);
    await b.m.flush();
    assert.equal(b.mails.length, 2);
    for (const x of ["30", one.no, two.no]) assert.ok(b.mails[1]!.text.includes(x), `第二封沒有 ${x}：${b.mails[1]!.text}`);
    b.later(3 * HOUR);
    await b.m.flush();
    assert.equal(b.mails.length, 2, "沒有新的錯誤就不寄");
    await b.m.tell("pay_error");
    assert.equal(b.mails.length, 3);
  });
  check("不同的錯誤各自算；排程一次領到好幾種，寫成一封", async (b) => {
    await b.m.tell("ai_failed");
    await b.m.tell("mail_failed");
    assert.equal(b.mails.length, 2);
    for (let i = 0; i < 3; i++) { await b.m.tell("ai_failed"); await b.m.tell("mail_failed"); }
    b.later(HOUR);
    await b.m.flush();
    assert.equal(b.mails.length, 3);
    for (const x of ["ai_failed", "mail_failed"]) assert.ok(b.mails[2]!.text.includes(x));
  });
  check("很多台同時出錯，也只寄一封，次數一個不少", async (b) => {
    await Promise.all(Array.from({ length: 20 }, () => b.m.tell("db_error")));
    assert.equal(b.mails.length, 1);
    b.later(HOUR);
    await b.m.flush();
    const n = b.mails.map((m) => Number(/次數\D*(\d+)/.exec(m.text)?.[1] ?? NaN));
    assert.equal(n.reduce((x, y) => x + y, 0), 20, `信裡要寫「次數」：${b.mails.map((m) => m.text).join("\n---\n")}`);
  }, { wait: 5000 });
  check("正在寄的時候又發生：那一次不會跟著被清掉", async (b) => {
    let go!: () => void;
    const gate = new Promise<void>((r) => { go = r; }), slow: Mail[] = [];
    b.m.use({ to: TO, sender: { send: async (m) => { slow.push(m); if (slow.length === 1) await gate; } }, on: w.app, now: () => Date.parse("2027-03-03T04:05:00Z"), wait: 5000 });
    const first = b.m.tell("db_error");
    while (!slow.length) await new Promise((r) => setTimeout(r, 5));
    await b.m.tell("db_error");
    go();
    await first;
    assert.deepEqual([slow.length, await b.counts()], [1, { db_error: 1 }]);
  });
});

describe("送不出去也不影響網站", () => {
  for (const mode of ["fail", "hang"] as const) check(`寄送服務${mode === "fail" ? "出錯" : "卡住"}：不丟錯、不等很久，次數留著，5 分鐘後再試，每次最多一封`, async (b) => {
    b.sender.mode = mode;
    const from = Date.now();
    await b.m.tell("db_error");
    assert.ok(Date.now() - from < 3000, "等太久");
    assert.deepEqual([b.mails.length, await b.counts()], [0, { db_error: 1 }]);
    assert.ok(said.some((x) => x.startsWith("[alert]")));
    b.sender.mode = "ok";
    await b.m.tell("db_error");
    assert.equal(b.mails.length, 0, "剛失敗過，不能每次都試");
    b.later(5 * MIN);
    await b.m.flush();
    assert.equal(b.mails.length, 1);
    assert.match(b.mails[0]!.text, /次數\D*2\b/);
    assert.deepEqual(await b.counts(), { db_error: 0 });
  });
  check("資料庫連不上：改記在記憶體，照樣寄、照樣合併，另外說資料庫連不上；連不上的原因不寫", async (b) => {
    let at = Date.parse("2027-03-03T04:05:00Z");
    b.m.use({ to: TO, sender: b.sender, on: failing(w.app, /./), now: () => at, wait: 300 });
    await b.m.tell("ai_failed", "王小明");
    for (let i = 0; i < 20; i++) await b.m.tell("ai_failed");
    assert.equal(b.mails.length, 1, "洗版了");
    for (const x of ["ai_failed", "db_down"]) assert.ok(b.mails[0]!.text.includes(x));
    at += HOUR;
    await b.m.tell("ai_failed");
    assert.equal(b.mails.length, 2);
    clean("通知與記錄", [b.mails, said], ["王小明", "虛構秘密", "connection lost"]);
  });
  check("資料庫卡住：也不會一直等", async (b) => {
    b.m.use({ to: TO, sender: b.sender, on: { end: async () => {}, tx: () => new Promise(() => {}) }, now: Date.now, wait: 200 });
    const from = Date.now();
    await b.m.tell("db_error");
    await b.m.flush();
    assert.ok(Date.now() - from < 3000);
    assert.equal(b.mails.length, 1);
  });
  check("同時一大堆錯誤：通知最多占用一條資料庫連線，次數與訂單編號一個不少，也不會說成資料庫壞掉", async (b) => {
    const f = await firm(w), one = await paid(w, f), two = await paid(w, f);
    let busy = 0, peak = 0;
    const on: Db = { end: async () => {}, tx: async (run) => { peak = Math.max(peak, ++busy); try { await new Promise((r) => setTimeout(r, 5)); return await w.app.tx(run); } finally { busy--; } } };
    let at = Date.parse("2027-03-03T04:05:00Z");
    b.m.use({ to: TO, sender: b.sender, on, now: () => at, wait: 5000 });
    await Promise.all(Array.from({ length: 30 }, (_, i) => b.m.tell("pay_error", i % 2 ? one.no : two.no)));
    await b.m.idle();
    assert.equal(peak, 1, "通知把連線占滿了");
    assert.equal(b.mails.length, 1, "洗版了");
    at += HOUR;
    await b.m.flush();
    const text = b.mails.map((m) => m.text).join("\n");
    assert.equal([...text.matchAll(/次數\D*(\d+)/g)].reduce((n, x) => n + Number(x[1]), 0), 30, text);
    for (const x of [one.no, two.no]) assert.ok(text.includes(x));
    assert.ok(!text.includes("db_down"), "資料庫沒有壞");
    assert.equal(peak, 1);
  });
  check("資料庫卡住時：逾時也不再開第二條，後面的記在記憶體照樣寄；好了之後又記進資料庫", async (b) => {
    let free!: () => void, opened = 0, closed = 0;
    const gate = new Promise<void>((r) => { free = r; });
    b.m.use({ to: TO, sender: b.sender, on: { end: async () => {}, tx: async (run) => { opened++; await gate; try { return await w.app.tx(run); } finally { closed++; } } }, now: Date.now, wait: 100 });
    try {
      await b.m.tell("ai_failed");
      const from = Date.now();
      await Promise.all(Array.from({ length: 20 }, () => b.m.tell("db_error")));
      await b.m.flush();
      assert.ok(Date.now() - from < 3000);
      assert.equal(opened, 1, `卡住時開了 ${opened} 條連線`);
      assert.ok(b.mails.some((m) => m.text.includes("ai_failed")) && b.mails.some((m) => m.text.includes("db_down")));
    } finally { free(); while (closed < opened) await new Promise((r) => setTimeout(r, 10)); }
    await b.m.tell("mail_failed");
    await b.m.idle();
    assert.ok((await b.rows()).some((r) => r.code === "mail_failed"), "資料庫好了還在用記憶體");
  });
  check("沒有收件人或還沒有寄送服務：照樣記次數，不寄；之後設好就寄得出來", async (b) => {
    for (const more of [{ to: null }, { sender: null }]) { b.m.use({ to: TO, sender: b.sender, on: w.app, now: Date.now, ...more }); await b.m.tell("db_error"); await b.m.flush(); }
    assert.deepEqual([b.mails.length, await b.counts()], [0, { db_error: 2 }]);
    b.m.use({ to: TO, sender: b.sender, on: w.app, now: Date.now });
    await b.m.flush();
    assert.equal(b.mails.length, 1);
  });
  check("沒有指定、又不是正式環境：什麼都不做", async (b) => {
    b.m.use(null);
    await b.m.tell("db_error");
    await b.m.flush();
    assert.deepEqual([b.mails.length, await b.counts()], [0, {}]);
  });
  check("設定：ALERT_TO 沒有或寫錯時是 null；寫錯只說變數名稱，不印出值", async (b) => {
    assert.deepEqual([b.m.setup({}), b.m.setup({ ALERT_TO: " ops@example.com " })], [{ to: null, wrong: null }, { to: TO, wrong: null }]);
    for (const bad of ["not-an-address", "a@example.com,b@example.com", "a@example.com\nBcc: c@example.com"]) {
      const r = b.m.setup({ ALERT_TO: bad });
      assert.equal(r.to, null);
      assert.match(r.wrong!, /ALERT_TO/);
      assert.ok(!r.wrong!.includes(bad) && !r.wrong!.includes("example.com"));
    }
  });
});

describe("接在哪些地方", () => {
  // 沒有寄送服務時次數不會歸零，才數得出來
  const count = { sender: null };
  check("使用者看到「暫時無法使用」時：連線類是 db_down，其他是 db_error；規則拒絕的不算", async (b) => {
    codeOf(Object.assign(new Error("王小明 connection"), { code: "ECONNREFUSED" }));
    codeOf(Object.assign(new Error("x"), { code: "57P01" }));
    codeOf(Object.assign(new Error("ming@example.com"), { code: "22P02" }));
    codeOf(new TypeError("x"));
    codeOf(new UserError("forbidden"));
    codeOf(Object.assign(new Error("last_admin"), { code: "P0001" }));
    await got(b, { db_down: 2, db_error: 2 });
    clean("通知", [b.mails, await b.rows()], ["王小明", "ming@"]);
  }, count);
  check("AI：兩次都失敗算一次；到上限、停止、取消不算；費用沒記到另外算", async (b) => {
    const f = await firm(w), schema = { json: { type: "object", properties: {} }, parse: () => { throw new Error("應徵者說的話"); } };
    const ask = (on: Db, spend = 0, signal?: AbortSignal) => aiWith(async (_c, pay) => { pay(spend); return {}; }, on).ask({ who: f.lead, purpose: "standard", system: "s", material: [], schema, signal }).catch((e: unknown) => e);
    assert.ok((await ask(w.app)) instanceof AiOff);
    await got(b, { ai_failed: 1 });
    await ask(w.app, 0, AbortSignal.abort());
    await stop(w, "ai");
    await ask(w.app);
    await stop(w, "ai", false);
    await got(b, { ai_failed: 1 });
    await ask(failing(w.app, /add_ai_usage/), 100);
    await got(b, { ai_failed: 2, ai_usage_lost: 2 });
    clean("等著通知的與記錄", [await b.rows(), said], ["應徵者說的話", ...f.secrets]);
  }, count);
  check("驗證信沒寄出：算一次；通知卡住時，申請的人不用等", async (b) => {
    const to = mailTo();
    b.m.use({ to: TO, sender: b.sender, on: w.app, now: Date.now, wait: 4000 });
    b.sender.mode = "hang";
    const from = Date.now(), r = await s.start({ mailer: { send: async () => { throw new Error("no"); } }, limits: { hit: () => true }, ip: null, on: w.app }, { company: "虛構秘密公司", tax: taxId(), email: to, name: "王小明" });
    assert.ok(r.ok && !r.sent);
    assert.ok(Date.now() - from < 2000, "使用者在等通知寄完");
    await got(b, { mail_failed: 1 });
    clean("通知與資料", [await b.rows(), said], [to, "虛構秘密公司", "王小明"]);
  });
  check("付款：卡住的每一筆各一次、帶訂單編號；綠界連不上是 pay_error；設定寫錯是 pay_config；排程停了還有人下單是 sweep_stopped", async (b) => {
    const m = await payModule(), f = await firm(w), a = await paid(w, f), c = await paid(w, f);
    const sys: Db = { end: async () => {}, tx: (run) => w.owner.tx(async (q) => { await q("set local role iv_pay"); return run(q); }) };
    await w.owner.tx((q) => q("grant iv_pay to current_user with inherit false, set true"));
    const d = { on: w.app, sys, config: m.payConfig(ENV), fetch: (async () => { throw new Error("虛構秘密"); }) as typeof fetch, now: Date.now, sales: true, wrong: null };
    await w.sys("update iv.pay_state set swept_at = null");
    const r = await m.buy(d, f.admin, { plan: "pack20", carrier: "ecpay" });
    assert.deepEqual(r, { ok: false, code: "pay_stopped" });
    await got(b, { sweep_stopped: 1 });
    // 兩筆退款都卡了三天
    for (const o of [a, c]) await act(w.sean, "refund", o.no, "ops_refund($1, $2)", [o.no]);
    await w.sys("update iv.pay_orders set refund_at = now() - interval '3 days' where id in ($1, $2)", [a.id, c.id]);
    const swept = await m.sweep(d);
    await b.m.idle();
    const rows = Object.fromEntries((await b.rows()).map((x) => [x.code, x]));
    assert.ok(rows.pay_error, "綠界連不上要通知");
    assert.deepEqual(new Set(swept.stuck.map((x) => x.trade_no)), new Set([a.no, c.no]));
    assert.deepEqual([rows.pay_stuck?.count, new Set(rows.pay_stuck?.orders)], [2, new Set([a.no, c.no])], "卡住的訂單編號沒有進通知");
    // 公司刪了才收到的錢：另一種代碼，不混在「退款或發票卡住」裡
    const g = await paid(w, f);
    await w.sys("update iv.pay_orders set gone_open = true where id = $1", [g.id]);
    await m.sweep(d); await b.m.idle();
    const gone = (await b.rows()).find((x) => x.code === "pay_deleted");
    assert.deepEqual([gone?.count, gone?.orders], [1, [g.no]], "刪除後收到的錢沒有自己的通知");
    await m.sweep({ ...d, config: null, wrong: "ECPAY_MODE" });
    await b.m.idle();
    assert.ok((await b.counts()).pay_config);
    clean("等著通知的", await b.rows(), [...f.secrets, "虛構秘密"]);
  }, count);
  check("頁面打不開：只記 page_error，不帶錯誤與網址", async (b) => {
    const { onRequestError } = await part<{ onRequestError: (...a: unknown[]) => Promise<void> }>("instrumentation.ts", "onRequestError");
    process.env.NEXT_RUNTIME = "nodejs";
    try { await onRequestError(new Error("王小明"), { path: "/c/secret-token" }, { routePath: "/c/[token]" }); await new Promise((r) => setTimeout(r, 50)); } finally { delete process.env.NEXT_RUNTIME; }
    await got(b, { page_error: 1 });
    clean("通知與記錄", [b.mails, said], ["王小明", "secret-token"]);
  }, count);
  check("排程每次最後把等著的寄出去；沒有開放付款也一樣，回覆不變", async (b) => {
    const { GET } = await part<{ GET: (r: Request) => Promise<Response> }>("app/pay/sweep/route.ts", "GET");
    await b.m.tell("db_error");
    await b.m.tell("db_error");
    b.later(HOUR);
    process.env.CRON_SECRET = "fake-cron-secret-0000-for-tests-only";
    process.env.IV_DATA = "memory://";
    const { db } = await import("../core/db.ts");
    try {
      assert.equal((await GET(new Request("http://localhost/pay/sweep"))).status, 401);
      assert.equal(b.mails.length, 1, "沒有密碼的不能觸發");
      const r = await GET(new Request("http://localhost/pay/sweep", { headers: { authorization: "Bearer fake-cron-secret-0000-for-tests-only" } }));
      assert.equal(b.mails.length, 2);
      assert.doesNotMatch(await r.text(), /alert|db_error/);
    } finally { delete process.env.CRON_SECRET; delete process.env.IV_DATA; await (await db()).end(); }
  });
  // 170 秒是 tests/pay-ops.test.ts 查過的上限；這裡量通知全部卡住時，這個網址另外要多久
  check("收款排程：綠界最慢、通知又全部卡住，加起來離平台強制停止還有 10 秒以上", async (b) => {
    const route = await part<{ GET: (r: Request) => Promise<Response>; maxDuration: number }>("app/pay/sweep/route.ts", "GET"), kept = globalThis as unknown as { ivDb?: Promise<Db> };
    b.sender.mode = "hang";
    b.m.use({ to: TO, sender: b.sender, on: { end: async () => {}, tx: () => new Promise(() => {}) }, now: Date.now });
    process.env.CRON_SECRET = "fake-cron-secret-0000-for-tests-only";
    kept.ivDb = Promise.resolve(w.app);
    try {
      void b.m.tell("db_error");
      const from = Date.now(), r = await route.GET(new Request("http://localhost/pay/sweep", { headers: { authorization: "Bearer fake-cron-secret-0000-for-tests-only" } })), took = Date.now() - from;
      assert.ok([200, 500].includes(r.status));
      assert.ok(170_000 + took + 10_000 <= route.maxDuration * 1000, `排程 170 秒加通知 ${Math.round(took / 1000)} 秒，maxDuration 只有 ${route.maxDuration} 秒`);
    } finally { delete process.env.CRON_SECRET; delete kept.ivDb; }
  });
  check("每天的結案排程最後也寄：回覆不變；沒有密碼的不能觸發；結案沒做成也寄；寄不出去時回覆照舊", async (b) => {
    const { GET } = await part<{ GET: (r: Request) => Promise<Response> }>("app/closing/sweep/route.ts", "GET"), kept = globalThis as unknown as { ivJob?: Promise<Db> };
    const call = async (key = "fake-job-secret-0000-for-tests-only") => { const r = await GET(new Request("http://localhost/closing/sweep", { headers: { authorization: `Bearer ${key}` } })); return [r.status, await r.text()]; };
    /** 一小時內的第二次只記著，等下一次排程。 */
    const wait = async () => { await b.m.tell("db_error"); await b.m.tell("db_error"); b.later(HOUR); return b.mails.length; };
    process.env.JOB_CRON_SECRET = "fake-job-secret-0000-for-tests-only";
    await w.sys("grant iv_job to current_user with inherit false, set true");
    kept.ivJob = Promise.resolve(jobDb(w.owner));
    try {
      const plain = await call();
      assert.deepEqual([plain[0], b.mails.length], [200, 0]);
      const n = await wait();
      assert.equal((await call("wrong"))[0], 401);
      assert.equal(b.mails.length, n, "沒有密碼的不能觸發");
      assert.deepEqual(await call(), plain, "回覆變了");
      assert.equal(b.mails.length, n + 1);
      // 這個代碼不會自己再通知一次，所以寄出去的一定是排程最後那一步
      kept.ivJob = Promise.resolve({ tx: async () => { throw Object.assign(new Error("虛構秘密"), { code: "42501" }); }, end: async () => {} });
      const m = await wait();
      assert.deepEqual(await call(), [500, JSON.stringify({ error: messageOf("unavailable") })]);
      assert.equal(b.mails.length, m + 1, "結案沒做成時沒有寄");
      kept.ivJob = Promise.resolve(jobDb(w.owner));
      b.sender.mode = "hang";
      await wait();
      assert.deepEqual(await call(), plain, "寄不出去改到了回覆");
      assert.ok((await b.rows()).some((r) => r.code === "db_error" && r.count > 0), "沒寄成的次數要留著");
    } finally { delete process.env.JOB_CRON_SECRET; delete kept.ivJob; }
  });
  check("每天刪除公司的排程：刪不動的、設定寫錯沒做成的都通知一次；只是還沒做完的不通知；沒有密碼的不能觸發", async (b) => {
    const { GET } = await part<{ GET: (r: Request) => Promise<Response> }>("app/leave/sweep/route.ts", "GET"), kept = globalThis as unknown as { ivJob?: Promise<Db> }, key = "fake-leave-secret-".padEnd(40, "0"), was = [process.env.LEAVE_CRON_SECRET, process.env.LEAVE_KEEP_YEARS];
    const call = async (given = key) => (await GET(new Request("http://localhost/leave/sweep", { headers: { authorization: `Bearer ${given}` } }))).status;
    const act = (row: object) => { kept.ivJob = Promise.resolve({ tx: (run) => run(async (sql) => (/leave_run/.test(sql) ? [{ deleted: 0, waiting: 0, failed: 0, more: false, codes: [], ...row }] : [])), end: async () => {} }); };
    process.env.LEAVE_CRON_SECRET = key; delete process.env.LEAVE_KEEP_YEARS;
    try {
      act({ waiting: 1 });
      assert.deepEqual([await call(), b.mails.length], [200, 0]);
      act({ failed: 1, codes: ["57014"] });
      assert.deepEqual([await call("wrong"), b.mails.length], [401, 0]);
      assert.deepEqual([await call(), b.mails.length], [500, 1]); assert.match(b.mails[0]!.subject, /other 1 次/);
      b.later(HOUR); process.env.LEAVE_KEEP_YEARS = "abc"; act({});
      assert.deepEqual([await call(), b.mails.length], [500, 2]); assert.match(b.mails[1]!.subject, /other 1 次/);
    } finally { delete kept.ivJob; for (const [i, name] of ["LEAVE_CRON_SECRET", "LEAVE_KEEP_YEARS"].entries()) if (was[i] === undefined) delete process.env[name]; else process.env[name] = was[i]; }
  });
  check("清註冊的排程、結案排程缺設定、桌面 App 的介面、匯出下載：出錯都通知一次，信裡沒有錯誤原文；沒有密碼的、一般的拒絕不通知", async (b) => {
    const dirty = ["虛構秘密", "ming@example.com", "王小明"], kept = globalThis as unknown as { ivDb?: Promise<Db>; ivJob?: Promise<Db> }, was = [process.env.SIGNUP_CRON_SECRET, process.env.JOB_CRON_SECRET];
    const broken = (code: string, message = dirty.join(" ")) => Object.assign(new Error(message), { code });
    const down: Db = { tx: async () => { throw broken("ECONNREFUSED"); }, end: async () => {} };
    const sweep = async (name: string, key: string) => { const { GET } = await part<{ GET: (r: Request) => Promise<Response> }>(`app/${name}/sweep/route.ts`, "GET"); return (await GET(new Request(`http://localhost/${name}/sweep`, { headers: { authorization: `Bearer ${key}` } }))).status; };
    const { reply } = await part<{ reply: (f: () => Promise<Response>) => Promise<Response> }>("app/api/desk/desk.ts", "reply"), { failed } = await part<{ failed: (e: unknown) => Response }>("core/download.ts", "failed");
    const desk = async (e: unknown) => (await reply(async () => { throw e; })).status;
    process.env.SIGNUP_CRON_SECRET = "fake-signup-secret-for-tests-only-00"; process.env.JOB_CRON_SECRET = "fake-job-secret-for-tests-only-0000";
    kept.ivDb = Promise.resolve(down);
    const no = Promise.reject(new Error("JOB_DATABASE_URL is missing")); no.catch(() => {});
    kept.ivJob = no;
    try {
      assert.deepEqual([await sweep("signup", "wrong"), await sweep("closing", "wrong"), await desk(new UserError("no_call_consent")), await desk(new UserError("signed_out")), failed(new UserError("login_again")).status], [401, 401, 409, 401, 403]);
      await b.m.idle();
      assert.deepEqual([b.mails.length, await b.counts()], [0, {}]);
      let n = 0;
      for (const [name, code, run, status] of [
        ["清註冊", "db_down", () => sweep("signup", "fake-signup-secret-for-tests-only-00"), 500], ["結案缺設定", "other", () => sweep("closing", "fake-job-secret-for-tests-only-0000"), 500],
        ["App：資料庫錯", "db_error", () => desk(broken("XX000")), 503], ["App：少了權限", "db_error", () => desk(broken("42501", `permission denied ${dirty.join(" ")}`)), 503], ["匯出", "db_error", () => failed(broken("XX000")).status, 500]
      ] as [string, string, () => number | Promise<number>, number][]) {
        b.later(HOUR);
        assert.equal(await run(), status, name);
        await b.m.idle();
        assert.equal(b.mails.length, ++n, `${name}沒有通知`);
        assert.match(b.mails.at(-1)!.subject, new RegExp(`${code} 1 次`), name);
      }
      clean("通知、資料庫與記錄", [b.mails, await b.rows(), said], dirty);
      // 還在等的，清註冊的排程做成了也會寄出去
      kept.ivDb = Promise.resolve(w.app);
      await b.m.tell("db_error"); b.later(HOUR);
      assert.deepEqual([await sweep("signup", "fake-signup-secret-for-tests-only-00"), b.mails.length], [200, n + 1]);
    } finally { delete kept.ivDb; delete kept.ivJob; for (const [i, name] of ["SIGNUP_CRON_SECRET", "JOB_CRON_SECRET"].entries()) if (was[i] === undefined) delete process.env[name]; else process.env[name] = was[i]; }
  });
});
