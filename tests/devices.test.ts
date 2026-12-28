// 逐台登出電腦，以及停用、停權時全部作廢。約定見 CONTRACT.md「登入的電腦」。
// 真的資料庫規則（PGlite）、真的 app/api/desk 與伺服器動作；瀏覽器的 cookie 是假的。同時發生的在 tests/devices-parallel.test.ts，畫面在 tests/pages/devices.ts，App 那一端在 desktop/live/tests/revoked.rs。
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { as, localDb, type Db } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { deskCode } from "../core/live.ts";
import { openCompany } from "../core/tenants.ts";
import { seal } from "../core/token.ts";
import { sha } from "./candidates-kit.ts";
import { script } from "./closing-kit.ts";
import { company, line, type Company } from "./quota-kit.ts";

type Who = { me: string; tenant: string };
const fake = globalThis as unknown as { devicesCookies: Map<string, string>; ivDb?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/headers": "const jar = () => globalThis.devicesCookies; export const cookies = async () => ({ get: (n) => jar().has(n) ? { name: n, value: jar().get(n) } : undefined, set: (n, v) => void jar().set(n, v), delete: (n) => void jar().delete(n) }); export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)) });
process.env.AUTH_SECRET = "k".repeat(32);
const root = join(import.meta.dirname, "..");
const load = (path: string) => { assert.ok(existsSync(join(root, path)), `還沒有 ${path}`); return import(`../${path}`) as Promise<any>; };

let on: Db, c: Company, other: Who;
before(async () => {
  on = await localDb();
  c = await company(on, 50);
  const b = await openCompany(on, "別家公司", [{ email: `admin-${randomUUID()}@example.com`, name: "別家管理員", admin: true }]);
  other = { me: b.ids[0]!, tenant: b.tenant };
});
after(() => on?.end());
beforeEach(() => { [fake.devicesCookies, fake.ivDb] = [new Map(), Promise.resolve(on)]; });

/** 登入一台電腦：走真的換憑證路徑。 */
async function computer(who: Who, ...[system]: [unknown?]) {
  const verifier = randomBytes(32).toString("base64url"), code = deskCode(who, createHash("sha256").update(verifier).digest("base64url"));
  const { POST } = await load("app/api/desk/token/route.ts");
  const r: Response = await POST(new Request("https://opensaid.example.com/api/desk/token", { method: "POST", body: JSON.stringify({ code, verifier, system }) }));
  const json = await r.json();
  assert.equal(r.status, 200, JSON.stringify(json));
  const token = json.token as string, [d] = await c.sys("select id from iv.devices where token_hash = $1", [sha(token)]);
  return { token, id: d!.id as string };
}
async function desk(token: string, method: string, path: string, body?: unknown) {
  const [at, query = ""] = path.split("?"), [, id, rest = ""] = /^\/interviews(?:\/([^/]+)(\/.+)?)?$/.exec(at!)!;
  const said = /^\/lines\/(.+)$/.exec(rest)?.[1];
  const { [method]: go } = await load(`app/api/desk/interviews${id ? "/[id]" : ""}${said ? "/lines/[line]" : rest}/route.ts`);
  const r: Response = await go(new Request(`https://opensaid.example.com/api/desk${at}${query && `?${query}`}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined && { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id, line: said }) });
  const json = await r.json();
  return { said: `${r.status} ${json.error?.code ?? ""}${json.error && "revoked" in json.error ? ` revoked=${json.error.revoked}` : ""}`.trim(), json };
}
const GONE = "401 signed_out revoked=true";
const works = async (d: { token: string }) => (await desk(d.token, "GET", "/interviews")).said;
const login = (who: Who, more = {}) => { fake.devicesCookies = new Map([["iv_session", seal({ ...who, ...more, exp: Date.now() + 3600_000 }, process.env.AUTH_SECRET!)]]); };
const form = (v: Record<string, string>) => { const f = new FormData(); for (const [n, x] of Object.entries(v)) f.set(n, x); return f; };
/** 在瀏覽器按「登出這台」。 */
async function out(who: Who, device: string): Promise<{ ok?: string; error?: string }> {
  login(who);
  return (await load("app/devices/actions.ts")).signOutDevice(form({ tenant: who.tenant, device }));
}
const lists = async () => (await load("core/devices.ts")) as { mine: (q: unknown) => Promise<Record<string, unknown>[]>; others: (q: unknown) => Promise<Record<string, unknown>[]> };
const own = async (who: Who) => { const { mine } = await lists(); return as(who, (q) => mine(q), on); };
const rest = async (who: Who) => { const { others } = await lists(); return as(who, (q) => others(q), on); };
const revokedAt = async (id: string) => (await c.sys("select revoked_at from iv.devices where id = $1", [id]))[0]!.revoked_at as Date | null;
const person = async (who: Who) => (await c.sys("select is_admin, can_hire, version from iv.memberships where tenant_id = $1 and account_id = $2", [who.tenant, who.me]))[0]!;
/** 管理員在「成員」勾掉或勾回「啟用」。 */
async function active(who: Who, yes: boolean) {
  const p = await person(who);
  login(c.admin);
  const r = await (await load("app/actions.ts")).editPerson(form({ tenant: who.tenant, account: who.me, version: String(p.version), ...(p.is_admin && { admin: "on" }), ...(p.can_hire && { hire: "on" }), ...(yes && { active: "on" }) }));
  assert.equal(r.error, undefined, r.error);
}

describe("看", () => {
  test("自己的：只有自己登入中的電腦，只有系統種類、登入時間、最後使用時間", async () => {
    const mac = await computer(c.iv, "mac"), win = await computer(c.iv, "windows"), old = await computer(c.iv), gone = await computer(c.iv);
    await computer(c.lead);
    await c.sys("update iv.devices set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where id = $1", [old.id]);
    await out(c.iv, gone.id);
    await c.sys("update iv.devices set seen_at = now() - interval '1 hour' where id = $1", [mac.id]);
    const got = await own(c.iv);
    assert.deepEqual(got.map((d) => [d.id, d.system]), [[win.id, "windows"], [mac.id, "mac"]], "最近用的在前面；過期、登出的不列");
    for (const d of got) {
      assert.deepEqual(Object.keys(d).sort(), ["created_at", "id", "seen_at", "system"]);
      assert.ok(d.created_at instanceof Date && d.seen_at instanceof Date);
    }
  });

  test("公司其他人的：只有管理員看得到；沒有別家公司的、沒有憑證；面試官與職缺負責人都是沒有權限", async () => {
    const iv = await computer(c.iv), lead = await computer(c.lead, "windows"), mine = await computer(c.admin), far = await computer(other);
    const got = await rest(c.admin), ids = got.map((d) => d.id);
    assert.ok(ids.includes(iv.id) && ids.includes(lead.id));
    assert.ok(!ids.includes(mine.id), "自己的列在「我的電腦」");
    assert.ok(!ids.includes(far.id), "看到別家公司的");
    for (const d of got) assert.deepEqual(Object.keys(d).sort(), ["account_id", "created_at", "email", "id", "name", "seen_at", "system"]);
    assert.ok(!JSON.stringify(got).includes(sha(iv.token)));
    for (const who of [c.iv, c.lead]) {
      await assert.rejects(rest(who), /forbidden/);
      assert.deepEqual((await as(who, (q) => q("select distinct account_id from iv.devices"), on)).map((r) => r.account_id), [who.me], "資料列規則只給看自己的");
    }
    await assert.rejects(rest({ me: other.me, tenant: c.tenant }), /forbidden/);
  });

  test("系統種類由 App 說，只認得 mac 與 windows；沒說、亂說都是 unknown，不擋登入、不留下原文", async () => {
    for (const [said, kept] of [["mac", "mac"], ["windows", "windows"], [undefined, "unknown"], ["", "unknown"], ["Windows 11 HOST-王小明", "unknown"], [["mac"], "unknown"], [{ mac: 1 }, "unknown"], [null, "unknown"]] as const) {
      const d = await computer(c.iv, said);
      assert.equal((await c.sys("select system from iv.devices where id = $1", [d.id]))[0]!.system, kept, JSON.stringify(said));
    }
  });

  test("最後使用時間：App 查詢和 App 裡的網頁都算；5 分鐘內不重寫，作廢後不再動，也不進稽核", async () => {
    const d = await computer(c.iv), at = async () => ((await c.sys("select seen_at from iv.devices where id = $1", [d.id]))[0]!.seen_at as Date).getTime();
    const back = (minutes: number) => c.sys("update iv.devices set seen_at = now() - make_interval(mins => $2) where id = $1", [d.id, minutes]);
    const count = async () => (await c.sys("select 1 from iv.audit where action like 'devices.%' and target like $1", [`${d.id}%`])).length, was = await count();
    await back(4); let t = await at();
    await works(d);
    assert.equal(await at(), t, "5 分鐘內又寫了一次");
    await back(6); t = await at();
    await works(d);
    assert.ok(await at() > t + 5 * 60_000, "App 用了沒有記");
    await back(6); t = await at();
    login(c.iv, { device: sha(d.token) });
    await (await load("app/devices/actions.ts")).signOutDevice(form({ tenant: c.tenant, device: d.id }));
    assert.ok(await at() > t + 5 * 60_000, "App 裡的網頁用了沒有記");
    assert.equal(await count(), was, "每用一次就多一筆稽核");
    await out(c.iv, d.id);
    await back(6); t = await at();
    await works(d);
    assert.equal(await at(), t);
  });
});

describe("登出一台", () => {
  test("自己的、管理員登出同公司的：只有那一台失效，別台照用；App 的網頁登入跟著失效；再按一次也說好了，時間不變", async () => {
    for (const who of [c.iv, c.admin]) {
      const lost = await computer(c.iv), keep = await computer(c.iv);
      const { POST } = await load("app/api/desk/session/route.ts");
      const cookie = /^iv_session=([^;]+)/.exec((await POST(new Request("https://opensaid.example.com/api/desk/session", { method: "POST", headers: { authorization: `Bearer ${lost.token}` } }), {})).headers.get("set-cookie")!)![1]!;
      const r = await out(who, lost.id);
      assert.deepEqual([r.error, typeof r.ok], [undefined, "string"]);
      assert.deepEqual([await works(lost), await works(keep)], [GONE, "200"]);
      fake.devicesCookies = new Map([["iv_session", cookie]]);
      assert.equal((await (await load("app/actions.ts")).addPerson(form({ tenant: c.tenant, name: "不該加入", email: "no@example.com" }))).error, MESSAGES.signed_out);
      const at = await revokedAt(lost.id);
      assert.equal((await out(who, lost.id)).error, undefined);
      assert.deepEqual(await revokedAt(lost.id), at);
      const [log] = await c.sys("select actor, action, detail from iv.audit where target like $1 and action = 'devices.update'", [`${lost.id}%`]);
      assert.deepEqual([log!.actor, log!.detail], [who.me, { changed: ["revoked_at"] }], "稽核要看得出是誰登出的");
    }
  });

  test("面試官或負責人登出別人的、管理員登出別家公司的、猜的編號、亂填：都說找不到，什麼都沒變", async () => {
    const admin = await computer(c.admin), iv = await computer(c.iv), far = await computer(other);
    for (const [who, id] of [[c.iv, admin.id], [c.lead, iv.id], [c.lead, admin.id], [c.admin, far.id], [other, iv.id], [c.admin, randomUUID()], [c.admin, "1' or 1=1"], [c.admin, ""]] as const)
      assert.equal((await out(who, id)).error, MESSAGES.not_found, id);
    // 表單上的公司換成別家的也不行
    login(other);
    assert.ok((await (await load("app/devices/actions.ts")).signOutDevice(form({ tenant: c.tenant, device: iv.id }))).error);
    await assert.rejects(as({ me: other.me, tenant: c.tenant }, (q) => q("select iv.sign_out_device($1)", [iv.id]), on), /not_found/);
    await assert.rejects(as({ me: null, tenant: null }, (q) => q("select iv.sign_out_device($1)", [iv.id]), on), /not_found/);
    for (const d of [admin, iv, far]) assert.equal(await works(d), "200");
  });

  test("App 裡不能做：自己的、別人的都不行", async () => {
    const d = await computer(c.admin), target = await computer(c.iv);
    for (const id of [d.id, target.id]) {
      login(c.admin, { device: sha(d.token) });
      assert.equal((await (await load("app/devices/actions.ts")).signOutDevice(form({ tenant: c.tenant, device: id }))).error, MESSAGES.browser_only);
    }
    assert.deepEqual([await works(d), await works(target)], ["200", "200"]);
  });

  test("正在收音的那台：查詢、送字、改說話者、結束都是 401，說得出是被登出；另一台馬上可以接著收，不用等 2 分鐘", async () => {
    const lost = await computer(c.iv), next = await computer(c.iv, "windows"), { id } = await c.planned([c.iv]), at = `/interviews/${id}`, said = line();
    assert.equal((await desk(lost.token, "POST", `${at}/start`, { mode: "room" })).said, "200");
    assert.equal((await desk(lost.token, "POST", `${at}/lines`, { lines: [said] })).said, "200");
    assert.equal((await desk(next.token, "POST", `${at}/start`, { mode: "room" })).said, "409 other_device");
    await out(c.admin, lost.id);
    assert.equal((await desk(lost.token, "GET", `${at}?listening=1`)).said, GONE);
    assert.equal((await desk(lost.token, "POST", `${at}/lines`, { lines: [line()] })).said, GONE);
    assert.equal((await desk(lost.token, "POST", `${at}/start`, { mode: "room" })).said, GONE);
    assert.equal((await desk(lost.token, "PATCH", `${at}/lines/${said.client_id}`, { speaker: "candidate" })).said, GONE);
    assert.equal((await desk(lost.token, "POST", `${at}/end`)).said, GONE);
    assert.equal((await desk(next.token, "POST", `${at}/start`, { mode: "room" })).said, "200");
    assert.equal((await c.sys("select 1 from iv.lines where interview_id = $1", [id])).length, 1);
  });

  test("核對完憑證、還沒做事的那一瞬間被登出：也要說是被登出，App 才會停", async () => {
    const d = await computer(c.iv), { id } = await c.planned([c.iv]);
    assert.equal((await desk(d.token, "POST", `/interviews/${id}/start`, { mode: "room" })).said, "200");
    let n = 0;
    fake.ivDb = Promise.resolve({ tx: async (run) => {
      const r = await on.tx(run);
      if (++n === 1) await c.sys("update iv.devices set revoked_at = now() where id = $1", [d.id]);
      return r;
    }, end: async () => {} } as Db);
    assert.equal((await desk(d.token, "GET", `/interviews/${id}?listening=1`)).said, GONE);
  });

  /** 核對憑證的那個交易一結束就做 then；之後第 dies 個交易連不上資料庫。 */
  const between = (then: () => Promise<unknown>, dies = 0) => {
    let n = 0;
    fake.ivDb = Promise.resolve({ tx: async (run) => {
      if (++n === dies) throw Object.assign(new Error("連不上"), { code: "ECONNREFUSED" });
      const r = await on.tx(run);
      if (n === 1) await then();
      return r;
    }, end: async () => {} } as Db);
  };
  test("核對完憑證才被登出或停用：不能是 404（App 會把字刪掉），要說得出被登出；問不出來是 503，App 會再試。剛好送到的字存好了就說存好，下一次才說", async () => {
    const stop = (yes: boolean) => c.sys("update iv.memberships set active = $3 where tenant_id = $1 and account_id = $2", [c.tenant, c.iv.me, yes]);
    const ways = { 登出: (id: string) => as(c.iv, (q) => q("select iv.sign_out_device($1)", [id]), on), 停用: () => stop(false) };
    for (const [how, way] of Object.entries(ways)) for (const [method, more, body] of [["GET", "", undefined], ["GET", "?listening=1", undefined], ["POST", "/lines", { lines: [line()] }]] as const) for (const lost of [false, true]) {
      // 只登出這台、人還有權限：送字和「登出前一刻送到」一樣，已經存好了，不會問到第 3 個交易
      const kept = how === "登出" && method === "POST";
      if (kept && lost) continue;
      const d = await computer(c.iv), { id } = await c.planned([c.iv]), what = `${how} ${method} ${more}${lost ? "，問不出來" : ""}`;
      assert.equal((await desk(d.token, "POST", `/interviews/${id}/start`, { mode: "room" })).said, "200");
      try {
        // 第 1 個交易核對憑證、第 2 個做事、第 3 個問是不是被登出
        between(() => way(d.id), lost ? 3 : 0);
        assert.equal((await desk(d.token, method, `/interviews/${id}${more}`, body)).said, kept ? "200" : lost ? "503 unavailable" : GONE, what);
        fake.ivDb = Promise.resolve(on);
        assert.equal((await desk(d.token, method, `/interviews/${id}${more}`, body)).said, GONE, `${what}：下一次`);
      } finally {
        fake.ivDb = Promise.resolve(on);
        await stop(true);
      }
      assert.equal((await c.sys("select 1 from iv.lines where interview_id = $1", [id])).length, kept ? 1 : 0, `${what}：存進去的句數`);
    }
  });
  test("只是不再負責這一場、憑證還有效：照舊是 404，不說被登出", async () => {
    const d = await computer(c.iv), { id } = await c.planned([c.lead]);
    for (const [method, more, body] of [["GET", "", undefined], ["POST", "/lines", { lines: [line()] }]] as const) assert.equal((await desk(d.token, method, `/interviews/${id}${more}`, body)).said, "404 not_found");
  });

  test("過期的、不認得的憑證：照舊只說 signed_out，不說被登出（收音中過期要能繼續收）", async () => {
    const d = await computer(c.iv);
    await c.sys("update iv.devices set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where id = $1", [d.id]);
    for (const token of [d.token, randomBytes(32).toString("base64url")]) assert.equal(await works({ token }), "401 signed_out");
  });
});

describe("停用與停權：全部作廢，恢復後要重新登入", () => {
  /** 停用前後：這個人在這家公司的每一台都失效；別人的、同一個人在別家公司的不受影響。 */
  async function dies(stop: (who: Who) => Promise<unknown>, start: (who: Who) => Promise<unknown>, whole = false) {
    const who = c.iv, all = [await computer(who), await computer(who, "windows")], peer = await computer(c.lead);
    // 同一個人也在別家公司
    await c.sys("insert into iv.memberships (tenant_id, account_id, email, name) select $1, account_id, email, name from iv.memberships where tenant_id = $2 and account_id = $3 on conflict do nothing", [other.tenant, who.tenant, who.me]);
    const elsewhere = await computer({ me: who.me, tenant: other.tenant });
    await stop(who);
    for (const d of all) assert.equal(await works(d), GONE);
    assert.deepEqual([await works(peer), await works(elsewhere)], [whole ? GONE : "200", "200"]);
    await start(who);
    for (const d of all) assert.equal(await works(d), GONE, "恢復之後舊的又能用");
    if (whole) assert.equal(await works(peer), GONE);
    assert.equal(await works(await computer(who)), "200", "重新登入就能用");
  }

  test("公司管理員在「成員」停用再啟用", () => dies((w) => active(w, false), (w) => active(w, true)));
  test("不經過網站、直接改成停用（營運、以後的任何一條路）", () => {
    const set = (yes: boolean) => (w: Who) => c.sys("update iv.memberships set active = $3 where tenant_id = $1 and account_id = $2", [w.tenant, w.me, yes]);
    return dies(set(false), set(true));
  });
  test("公司停權再恢復：全公司的都作廢", () => {
    const set = (to: string) => (w: Who) => c.sys("update iv.tenants set status = $2 where id = $1", [w.tenant, to]);
    return dies(set("suspended"), set("active"), true);
  });
  test("營運工具（0011）停用成員、停用公司", async (t) => {
    if (!(await c.sys("select to_regproc('iv.ops_set_member') is not null as yes"))[0]!.yes) return t.skip("這個分支還沒有 0011_ops.sql");
    const ops = (action: string, sql: string, target: (w: Who) => string, yes: boolean) => async (w: Who) => {
      const [r] = await c.sys("select run, code from iv.ops_begin($1, $2, 'customer_request')", [action, target(w)]);
      assert.equal(r!.code, null);
      await c.sys(`select iv.${sql}($1, $2, $3)`, [r!.run, target(w), yes]);
    };
    const one = (w: Who) => `${w.tenant}/${w.me}`, all = (w: Who) => w.tenant;
    await dies(ops("member.stop", "ops_set_member", one, false), ops("member.start", "ops_set_member", one, true));
    await dies(ops("company.stop", "ops_set_company", all, false), ops("company.start", "ops_set_company", all, true), true);
  });

  test("改姓名、權限不影響登入中的電腦；停用中的人換不到憑證", async () => {
    const d = await computer(c.iv);
    await c.sys("update iv.memberships set name = name || '一', can_hire = not can_hire where tenant_id = $1 and account_id = $2", [c.tenant, c.iv.me]);
    await c.sys("update iv.memberships set can_hire = not can_hire where tenant_id = $1 and account_id = $2", [c.tenant, c.iv.me]);
    assert.equal(await works(d), "200");
    await active(c.iv, false);
    await assert.rejects(computer(c.iv), /"state"/);
    await active(c.iv, true);
  });
});

test("套用 0013 之前就停用、停權的人，舊憑證也不能在恢復後又能用；其他人的不受影響，最後使用時間從登入算起", async () => {
  const lite = await localDb(), sys = (sql: string, params?: unknown[]) => lite.tx((q) => q(sql, params));
  try {
    const { tenant, ids } = await openCompany(lite, "套用前", [{ email: "a@before.example.com", name: "甲", admin: true }, { email: "b@before.example.com", name: "乙" }]);
    assert.ok(existsSync(join(root, "db/rollback/0013_devices.sql")), "還沒有 db/rollback/0013_devices.sql");
    await lite.tx((q) => script(q, join(root, "db/rollback/0013_devices.sql")));
    for (const [i, h] of [[0, "a"], [1, "b"]] as const) await sys("insert into iv.devices (tenant_id, account_id, token_hash, created_at, expires_at) values ($1, $2, $3, now() - interval '3 days', now() + interval '20 days')", [tenant, ids[i], h.repeat(64)]);
    await sys("update iv.memberships set active = false where account_id = $1", [ids[1]]);
    const noted = async () => (await sys("select count(*)::int as n from iv.audit where action = 'devices.update'"))[0]!.n as number, before = await noted();
    await lite.tx((q) => script(q, join(root, "db/0013_devices.sql")));
    assert.equal(await noted() - before, 1, "稽核只記作廢的那一張，補上最後使用時間不記");
    assert.deepEqual(await sys("select account_id, revoked_at is not null as revoked, system, seen_at = created_at as same from iv.devices order by token_hash"),
      [{ account_id: ids[0], revoked: false, system: "unknown", same: true }, { account_id: ids[1], revoked: true, system: "unknown", same: true }]);
  } finally { await lite.end(); }
});

test("收音畫面說的話：是被登出，不是過期；沒存的字留著、怎麼接著送", async () => {
  const { say } = await load("app/interviews/words.ts"), { what, next } = say("revoked");
  assert.match(what, /被登出/);
  assert.match(next, /沒存.*留在這台電腦.*重新登入.*開始收音/);
  assert.doesNotMatch(what + next, /過期/);
});

test("App 的本機頁：沒能通知網站時，教人到「登入的電腦」登出這台；不再說重新啟用後又能用", () => {
  const page = readFileSync(join(root, "desktop/app/ui/main.js"), "utf8");
  const says = /if \(untold\) why\.push\("([^"]+)"\)/.exec(page)?.[1] ?? "";
  assert.match(says, /瀏覽器.*登入的電腦.*登出/);
  assert.doesNotMatch(page, /重新啟用|又能用/);
});
