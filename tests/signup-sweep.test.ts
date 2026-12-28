// 清掉過期、沒完成的公司註冊：排程入口 GET /signup/sweep。約定見 CONTRACT.md「公司註冊」與「上線要做：排程」。
// 規則本身（1 小時、24 小時）在 tests/signup-db.test.ts；這裡看誰叫得動、只刪該刪的、壞掉時怎麼說。
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { as, localDb, type Db, type Query } from "../core/db.ts";
import { openCompany } from "../core/tenants.ts";

const root = join(import.meta.dirname, ".."), ROUTE = "app/signup/sweep/route.ts", NAMES = ["CRON_SECRET", "JOB_CRON_SECRET", "SIGNUP_CRON_SECRET", "LEAVE_CRON_SECRET"] as const;
const fake = globalThis as unknown as { ivDb?: Promise<Db>; ivJob?: Promise<Db>; ivPay?: Promise<Db> };
const KEY = { CRON_SECRET: "p".repeat(40), JOB_CRON_SECRET: "j".repeat(40), SIGNUP_CRON_SECRET: "s".repeat(40), LEAVE_CRON_SECRET: "l".repeat(40) };
let on: Db, old: Record<string, string | undefined>, log: typeof console.error, said: string[];
const sys: Query = (sql, params) => on.tx((q) => q(sql, params));

before(async () => { on = await localDb(); });
after(() => on?.end());
beforeEach(() => {
  fake.ivDb = Promise.resolve(on);
  old = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  Object.assign(process.env, KEY);
  [log, said] = [console.error, []];
  console.error = (...x: unknown[]) => { said.push(x.map((y) => (y instanceof Error ? y.stack : typeof y === "string" ? y : JSON.stringify(y))).join(" ")); };
});
afterEach(() => {
  console.error = log;
  for (const n of NAMES) if (old[n] === undefined) delete process.env[n]; else process.env[n] = old[n];
  [fake.ivJob, fake.ivPay] = [undefined, undefined];
});

async function get(path: string, auth?: string): Promise<Response> {
  const file = `app/${path}/route.ts`;
  assert.ok(existsSync(join(root, file)), `還沒有 ${file}`);
  const { GET } = (await import(`../${file}`)) as { GET: (r: Request) => Promise<Response> };
  return GET(new Request(`https://opensaid.example.com/${path}`, { headers: auth === undefined ? {} : { authorization: auth } }));
}
const sweep = (auth = `Bearer ${KEY.SIGNUP_CRON_SECRET}`) => get("signup/sweep", auth);

let serial = 0;
/** 一份申請，已經過了幾分鐘。統編用財政部檢查碼正確的虛構號碼。 */
async function asked(minutes: number) {
  let tax = "";
  do tax = `8${String(++serial).padStart(7, "0")}`; while (!(await sys("select iv.tax_id_ok($1) as ok", [tax]))[0]!.ok);
  const email = `boss@c${randomUUID().slice(0, 8)}.example.com`;
  const [s] = (await as({ me: null, tenant: null }, (q) => q("select * from iv.signup_start($1, $2, $3, $4)", ["虛構公司", tax, email, "王測試"]), on)) as { token: string; code: string }[];
  await sys("update iv.signups set created_at = created_at - make_interval(mins => $2) where token_hash = iv.hash($1)", [s!.token, minutes]);
  return { ...s!, email, tax };
}
const there = async (s: { token: string }) => (await sys("select 1 from iv.signups where token_hash = iv.hash($1)", [s.token])).length === 1;

test("只刪過期沒完成的：還在期限內的留著、開通得了；已經開通的公司、帳號、場次、稽核一筆都不動", async () => {
  await openCompany(on, "早就開通的公司", [{ email: `old-${randomUUID()}@example.com`, name: "老客戶", admin: true, hire: true }]);
  const nobody = { me: null, tenant: null }, run = (sql: string, params: unknown[]) => as(nobody, (q) => q(sql, params), on);
  const done = await asked(0);
  await run("select iv.signup_check($1, $2)", [done.token, done.code]);
  await run("select iv.signup_open($1)", [done.token]);
  // 開通很久了也一樣
  await sys("update iv.tenants set created_at = created_at - interval '400 days'");
  // 申請的時候會順手清一次，所以先建好再一起變舊
  const late = await asked(0), checked = await asked(0), fresh = await asked(0), almost = await asked(0);
  for (const s of [checked, almost]) await run("select iv.signup_check($1, $2)", [s.token, s.code]);
  for (const [s, m] of [[late, 61], [checked, 61], [almost, 55]] as const) await sys("update iv.signups set created_at = created_at - make_interval(mins => $2) where token_hash = iv.hash($1)", [s.token, m]);
  await sys("insert into iv.signup_sends (email_hash, tax_id, at) values ('old', '04595257', now() - interval '25 hours'), ('new', '04595257', now() - interval '23 hours')");
  const kept = async () => JSON.stringify(await Promise.all(["tenants", "accounts", "memberships", "quota_ledger", "audit"].map((t) => sys(`select x::text as x from iv.${t} x order by 1`))));
  const was = await kept();
  assert.equal((await sweep()).status, 200);
  assert.deepEqual([await there(late), await there(checked), await there(fresh), await there(almost)], [false, false, true, true]);
  assert.deepEqual((await sys("select email_hash from iv.signup_sends where email_hash in ('old', 'new')")).map((r) => r.email_hash), ["new"]);
  assert.equal(await kept(), was, "動到已經開通的公司");
  await run("select iv.signup_open($1)", [almost.token]);
});

test("沒設密鑰、密鑰不對、和別的排程用同一把：都是 401，什麼都不刪", async () => {
  const late = await asked(61), good = KEY.SIGNUP_CRON_SECRET;
  for (const auth of ["", "Bearer ", good, `Bearer ${good}x`, `bearer ${good}`, `Basic ${good}`]) assert.equal((await sweep(auth)).status, 401, auth);
  assert.equal((await get("signup/sweep")).status, 401);
  for (const none of [undefined, "", "  "]) {
    if (none === undefined) delete process.env.SIGNUP_CRON_SECRET; else process.env.SIGNUP_CRON_SECRET = none;
    for (const auth of ["Bearer ", "Bearer undefined", `Bearer ${good}`, `Bearer ${none}`]) assert.equal((await sweep(auth)).status, 401, `${none} ${auth}`);
  }
  for (const other of ["CRON_SECRET", "JOB_CRON_SECRET", "LEAVE_CRON_SECRET"] as const) {
    process.env.SIGNUP_CRON_SECRET = KEY[other];
    assert.equal((await sweep(`Bearer ${KEY[other]}`)).status, 401, `和 ${other} 一樣`);
  }
  assert.equal(await there(late), true);
  for (const key of Object.values(KEY)) assert.ok(!said.join("\n").includes(key), "紀錄裡有密鑰");
  process.env.SIGNUP_CRON_SECRET = good;
  assert.equal((await sweep()).status, 200);
  assert.equal(await there(late), false);
});

test("四個排程的密鑰互不能代用；別的排程的資料庫連線壞了，這個照跑", async () => {
  const PATH = { CRON_SECRET: "pay/sweep", JOB_CRON_SECRET: "closing/sweep", SIGNUP_CRON_SECRET: "signup/sweep", LEAVE_CRON_SECRET: "leave/sweep" } as const;
  for (const at of NAMES) for (const key of NAMES) assert.equal((await get(PATH[at], `Bearer ${KEY[key]}`)).status, at === key ? 200 : 401, `${PATH[at]} 用 ${key}`);
  const broken: Db = { tx: async () => { throw Object.assign(new Error("lost"), { code: "08006" }); }, end: async () => {} };
  [fake.ivJob, fake.ivPay] = [Promise.resolve(broken), Promise.resolve(broken)];
  const late = await asked(61);
  assert.equal((await sweep()).status, 200);
  assert.equal(await there(late), false);
});

test("重跑、兩個同時跑都是 200；不快取，回覆與紀錄沒有 Email、統編、公司", async () => {
  const late = await asked(61);
  const all = [...(await Promise.all([sweep(), sweep()])), await sweep()];
  for (const r of all) {
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await r.json(), { done: true });
  }
  for (const no of [late.email, late.tax, late.token, "虛構公司"]) assert.ok(!said.join("\n").includes(no));
});

test("資料庫連不上：500，排程的人才看得到；不外露錯誤內容。連不上之後好了，再叫一次就清掉", async () => {
  const late = await asked(61), secret = `10.0.0.1 ${randomBytes(6).toString("hex")}`;
  fake.ivDb = Promise.resolve({ tx: async () => { throw Object.assign(new Error(secret), { code: "ECONNREFUSED" }); }, end: async () => {} });
  const r = await sweep(), body = await r.text();
  assert.equal(r.status, 500);
  assert.ok(!`${body}\n${said.join("\n")}`.includes(secret));
  assert.ok(said.length > 0, "要記一行，才知道為什麼");
  fake.ivDb = Promise.resolve(on);
  assert.equal((await sweep()).status, 200);
  assert.equal(await there(late), false);
});

test("設定範例有這一把：有說明、沒有值", () => {
  const env = readFileSync(join(root, ".env.example"), "utf8").split("\n"), at = env.findIndex((l) => l.startsWith("SIGNUP_CRON_SECRET="));
  assert.ok(at > 0, ".env.example 沒有 SIGNUP_CRON_SECRET");
  assert.equal(env[at], "SIGNUP_CRON_SECRET=");
  assert.match(env[at - 1]!, /^# .{8,}/);
});
