// 四個排程的密鑰同一套規則：至少 32 字、不能和別的密鑰一樣、比對不漏時間（core/cron.ts、四個 app/*/sweep/route.ts）。
// 真的 route.ts；資料庫是 PGlite（setup 那一條用真的 Postgres），密鑰都是假的。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { inspect, parseEnv } from "node:util";
import * as alert from "../core/alert.ts";
import { localDb, type Db } from "../core/db.ts";
import { ENV, payModule } from "./pay-kit.ts";

// 要在載入被測的程式之前換掉，才看得到比對的是什麼
const compare = crypto.timingSafeEqual, compared: number[][] = [];
crypto.timingSafeEqual = (a, b) => { compared.push([a.byteLength, b.byteLength]); return compare(a, b); };
syncBuiltinESMExports();

const NAMES = ["CRON_SECRET", "JOB_CRON_SECRET", "SIGNUP_CRON_SECRET", "LEAVE_CRON_SECRET"] as const, OTHERS = [...NAMES, "AUTH_SECRET", "LEAVE_MARK_KEY"] as const;
type Name = (typeof NAMES)[number];
const SWEEPS: [Name, string][] = [["CRON_SECRET", "pay"], ["JOB_CRON_SECRET", "closing"], ["SIGNUP_CRON_SECRET", "signup"], ["LEAVE_CRON_SECRET", "leave"]];
type Allowed = (request: Request, name: Name, tag: string) => boolean;
const kept = globalThis as unknown as { ivDb?: Promise<Db>; ivJob?: Promise<Db>; ivPay?: Promise<Db> };
let allowed: Allowed | undefined, base: Db, txs = 0;
const said: string[] = [], real = { log: console.log, warn: console.warn, error: console.error };
before(async () => {
  const path = "../core/cron.ts";
  allowed = await import(path).then((m) => m.cronAllowed as Allowed, () => undefined);
  base = await localDb();
}, { timeout: 60_000 });
after(async () => { Object.assign(console, real); alert.use(null); await base?.end(); });
beforeEach(() => {
  const on: Db = { end: async () => {}, tx: (run) => { txs += 1; return base.tx(run); } };
  [kept.ivDb, kept.ivJob, kept.ivPay] = [Promise.resolve(on), undefined, undefined];
  for (const n of [...OTHERS, ...Object.keys(ENV), "LEAVE_KEEP_YEARS"]) delete process.env[n];
  alert.use(null);
});
const need = () => assert.equal(typeof allowed, "function", "還沒有 core/cron.ts 的 cronAllowed");
/** 五把別的密鑰：各不相同，夠長。 */
const others = (mine: Name) => Object.fromEntries(OTHERS.filter((n) => n !== mine).map((n, i) => [n, `other-${i}-`.padEnd(40, "o")]));
const set = (env: Record<string, string | undefined>) => { for (const [n, v] of Object.entries(env)) if (v === undefined) delete process.env[n]; else process.env[n] = v; };
/** 叫一次網址與函式，回傳狀態、印了什麼、碰了幾次資料庫。 */
async function call(name: Name, tag: string, auth: string | undefined) {
  const { GET } = (await import(`../app/${tag}/sweep/route.ts`)) as { GET: (r: Request) => Promise<Response> };
  const request = () => new Request(`https://opensaid.example.com/${tag}/sweep`, { headers: auth === undefined ? {} : { authorization: auth } });
  const hear = async <T>(f: () => T | Promise<T>) => {
    said.length = 0;
    console.log = console.warn = console.error = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : inspect(x))).join(" ")); };
    try { return [await f(), [...said]] as const; } finally { Object.assign(console, real); }
  };
  const [ok, direct] = await hear(() => allowed!(request(), name, tag));
  txs = 0;
  const [res, lines] = await hear(() => GET(request()));
  return { ok, direct, status: res.status, lines, txs };
}
/** 401、什麼都沒做、剛好印這些。 */
async function no(name: Name, tag: string, auth: string | undefined, want: string[], what: string) {
  const r = await call(name, tag, auth);
  assert.deepEqual([r.ok, r.status, r.direct, r.lines, r.txs], [false, 401, want, want, 0], what);
}

for (const [name, tag] of SWEEPS) describe(`/${tag}/sweep（${name}）`, () => {
  const short = `[${tag}] ${name} is missing or too short`, good = `${tag}-good-`.padEnd(32, "g");

  test("沒設、空白、不到 32 字（前後空白不算）：401，只印 missing or too short", async () => {
    need();
    set(others(name));
    for (const v of [undefined, "", "   ", "x", "a".repeat(31), `   ${"a".repeat(31)}   \n`, `${" ".repeat(20)}${"a".repeat(20)}`]) {
      set({ [name]: v });
      for (const auth of [undefined, "Bearer ", "Bearer undefined", `Bearer ${v}`, `Bearer ${v?.trim()}`]) await no(name, tag, auth, [short], `${JSON.stringify(v)} ${auth}`);
    }
    // 又短又和別人一樣：先說太短；全部都沒設也一樣
    set({ [name]: "short", AUTH_SECRET: "short" });
    await no(name, tag, "Bearer short", [short], "又短又一樣");
    for (const n of OTHERS) delete process.env[n];
    await no(name, tag, undefined, [short], "什麼都沒設");
  });

  test("和別的任何一把一樣：401，說和誰一樣，不印值", async () => {
    need();
    const rest = OTHERS.filter((n) => n !== name);
    for (const other of rest) for (const [mine, theirs] of [[good, good], [`  ${good}\n`, good], [good, ` ${good}  `]]) {
      set({ ...others(name), [name]: mine, [other]: theirs });
      await no(name, tag, `Bearer ${good}`, [`[${tag}] ${name} must differ from ${other}`], `和 ${other}`);
    }
    for (const same of [rest.slice(0, 2), [...rest]]) {
      set({ ...others(name), [name]: good, ...Object.fromEntries(same.map((n) => [n, good])) });
      const r = await call(name, tag, `Bearer ${good}`), head = `[${tag}] ${name} must differ from `;
      assert.deepEqual([r.ok, r.status, r.txs, r.lines.length], [false, 401, 0, 1], inspect(r.lines));
      assert.ok(r.lines[0]!.startsWith(head), r.lines[0]);
      assert.deepEqual(r.lines[0]!.slice(head.length).split(", ").sort(), [...same].sort());
      assert.ok(!r.lines[0]!.includes(good));
    }
  });

  test("設定正確：帶錯是 401、什麼都不印；帶對了 200；剛好 32 字就可以；比的是兩個雜湊", async () => {
    need();
    for (const [value, sent] of [[good, good], [`  ${good}\n`, good], [`${good}-longer`, `${good}-longer`]] as const) {
      set({ ...others(name), [name]: value });
      for (const auth of [undefined, "", "Bearer ", sent, `bearer ${sent}`, `Basic ${sent}`, `Bearer ${sent}x`, `Bearer ${sent.slice(1)}`, `Bearer ${sent.slice(0, -1)}`, `Bearer ${others(name)[rest1(name)]}`]) await no(name, tag, auth, [], String(auth));
      compared.length = 0;
      const r = await call(name, tag, `Bearer ${sent}`);
      assert.deepEqual([r.ok, r.status, r.direct], [true, 200, []]);
      assert.ok(compared.length >= 2 && compared.every(([a, b]) => a === 32 && b === 32), inspect(compared));
    }
    // 別的密鑰都沒設也可以
    for (const n of OTHERS) delete process.env[n];
    set({ [name]: good });
    assert.equal((await call(name, tag, `Bearer ${good}`)).status, 200);
    assert.match(readFileSync(join(import.meta.dirname, `../app/${tag}/sweep/route.ts`), "utf8"), /cronAllowed\(/);
  });
});
function rest1(name: Name) { return OTHERS.find((n) => n !== name)!; }

test("正式收款的設定：CRON_SECRET 也要 32 字", async () => {
  const { paySetup } = await payModule();
  const live = { ...ENV, ECPAY_MODE: "live", ECPAY_SELLER_NAME: "虛構收款有限公司", ECPAY_SELLER_TAX_ID: "04595257", PAY_DATABASE_URL: "postgres://fake", NODE_ENV: "production" };
  for (const bad of ["a".repeat(16), "a".repeat(31), `  ${"a".repeat(31)}  `]) {
    const s = paySetup({ ...live, CRON_SECRET: bad });
    assert.deepEqual([s.config, s.sales, s.wrong], [null, false, "CRON_SECRET is missing or too short"], JSON.stringify(bad));
  }
  for (const ok of ["a".repeat(32), ` ${"a".repeat(32)} `]) assert.equal(paySetup({ ...live, CRON_SECRET: ok }).wrong, null);
});

test("scripts/staging.ts 的 setup 產生的每一把都通過", { timeout: 90_000 }, async () => {
  need();
  const { openPostgres } = await import("./quota-kit.ts"), { migrate } = await import("../scripts/migrate.ts"), { staging } = await import("../scripts/staging.ts");
  const pg = await openPostgres(), dir = mkdtempSync(join(tmpdir(), "iv-cron-"));
  try {
    const url = new URL(pg.urlOf("iv_boss")), out: string[] = [], file = join(dir, ".env.staging");
    url.pathname = `/${await pg.another("cron_staging")}`;
    assert.equal(await migrate(["--yes", url.hostname], { url: url.toString(), say: () => {} }), 0);
    assert.equal(await staging(["setup", "--yes", url.hostname, file], { env: { STAGING_DATABASE_URL: url.toString(), STAGING_SITE: "https://staging.example.com" }, say: (l) => out.push(l) }), 0, out.join("\n"));
    const conf = parseEnv(readFileSync(file, "utf8")) as Record<string, string>;
    set(Object.fromEntries(OTHERS.map((n) => [n, conf[n]])));
    for (const [name, tag] of SWEEPS) assert.equal(allowed!(new Request("https://staging.example.com", { headers: { authorization: `Bearer ${conf[name]}` } }), name, tag), true, name);
  } finally {
    await pg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
