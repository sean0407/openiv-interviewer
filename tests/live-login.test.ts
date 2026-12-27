// 從桌面 App 來的登入：經過 Google 再回到同一次請求（app/api/google）。真的 route.ts 與資料庫規則；Google 與瀏覽器的 cookie 是假的。
// 畫面的部分在 tests/pages/live-login.ts。約定見 CONTRACT.md「桌面 App：面對面面試」的「伺服器」。
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { openCompany } from "../core/tenants.ts";
import { open, seal } from "../core/token.ts";

type Options = { path?: string; maxAge?: number; httpOnly?: boolean; sameSite?: unknown; expires?: Date };
/** 瀏覽器裡的 cookie：名稱加路徑才是同一個，刪的時候路徑不對就刪不掉，和真的一樣。 */
class Jar {
  all = new Map<string, { value: string } & Options>();
  set(name: string, value: string, o: Options = {}) {
    const key = `${name} ${o.path ?? "/"}`;
    if (o.maxAge === 0 || (o.expires && o.expires.getTime() <= Date.now())) this.all.delete(key);
    else this.all.set(key, { value, ...o });
  }
  delete(at: string | { name: string; path?: string }) { this.set(typeof at === "string" ? at : at.name, "", { ...(typeof at === "object" && at), maxAge: 0 }); }
  get(name: string) { const c = this.all.get(`${name} /api/google`) ?? this.all.get(`${name} /`); return c && { name, value: c.value }; }
}
const fake = globalThis as unknown as { testJar: Jar; ivDb?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/headers": "export const cookies = async () => globalThis.testJar; export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); };"
};
registerHooks({
  resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name === "next/server" ? "next/server.js" : name, context))
});
const SITE = "https://opensaid.example.com";
Object.assign(process.env, { AUTH_SECRET: "k".repeat(32), PUBLIC_BASE_URL: SITE, AUTH_GOOGLE_CLIENT_ID: "client", AUTH_GOOGLE_CLIENT_SECRET: "test" });
const load = (path: string) => import(path) as Promise<any>;
const { NextRequest } = await load("next/server.js");

let on: Db, person: { tenant: string; me: string };
let google: { email: string; verified: boolean } | "down";
before(async () => {
  on = await localDb();
  fake.ivDb = Promise.resolve(on);
  const c = await openCompany(on, "登入測試", [{ email: "me@login.test", name: "本人", admin: true }]);
  person = { tenant: c.tenant, me: c.ids[0]! };
  // 只有換代碼的那一個網址會通，其他一律不准連出去
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    if (google === "down") return new Response("", { status: 500 });
    const id = { iss: "https://accounts.google.com", aud: "client", exp: Date.now() / 1000 + 60, email_verified: google.verified, email: google.email, sub: `sub-${google.email}` };
    return Response.json({ id_token: `x.${Buffer.from(JSON.stringify(id)).toString("base64url")}.y` });
  };
});
after(() => on?.end());
beforeEach(() => { fake.testJar = new Jar(); google = { email: "me@login.test", verified: true }; });

const challengeOf = (v: string) => createHash("sha256").update(v).digest("base64url");
const CH = challengeOf("v".repeat(43)), ST = "st_-1", HERE = `/interviews/device?challenge=${CH}&state=${ST}`;
const ASK = `challenge=${CH}&state=${ST}`;
const DEVICE = "iv_device /api/google";

async function start(query = "", headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) {
  const res: Response = await (await load("../app/api/google/start/route.ts")).GET(new NextRequest(`${SITE}/api/google/start${query && `?${query}`}`, { headers }));
  for (const line of res.headers.getSetCookie()) {
    const [first, ...rest] = line.split(/;\s*/), at = first!.indexOf("="), o = new Map(rest.map((r) => { const [k, v] = r.split("="); return [k!.toLowerCase(), v ?? ""]; }));
    fake.testJar.set(first!.slice(0, at), decodeURIComponent(first!.slice(at + 1)), { path: o.get("path"), ...(o.has("max-age") && { maxAge: Number(o.get("max-age")) }), ...(o.has("expires") && { expires: new Date(o.get("expires")!) }), httpOnly: o.has("httponly"), sameSite: o.get("samesite")?.toLowerCase() });
  }
  return new URL(res.headers.get("location")!, SITE);
}
/** Google 轉回來。回傳去哪裡。 */
async function back(oauth: string | null, more = "code=ok") {
  const res: Response = await (await load("../app/api/google/callback/route.ts")).GET(new NextRequest(`${SITE}/api/google/callback?${more}${oauth === null ? "" : `&state=${encodeURIComponent(oauth)}`}`));
  return res.headers.get("location")!;
}
const signedIn = () => open(fake.testJar.get("iv_session")?.value, process.env.AUTH_SECRET!)?.me ?? null;
const oauth = (to: URL) => { assert.equal(to.hostname, "accounts.google.com", String(to)); return to.searchParams.get("state")!; };

test("登入後回到同一次請求；網址多帶的東西不會帶人去別的地方", async () => {
  for (const extra of ["", "&next=https://evil.example/", "&next=//evil.example", "&redirect_uri=https://evil.example/&error=x"]) {
    fake.testJar = new Jar();
    const to = await start(ASK + extra);
    assert.ok(!String(to).includes("evil"), String(to));
    assert.equal(await back(oauth(to), `code=ok${extra}`), HERE);
    assert.equal(signedIn(), person.me);
  }
});

test("iv_device：程式讀不到、Lax、只送給 /api/google、10 分鐘；一次就清掉，成功失敗都一樣", async () => {
  const o = oauth(await start(ASK)), c = fake.testJar.all.get(DEVICE)!;
  assert.deepEqual([c.httpOnly, c.sameSite, c.path, c.maxAge], [true, "lax", "/api/google", 600]);
  assert.equal(await back(o), HERE);
  assert.deepEqual([...fake.testJar.all.keys()], ["iv_session /"], "登入完只剩登入");
  assert.equal(await back(o), "/login?error=state", "同一個回覆不能再用一次");
  for (const [name, fail] of Object.entries({
    沒有代碼: (s: string) => back(s, "error=access_denied"), 換不到: (s: string) => { google = "down"; return back(s); },
    沒驗證: (s: string) => { google = { email: "me@login.test", verified: false }; return back(s); }, 不是成員: (s: string) => { google = { email: "who@login.test", verified: true }; return back(s); }
  })) {
    fake.testJar = new Jar();
    google = { email: "me@login.test", verified: true };
    await fail(oauth(await start(ASK)));
    assert.deepEqual([...fake.testJar.all.keys()], [], name);
  }
  // 超過 10 分鐘，瀏覽器就不再送這個 cookie
  google = { email: "me@login.test", verified: true };
  const late = oauth(await start(ASK));
  fake.testJar.all.delete(DEVICE);
  assert.equal(await back(late), "/");
});

test("iv_device 綁這一次 Google 登入：別次留下的、被改過的、多一段的，都當作沒有，回首頁", async () => {
  const old = (oauth(await start(ASK)), fake.testJar.all.get(DEVICE)!.value);
  const to = oauth(await start(ASK)), good = fake.testJar.all.get(DEVICE)!.value;
  const [, ch, st] = good.split(".");
  for (const bad of [old, `${good}.x`, `${good}.`, `.${ch}.${st}`, `${ch}.${st}`, `${to}.${ch}`, `${to}.${ch!.slice(1)}.${st}`, `${to}.${ch}.a/../b`, `${to}.${ch}.a&next=//evil.example`, "", "..", to]) {
    fake.testJar = new Jar();
    fake.testJar.set("iv_state", to, { path: "/api/google" });
    fake.testJar.set("iv_device", bad, { path: "/api/google" });
    assert.equal(await back(to), "/", bad);
    assert.equal(signedIn(), person.me, "登入本身照常");
  }
});

test("一般登入不留 iv_device，還會清掉上次沒做完的；參數不對、從別的網站來的也一樣", async () => {
  assert.equal(await back(oauth(await start())), "/");
  const cross = [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }];
  const cases: [string, Record<string, string>?][] = [["", undefined], ...cross.map((h): [string, Record<string, string>] => [ASK, h]),
    ...[`challenge=${CH}`, `state=${ST}`, `challenge=${CH.slice(1)}&state=${ST}`, `challenge=${CH}x&state=${ST}`, `challenge=${CH.slice(1)}.&state=${ST}`, `challenge=${CH}&state=`, `challenge=${CH}&state=a.b`, `challenge=${CH}&state=${"s".repeat(129)}`, `challenge=${CH}&state=%0Ax`, `challenge=${CH}%0A&state=${ST}`].map((q): [string] => [q])];
  for (const [query, headers] of cases) {
    fake.testJar = new Jar();
    await start(ASK);
    assert.ok(fake.testJar.all.has(DEVICE));
    const to = await start(query, headers);
    assert.ok(!fake.testJar.all.has(DEVICE), `${query} ${JSON.stringify(headers)}`);
    assert.equal(await back(oauth(to)), "/");
  }
});

test("登入失敗：帶著原因回到同一次請求，再登入一次就好；一般登入回登入頁", async () => {
  const fail = async (query: string, code: string, go: (s: string) => Promise<string>) => assert.equal(await go(oauth(await start(query))), query ? `${HERE}&error=${code}` : `/login?error=${code}`);
  for (const query of [ASK, ""]) {
    google = { email: "who@login.test", verified: true };
    await fail(query, "not_allowed", (s) => back(s));
    google = "down";
    await fail(query, "google", (s) => back(s));
    google = { email: "me@login.test", verified: true };
    await fail(query, "state", (s) => back(s, "error=access_denied"));
    await fail(query, "state", (s) => back(`${s}x`));
    await fail(query, "state", () => back(null));
    assert.equal(signedIn(), null);
  }
  const { AUTH_GOOGLE_CLIENT_ID: id } = process.env;
  delete process.env.AUTH_GOOGLE_CLIENT_ID;
  try { assert.equal((await start(ASK)).href, `${SITE}${HERE}&error=unavailable`); } finally { process.env.AUTH_GOOGLE_CLIENT_ID = id; }
  assert.equal(await back(oauth(await start(ASK))), HERE);
});

test("challenge 或 state 出現兩次：不管順序，都不會用混在一起的值", async () => {
  const other = challengeOf("other");
  const { request } = await load("../core/live.ts");
  for (const [a, b] of [[[CH, other], ST], [[CH, CH], ST], [CH, [ST, "x"]], [CH, [ST, ST]], [[CH], [ST]]]) assert.equal(request(a, b), null, "Next 給頁面的是陣列");
  // 路由只看第一個；第一個不對就是不對，不會改拿第二個
  for (const q of [`challenge=bad&challenge=${CH}&state=${ST}`, `challenge=${CH}&state=a.b&state=${ST}`]) {
    fake.testJar = new Jar();
    await start(q);
    assert.ok(!fake.testJar.all.has(DEVICE), q);
  }
  fake.testJar = new Jar();
  const at = await back(oauth(await start(`challenge=${CH}&challenge=${other}&state=${ST}&state=x`)));
  assert.ok([HERE, "/"].includes(at), at);
});

test("三種憑證不能互相頂替：登入代碼、登入 cookie、裝置憑證", async () => {
  const { deskCode, deskToken, deviceOwner } = await load("../core/live.ts"), key = process.env.AUTH_SECRET!, v = "v".repeat(43);
  const code: string = deskCode(person, CH), cookie = seal({ ...person, exp: Date.now() + 60_000 }, key);
  const state = (e: unknown) => (e as { code?: string }).code === "state" || (e as Error).message === "state", out = (e: unknown) => (e as { code?: string }).code === "signed_out" || (e as Error).message === "signed_out";
  assert.equal(open(code, key), null, "代碼當登入 cookie");
  // 內容像代碼、但用登入 cookie 的方式簽的
  const body = code.split(".")[0]!, crossed = `${body}.${seal({ ...person, exp: 1 }, key).split(".")[1]}`;
  for (const bad of [cookie, crossed, `${body}.`, randomUUID()]) await assert.rejects(deskToken(bad, v), state);
  const { token } = await deskToken(code, v);
  assert.equal((await deviceOwner(`Bearer ${token}`)).me, person.me);
  assert.equal(open(token, key), null, "裝置憑證當登入 cookie");
  await assert.rejects(deskToken(token, v), state);
  for (const bad of [cookie, code, body, sha(token), randomBytes(32).toString("base64url")]) await assert.rejects(deviceOwner(`Bearer ${bad}`), out);
  // 頁面與動作也不認
  const { forForm } = await load("../core/session.ts");
  for (const bad of [code, token]) {
    fake.testJar.set("iv_session", bad);
    await assert.rejects(forForm(person.tenant), out);
  }
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** 和 desktop/live/tests/check.rs 相同，要改就一起改。第二組開頭是 0，第三組最高位是 1（不能算成負數）。 */
const CODES = [["E9Melhoa2OwvFrEMTJguCM0suHe9TGCo-dGC8wC5Y_w", "964 404"], ["t-voxhaGfBijXHrCNlFFjXBYALH1TzEC8q19Q_3se14", "074 192"], ["7lCL86-XJI0aGG8cDE35NyQB8NCS8fu7_flQ70NFM4Y", "933 265"]] as const;
test("核對碼：和 App 算的一樣", async () => {
  const { checkCode } = await load("../core/live.ts");
  for (const [challenge, code] of CODES) assert.equal(checkCode(challenge), code);
});
