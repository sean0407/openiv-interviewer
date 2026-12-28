// 解除 Google 綁定之後，網站與 App 的登入馬上失效（core/session.ts、app/api/google、core/live.ts）。約定見 CONTRACT.md「解除 Google 綁定」。
// 真的 route.ts、伺服器動作與資料庫規則（PGlite）；Google 與瀏覽器的 cookie 是假的。資料庫與指令那一邊在 tests/ops-unbind.test.ts。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import { openCompany } from "../core/tenants.ts";
import { open, seal } from "../core/token.ts";

const fake = globalThis as unknown as { unbindJar: Map<string, string>; ivDb?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/headers": "const jar = () => globalThis.unbindJar; export const cookies = async () => ({ get: (n) => jar().has(n) ? { name: n, value: jar().get(n) } : undefined, set: (n, v) => void jar().set(n, v), delete: (n) => void jar().delete(typeof n === 'string' ? n : n.name) }); export const headers = async () => new Headers({ host: '127.0.0.1:3210' });",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};"
};
registerHooks({
  resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name === "next/server" ? "next/server.js" : name, context))
});
const SITE = "https://opensaid.example.com", SECRET = "k".repeat(32);
Object.assign(process.env, { AUTH_SECRET: SECRET, PUBLIC_BASE_URL: SITE, AUTH_GOOGLE_CLIENT_ID: "client", AUTH_GOOGLE_CLIENT_SECRET: "test" });
const load = (path: string) => import(path) as Promise<any>;
const { NextRequest } = await load("next/server.js");

const EMAIL = "me@unbind.test";
let on: Db, has = false, me = "", one = "", two = "", google: { email: string; sub: string };
before(async () => {
  on = await localDb();
  const people = [{ email: EMAIL, name: "本人", admin: true }, { email: "other@unbind.test", name: "別人", admin: true }];
  const a = await openCompany(on, "解除測試一", people), b = await openCompany(on, "解除測試二", people);
  [one, two, me] = [a.tenant, b.tenant, a.ids[0]!];
  has = (await sys("select to_regprocedure('iv.ops_unbind(uuid, text, boolean)') is not null as ok"))[0]!.ok;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    const id = { iss: "https://accounts.google.com", aud: "client", exp: Date.now() / 1000 + 60, email_verified: true, ...google };
    return Response.json({ id_token: `x.${Buffer.from(JSON.stringify(id)).toString("base64url")}.y` });
  };
});
after(() => on?.end());
beforeEach(async () => { fake.unbindJar = new Map(); fake.ivDb = Promise.resolve(on); google = { email: EMAIL, sub: "google-old" }; await sys("update iv.accounts set google_sub = null"); });
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 30_000 }, async () => { assert.ok(has, "還沒有 db/0017_unbind.sql"); await f(); });

const sys = (sql: string, params?: unknown[]) => on.tx((q) => q(sql, params));
/** 和營運指令一樣的兩步。 */
async function unbind(who = me) {
  const key = `${one}/${who}`, as = <T>(f: Parameters<Db["tx"]>[0]) => on.tx(async (q) => { await q("set local role iv_ops"); return f(q); }) as Promise<T>;
  const [r] = await as<{ run: string }[]>((q) => q("select run from iv.ops_begin('member.unbind', $1, 'customer_request')", [key]));
  await as((q) => q("select iv.ops_unbind($1, $2, true)", [r!.run, key]));
}
/** 走一次 Google 登入，回傳去哪裡。 */
async function signIn() {
  fake.unbindJar.set("iv_state", "st");
  const res: Response = await (await load("../app/api/google/callback/route.ts")).GET(new NextRequest(`${SITE}/api/google/callback?code=ok&state=st`));
  return res.headers.get("location");
}
const cookie = () => fake.unbindJar.get("iv_session")!;
/** 帶這個 cookie 時，頁面、表單、停止使用那一頁認不認得。 */
async function known(value: string) {
  const was = fake.unbindJar;
  fake.unbindJar = new Map([["iv_session", value]]);
  try {
    const s = await load("../core/session.ts"), code = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => (e.message.startsWith("redirect") ? e.message : codeOf(e)));
    return [await code(s.signedIn()), await code(s.forForm(open(value, SECRET)!.tenant ?? one)), await code(s.forLeaveForm(one))];
  } finally { fake.unbindJar = was; }
}
const OUT = ["redirect /login", "signed_out", "signed_out"];
const form = (v: Record<string, string>) => { const f = new FormData(); for (const [n, x] of Object.entries(v)) f.set(n, x); return f; };
/** 登入後選第一家公司；cookie 是切換時重新發的。 */
async function chosen() {
  assert.equal(await signIn(), "/");
  const first = cookie();
  await assert.rejects((await load("../app/actions.ts")).switchCompany(form({ tenant: one })), /redirect \/$/);
  assert.notEqual(cookie(), first);
  return { first, at: cookie() };
}

check("解除之後：登入、切換公司後的登入、上線前發的舊登入全部馬上失效；別人的不受影響", async () => {
  await sys("update iv.accounts set login_key = null");
  const { first, at } = await chosen(), old = seal({ me, tenant: one, exp: Date.now() + 3600_000, at: Date.now() }, SECRET);
  const other = seal({ me: (await sys("select id from iv.accounts where email = 'other@unbind.test'"))[0]!.id, tenant: one, exp: Date.now() + 3600_000, at: Date.now() }, SECRET);
  assert.deepEqual([await known(at), await known(old), await known(other)], [["ok", "ok", "ok"], ["ok", "ok", "ok"], ["ok", "ok", "ok"]], "解除之前都要能用，不能因為上線就登出");
  await unbind();
  assert.deepEqual([await known(first), await known(at), await known(old)], [OUT, OUT, OUT]);
  assert.deepEqual(await known(other), ["ok", "ok", "ok"]);
});

check("再用受邀的 Email 登入：綁上新的 Google 帳號，新的登入與切換公司都能用；舊的登入還是不行", async () => {
  const before = await chosen();
  await unbind();
  google.sub = "google-new";
  const now = await chosen();
  assert.equal((await sys("select google_sub from iv.accounts where id = $1", [me]))[0]!.google_sub, "google-new");
  assert.deepEqual([await known(now.at), await known(before.at)], [["ok", "ok", "ok"], OUT]);
  google.sub = "google-old";
  fake.unbindJar.delete("iv_session");
  assert.equal(await signIn(), "/login?error=rebind");
  // 又解除一次：第二次的也失效，第一次的不會活過來
  await unbind();
  assert.deepEqual([await known(now.at), await known(before.at)], [OUT, OUT]);
});

check("登入做到一半剛好被解除：拿到的登入不能用", async () => {
  // 登入的交易一提交就解除，cookie 這時還沒發
  let hit = false;
  fake.ivDb = Promise.resolve({
    end: async () => {}, tx: async (run) => {
      let mine = false;
      const r = await on.tx((q) => run(async (sql, params) => { mine ||= /iv\.sign_in\(/.test(sql); return q(sql, params); }));
      if (mine && !hit) { hit = true; await unbind(); }
      return r;
    }
  } satisfies Db);
  await signIn();
  assert.ok(hit);
  if (cookie()) assert.deepEqual((await known(cookie()))[0], OUT[0]);
});

check("測試登入：解除過的人一樣登得進來，再解除就失效", async () => {
  await unbind().catch(() => {}); // 沒有綁定時是 ops_same
  const env = process.env as Record<string, string | undefined>, was = env.NODE_ENV;
  Object.assign(env, { NODE_ENV: "development", DEV_LOGIN: "1" });
  try {
    await assert.rejects((await load("../app/actions.ts")).signInDev(form({ email: EMAIL })), /redirect \/$/);
    assert.equal((await known(cookie()))[0], "ok");
    await unbind();
    assert.equal((await known(cookie()))[0], OUT[0]);
  } finally { delete env.DEV_LOGIN; if (was === undefined) delete env.NODE_ENV; else env.NODE_ENV = was; }
});

check("App：允許登入後、還沒換憑證就被解除，代碼不能用；已經登入的電腦與它的網頁也登出；重新登入就可以", async () => {
  const { allow, choose } = await load("../app/interviews/actions.ts"), { POST } = await load("../app/api/desk/token/route.ts"), session = await load("../app/api/desk/session/route.ts");
  /** 在瀏覽器按「允許」，回傳 App 拿代碼去換的動作。 */
  const allowed = async () => {
    const verifier = randomBytes(32).toString("base64url"), ask = { challenge: createHash("sha256").update(verifier).digest("base64url"), state: "s1" };
    // 兩家公司的人在這一頁也選一次公司，cookie 會重新發
    await assert.rejects(choose(form({ ...ask, tenant: one })), /redirect \/interviews\/device/);
    const r = await allow(form({ ...ask, tenant: one }));
    assert.ok(r.data, r.error);
    const code = new URL(r.data).searchParams.get("code");
    return async () => { const res: Response = await POST(new Request(`${SITE}/api/desk/token`, { method: "POST", body: JSON.stringify({ code, verifier }) })); return { status: res.status, json: await res.json() }; };
  };
  const web = async (token: string) => { const res: Response = await session.POST(new Request(`${SITE}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${token}` } })); return { status: res.status, cookie: /iv_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] }; };
  await signIn();
  const mac = (await (await allowed())()).json.token as string, inside = await web(mac), pending = await allowed();
  assert.equal((await known(inside.cookie!))[0], "ok");
  await unbind();
  const late = await pending();
  assert.deepEqual([late.status, late.json.error?.code], [400, "state"]);
  assert.deepEqual([(await web(mac)).status, (await known(inside.cookie!))[0]], [401, OUT[0]]);
  const refused = await allow(form({ challenge: "c".repeat(43), state: "s", tenant: one }));
  assert.equal(refused.error, MESSAGES.signed_out);
  google.sub = "google-new";
  await signIn();
  const again = (await (await allowed())()).json.token as string, page = await web(again);
  assert.equal(page.status, 200);
  assert.equal((await known(page.cookie!))[0], "ok", "App 的網頁登入看的是那張憑證");
});
