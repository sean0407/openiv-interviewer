// core/act.ts 與 core/ask.ts：登入、公司、交易、回給畫面的樣子。next 的部分換成假的，資料庫是真的規則。
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import { AiOff } from "../core/ai.ts";
import { localDb, type Db, type Query } from "../core/db.ts";
import { UserError } from "../core/errors.ts";
import { openCompany } from "../core/tenants.ts";
import { seal } from "../core/token.ts";

const fake = globalThis as unknown as { testCookie?: string; testFresh: number; ivDb?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/cache": "export const revalidatePath = () => { globalThis.testFresh += 1; };",
  "next/headers": "export const cookies = async () => ({ get: () => globalThis.testCookie && { value: globalThis.testCookie } }); export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); };"
};
registerHooks({
  resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context))
});
process.env.AUTH_SECRET = "k".repeat(32);
const { act, actPublic } = await import("../core/act.ts");
const { askRoute } = await import("../core/ask.ts");

let on: Db, a: { tenant: string; ids: string[] }, b: { tenant: string; ids: string[] };
before(async () => {
  on = await localDb();
  fake.ivDb = Promise.resolve(on);
  a = await openCompany(on, "甲", [{ email: "lead@act.test", name: "負責人", admin: true, hire: true }]);
  b = await openCompany(on, "乙", [{ email: "b@act.test", name: "別家", admin: true, hire: true }]);
});
after(() => on?.end());
const login = (c = a) => { fake.testCookie = seal({ me: c.ids[0]!, tenant: c.tenant, exp: Date.now() + 60_000 }, process.env.AUTH_SECRET!); };
beforeEach(() => { login(); fake.testFresh = 0; });

const form = (tenant = a.tenant) => { const f = new FormData(); f.set("tenant", tenant); return f; };
const addJob = (q: Query, title: string) => q("insert into iv.jobs (id, tenant_id, title, created_by) values (gen_random_uuid(), $1, $2, $3) returning *", [a.tenant, title, a.ids[0]]);
const count = async (title: string) => (await on.tx((q) => q("select 1 from iv.jobs where title = $1", [title]))).length;
/** 錯誤紀錄是預期的，不印出來 */
async function quiet<T>(f: () => Promise<T>) {
  const was = console.error;
  console.error = () => {};
  try { return await f(); } finally { console.error = was; }
}

test("act：內容有問題就整筆取消，把問題交給畫面，不重新整理", async () => {
  const problems = [{ skill: 2, message: "太長" }];
  const r = await act("已儲存。", form(), async (q) => {
    await addJob(q, "不該留下");
    return { ok: false, message: "第 2 項太長。", problems };
  });
  assert.deepEqual(r, { error: "第 2 項太長。", problems });
  assert.equal(await count("不該留下"), 0);
  assert.equal(fake.testFresh, 0);
  assert.deepEqual(await act("", form(), async () => ({ ok: false, message: "不行。" })), { error: "不行。" });
  // 忘了寫訊息也一樣要取消，不能說成功
  for (const [i, message] of [undefined, "", "  ", 3, null].entries()) {
    const r = await act("已儲存。", form(), async (q) => { await addJob(q, `沒寫訊息 ${i}`); return { ok: false, message, problems }; });
    assert.match(r.error!, /內容有問題/);
    assert.deepEqual([r.ok, r.problems, await count(`沒寫訊息 ${i}`)], [undefined, problems, 0]);
  }
});

test("act：只有明確寫 { ok: true, data } 才帶資料；原本回傳的資料列不會到畫面", async () => {
  assert.deepEqual(await act("已儲存。", form(), async (q) => { await addJob(q, "留下"); return { ok: true, data: { rev: 3 } }; }), { ok: "已儲存。", data: { rev: 3 } });
  assert.deepEqual([await count("留下"), fake.testFresh], [1, 1]);
  for (const back of [undefined, null, "x", [{ secret: 1 }], { secret: 1 }, { data: "x" }, { ok: true, board: "x" }, { ok: "true", data: "x" }]) assert.deepEqual(await act("好。", form(), async () => back), { ok: "好。" });
  assert.deepEqual(await act("好。", form(), (q) => addJob(q, "資料列")), { ok: "好。" });
});

test("act 的型別：data 與 problems 跟著 f 走", async () => {
  const r = await act("好。", form(), async () => (Math.random() < 2 ? { ok: true, data: { rev: 1 } } : { ok: false, message: "x", problems: [{ skill: 1 }] }));
  const rev: number | undefined = r.data?.rev, skill: number | undefined = r.problems?.[0]?.skill;
  assert.deepEqual([rev, skill], [1, undefined]);
});

test("actPublic：不用登入；就算瀏覽器登入了，也沒有任何身分，看不到也改不了公司的資料", async () => {
  for (const cookie of [undefined, "in"]) {
    if (!cookie) fake.testCookie = undefined;
    else login();
    const r = await actPublic("已送出。", async (q) => {
      const [who] = await q("select iv.me() as me, iv.tenant() as tenant, current_user::text as role");
      return { ok: true, data: { ...who, jobs: (await q("select * from iv.jobs")).length } };
    });
    assert.deepEqual(r, { ok: "已送出。", data: { me: null, tenant: null, role: "iv_app", jobs: 0 } });
    assert.match((await quiet(() => actPublic("", (q) => addJob(q, "公開頁不能寫")))).error!, /權限/);
  }
  assert.equal(await count("公開頁不能寫"), 0);
});

test("actPublic：連結失效、內容有問題、資料列，都和 act 一樣", async () => {
  assert.match((await actPublic("", (q) => q("select iv.invite_consent($1, 'recording', true, null)", ["no-such-token"]))).error!, /連結已過期或失效/);
  assert.deepEqual(await actPublic("", async () => ({ ok: false, message: "請填內容。", problems: ["body"] })), { error: "請填內容。", problems: ["body"] });
  assert.deepEqual(await actPublic("好。", (q) => q("select 1 as secret")), { ok: "好。" });
});

const SITE = "https://site.test";
const post = (more: { headers?: Record<string, string>; tenant?: string; body?: string; signal?: AbortSignal } = {}) => new Request(`${SITE}/x/ask`, {
  method: "POST", signal: more.signal, body: more.body ?? JSON.stringify({ tenant: more.tenant ?? a.tenant, input: { n: 1 } }),
  headers: { host: "site.test", origin: SITE, "sec-fetch-site": "same-origin", ...more.headers }
});
const said = async (r: Response) => (await r.json()) as { ok?: string; error?: string; data?: unknown; problems?: unknown[] };

test("askRoute：帶著身分、輸入與取消訊號去做，不包在交易裡，回傳和 act 同一個樣子", async () => {
  const stop = new AbortController();
  const r = await askRoute(post({ signal: stop.signal }), async ({ who, run, signal, input }) => {
    assert.deepEqual([who, input], [{ me: a.ids[0], tenant: a.tenant }, { n: 1 }]);
    // 包在交易裡的話，這兩次會卡住或看不到彼此
    await run((q) => addJob(q, "第一段"));
    assert.equal(await count("第一段"), 1);
    stop.abort();
    signal.throwIfAborted();
  });
  assert.equal(r.status, 499, "對方已經走了：不記成錯誤，也沒有內容");
  const ok = await askRoute(post(), async ({ signal }) => ({ ok: true, data: { stopped: signal.aborted } }));
  assert.deepEqual([ok.status, ok.headers.get("cache-control"), await said(ok)], [200, "no-store", { ok: "", data: { stopped: false } }]);
  assert.deepEqual(await said(await askRoute(post(), async () => ({ ok: false, message: "先填職缺內容。", problems: [1] }))), { error: "先填職缺內容。", problems: [1] });
  assert.deepEqual(await said(await askRoute(post(), async () => [{ secret: 1 }])), { ok: "" });
});

test("askRoute：內容最多 256 KB，邊讀邊數，不信 content-length；超過就停止讀，走不到 AI", async () => {
  let reached = 0, pulled = 0;
  const send = (body: BodyInit) => askRoute(new Request(`${SITE}/x/ask`, {
    method: "POST", body, headers: { host: "site.test", origin: SITE, "content-length": "10" }, duplex: "half"
  } as RequestInit), async () => { reached += 1; });
  const sized = (bytes: number, fill = "a") => {
    const shell = JSON.stringify({ tenant: a.tenant, input: "" }), room = bytes - shell.length, size = Buffer.byteLength(fill);
    return JSON.stringify({ tenant: a.tenant, input: fill.repeat(Math.floor(room / size)) + "a".repeat(room % size) });
  };
  const KB = 1024;
  assert.deepEqual(await said(await send(sized(256 * KB))), { ok: "" });
  assert.deepEqual(await said(await send(sized(256 * KB, "字"))), { ok: "" });
  assert.equal(reached, 2);
  for (const body of [sized(256 * KB + 1), sized(256 * KB + 1, "字")]) assert.match((await said(await send(body))).error!, /內容太長/);
  const endless = new ReadableStream({ pull(c) { pulled += 1; if (pulled > 1000) c.close(); else c.enqueue(new Uint8Array(16 * KB)); } });
  assert.match((await said(await send(endless))).error!, /內容太長/);
  assert.ok(pulled < 30, `${pulled}`);
  assert.equal(reached, 2);
});

test("askRoute：f 自己用 run 寫進去的，不會因為回 { ok: false } 取消", async () => {
  const r = await askRoute(post(), async ({ run }) => { await run((q) => addJob(q, "已經寫了")); return { ok: false, message: "後面不行。" }; });
  assert.deepEqual([await said(r), await count("已經寫了")], [{ error: "後面不行。" }, 1]);
  assert.match((await said(await askRoute(post(), async () => ({ ok: false })))).error!, /內容有問題/);
});

test("askRoute：AI 停用與使用者錯誤是給人看的話，其他錯誤不外露", async () => {
  const fails = async (e: unknown) => (await said(await quiet(() => askRoute(post(), async () => { throw e; })))).error!;
  const limit = await fails(new AiOff("limit"));
  assert.match(limit, /本月.*用量.*上限.*手動/);
  const failed = await fails(new AiOff("failed")), consent = await fails(new AiOff("no_consent"));
  assert.match(failed, /手動/);
  assert.match(consent, /同意.*手動/);
  assert.equal(new Set([limit, failed, consent]).size, 3);
  assert.match(await fails(new UserError("not_found")), /找不到/);
  assert.ok(!(await fails(new Error("SECRET"))).includes("SECRET"));
});

test("askRoute：別的網站、沒登入、別家公司、壞掉的內容，都走不到 AI", async () => {
  let reached = 0;
  const go = async (r: Request) => said(await quiet(() => askRoute(r, async () => { reached += 1; })));
  const strange: Record<string, string>[] = [
    { origin: "https://evil.test" }, { origin: "null" }, { origin: "" }, { origin: "http://site.test.evil.test" }, { origin: "not a url" },
    { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }
  ];
  for (const headers of strange) assert.ok((await go(post({ headers }))).error, JSON.stringify(headers));
  const bare = post();
  bare.headers.delete("origin");
  assert.equal((await askRoute(bare, async () => { reached += 1; })).status, 403);
  assert.ok((await go(new Request(`${SITE}/x/ask`, { headers: { host: "site.test", origin: SITE } }))).error, "GET");
  for (const tenant of [b.tenant, ""]) assert.match((await go(post({ tenant }))).error!, /公司/);
  for (const body of ["{", "null", "[]"]) assert.ok((await go(post({ body }))).error, body);
  fake.testCookie = undefined;
  assert.match((await go(post())).error!, /登入/);
  assert.equal(reached, 0);
  // 前面有代理時，看代理說的主機；沒有 Sec-Fetch-Site 的舊瀏覽器看 Origin 就好
  login();
  const old = post({ headers: { host: "inner:3000", "x-forwarded-host": "site.test" } });
  old.headers.delete("sec-fetch-site");
  assert.deepEqual(await go(old), { ok: "" });
  assert.equal(reached, 1);
});
