// App 的網頁登入（用裝置憑證換來的 iv_session）比瀏覽器登入小：只認那張憑證、那家公司，不做管理的事。另外：換憑證時說是誰、什麼才算 404。
// 真的 core/session.ts、伺服器動作與資料庫規則；瀏覽器的 cookie 是假的。約定見 CONTRACT.md「桌面 App：面對面面試」的「伺服器」。畫面在 tests/pages/live-device.ts。
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import { localDb, type Db, type Query } from "../core/db.ts";
import { deskCode } from "../core/live.ts";
import { openCompany } from "../core/tenants.ts";
import { seal } from "../core/token.ts";
import { sha } from "./candidates-kit.ts";
import { company, line, type Company } from "./quota-kit.ts";

type Who = { me: string; tenant: string };
type Result = { error?: string; ok?: string; data?: unknown };
const fake = globalThis as unknown as { testCookies: Map<string, string>; ivDb?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/headers": "const jar = () => globalThis.testCookies; export const cookies = async () => ({ get: (n) => jar().has(n) ? { name: n, value: jar().get(n) } : undefined, set: (n, v) => void jar().set(n, v), delete: (n) => void jar().delete(n) }); export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)) });
process.env.AUTH_SECRET = "k".repeat(32);
const load = (path: string) => import(path) as Promise<any>;

let on: Db, c: Company, boss: Who, second: string;
before(async () => {
  on = await localDb();
  fake.ivDb = Promise.resolve(on);
  c = await company(on, 50);
  // 兩家公司都是管理員：權限最大的人
  const email = `boss-${randomUUID()}@example.com`;
  const a = await openCompany(on, "第一家", [{ email, name: "兩家的管理員", admin: true, hire: true }]);
  second = (await openCompany(on, "第二家", [{ email, name: "兩家的管理員", admin: true, hire: true }])).tenant;
  boss = { me: a.ids[0]!, tenant: a.tenant };
});
after(() => on?.end());
beforeEach(() => { fake.testCookies = new Map(); });

async function device(who: Who) {
  const token = randomBytes(32).toString("base64url");
  await c.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [who.tenant, who.me, sha(token)]);
  return token;
}
async function call(method: string, path: string, params: object, token: string | null, body?: unknown) {
  const handler = (await load(`../app/api/desk/${path}/route.ts`))[method] as (r: Request, c: unknown) => Promise<Response>;
  const res = await handler(new Request("https://opensaid.example.com/api/desk", { method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body !== undefined && { body: JSON.stringify(body) }) }), { params: Promise.resolve(params) });
  const said = await res.text();
  return { status: res.status, json: said ? JSON.parse(said) : null, headers: res.headers };
}
/** 用憑證進網站，像 App 那樣把 cookie 放進視窗。 */
async function enter(token: string) {
  const r = await call("POST", "session", {}, token);
  assert.equal(r.status, 200);
  fake.testCookies = new Map([["iv_session", /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!]]);
}
const browser = (who: { me: string; tenant: string | null }) => { fake.testCookies = new Map([["iv_session", seal({ ...who, exp: Date.now() + 3600_000 }, process.env.AUTH_SECRET!)]]); };
const session = () => load("../core/session.ts") as Promise<{ context: () => Promise<{ who: Who; all: { tenant_id: string }[]; run: <T>(f: (q: Query) => Promise<T>) => Promise<T> }>; forForm: (tenant: unknown) => Promise<{ who: Who }> }>;
const said = async (p: Promise<unknown>) => { try { await p; return "進得去"; } catch (e) { return String((e as Error).message); } };
const form = (v: Record<string, string>) => { const f = new FormData(); for (const [k, x] of Object.entries(v)) f.set(k, x); return f; };

test("換憑證時說是哪個使用者、哪家公司：App 才知道留著的字是誰的", async () => {
  const v = randomBytes(32).toString("base64url");
  const r = await call("POST", "token", {}, null, { code: deskCode(boss, createHash("sha256").update(v).digest("base64url")), verifier: v });
  assert.deepEqual([r.status, Object.keys(r.json).sort()], [200, ["expires_at", "me", "tenant", "token"]]);
  assert.deepEqual([r.json.me, r.json.tenant], [boss.me, boss.tenant]);
});

test("App 的網頁登入：憑證作廢、過期、停用後，已經換出去的 cookie 馬上失效", async () => {
  const s = await session();
  const ways: Record<string, (token: string) => Promise<unknown>> = {
    "登出這台電腦": async (t) => assert.equal((await call("DELETE", "session", {}, t)).status, 204),
    "憑證過期": (t) => c.sys("update iv.devices set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where token_hash = $1", [sha(t)]),
    "憑證不見了": (t) => c.sys("delete from iv.devices where token_hash = $1", [sha(t)])
  };
  for (const [name, end] of Object.entries(ways)) {
    const token = await device(c.iv), another = await device(c.iv);
    await enter(another);
    const other = fake.testCookies;
    await enter(token);
    assert.deepEqual((await s.context()).who, { me: c.iv.me, tenant: c.tenant });
    await end(token);
    assert.equal(await said(s.context()), "redirect /login", `${name}：頁面還進得去`);
    assert.equal(await said(s.forForm(c.tenant)), "signed_out", `${name}：表單還送得出去`);
    // 同一個人的另一台電腦不受影響
    fake.testCookies = other;
    assert.equal(await said(s.context()), "進得去", name);
  }
});

test("App 的網頁登入：只有憑證的那一家公司，不能切換；瀏覽器登入照舊", async () => {
  const s = await session(), { switchCompany } = await load("../app/actions.ts"), { choose } = await load("../app/interviews/actions.ts");
  await enter(await device(boss));
  assert.deepEqual((await s.context()).all.map((x) => x.tenant_id), [boss.tenant], "選單會列出別家");
  const ask = { challenge: "A".repeat(43), state: "s" };
  for (const move of [() => switchCompany(form({ tenant: second })), () => choose(form({ tenant: second, ...ask }))]) {
    await said(move());
    assert.equal((await s.context()).who.tenant, boss.tenant, "換到別家公司了");
  }
  // 換了也不能把裝置的記號洗掉：作廢之後一樣要失效
  const token = await device(boss);
  await enter(token);
  await said(switchCompany(form({ tenant: boss.tenant })));
  await said(choose(form({ tenant: boss.tenant, ...ask })));
  await call("DELETE", "session", {}, token);
  assert.equal(await said(s.context()), "redirect /login", "切換同一家公司，就變成不認裝置的登入");

  browser(boss);
  assert.equal((await s.context()).all.length, 2);
  await said(switchCompany(form({ tenant: second })));
  assert.equal((await s.context()).who.tenant, second);
});

test("App 的網頁登入：成員管理、發布告知頁、允許別的 App 登入，伺服器動作自己就擋", async () => {
  const { MESSAGES } = await load("../core/errors.ts"), a = await load("../app/actions.ts"), n = await load("../app/candidates/actions.ts"), i = await load("../app/interviews/actions.ts");
  const count = async () => (await c.sys("select (select count(*)::int from iv.memberships where tenant_id = $1) as people, (select count(*)::int from iv.notices where tenant_id = $1) as notices, (select version from iv.memberships where tenant_id = $1 and account_id = $2) as version", [boss.tenant, boss.me]))[0]!;
  const version = String((await count()).version);
  const tries: [string, () => Promise<Result>][] = [
    ["加入成員", () => a.addPerson(form({ tenant: boss.tenant, email: `new-${randomUUID()}@example.com`, name: "新的人", hire: "on" }))],
    ["改成員", () => a.editPerson(form({ tenant: boss.tenant, account: boss.me, version, admin: "on", hire: "on", active: "on" }))],
    ["發布告知頁", () => n.publish(form({ tenant: boss.tenant, body: "告知內容", days: "30", contact: "hr@example.com", seen: "0" }))],
    ["允許別的 App 登入", () => i.allow(form({ tenant: boss.tenant, challenge: "A".repeat(43), state: "s" }))]
  ];
  await enter(await device(boss));
  const was = await count();
  assert.match(MESSAGES.browser_only ?? "", /瀏覽器/, "core/errors.ts 要有 browser_only");
  for (const [name, go] of tries) assert.deepEqual(await go(), { error: MESSAGES.browser_only }, name);
  assert.deepEqual(await count(), was, "擋了卻還是寫進去");
  // 日常的事照做
  assert.match(await said(a.addJob(form({ tenant: boss.tenant, title: "App 裡開的職缺", description: "" }))), /^redirect \/jobs\//);
  // 同一個人在瀏覽器裡：都可以
  browser(boss);
  for (const [name, go] of tries) if (name !== "改成員") assert.equal((await go()).error, undefined, name);
});

test("萬一從 App 的網頁登入叫到網站的登出：那張裝置憑證也作廢，不會自動再登入", async () => {
  const { signOut } = await load("../app/actions.ts"), token = await device(c.iv), mine = await device(c.iv);
  await enter(token);
  await said(signOut());
  assert.equal(fake.testCookies.has("iv_session"), false);
  assert.equal((await call("POST", "session", {}, token)).status, 401, "憑證還能再換一次網頁登入");
  // 瀏覽器的登出不動任何裝置
  browser(c.iv);
  await said(signOut());
  assert.equal((await call("POST", "session", {}, mine)).status, 200);
});

test("只有明確說不存在或沒指派才是 404；資料庫自己的權限錯誤是 503，不然 App 會刪掉字", async () => {
  const token = await device(c.iv), { id } = await c.planned([c.iv]), log = console.error;
  assert.equal((await call("POST", "interviews/[id]/start", { id }, token, { mode: "room" })).status, 200);
  const l = line(), asks: [string, string, string, object, unknown?][] = [
    ["GET", "interviews/[id]", "last_ms", { id }], ["POST", "interviews/[id]/lines", "insert into iv.lines", { id }, { lines: [l] }],
    ["PATCH", "interviews/[id]/lines/[line]", "iv.set_speaker", { id, line: l.client_id }, { speaker: "unknown" }], ["POST", "interviews/[id]/end", "update iv.interviews", { id }]
  ];
  /** 這一句 SQL 失敗，其他照常。 */
  const failing = (part: string, e: () => Error): Db => ({ end: async () => {}, tx: (run) => on.tx((q) => run((sql, params) => (sql.includes(part) ? Promise.reject(e()) : q(sql, params)))) });
  const denied = () => Object.assign(new Error("permission denied for table lines"), { code: "42501" });
  const raised = (word: string, code: string) => () => Object.assign(new Error(word), { code });
  console.error = () => {};
  try {
    for (const [method, path, part, params, body] of asks) {
      for (const [e, status, code] of [[denied, 503, "unavailable"], [raised("relation does not exist", "42P01"), 503, "unavailable"], [raised("forbidden", "P0001"), 404, "not_found"], [raised("not_found", "P0001"), 404, "not_found"]] as const) {
        fake.ivDb = Promise.resolve(failing(part, e));
        const r = await call(method, path, params, token, body);
        assert.deepEqual([r.status, r.json.error.code], [status, code], `${method} ${path}：${e().message}`);
      }
    }
    // 連查憑證都沒有權限：不能說成 401，App 會叫人重新登入
    fake.ivDb = Promise.resolve(failing("iv.device(", denied));
    assert.equal((await call("GET", "interviews/[id]", { id }, token)).status, 503);
  } finally { fake.ivDb = Promise.resolve(on); console.error = log; }
});

test("App 的網頁登入：職缺層級的指派是日常工作，照樣可以做", async () => {
  const a = await load("../app/actions.ts"), n = await load("../app/candidates/actions.ts"), mate = await c.person(), { candidate } = await c.planned([]);
  const count = async () => (await c.sys("select (select count(*)::int from iv.job_members where job_id = $1 and account_id = $3) as job, (select count(*)::int from iv.assignments where candidate_id = $2 and account_id = $3) as interviewer", [c.job, candidate, mate.me]))[0];
  await enter(await device(c.lead));
  const member = form({ tenant: c.tenant, job: c.job, account: mate.me }), interviewer = form({ tenant: c.tenant, candidate, account: mate.me });
  for (const go of [() => a.assign(member), () => n.assign(interviewer)]) assert.equal(((await go()) as Result).error, undefined);
  assert.deepEqual(await count(), { job: 1, interviewer: 1 });
  for (const go of [() => n.unassign(interviewer), () => a.unassign(member)]) assert.equal(((await go()) as Result).error, undefined);
  assert.deepEqual(await count(), { job: 0, interviewer: 0 });
});
