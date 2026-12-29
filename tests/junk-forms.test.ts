// 沒人認得的人亂送表單與內容：伺服器動作、不用登入的網址都只回一句話或轉頁，不丟錯、不發錯誤通知（core/act.ts 的 isForm）。
// 真的 actions.ts、route.ts 與資料庫規則（PGlite）；next 的部分與通知的資料庫是替身。新的 "use server" 檔與 route.ts 會自動算進來。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { inspect } from "node:util";
import * as alert from "../core/alert.ts";
import { localDb, type Db } from "../core/db.ts";
import { messageOf } from "../core/errors.ts";
import * as signup from "../core/signup.ts";
import { openCompany } from "../core/tenants.ts";
import { seal } from "../core/token.ts";
import { ENV } from "./pay-kit.ts";

const fake = globalThis as unknown as { junkJar: Map<string, string>; ivDb?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/headers": "const jar = () => globalThis.junkJar; export const cookies = async () => ({ get: (n) => jar().has(n) ? { name: n, value: jar().get(n) } : undefined, set: (n, v) => void jar().set(n, v), delete: (n) => void jar().delete(typeof n === 'string' ? n : n.name) }); export const headers = async () => new Headers({ host: '127.0.0.1:3210' });",
  "next/navigation": "export const RedirectType = { push: 'push', replace: 'replace' }; export const redirect = (to) => { throw Object.assign(new Error('redirect ' + to), { redirect: to }); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name === "next/server" ? "next/server.js" : name, context)) });

// next 的替身要先掛好，才能載入會用到它的
const acts = await import("../core/act.ts");
const HOST = "127.0.0.1:3210", SITE = `http://${HOST}`, REFUSED = { error: messageOf("refused")! };
Object.assign(process.env, { AUTH_SECRET: "k".repeat(32), PUBLIC_BASE_URL: SITE, AUTH_GOOGLE_CLIENT_ID: "client", AUTH_GOOGLE_CLIENT_SECRET: "test", DATABASE_URL: "", ANTHROPIC_API_KEY: "", IV_FAKE_AI: "" });
const isForm = (acts as unknown as { isForm?: (f: unknown) => boolean }).isForm!;
const load = (path: string) => import(`../${path}`) as Promise<Record<string, any>>;
const root = join(import.meta.dirname, "..");
const files = (dir: string) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)).map((f) => `${dir}/${f}`).sort();

/** 通知換成記次數的：每一次 tell 都會寫到這裡。 */
const told: string[] = [];
const counting: Db = { end: async () => {}, tx: (run) => run(async (sql, params) => { if (sql.includes("iv.alert_add")) told.push(...(JSON.parse(params![1] as string) as { code: string }[]).map((x) => x.code)); return [{ due: false }]; }) };
let base: Db, txs = 0, tenant = "", me = "";
const said: string[] = [], real = { log: console.log, warn: console.warn, error: console.error };
before(async () => {
  base = await localDb();
  const c = await openCompany(base, "虛構亂表單公司", [{ email: "lead@junk.test", name: "負責人", admin: true, hire: true }]);
  [tenant, me] = [c.tenant, c.ids[0]!];
  fake.ivDb = Promise.resolve({ end: async () => {}, tx: (run) => { txs += 1; return base.tx(run); } });
}, { timeout: 60_000 });
after(async () => { alert.use(null); await base?.end(); });
beforeEach(() => { fake.junkJar = new Map(); });
/** 跑一次，回傳發生了什麼；印出來的、通知的、碰資料庫的次數都記著。 */
async function watched(f: () => unknown) {
  alert.use({ to: null, sender: null, on: counting, now: Date.now });
  told.length = said.length = txs = 0;
  for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : inspect(x))).join(" ")); };
  let value: unknown, error: (Error & { redirect?: string }) | undefined;
  try { value = await f(); } catch (e) { error = e as Error; } finally { await alert.idle(); Object.assign(console, real); }
  return { value, error, told: [...told], said: [...said], txs };
}

const JUNK: [string, unknown][] = [["undefined", undefined], ["null", null], ["{}", {}], ["[]", []], ['"x"', "x"], ["5", 5]];
const signedIn = () => new Map([["iv_session", seal({ me, tenant, exp: Date.now() + 600_000, at: Date.now() }, process.env.AUTH_SECRET!)]]);
const waiting = () => new Map([[signup.COOKIE, signup.pack({ token: "11111111-1111-4111-8111-111111111111", email: "boss@junk.test", sent: true, form: { company: "虛構公司", tax: "04595257", email: "boss@junk.test", name: "王測試" } })]]);
/** 只給開發用、正式版叫不到的：app/dev、app/c/dev 整個資料夾，和 app/actions.ts 的 signInDev。 */
const DEV = (file: string, name = "") => file.startsWith("app/dev/") || file.startsWith("app/c/dev/") || (file === "app/actions.ts" && name === "signInDev");
/** 用在 <form action> 的兩個不回訊息：收到不是表單的就轉頁，沒登入、登入中都一樣。 */
const MOVES: Record<string, string> = { "app/actions.ts switchCompany": "/choose", "app/interviews/actions.ts choose": "/" };
const serverFiles = files("app").filter((f) => /^\s*["']use server["']/m.test(readFileSync(join(root, f), "utf8")));
const actions: [string, string, (...a: unknown[]) => unknown][] = [];
for (const file of serverFiles.filter((f) => !DEV(f))) for (const [name, fn] of Object.entries(await load(file))) if (typeof fn === "function" && !DEV(file, name)) actions.push([file, name, fn]);

test("掃得到所有的動作；\"use server\" 只寫在檔頭，app 以外沒有", () => {
  const hidden = [...files("app"), ...files("components"), ...files("core")].filter((f) => /["']use server["'];/.test(readFileSync(join(root, f), "utf8")) && !serverFiles.includes(f));
  assert.deepEqual(hidden, []);
  assert.ok(serverFiles.length >= 12 && actions.length >= 40, `${serverFiles.length} 檔 ${actions.length} 個`);
  for (const known of ["app/actions.ts addJob", "app/signup/actions.ts confirm", "app/pay/actions.ts buy", "app/c/[token]/actions.ts choose", "app/interviews/actions.ts choose"]) assert.ok(actions.some(([f, n]) => `${f} ${n}` === known), known);
});

describe("伺服器動作收到亂東西", () => {
  for (const [file, name, fn] of actions) test(`${file} ${name}`, { timeout: 30_000 }, async () => {
    const states: [string, () => Map<string, string>][] = [["沒登入", () => new Map()], ["登入中", signedIn]];
    if (file === "app/signup/actions.ts" && (name === "confirm" || name === "resend")) states.push(["有進行中的申請", waiting]);
    const wrong = new Map<string, string[]>(), takes = fn.length > 0, to = MOVES[`${file} ${name}`];
    for (const [state, jar] of states) for (const [what, input] of JUNK) {
      fake.junkJar = jar();
      const r = await watched(() => fn(input));
      const answer = r.value as { error?: unknown } | undefined;
      const bad = [
        // 收表單的：在做任何事之前就回那一句（MOVES 那兩個改成轉頁）；不收的：一句話或轉頁
        to ? (r.error?.redirect === to ? null : r.error?.redirect ? `轉頁 ${r.error.redirect}` : r.error ? `丟了 ${r.error.name}` : `回了 ${inspect(answer)}`)
          : takes ? (!r.error && inspect(answer) === inspect(REFUSED) ? null : r.error?.redirect ? `轉頁 ${r.error.redirect}` : r.error ? `丟了 ${r.error.name}` : `回了 ${inspect(answer)}`)
          : r.error?.redirect || (!r.error && typeof answer?.error === "string" && Object.keys(answer).length === 1) ? null : r.error ? `丟了 ${r.error.name}` : `回了 ${inspect(answer)}`,
        r.told.length ? `通知了 ${r.told}` : null, takes && r.txs ? "查了資料庫" : null, takes && r.said.length ? `印了 ${r.said[0]!.split("\n")[0]}` : null
      ].filter(Boolean).join("、");
      if (bad) wrong.set(bad, [...(wrong.get(bad) ?? []), `${state} ${what}`]);
    }
    assert.deepEqual([...wrong].map(([bad, at]) => `${bad}（${at.length} 種，例如 ${at[0]}）`), []);
  });
});

describe("act 這一層", () => {
  const need = () => assert.equal(typeof isForm, "function", "core/act.ts 還沒有匯出 isForm");
  const good = () => { const f = new FormData(); f.set("tenant", tenant); return f; };

  test("isForm 只認 FormData：長得像的也不是", () => {
    need();
    assert.equal(isForm(new FormData()), true);
    for (const x of [...JUNK.map(([, v]) => v), { get: () => tenant, has: () => true }, new URLSearchParams(), new Map(), ["tenant"]]) assert.equal(isForm(x), false, inspect(x));
  });

  test("act、actInBrowser、actLeave 收到不是表單的：回 refused，不查資料庫、不叫 f、不通知、不印", async () => {
    need();
    fake.junkJar = signedIn();
    let ran = 0;
    const f = async () => { ran += 1; };
    for (const [what, input] of [...JUNK, ["像表單的物件", { get: () => tenant }]] as [string, FormData][])
      for (const [which, call] of [["act", () => acts.act("好", input, f)], ["actInBrowser", () => acts.actInBrowser("好", input, f)], ["actLeave", () => acts.actLeave("好", input, false, f)]] as const) {
        const r = await watched(call);
        assert.deepEqual([r.value, r.error, r.told, r.said, r.txs, ran], [REFUSED, undefined, [], [], 0, 0], `${which} ${what}`);
      }
  });

  test("表單是好的、程式自己丟 TypeError：照舊記 db_error", async () => {
    need();
    fake.junkJar = signedIn();
    const r = await watched(() => acts.act("好", good(), async () => { (undefined as unknown as { get: () => void }).get(); }));
    assert.deepEqual([r.value, r.told, r.said], [{ error: messageOf("unavailable") }, ["db_error"], ["[db] TypeError"]]);
    const fine = await watched(() => acts.act("好", good(), async () => {}));
    assert.deepEqual([fine.value, fine.told], [{ ok: "好" }, []]);
  });
});

describe("付款通知", () => {
  const post = async (body: string) => {
    const { POST } = await load("app/pay/notify/route.ts");
    const r = await watched(() => POST(new Request(`${SITE}/pay/notify`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body })));
    const res = r.value as Response;
    return { answer: [res.status, await res.text()], told: r.told, said: r.said };
  };
  /** 沒開放收款與測試模式各一遍。 */
  const both = async (f: (what: string) => Promise<void>) => {
    for (const [what, env] of [["沒開放", {}], ["測試模式", ENV]] as const) {
      Object.assign(process.env, env);
      try { await f(what); } finally { for (const k of Object.keys(ENV)) delete process.env[k]; }
    }
  };
  const MINE = ENV.ECPAY_MERCHANT_ID!;
  test("沒有 CheckMacValue、商店編號不是我們的或沒有：只回 0|Error，不通知、不印", { timeout: 30_000 }, async () => {
    await both(async (what) => {
      for (const body of ["", "a=1", "[{", "%=%%", "checkmacvalue=1", "XCheckMacValue=1", "a=CheckMacValue", "CheckMacValue%20=1", "RtnCode=1&MerchantTradeNo=IV000000000000000000", "x".repeat(19_000),
        "MerchantID=", "MerchantID=9999999", `MerchantID=${MINE}1`, `MerchantID=x${MINE}`, `MerchantID=%20${MINE}`, `MerchantID=${MINE}+`, `merchantid=${MINE}`, `XMerchantID=${MINE}`, `a=MerchantID%3D${MINE}`])
        assert.deepEqual(await post(body), { answer: [400, "0|Error"], told: [], said: [] }, `${what} ${body.slice(0, 40)}`);
    });
  });
  test("沒有 CheckMacValue、但商店編號是我們的：印 [pay]、通知 pay_error（可能是綠界改了格式）", { timeout: 30_000 }, async () => {
    await both(async (what) => {
      for (const body of [`MerchantID=${MINE}`, `RtnCode=1&MerchantTradeNo=IV000000000000000000&MerchantID=${MINE}`, `MerchantID=${MINE}&checkmacvalue=${"A".repeat(64)}`]) {
        const got = await post(body);
        // 沒開放收款時沒有商店編號可比：維持安靜
        if (what === "沒開放") { assert.deepEqual(got, { answer: [400, "0|Error"], told: [], said: [] }, `${what} ${body}`); continue; }
        assert.deepEqual([got.answer, got.told], [[400, "0|Error"], ["pay_error"]], `${what} ${body}`);
        assert.ok(got.said.length === 1 && got.said[0]!.startsWith("[pay] notify ") && !got.said[0]!.includes(MINE), `${what} ${body}：${got.said.join("|")}`);
      }
    });
  });
  test("有這一欄但檢查碼不對：照舊印 [pay]、通知 pay_error（可能是金鑰設錯）", { timeout: 30_000 }, async () => {
    await both(async (what) => {
      for (const body of ["CheckMacValue=", "CheckMacValue=x", `RtnCode=1&MerchantTradeNo=IV000000000000000000&CheckMacValue=${"A".repeat(64)}`]) {
        const got = await post(body);
        assert.deepEqual([got.answer, got.told], [[400, "0|Error"], ["pay_error"]], `${what} ${body}`);
        assert.ok(got.said.length === 1 && got.said[0]!.startsWith("[pay] notify "), `${what} ${body}：${got.said.join("|")}`);
      }
    });
  });
});

describe("不用登入就叫得到的網址", () => {
  // 排程的要密鑰，在 tests/cron.test.ts；route.dev.ts 正式版沒有
  const routes = files("app").filter((f) => /\/route\.tsx?$/.test(f) && !f.endsWith("/sweep/route.ts"));
  test("掃得到", () => {
    for (const known of ["pay/notify", "api/desk/token", "api/desk/session", "api/google/callback", "api/google/start", "jobs/ask", "scores/ask", "candidates/suggest", "leave/export", "closing/[id]/export"]) assert.ok(routes.includes(`app/${known}/route.ts`), known);
  });
  const ours = { origin: SITE, host: HOST, "sec-fetch-site": "same-origin" }, multi = "multipart/form-data";
  const BODIES: [string, string, string][] = [
    ["空的", "text/plain", ""], ["空的 JSON", "application/json", ""], ["壞掉的 JSON", "application/json", "[{"], ["null", "application/json", "null"], ["陣列", "application/json", "[]"], ["怪的欄位", "application/json", '{"tenant":{},"input":5,"code":[],"lines":"x"}'],
    ["multipart 沒有邊界", multi, "abc"], ["multipart 沒寫完", `${multi}; boundary=x`, '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\nabc'], ["壞掉的表單", "application/x-www-form-urlencoded", "%=%%&tenant=%ED%A0%80"]
  ];
  for (const file of routes) test(file, { timeout: 60_000 }, async () => {
    const mod = await load(file), { NextRequest } = (await import("next/server.js")) as any, fetched = globalThis.fetch;
    const url = `${SITE}/${file.slice(4).replace(/\/route\.tsx?$/, "").replace(/\[[a-z]+\]/g, "x")}`, at = { params: Promise.resolve({ id: "x", line: "y" }) };
    const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((m) => typeof mod[m] === "function"), wrong = new Set<string>();
    assert.ok(methods.length > 0);
    globalThis.fetch = (async () => new Response("", { status: 400 })) as typeof fetch;
    // 付款通知：沒開放與測試模式各一遍
    const settings = file === "app/pay/notify/route.ts" ? [{}, ENV] : [{}];
    try {
      for (const env of settings) {
        Object.assign(process.env, env);
        for (const method of methods) for (const [what, type, body] of method === "GET" || method === "DELETE" ? [["沒有內容", "", ""] as const] : BODIES)
          for (const [who, headers] of [["外面", {}], ["自己的網站", ours], ["亂帶憑證", { ...ours, authorization: "Bearer junk" }]] as const) {
            fake.junkJar = new Map();
            const query = method === "GET" ? "?code=%00&state=%ED%A0%80&challenge=x&listening=1" : "";
            const req = new NextRequest(url + query, { method, headers: { ...headers, ...(type && { "content-type": type }) }, ...(method !== "GET" && method !== "DELETE" && { body }) });
            const r = await watched(() => mod[method](req, at)), status = (r.value as Response | undefined)?.status;
            const bad = [r.error ? `丟了 ${r.error.name}` : status! >= 500 ? `回了 ${status}` : null, r.told.length ? `通知了 ${r.told}` : null].filter(Boolean).join("、");
            if (bad) wrong.add(`${method} ${Object.keys(env).length ? "（收款測試模式）" : ""}${bad}：${what}／${who}`);
          }
      }
    } finally {
      globalThis.fetch = fetched;
      for (const k of Object.keys(ENV)) delete process.env[k];
    }
    assert.deepEqual([...wrong].slice(0, 6), [], `共 ${wrong.size} 種`);
  });
});
