// 瀏覽器登出馬上失效：被複製走的 cookie 也不能再用（core/session.ts、core/token.ts、db/0021_sign_out.sql）。約定見 CONTRACT.md「瀏覽器登出馬上失效」。
// 真的 route.ts、伺服器動作與資料庫規則（PGlite）；Google 與瀏覽器的 cookie 是假的。解除 Google 綁定的在 tests/unbind-login.test.ts。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { as, localDb, type Db, type Who } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import { openCompany } from "../core/tenants.ts";
import { open, seal, type Session } from "../core/token.ts";
import { failing } from "./ops-kit.ts";

const fake = globalThis as unknown as { signOutJar: Map<string, string>; ivDb?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/headers": "const jar = () => globalThis.signOutJar; export const cookies = async () => ({ get: (n) => jar().has(n) ? { name: n, value: jar().get(n) } : undefined, set: (n, v) => void jar().set(n, v), delete: (n) => void jar().delete(typeof n === 'string' ? n : n.name) }); export const headers = async () => new Headers({ host: '127.0.0.1:3210' });",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};"
};
registerHooks({
  resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name === "next/server" ? "next/server.js" : name, context))
});
const SITE = "https://opensaid.example.com", SECRET = "k".repeat(32), HOUR = 3600_000, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
Object.assign(process.env, { AUTH_SECRET: SECRET, PUBLIC_BASE_URL: SITE, AUTH_GOOGLE_CLIENT_ID: "client", AUTH_GOOGLE_CLIENT_SECRET: "test" });
const load = (path: string) => import(path) as Promise<any>;
const { NextRequest } = await load("next/server.js");
const root = join(import.meta.dirname, ".."), UP = join(root, "db/0021_sign_out.sql"), DOWN = join(root, "db/rollback/0021_sign_out.sql");

const EMAIL = "me@signout.test", OTHER = "other@signout.test";
let on: Db, has = false, me = "", other = "", one = "", two = "", google: { email: string; sub: string };
before(async () => {
  on = await localDb();
  const people = [{ email: EMAIL, name: "本人", admin: true }, { email: OTHER, name: "別人", admin: true }];
  const a = await openCompany(on, "登出測試一", people), b = await openCompany(on, "登出測試二", people);
  [one, two, me, other] = [a.tenant, b.tenant, a.ids[0]!, a.ids[1]!];
  has = (await sys("select to_regclass('iv.signed_out') is not null as ok"))[0]!.ok;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    const id = { iss: "https://accounts.google.com", aud: "client", exp: Date.now() / 1000 + 60, email_verified: true, ...google };
    return Response.json({ id_token: `x.${Buffer.from(JSON.stringify(id)).toString("base64url")}.y` });
  };
}, { timeout: 60_000 });
after(() => on?.end());
beforeEach(async () => { fake.signOutJar = new Map(); fake.ivDb = Promise.resolve(on); google = { email: EMAIL, sub: "google-me" }; await sys("update iv.accounts set google_sub = null"); if (has) await sys("delete from iv.signed_out"); });
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 30_000 }, async () => { assert.ok(has, "還沒有 db/0021_sign_out.sql"); await f(); });

const sys = (sql: string, params?: unknown[]) => on.tx((q) => q(sql, params));
const held = async () => (await sys("select id, until from iv.signed_out order by until")) as { id: string; until: Date }[];
const form = (v: Record<string, string>) => { const f = new FormData(); for (const [n, x] of Object.entries(v)) f.set(n, x); return f; };
const cookie = () => fake.signOutJar.get("iv_session")!;
const read = (value: string) => open(value, SECRET)!;
const said = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => (e.message.startsWith("redirect") ? e.message : codeOf(e)));
/** 換一個瀏覽器：帶這個 cookie，沒給就是空的。 */
const browser = (value?: string) => { fake.signOutJar = new Map(value === undefined ? [] : [["iv_session", value]]); };
/** 走一次 Google 登入，回傳拿到的 cookie。 */
async function signIn(who = { email: EMAIL, sub: "google-me" }) {
  google = who;
  browser();
  fake.signOutJar.set("iv_state", "st");
  const res: Response = await (await load("../app/api/google/callback/route.ts")).GET(new NextRequest(`${SITE}/api/google/callback?code=ok&state=st`));
  assert.equal(res.headers.get("location"), "/");
  return cookie();
}
const switchTo = async (tenant: string) => { assert.equal(await said((await load("../app/actions.ts")).switchCompany(form({ tenant }))), "redirect /"); return cookie(); };
/** 登入後選第一家公司；兩份 cookie 是同一次登入。 */
async function chosen(who?: { email: string; sub: string }) { const first = await signIn(who); return { first, at: await switchTo(one) }; }
/** 用這個 cookie 按登出，回傳去哪裡；瀏覽器自己的那一份一定要不見。 */
async function leave(value: string) {
  browser(value);
  const to = await said((await load("../app/actions.ts")).signOut());
  assert.equal(fake.signOutJar.has("iv_session"), false, "自己的 cookie 還在");
  return to;
}
/** 帶這個 cookie 時，頁面、表單、停止使用那一頁認不認得。 */
async function known(value: string) {
  const was = fake.signOutJar;
  browser(value);
  try {
    const s = await load("../core/session.ts");
    return [await said(s.signedIn()), await said(s.forForm(open(value, SECRET)?.tenant ?? one)), await said(s.forLeaveForm(one))];
  } finally { fake.signOutJar = was; }
}
const IN = ["ok", "ok", "ok"], OUT = ["redirect /login", "signed_out", "signed_out"];
/** 錯誤紀錄收起來，回傳寫了什麼。 */
async function quiet(f: () => Promise<void>) {
  const log = console.error, out: string[] = [];
  console.error = (...x: unknown[]) => void out.push(x.map(String).join(" "));
  try { await f(); } finally { console.error = log; }
  return out.join("\n");
}

describe("網站", () => {
  check("登出之後，複製走的 cookie 馬上不能用：切換公司前後複製的都一樣；轉到 /login", async () => {
    const { first, at } = await chosen(), later = await switchTo(two);
    assert.equal(new Set([first, at, later]).size, 3);
    assert.deepEqual([await known(at), await known(later), (await known(first))[0]], [IN, IN, "ok"], "登出之前都要能用");
    assert.equal(await leave(later), "redirect /login");
    assert.deepEqual([await known(first), await known(at), await known(later)], [OUT, OUT, OUT]);
  });
  check("登出過的不能再換成別的登入：切換公司、App 登入那一頁選公司都回登入頁，不發新的 cookie", async () => {
    const { at } = await chosen(), ask = { challenge: "A".repeat(43), state: "s" };
    await leave(at);
    const { choose, allow } = await load("../app/interviews/actions.ts"), { switchCompany } = await load("../app/actions.ts");
    for (const go of [() => switchCompany(form({ tenant: two })), () => choose(form({ ...ask, tenant: two }))]) {
      browser(at);
      assert.equal(await said(go()), "redirect /login");
      assert.equal(cookie(), at);
    }
    assert.equal((await allow(form({ ...ask, tenant: one }))).error, MESSAGES.signed_out);
  });
  check("只登出這一次的登入：同一個人在別的瀏覽器、別的人都照舊；登出後可以再登入", async () => {
    const here = await chosen(), there = await chosen(), them = await chosen({ email: OTHER, sub: "google-other" });
    assert.equal(await leave(here.at), "redirect /login");
    assert.deepEqual([await known(here.at), await known(there.at), await known(them.at)], [OUT, IN, IN]);
    const again = await chosen();
    assert.deepEqual([await known(again.at), await known(here.at)], [IN, OUT]);
  });
  check("每次登入一個新的編號，切換公司、在 App 登入那一頁選公司都照抄，到期時間也不變", async () => {
    const { first, at } = await chosen(), next = await signIn();
    assert.match(read(first).id ?? "", UUID);
    assert.notEqual(read(next).id, read(first).id);
    browser(at);
    assert.match(await said((await load("../app/interviews/actions.ts")).choose(form({ challenge: "A".repeat(43), state: "s", tenant: two }))), /^redirect \/interviews\/device/);
    for (const c of [at, cookie()]) assert.deepEqual([read(c).id, read(c).exp, read(c).at], [read(first).id, read(first).exp, read(first).at]);
    assert.equal(read(cookie()).tenant, two);
  });
  // 新加一個發 cookie 的地方，不能忘了編號
  test("每一個發登入 cookie 的地方：真的登入的給新編號，其他的照抄編號、登入時間與到期時間", () => {
    const src = ["app/actions.ts", "app/interviews/actions.ts", "app/api/google/callback/route.ts"].map((f) => readFileSync(join(root, f), "utf8")).join("\n");
    const all = [...src.matchAll(/\bbegin\(\{([^}]*)\}([^;]*)\)/g)], real = all.filter((m) => /id: randomUUID\(\)/.test(m[1]!)), copies = all.filter((m) => !real.includes(m));
    assert.deepEqual([real.length, copies.length, [...src.matchAll(/\bbegin\(/g)].length], [2, 2, 4]);
    for (const m of real) assert.match(m[1]!, /at: Date\.now\(\)/);
    for (const m of copies) for (const part of [/at: s\.at/, /key: s\.key/, /id: s\.id/, /s\.exp/]) assert.match(m[1]! + m[2]!, part);
  });
  check("測試登入也有編號，登出一樣馬上失效", async () => {
    const env = process.env as Record<string, string | undefined>, was = env.NODE_ENV;
    Object.assign(env, { NODE_ENV: "development", DEV_LOGIN: "1" });
    try {
      browser();
      assert.equal(await said((await load("../app/actions.ts")).signInDev(form({ email: EMAIL }))), "redirect /");
      const mine = cookie();
      assert.match(read(mine).id ?? "", UUID);
      assert.equal((await known(mine))[0], "ok");
      assert.equal(await leave(mine), "redirect /login");
      assert.deepEqual(await known(mine), OUT);
    } finally { delete env.DEV_LOGIN; if (was === undefined) delete env.NODE_ENV; else env.NODE_ENV = was; }
  });
  check("上線前發的 cookie 沒有編號：照常能用、能切換公司；登出不出錯，只刪自己的那一份，資料庫不記", async () => {
    const old = seal({ me, tenant: one, exp: Date.now() + HOUR, at: Date.now() }, SECRET);
    await sys("update iv.accounts set login_key = null where id = $1", [me]);
    assert.deepEqual(await known(old), IN);
    browser(old);
    assert.equal(read(await switchTo(two)).id, undefined);
    assert.equal(await leave(old), "redirect /login");
    assert.deepEqual([await held(), await known(old)], [[], IN]);
  });
  test("編號不是 uuid 的整張不認；沒有編號、正確的編號照收", () => {
    const s: Session = { me: "m", tenant: null, exp: Date.now() + HOUR }, id = randomUUID();
    assert.deepEqual([open(seal(s, SECRET), SECRET), open(seal({ ...s, id }, SECRET), SECRET)], [s, { ...s, id }]);
    for (const bad of ["", "x", 5, null, true, {}, [id], `${id}x`, ` ${id}`, `${id}\n`, id.replaceAll("-", ""), `{${id}}`]) assert.equal(open(seal({ ...s, id: bad as never }, SECRET), SECRET), null, JSON.stringify(bad));
  });
  check("沒有登入、登入已經到期、按兩次登出：都回登入頁，不出錯", async () => {
    const { at } = await chosen(), late = seal({ ...read(at), exp: Date.now() - 1 }, SECRET);
    for (const value of ["", "x.y", late]) assert.equal(await leave(value), "redirect /login");
    assert.deepEqual(await held(), []);
    for (let i = 0; i < 2; i++) assert.equal(await leave(at), "redirect /login");
    assert.deepEqual((await held()).map((r) => r.id), [read(at).id]);
  });
  check("被停用、不在任何公司的人：登出一樣記得進去", async () => {
    const { at } = await chosen({ email: OTHER, sub: "google-other" });
    await sys("update iv.memberships set active = false where account_id = $1", [other]);
    try {
      assert.equal((await known(at))[0], "redirect /login?error=not_allowed");
      assert.equal(await leave(at), "redirect /login");
    } finally { await sys("update iv.memberships set active = true where account_id = $1", [other]); }
    assert.deepEqual(await known(at), OUT);
  });
  check("紀錄留得比登入久 1 小時：資料庫的鐘快一點，也不會在登入到期前就清掉", async () => {
    const { at } = await chosen(), exp = read(at).exp;
    assert.equal(await leave(at), "redirect /login");
    const row = (await held()).find((r) => r.id === read(at).id)!;
    assert.ok(Math.abs(row.until.getTime() - exp - HOUR) < 5_000, `${(row.until.getTime() - exp) / 1000} 秒`);
  });
  check("資料庫卡住沒有回應：最多等 5 秒，cookie 照樣刪掉，說只在這個瀏覽器登出；紀錄剛好一行 sign_out_slow、不寫是誰，之後做完了不再多寫", async () => {
    const { at } = await chosen(), was = fake.ivDb, from = Date.now();
    let go = async () => {}, stop: NodeJS.Timeout;
    fake.ivDb = Promise.resolve({ end: async () => {}, tx: (run) => new Promise((ok, no) => { go = () => on.tx(run).then(ok as never, no); }) } as Db);
    const slow = await quiet(async () => {
      try {
        const said = await Promise.race([leave(at), new Promise((r) => { stop = setTimeout(r, 9_000, "還在等"); })]);
        assert.equal(said, "redirect /login?error=sign_out_partly");
        assert.ok(Date.now() - from < 8_000);
        assert.equal(cookie(), undefined);
      } finally { clearTimeout(stop!); fake.ivDb = was; }
    });
    for (const secret of [read(at).id!, me, at]) assert.ok(!slow.includes(secret), "紀錄裡有登入的資料");
    assert.deepEqual(await held(), []);
    // 卡住的那一筆後來做完：記得進去，不再寫紀錄
    const later = await quiet(async () => { await go(); await new Promise((r) => setTimeout(r, 50)); });
    assert.deepEqual([(await held()).map((r) => r.id), later], [[read(at).id], ""]);
    assert.deepEqual(slow.split("\n").filter(Boolean), ["[db] sign_out_slow"]);
  });
  check("資料庫連不上：自己的 cookie 照樣刪掉，轉到 sign_out_partly；複製的那一份真的還能用，所以不能說完全登出；紀錄不寫編號", async () => {
    const down = () => Promise.reject(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }));
    const ways: Record<string, () => Promise<Db>> = {
      交易開不了: async () => ({ tx: down, end: async () => {} }), 連不上: () => { const p = down(); p.catch(() => {}); return p as Promise<never>; }, 記的時候斷線: async () => failing(on, /iv\.sign_out\(/)
    };
    for (const [what, way] of Object.entries(ways)) {
      const { at } = await chosen();
      const log = await quiet(async () => {
        fake.ivDb = way();
        assert.equal(await leave(at), "redirect /login?error=sign_out_partly", what);
      });
      fake.ivDb = Promise.resolve(on);
      for (const secret of [read(at).id!, me, at]) assert.ok(!log.includes(secret), `${what}：紀錄裡有登入的資料`);
      assert.doesNotMatch(log, /sign_out_slow/, `${what}：馬上就失敗的不是沒有回應`);
      assert.deepEqual([await held(), await known(at)], [[], IN], what);
    }
    const says = MESSAGES.sign_out_partly ?? "";
    assert.match(says, /這個瀏覽器已經登出/); assert.match(says, /沒能|無法|沒有辦法/); assert.match(says, /最晚[^。]*12 小時/); assert.doesNotMatch(says, /完全登出|全部登出|都已經?登出/);
  });
  check("查有沒有登出過時資料庫出錯：不能當成還登入著", async () => {
    const { at } = await chosen();
    await quiet(async () => {
      fake.ivDb = Promise.resolve(failing(on, /iv\.is_signed_out\(/));
      for (const got of await known(at)) assert.notEqual(got, "ok");
    });
  });
  check("App 換來的登入沒有編號，登出照舊：作廢那張憑證，不記在這裡；瀏覽器、別的電腦照舊；作廢不了就丟錯", async () => {
    const { POST } = await load("../app/api/desk/session/route.ts"), web = (await chosen()).at;
    const enter = async () => {
      const token = randomBytes(32).toString("base64url");
      await sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [one, me, createHash("sha256").update(token).digest("hex")]);
      const res: Response = await POST(new Request(`${SITE}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${token}` } }));
      assert.equal(res.status, 200);
      return /iv_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
    };
    const mine = await enter(), another = await enter();
    assert.deepEqual([read(mine).id, read(mine).at, typeof read(mine).device], [undefined, undefined, "string"]);
    await quiet(async () => {
      fake.ivDb = Promise.resolve(failing(on, /update iv\.devices/));
      browser(mine);
      assert.doesNotMatch(await said((await load("../app/actions.ts")).signOut()), /^redirect|^ok$/, "作廢不了不能說已經登出");
      fake.ivDb = Promise.resolve(on);
    });
    assert.equal((await known(mine))[0], "ok");
    assert.equal(await leave(mine), "redirect /login");
    assert.deepEqual([(await known(mine)).slice(0, 2), (await known(another)).slice(0, 2), await known(web), await held()], [OUT.slice(0, 2), IN.slice(0, 2), IN, []]);
  });
  test("不在任何公司的人登入：分不出原因，所以可能的都說到，請他問管理員", () => {
    const says = MESSAGES.not_allowed ?? "";
    assert.doesNotMatch(says, /還沒有被任何公司加入/);
    for (const part of [/還沒有?[^。]*加入/, /停用/, /刪除/, /管理員/]) assert.match(says, part);
  });
});

describe("表與權限", () => {
  const app = <T>(who: Who, sql: string, params?: unknown[]) => as(who, (q) => q(sql, params), on) as Promise<T>;
  const out = (id: unknown, until: Date | null = new Date(Date.now() + HOUR), who: Who = { me, tenant: null }) => app(who, "select iv.sign_out($1, $2)", [id, until]);
  const gone = async (id: string | null) => (await app<{ yes: boolean }[]>({ me, tenant: null }, "select iv.is_signed_out($1) as yes", [id]))[0]!.yes;

  check("只有編號與到期時間兩欄，看不出是誰；有 RLS、沒有規則、沒有觸發器；網站身分讀寫不了", async () => {
    const columns = await sys("select column_name as c, data_type as t, is_nullable as n from information_schema.columns where table_schema = 'iv' and table_name = 'signed_out' order by 1");
    assert.deepEqual(columns.map((r) => [r.c, r.t, r.n]), [["id", "uuid", "NO"], ["until", "timestamp with time zone", "NO"]]);
    const [t] = await sys(`select relrowsecurity as rls, relowner::regrole::text as owner, (select count(*)::int from pg_policies where schemaname = 'iv' and tablename = 'signed_out') as rules,
      (select count(*)::int from pg_trigger where tgrelid = c.oid and not tgisinternal) as triggers from pg_class c where oid = 'iv.signed_out'::regclass`);
    assert.deepEqual(t, { rls: true, owner: "iv_owner", rules: 0, triggers: 0 });
    for (const role of ["iv_app", "iv_pay", "iv_job", "iv_ops"]) assert.equal((await sys("select has_any_column_privilege($1, 'iv.signed_out', 'select, insert, update, references') or has_table_privilege($1, 'iv.signed_out', 'delete, truncate, trigger') as yes", [role]))[0]!.yes, false, role);
    const id = randomUUID();
    await out(id);
    for (const who of [{ me, tenant: one }, { me, tenant: null }, { me: null, tenant: null }]) for (const sql of [
      "select 1 from iv.signed_out", "select count(*) from iv.signed_out", "insert into iv.signed_out (id, until) values (gen_random_uuid(), now())", "update iv.signed_out set until = now()", "delete from iv.signed_out", "truncate iv.signed_out"
    ]) await assert.rejects(app(who, sql), { code: "42501" }, sql);
    assert.deepEqual((await held()).map((r) => r.id), [id]);
    assert.deepEqual(await sys("select action from iv.audit where action like 'signed_out%' or target like '%' || $1 || '%' or detail::text like '%' || $1 || '%'", [id]), [], "不進稽核");
  });
  check("兩個函式：擁有者權限、search_path 固定、只有網站身分能用；is_signed_out 是 stable", async () => {
    const f = await sys(`select p.oid::regprocedure::text as f, p.prorettype::regtype::text as gives, p.prosecdef as definer, p.proowner::regrole::text as owner, p.provolatile as v, p.proconfig as config,
      array(select r from unnest(array['iv_app', 'iv_pay', 'iv_job', 'iv_ops', 'public']) r where has_function_privilege(r, p.oid, 'execute')) as who
      from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.proname in ('sign_out', 'is_signed_out') order by 1`);
    const same = { definer: true, owner: "iv_owner", config: ["search_path=pg_catalog, pg_temp"], who: ["iv_app"] };
    assert.deepEqual(f, [{ f: "iv.is_signed_out(uuid)", gives: "boolean", v: "s", ...same }, { f: "iv.sign_out(uuid,timestamp with time zone)", gives: "void", v: "v", ...same }]);
  });
  check("沒有身分不能叫 sign_out：forbidden，什麼都沒記；有人沒有公司可以", async () => {
    const id = randomUUID();
    for (const tenant of [null, one]) assert.equal(await out(id, undefined, { me: null, tenant }).then(() => "ok", codeOf), "forbidden");
    assert.deepEqual([await held(), await gone(id)], [[], false]);
    await out(id);
    assert.deepEqual([await gone(id), await gone(randomUUID()), await gone(null)], [true, false, false]);
  });
  check("同一個編號再叫一次不出錯，還是一列；到期時間照給的記，最多到 13 小時後", async () => {
    const [near, far] = [randomUUID(), randomUUID()], until = new Date(Date.now() + 2 * HOUR);
    for (let i = 0; i < 2; i++) await out(near, until);
    await out(far, new Date(Date.now() + 720 * HOUR)); await out(far, new Date(Date.now() + 720 * HOUR));
    const [a, b, more] = await held();
    assert.equal(more, undefined);
    assert.deepEqual([a!.id, a!.until.getTime(), b!.id], [near, until.getTime(), far]);
    const left = b!.until.getTime() - Date.now();
    assert.ok(left > 12.9 * HOUR && left < 13.1 * HOUR, `記到 ${left / HOUR} 小時後`);
    assert.ok(12 * HOUR < left, "登入 12 小時，不能比它早清掉");
  });
  check("過期的在下一次有人登出時清掉，不管是誰的；還沒到期的留著", async () => {
    const [past, keep, now] = [randomUUID(), randomUUID(), randomUUID()];
    await sys("insert into iv.signed_out (id, until) values ($1, now() - interval '1 second'), ($2, now() + interval '1 minute')", [past, keep]);
    await out(now, new Date(Date.now() + HOUR), { me: other, tenant: null });
    assert.deepEqual((await held()).map((r) => r.id), [keep, now]);
  });
  test("回復檔：回得去、不留東西，別的規則不變；再套一次和原來一樣；有人登出過也行", { timeout: 60_000 }, async () => {
    for (const f of [UP, DOWN]) assert.ok(existsSync(f), `還沒有 ${f}`);
    const mine = await localDb();
    try {
      const apply = (path: string) => mine.tx((q) => q(`do $file$ begin execute $body$${readFileSync(path, "utf8")}$body$; end $file$`));
      const rules = async () => (await mine.tx((q) => q(`select oid::regprocedure::text || pg_get_functiondef(oid) || proowner::regrole || coalesce(proacl::text, '') as x from pg_proc where pronamespace = 'iv'::regnamespace
        union all select conrelid::regclass || conname || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'iv'::regnamespace
        union all select tgrelid::regclass || tgname from pg_trigger where tgrelid::regclass::text like 'iv.%' and not tgisinternal
        union all select tablename || policyname || coalesce(qual, '') || coalesce(with_check, '') from pg_policies where schemaname = 'iv'
        union all select indexdef from pg_indexes where schemaname = 'iv'
        union all select a.attrelid::regclass || '.' || attname || format_type(atttypid, atttypmod) || attnotnull || coalesce(attacl::text, '') from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'iv'::regnamespace and c.relkind = 'r' and attnum > 0 and not attisdropped
        union all select relname || relrowsecurity || relowner::regrole || coalesce(relacl::text, '') from pg_class where relnamespace = 'iv'::regnamespace order by 1`))).map((r) => r.x as string);
      // 別的函式也會丟代碼 signed_out，所以只看名稱
      const NEW = /^(iv\.)?signed_out| ON iv\.signed_out |^iv\.(sign_out|is_signed_out)\(/, full = await rules();
      await as({ me: randomUUID(), tenant: null }, (q) => q("select iv.sign_out(gen_random_uuid(), now() + interval '1 hour')"), mine);
      await apply(DOWN);
      const plain = await rules();
      assert.deepEqual(plain, full.filter((x) => !NEW.test(x)));
      await apply(UP);
      assert.deepEqual(await rules(), full);
      await apply(DOWN); assert.deepEqual(await rules(), plain); await apply(UP);
    } finally { await mine.end(); }
  });
});
