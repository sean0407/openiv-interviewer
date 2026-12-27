// 付款（0006）、評分、決定、結案（0007 到 0009）與桌面收音（0010）合起來才看得出對錯的地方。各線自己的檢查在各自的檔案。
// 真的資料庫規則（PGlite）、真的 app/api/desk、伺服器動作與排程入口；瀏覽器的 cookie 是假的。同時發生的在 tests/company-parallel.test.ts，畫面在 tests/pages/company-join.ts。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { sweep } from "../core/closing.ts";
import { as, localDb, type Db } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { endInterview } from "../core/quota.ts";
import { seal } from "../core/token.ts";
import { sha } from "./candidates-kit.ts";
import { closingKit, jobDb, script } from "./closing-kit.ts";
import { ENV } from "./pay-kit.ts";
import { company, line, type Company } from "./quota-kit.ts";
import { say } from "../app/interviews/words.ts";

type Who = { me: string; tenant: string };
const fake = globalThis as unknown as { joinCookies: Map<string, string>; ivDb?: Promise<Db>; ivJob?: Promise<Db>; ivPay?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/headers": "const jar = () => globalThis.joinCookies; export const cookies = async () => ({ get: (n) => jar().has(n) ? { name: n, value: jar().get(n) } : undefined, set: (n, v) => void jar().set(n, v), delete: (n) => void jar().delete(n) }); export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)) });
process.env.AUTH_SECRET = "k".repeat(32);
const load = (path: string) => import(path) as Promise<any>;

let on: Db, c: Company;
const k = closingKit(() => on);
before(async () => { on = await localDb(); fake.ivDb = Promise.resolve(on); c = await company(on, 50); });
after(() => on?.end());
beforeEach(() => { fake.joinCookies = new Map(); });

async function device(who: Who) {
  const token = randomBytes(32).toString("base64url");
  await c.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [who.tenant, who.me, sha(token)]);
  return token;
}
/** 桌面 App 叫 /api/desk。path 可以帶 ?listening=1 */
async function desk(token: string, method: string, path: string, body?: unknown) {
  const [at, query = ""] = path.split("?"), [, id, rest = ""] = /^\/interviews(?:\/([^/]+)(\/.+)?)?$/.exec(at!)!;
  const { [method]: go } = await load(`../app/api/desk/interviews${id ? "/[id]" : ""}${rest}/route.ts`);
  const r: Response = await go(new Request(`https://opensaid.example.com/api/desk${at}${query && `?${query}`}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined && { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id }) });
  const json = await r.json();
  return { said: `${r.status} ${json.error?.code ?? ""}`.trim(), json };
}
async function listening() {
  const token = await device(c.iv), { id, candidate } = await c.planned([c.iv]), at = `/interviews/${id}`;
  assert.equal((await desk(token, "POST", `${at}/start`, { mode: "room" })).said, "200");
  return { token, id, candidate, at };
}
const shut = (r: { candidate: string; id: string }) => k.shut(c.lead, [r], [r.id]);
const login = (who: Who, more = {}) => { fake.joinCookies = new Map([["iv_session", seal({ ...who, ...more, exp: Date.now() + 3600_000 }, process.env.AUTH_SECRET!)]]); };
const inApp = async (who: Who) => { const { json: _, cookie } = await session(await device(who)); fake.joinCookies = new Map([["iv_session", cookie]]); };
async function session(token: string) {
  const { POST } = await load("../app/api/desk/session/route.ts");
  const r: Response = await POST(new Request("https://opensaid.example.com/api/desk/session", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" }), { params: Promise.resolve({}) });
  return { json: await r.json(), cookie: /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]! };
}
const form = (v: Record<string, string>) => { const f = new FormData(); for (const [n, x] of Object.entries(v)) f.set(n, x); return f; };

test("資料庫檔 0006 到 0010：逐一回復、再依序套用，最後和原本一模一樣", async () => {
  const lite = await localDb(), folder = join(import.meta.dirname, "../db"), files = readdirSync(folder).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const late = files.filter((f) => f >= "0006");
  assert.deepEqual(late.slice(0, 5), ["0006_pay.sql", "0007_ai_quotes.sql", "0008_decisions.sql", "0009_closing.sql", "0010_recorder.sql"]);
  const shape = () => lite.tx(async (q) => JSON.stringify(await Promise.all([
    q("select p.oid::regprocedure::text as f, md5(p.prosrc) as body, (select string_agg(a::text, ',' order by a::text) from unnest(p.proacl) a) as acl from pg_proc p where pronamespace = 'iv'::regnamespace order by 1"),
    q("select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'iv' order by 1, 2"),
    q("select conrelid::regclass::text as t, conname, pg_get_constraintdef(oid) as d from pg_constraint where connamespace = 'iv'::regnamespace order by 1, 2"),
    q("select tgrelid::regclass::text as t, tgname, pg_get_triggerdef(oid) as d from pg_trigger where not tgisinternal order by 1, 2"),
    q("select tablename, policyname, cmd, qual, with_check from pg_policies where schemaname = 'iv' order by 1, 2"),
    q("select indexname, indexdef from pg_indexes where schemaname = 'iv' order by 1"),
    q("select c.relname, (select string_agg(a::text, ',' order by a::text) from unnest(c.relacl) a) as acl from pg_class c where relnamespace = 'iv'::regnamespace order by 1")
  ])));
  try {
    const was = await shape();
    for (const f of [...late].reverse()) await lite.tx((q) => script(q, join(folder, "rollback", f))).catch((e) => assert.fail(`回復 ${f}：${e.message}`));
    assert.deepEqual((await lite.tx((q) => q("select to_regclass('iv.pay_orders') as pay, to_regclass('iv.recorders') as recorders, to_regprocedure('iv.close_candidates(uuid[], uuid[])') as closing")))[0], { pay: null, recorders: null, closing: null });
    for (const f of late) await lite.tx((q) => script(q, join(folder, f))).catch((e) => assert.fail(`套用 ${f}：${e.message}`));
    assert.equal(await shape(), was);
  } finally { await lite.end(); }
});

describe("收音中的面試被結案或刪除", () => {
  test("結案：App 下一次查詢就知道結束了、不能再記錄；晚到的字不收、不扣場；名單不再列出", async () => {
    const r = await listening(), left = await c.sum();
    assert.equal((await desk(r.token, "POST", `${r.at}/lines`, { lines: [line("結案前存好的")] })).said, "200");
    await shut(r);
    const look = await desk(r.token, "GET", `${r.at}?listening=1`);
    assert.deepEqual([look.said, look.json.status, look.json.transcript], ["200", "ended", false], "App 靠 transcript 是 false 停止收音，並刪掉還沒存的字");
    assert.equal((await desk(r.token, "POST", `${r.at}/lines`, { lines: [line("結案後才送的")] })).said, "409 candidate_closed");
    assert.equal((await desk(r.token, "POST", `${r.at}/start`, { mode: "room" })).said, "409 interview_ended");
    assert.equal((await desk(r.token, "POST", `${r.at}/end`, {})).said, "200", "App 裡待送的結束要送得完，不能一直卡著");
    assert.deepEqual((await c.lines(r.id)).map((l) => l.text), ["結案前存好的"]);
    assert.equal(await c.sum(), left - 1);
    assert.ok(!(await desk(r.token, "GET", "/interviews")).json.interviews.some((i: { id: string }) => i.id === r.id));
  });
  test("結案或結束後不再佔著：另一台電腦馬上問得到「結束了」，才會停、才會刪掉沒存的字，不是「另一台正在收」", async () => {
    for (const how of ["結案", "結束"]) {
      const r = await listening(), second = await device(c.iv);
      assert.equal((await desk(second, "GET", r.at)).said, "409 other_device");
      await (how === "結案" ? shut(r) : as(c.iv, (q) => endInterview(q, r.id), on));
      for (const more of ["", "?listening=1"]) {
        const look = await desk(second, "GET", `${r.at}${more}`);
        assert.deepEqual([look.said, look.json.status], ["200", "ended"], how);
      }
    }
  });
  test("停用後面試官的 App 說沒有這一場；刪除後佔用跟著刪掉，查、送字、結束都是 404", async () => {
    const r = await listening();
    await shut(r);
    await k.aged(r, 31);
    await sweep(jobDb(on));
    assert.equal(await k.status(r), "disabled");
    assert.equal((await desk(r.token, "GET", r.at)).said, "404 not_found");
    await k.drop(c.lead, r, (await c.sys("select name from iv.candidates where id = $1", [r.candidate]))[0]!.name);
    for (const [method, path, body] of [["GET", ""], ["GET", "?listening=1"], ["POST", "/start", { mode: "room" }], ["POST", "/lines", { lines: [line("晚到的字")] }], ["POST", "/end", {}]] as const)
      assert.equal((await desk(r.token, method, `${r.at}${path}`, body)).said, "404 not_found", path);
    assert.deepEqual(await c.sys("select 1 from iv.recorders where interview_id = $1", [r.id]), []);
  });
  test("提案 tests/join/0011_release.sql：結束、結案當下就刪掉佔用，已經結束的一起清；沒結束的不動；回復後照舊", async () => {
    const holding = async (r: { id: string }) => (await c.sys("select 1 from iv.recorders where interview_id = $1", [r.id])).length;
    const file = (name: string) => on.tx((q) => script(q, join(import.meta.dirname, "join", name)));
    const old = await listening();
    await shut(old);
    assert.equal(await holding(old), 1, "現在的規則會留著一列；如果這裡變了，提案就不用了");
    await file("0011_release.sql");
    try {
      const closed = await listening(), ended = await listening(), going = await listening();
      await shut(closed);
      await as(c.iv, (q) => endInterview(q, ended.id), on);
      assert.deepEqual([await holding(old), await holding(closed), await holding(ended), await holding(going)], [0, 0, 0, 1]);
    } finally { await file("0011_release.rollback.sql"); }
    const again = await listening();
    await shut(again);
    assert.equal(await holding(again), 1);
  });
  test("App 說的話：結案不能說成應徵者撤回同意，也不能請他重新同意；刪了幾句要講", () => {
    const { what, next } = say("candidate_closed", 3);
    assert.match(what, /結案/); assert.match(what, /3 句/);
    assert.doesNotMatch(what + next, /撤回|重新同意/);
    assert.doesNotMatch(say("candidate_closed").what, /\d 句/);
  });
});

describe("桌面 App 的登入", () => {
  test("購買與退款：伺服器動作自己就擋，不建立訂單、不收回場次、不問綠界；瀏覽器照舊", async () => {
    const pay = await load("../app/pay/actions.ts"), admin = c.admin, old = { ...process.env }, fetched = globalThis.fetch;
    const orders = () => c.sys("select id from iv.pay_orders where tenant_id = $1", [admin.tenant]);
    const tries = [() => pay.buy(form({ tenant: admin.tenant, plan: "pack20", carrier: "ecpay", tax: "", buyer: "" })), () => pay.refund(form({ tenant: admin.tenant, order: "00000000-0000-4000-8000-000000000000" }))];
    globalThis.fetch = () => assert.fail("不能連出去");
    Object.assign(process.env, ENV);
    try {
      await inApp(admin);
      for (const go of tries) assert.deepEqual(await go(), { error: MESSAGES.browser_only });
      assert.deepEqual(await orders(), []);
      login(admin);
      for (const go of tries) assert.notEqual((await go()).error, MESSAGES.browser_only);
    } finally {
      globalThis.fetch = fetched;
      for (const n of Object.keys(ENV)) if (old[n] === undefined) delete process.env[n]; else process.env[n] = old[n];
    }
  });
  test("下載應徵者資料：App 不能存檔，所以不產生、也不留下「已匯出」的紀錄；瀏覽器照舊", async () => {
    const { candidate } = await c.planned([c.iv]), { POST } = await load("../app/closing/[id]/export/route.ts");
    const go = (): Promise<Response> => POST(new Request(`https://opensaid.example.com/closing/${candidate}/export`, { method: "POST", headers: { origin: "https://opensaid.example.com", host: "opensaid.example.com" }, body: new URLSearchParams({ tenant: c.tenant, kind: "copy" }) }), { params: Promise.resolve({ id: candidate }) });
    const logged = () => c.sys("select 1 from iv.audit where action like 'candidates.export_%' and target = $1", [candidate]);
    await inApp(c.lead);
    const r = await go();
    assert.deepEqual([r.ok, await r.json()], [false, { error: MESSAGES.browser_only }]);
    assert.deepEqual(await logged(), []);
    login(c.lead);
    assert.equal((await go()).status, 200);
    assert.equal((await logged()).length, 1);
  });
});

describe("排程入口", () => {
  const PAY = "p".repeat(40), JOB = "j".repeat(40);
  const get = async (path: string, key: string) => ((await load(`../app/${path}/route.ts`)).GET(new Request(`https://opensaid.example.com/${path}`, { headers: { authorization: `Bearer ${key}` } })) as Promise<Response>).then((r) => r.status);
  const broken: Db = { tx: async () => { throw Object.assign(new Error("connection lost"), { code: "08006" }); }, end: async () => {} };
  const quietly = async (f: () => Promise<void>) => {
    const log = console.error, old = { ...process.env };
    console.error = () => {};
    Object.assign(process.env, { CRON_SECRET: PAY, JOB_CRON_SECRET: JOB });
    try { await f(); } finally {
      console.error = log;
      for (const n of ["CRON_SECRET", "JOB_CRON_SECRET", ...Object.keys(ENV)]) if (old[n] === undefined) delete process.env[n]; else process.env[n] = old[n];
      [fake.ivJob, fake.ivPay] = [undefined, undefined];
    }
  };
  test("密鑰分開：一把只叫得動一個；兩個設成一樣，結案那個不能用", () => quietly(async () => {
    assert.deepEqual([await get("pay/sweep", PAY), await get("closing/sweep", JOB)], [200, 200]);
    assert.deepEqual([await get("pay/sweep", JOB), await get("closing/sweep", PAY)], [401, 401]);
    process.env.JOB_CRON_SECRET = PAY;
    assert.equal(await get("closing/sweep", PAY), 401);
    delete process.env.JOB_CRON_SECRET;
    assert.deepEqual([await get("closing/sweep", PAY), await get("pay/sweep", PAY)], [401, 200]);
  }));
  test("一個壞掉，另一個照跑：收款的連線或設定壞了，結案照停用；結案的連線壞了，收款照做", () => quietly(async () => {
    fake.ivPay = Promise.resolve(broken);
    Object.assign(process.env, ENV);
    const r = await listening();
    await shut(r); await k.aged(r, 31);
    assert.deepEqual([await get("pay/sweep", PAY), await get("closing/sweep", JOB)], [500, 200]);
    assert.equal(await k.status(r), "disabled");
    process.env.ECPAY_MODE = "Live";
    assert.deepEqual([await get("pay/sweep", PAY), await get("closing/sweep", JOB)], [500, 200]);
    Object.assign(process.env, ENV);
    [fake.ivPay, fake.ivJob] = [undefined, Promise.resolve(broken)];
    assert.deepEqual([await get("closing/sweep", JOB), await get("pay/sweep", PAY)], [500, 200]);
  }));
});

test("「確定嗎？」只走 components/sure.ts：App 的視窗跳不出 confirm()，直接用的話按了什麼都不會發生", () => {
  const all = ["app", "components"].flatMap((d) => readdirSync(new URL(`../${d}`, import.meta.url), { recursive: true }).map((f) => `${d}/${f}`)).filter((f) => /\.tsx?$/.test(f) && f !== "components/sure.ts");
  assert.ok(all.length > 50);
  // 註冊頁有自己的 confirm 動作（伺服器），不是瀏覽器的
  const using = all.filter((f) => { const code = readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/^\s*(\/\/|\/?\*).*$/gm, ""); return !/\bconfirm\b[^;]*from "|function confirm\(/.test(code) && /(?<![\w.])(window\.)?(confirm|alert|prompt)\(/.test(code); });
  assert.deepEqual(using, []);
});
