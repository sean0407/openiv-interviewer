// 測試環境的工具（scripts/staging.ts）：資料庫、拒絕的情況、建置的拒絕、驗的規則。約定見 CONTRACT.md「測試環境」與 docs/STAGING.md。寫功能的人不能改這個檔。
// 真的 Postgres；擁有者不是超級使用者，和 Neon 的權限相近。真的建置與瀏覽器在 tests/staging-verify.ts。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createServer as listen, Socket, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import postgres from "postgres";
import { as, db, jobDb, opsDb, payDb, type Db } from "../core/db.ts";
import { addJob, jobs } from "../core/hiring.ts";
import { ask as askLeave, sweep as sweepLeave } from "../core/leave.ts";
import { legal } from "../core/legal.ts";
import { say as signupSay } from "../core/signup.ts";
import { openCompany } from "../core/tenants.ts";
import { migrate } from "../scripts/migrate.ts";
import { part, type Pg } from "./ops-kit.ts";
import { openPostgres } from "./quota-kit.ts";

type Sql = postgres.Sql<any>;
type Env = Record<string, string | undefined>;
type Staging = (args: string[], d: { env: Env; say: (line: string) => void; folder?: string }) => Promise<number>;
type Texts = { user: { version: string; approved: string; privacy: string; terms: string }; company: { version: string; approved: string; dpa: string } };
const ROOT = join(import.meta.dirname, ".."), HOST = "127.0.0.1", T = { timeout: 60_000 };
/** docs/STAGING.md「設定名稱」那一串。文件改了要先改這裡。 */
const NAMES = ["AUTH_SECRET", "DATABASE_URL", "PAY_DATABASE_URL", "JOB_DATABASE_URL", "PUBLIC_BASE_URL", "CRON_SECRET", "JOB_CRON_SECRET", "SIGNUP_CRON_SECRET", "LEAVE_CRON_SECRET", "LEAVE_MARK_KEY"];
const KEYS = NAMES.filter((n) => !n.endsWith("_URL"));
const SITE = "https://staging.example.com", EMAILS = ["one@staging.test", "two@staging.test", "three@staging.test", "four@staging.test"];
/** 四個登入：設定的名稱、群組。 */
const LOGINS = [["DATABASE_URL", "iv_app"], ["PAY_DATABASE_URL", "iv_pay"], ["JOB_DATABASE_URL", "iv_job"], ["OPS_DATABASE_URL", "iv_ops"]] as const;

let pg: Pg, home: string, boss: string, made = 0;
const links = new Map<string, Sql>(), servers: Server[] = [];
before(async () => {
  home = mkdtempSync(join(tmpdir(), "iv-staging-"));
  pg = await openPostgres();
  await pg.login("site_login", "iv_app");
  boss = pg.urlOf("iv_boss");
  // 套用一次，之後每個案例從這一個複製
  await pg.another("base");
  assert.equal(await migrate(["--yes", HOST], { url: at("base"), say: () => {} }), 0);
}, { timeout: 60_000 });
after(async () => {
  for (const s of servers) s.close();
  await Promise.all([...links.values()].map((s) => s.end({ timeout: 1 })));
  await pg?.close();
  if (home) rmSync(home, { recursive: true, force: true });
});

const at = (name: string, user = "iv_boss") => { const u = new URL(boss); u.username = user; u.pathname = `/${name}`; return u.toString(); };
const to = (url: string): Sql => {
  if (!links.has(url)) links.set(url, postgres(url, { max: 2, prepare: false, onnotice: () => {} }));
  return links.get(url)!;
};
/** 一個資料庫。root 是超級使用者，用來看全部的東西。 */
const seen = (name: string) => ({ name, url: at(name), sql: to(at(name)), root: to(at(name, "postgres")) });
type At = ReturnType<typeof seen>;
/** 全部套用好、沒有公司的。setup 只收名稱有 staging 的。 */
async function ready(kind = "staging"): Promise<At> {
  const name = `${kind}_${++made}`;
  await to(boss).unsafe(`create database ${name} template base`);
  return seen(name);
}
const asDb = (sql: Sql): Db => ({ tx: (run) => sql.begin((t) => run(async (text, params) => [...(await t.unsafe(text, (params ?? []) as any[]))])) as Promise<any>, end: async () => {} });
/** 一個新的資料夾；設定檔放這裡。 */
const place = () => { const dir = join(home, `d${++made}`); mkdirSync(dir); return dir; };
const filesIn = (dir: string) => readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map((f) => [f, statSync(join(dir, f)).isFile() ? readFileSync(join(dir, f), "utf8") : null]);
/** 這個資料庫的每個東西、每一列，加上整台伺服器的帳號（連密碼）與群組。拒絕之後要一模一樣。 */
async function state(d: At) {
  const things = await d.root.unsafe(`select 'r' as k, c.oid::regclass::text as n, c.xmin::text as x from pg_class c where c.relnamespace::regnamespace::text !~ '^(pg_|information_schema)'
    union all select 's', nspname, xmin::text from pg_namespace union all select 'p', oid::regprocedure::text, xmin::text from pg_proc where pronamespace::regnamespace::text !~ '^(pg_|information_schema)'
    union all select 'u', rolname, xmin::text || coalesce(rolpassword, '') from pg_authid union all select 'g', roleid::regrole::text || member::regrole::text, xmin::text from pg_auth_members
    union all select 'd', datname, coalesce(datacl::text, '') || coalesce(shobj_description(oid, 'pg_database'), '') from pg_database where datname = current_database() order by 1, 2, 3`);
  const tables = await d.root.unsafe("select oid::regclass::text as n from pg_class where relkind = 'r' and relnamespace::regnamespace::text !~ '^(pg_|information_schema)' order by 1"), rows: unknown[] = [];
  for (const { n } of tables) rows.push([n, (await d.root.unsafe(`select string_agg(xmin::text || ctid::text, ',' order by ctid) as x from ${n}`))[0]!.x]);
  return JSON.stringify([things, rows]);
}

/** 印出來的（包括套件自己印的）都不能有這些。 */
const SECRET = ["test-only", "iv_boss", "site_login", "postgres://", "虛構秘密", ...EMAILS];
const tool = () => part<{ staging: Staging }>("scripts/staging.ts", "staging");
async function run(args: string[], env: Env, secrets: string[] = []) {
  const { staging } = await tool();
  const out: string[] = [], was = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const keep = (...x: unknown[]) => { out.push(x.map(String).join(" ")); };
  Object.assign(console, { log: keep, error: keep, warn: keep, info: keep });
  let exit: number;
  try { exit = await staging(args, { env, say: (l) => { out.push(l); } }); } finally { Object.assign(console, was); }
  const text = out.join("\n");
  for (const s of [...SECRET, ...secrets]) assert.ok(!text.includes(s), "印出來的有不該出現的東西");
  return { exit, text };
}
const given = (d: At, more: Env = {}): Env => ({ STAGING_DATABASE_URL: d.url, STAGING_SITE: SITE, STAGING_EMAILS: EMAILS.join(","), ...more });
const read = (file: string) => parseEnv(readFileSync(file, "utf8")) as Record<string, string>;
const secretsOf = (conf: Record<string, string>) => [...KEYS.map((k) => conf[k]!), ...LOGINS.flatMap(([n]) => (conf[n] ? [conf[n]!, new URL(conf[n]!).username, decodeURIComponent(new URL(conf[n]!).password)] : []))];
/** 做成了：讀回兩個檔。印出來的不能有檔案裡的祕密。 */
async function done(d: At, more: Env = {}) {
  const file = join(place(), ".env.staging"), r = await run(["setup", "--yes", HOST, file], given(d, more));
  assert.equal(r.exit, 0, r.text);
  const conf = read(file), ops = read(`${file}.ops`), all = { ...conf, ...ops } as Record<string, string>;
  for (const s of secretsOf(all)) assert.ok(s && !r.text.includes(s), "把設定檔裡的祕密印出來了");
  return { file, conf, ops, all, text: r.text };
}
/** 被這個代碼拒絕：資料庫、帳號、檔案都沒變。code 給 null：只看沒做成，不看哪個代碼。 */
async function refused(code: string | null, d: At, env: Env, o: { host?: string; file?: string; dir?: string } = {}) {
  const file = o.file ?? join(place(), ".env.staging"), dir = o.dir ?? join(file, ".."), was = await state(d), files = filesIn(dir);
  const r = await run(["setup", "--yes", o.host ?? HOST, file], env);
  assert.equal(r.exit, 1, `${code}：${r.text}`);
  assert.match(r.text, new RegExp(`沒有做（${code ?? "\\w+"}）：.*[一-鿿]`), `應該是 ${code}`);
  assert.equal(await state(d), was, `${code} 之後資料庫變了`);
  assert.deepEqual(filesIn(dir), files, `${code} 之後檔案變了`);
  return r;
}
const companies = async (d: At) => (await d.root.unsafe("select id, name from iv.tenants order by name")) as unknown as { id: string; name: string }[];
/** 甲、乙兩家，照名稱認。 */
async function pair(d: At) {
  const all = await companies(d), one = (x: string) => { const [c, more] = all.filter((t) => t.name.includes(x)); assert.ok(c && !more, `要剛好一家${x}公司`); return c; };
  assert.equal(all.length, 2);
  return { a: one("甲"), b: one("乙") };
}
const members = async (d: At, tenant: string) => (await d.root.unsafe("select email, account_id, is_admin, can_hire, active from iv.memberships where tenant_id = $1 order by email", [tenant])) as unknown as { email: string; account_id: string; is_admin: boolean; can_hire: boolean; active: boolean }[];

// ---- setup：拒絕 ----

test("setup：連線的規則和 migrate.ts 一樣，每一種都拒絕，什麼都沒變", T, async () => {
  const d = await ready(), far = "db.example.com", u = (host: string, more = "") => `postgres://iv_boss:test-only@${host}/x${more}`, url = (x: string | undefined) => given(d, { STAGING_DATABASE_URL: x });
  for (const x of [undefined, "", "  "]) await refused("no_url", d, url(x));
  // 不會改用別的網址
  await refused("no_url", d, { ...url(undefined), DATABASE_URL: d.url, MIGRATE_DATABASE_URL: d.url, OPS_DATABASE_URL: d.url });
  for (const x of ["不是網址", `https://${far}/x`, ...["disable", "allow", "prefer"].map((s) => u(far, `?sslmode=${s}`))]) await refused("bad_url", d, url(x), { host: far });
  await refused("pooler", d, url(u("ep-a-1-pooler.example.neon.tech")), { host: "ep-a-1-pooler.example.neon.tech" });
  for (const host of ["localhost", "127.0.0.2", d.name]) await refused("wrong_host", d, given(d), { host });
  await refused("connect", d, url(d.url.replace("test-only", "wrong-pass")));
  // 不算本機的寫法就要 TLS，這台沒有
  await refused("connect", d, url(d.url.replace(HOST, "0.0.0.0")), { host: "0.0.0.0" });
  for (const name of ["site_login", "postgres"]) await refused("owner", d, url(at(d.name, name)));
});

test("setup：標成測試用的、別人正在做的，拒絕", T, async () => {
  const d = await ready();
  await d.sql.begin(async (t) => {
    // 和 migrate.ts 同一把鎖：套用到一半不能開帳號
    await t.unsafe("select pg_advisory_xact_lock(hashtext('iv.migrate'))");
    await refused("busy", d, given(d));
  });
  await d.sql.unsafe(`comment on database ${d.name} is 'iv-throwaway'`);
  await refused("throwaway", d, given(d));
});

test("setup：db/ 沒有全部套用（空的、少一個、手動套用沒有紀錄）是 not_migrated", T, async () => {
  const empty = seen(await pg.another(`staging_${++made}`));
  await refused("not_migrated", empty, given(empty));
  const less = await ready();
  await less.root.unsafe("delete from public.migrations where name = (select max(name) from public.migrations)");
  await refused("not_migrated", less, given(less));
  const bare = await ready();
  await bare.root.unsafe("drop table public.migrations");
  await refused("not_migrated", bare, given(bare));
});

test("setup：資料庫名稱沒有 staging 是 not_staging：空的、剛套完 db/ 的、手動套用的正式資料庫都不動", T, async () => {
  const blank = seen(await pg.another(`neondb_${++made}`)), fresh = await ready("prod");
  for (const d of [blank, fresh, seen(pg.database)]) {
    assert.ok(!d.name.includes("staging"));
    // 設定檔名有 staging 不算
    await refused("not_staging", d, given(d));
  }
  assert.equal((await companies(fresh)).length, 0);
});

test("setup：有不是它開的公司是 not_staging，開過之後才出現的、名稱剛好一樣的也是", T, async () => {
  const d = await ready(), staff = [{ email: "x@other.test", name: "別人", admin: true }];
  await openCompany(asDb(d.sql), "別人的公司", staff);
  await refused("not_staging", d, given(d));
  const mine = await ready();
  await done(mine);
  const names = (await companies(mine)).map((c) => c.name);
  await openCompany(asDb(mine.sql), "後來的公司", staff);
  await refused("not_staging", mine, given(mine));
  const same = await ready();
  for (const n of names) await openCompany(asDb(same.sql), n, staff);
  await refused("not_staging", same, given(same));
});

test("setup：網站網址、Email、檔名不對，拒絕", T, async () => {
  const d = await ready();
  for (const x of [undefined, "", "不是網址", "staging.example.com", "http://staging.example.com", "ftp://staging.example.com", `${SITE}/`, "http://127.0.0.1:3210/", `${SITE}/app`, `${SITE}?a=1`, `${SITE}#a`, "https://u:p@staging.example.com"]) await refused("bad_site", d, given(d, { STAGING_SITE: x }));
  for (const x of ["不是信箱", "a@", "@staging.test", "a b@staging.test", `${EMAILS[0]},,${EMAILS[1]}`, `${EMAILS[0]},${EMAILS[0]}`, `${EMAILS[0]},${EMAILS[0]!.toUpperCase()}`, [...EMAILS, "five@staging.test"].join(",")]) await refused("bad_emails", d, given(d, { STAGING_EMAILS: x }));
  const dir = place();
  mkdirSync(join(dir, ".envs"));
  // 看的是檔名，不是資料夾
  for (const x of ["staging.env", "env", join(".envs", "staging"), "staging"]) await refused("bad_file", d, given(d), { file: join(dir, x) });
  writeFileSync(join(dir, ".env.a"), "原本的\n");
  writeFileSync(join(dir, ".env.b.ops"), "原本的\n");
  for (const x of [".env.a", ".env.b"]) await refused("bad_file", d, given(d), { file: join(dir, x) });
});

test("setup：做到一半、提交時、寫檔時失敗，資料庫與檔案全部取消；修好後再打一次就好", T, async () => {
  const d = await ready(), boom = (name: string, when: string, only: string) => d.root.unsafe(`create function public.${name}() returns trigger language plpgsql as $$ begin if ${only} then raise exception '虛構秘密'; end if; return new; end $$; ${when} execute function public.${name}()`);
  // 第二家公司給場次的時候
  await boom("half", "create trigger half after insert on iv.quota_ledger for each row", "(select count(*) from iv.quota_ledger) > 1");
  await refused(null, d, given(d));
  await d.root.unsafe("drop function public.half() cascade");
  await boom("late", "create constraint trigger late after insert on iv.tenants deferrable initially deferred for each row", "true");
  await refused(null, d, given(d));
  await d.root.unsafe("drop function public.late() cascade");
  const dir = place();
  chmodSync(dir, 0o500);
  try { await refused(null, d, given(d), { file: join(dir, ".env.staging") }); } finally { chmodSync(dir, 0o700); }
  await refused(null, d, given(d), { dir, file: join(dir, "沒有這個資料夾", ".env.staging") });
  await done(d);
});

test("setup：同名的登入帳號權限比該有的多是 bad_login，不自己修；剛好的照常換密碼", T, async () => {
  const d = await ready(), one = await done(d), other = await ready(), names = LOGINS.map(([n]) => new URL(one.all[n]!).username), [web, pay, job, ops] = names as [string, string, string, string];
  await other.root.unsafe("create table public.elsewhere (n int)");
  /** 給的、收回的、在哪個資料庫。帳號是整台共用的，做完一定要收回。 */
  const cases: [string, string, string, At?][] = [
    ["多一個群組", `grant iv_app to ${pay}`, `revoke iv_app from ${pay}`],
    ["屬於擁有者", `grant iv_owner to ${web}`, `revoke iv_owner from ${web}`],
    ["別的登入帳號當群組", `grant ${ops} to ${job}`, `revoke ${ops} from ${job}`],
    ["自己的群組可以再給人", `grant iv_app to ${web} with admin option`, `revoke iv_app from ${web}`],
    ...["inherit", "createrole", "createdb", "superuser", "replication", "bypassrls"].map((x): [string, string, string] => [x, `alter role ${job} ${x}`, `alter role ${job} no${x}`]),
    ["直接給過讀表的權限", `grant select on iv.tenants to ${web}`, `revoke select on iv.tenants from ${web}`],
    ["直接給過一欄", `grant update (name) on iv.tenants to ${ops}`, `revoke update (name) on iv.tenants from ${ops}`],
    ["直接給過資料庫的權限", `grant create on database ${d.name} to ${web}`, `revoke create on database ${d.name} from ${web}`],
    ["在別的資料庫給過", `grant select on public.elsewhere to ${pay}`, `revoke select on public.elsewhere from ${pay}`, other],
    ["有自己的表", `create table public.mine (n int); alter table public.mine owner to ${job}`, "drop table public.mine"]
  ];
  for (const [what, grant, revoke, where = d] of cases) {
    await where.root.unsafe(grant);
    try { await refused("bad_login", d, given(d)).catch((e: Error) => { e.message = `${what}：${e.message}`; throw e; }); } finally { await where.root.unsafe(revoke); }
  }
  // 沒被拒絕的也不能偷偷修過；收回之後就是剛好的
  const two = await done(d);
  for (const [n] of LOGINS) assert.notEqual(new URL(two.all[n]!).password, new URL(one.all[n]!).password);
  await site(two.all, async (on) => { assert.equal(Object.keys(on).length, 4); });
});

test("setup：同一個群組由兩個人各給過一次：不能說做好了，網站卻打不開", T, async () => {
  const d = await ready(), one = await done(d), web = new URL(one.all.DATABASE_URL!).username;
  // 權限沒有比較多，但 core/db.ts 會看到兩列而拒絕啟動
  await d.root.unsafe(`grant iv_app to ${web}`);
  try {
    const file = join(place(), ".env.staging"), r = await run(["setup", "--yes", HOST, file], given(d));
    if (r.exit === 0) await site({ ...read(file), ...read(`${file}.ops`) }, async (on) => { assert.equal(Object.keys(on).length, 4); });
    else assert.match(r.text, /沒有做（bad_login）/);
  } finally { await d.root.unsafe(`revoke iv_app from ${web}`); }
});

test("setup：同名的登入帳號已經在、群組也對，但不能切換身分（SET FALSE）：說做好了就要四個都切得成", T, async () => {
  const d = await ready(), one = await done(d), names = LOGINS.map(([n, group]) => [new URL(one.all[n]!).username, group] as const);
  try {
    for (const [name, group] of names) {
      await d.sql.unsafe(`grant ${group} to ${name} with inherit false, set false`);
      const [m] = await d.root.unsafe("select count(*)::int as n, bool_or(set_option) as can, bool_or(inherit_option) as inherits from pg_auth_members where member = $1::regrole", [name]);
      assert.deepEqual({ ...m }, { n: 1, can: false, inherits: false }, "這個案例沒有準備好");
    }
    // 權限比該有的少，不是多，所以不是 bad_login
    const two = await done(d), bad: string[] = [];
    for (const [n, group] of LOGINS) {
      const sql = to(two.all[n]!);
      assert.equal((await sql.unsafe("select 1 as ok"))[0]!.ok, 1, `${n} 連不上`);
      await sql.begin((t) => t.unsafe(`set local role ${group}`)).catch((e: { code?: string }) => bad.push(`${n} 切不成 ${group}（${e.code}）`));
    }
    assert.deepEqual(bad, []);
    // 網站自己的走法也要通
    await site(two.all, async (on) => {
      await as({ me: null, tenant: null }, (q) => q("select 1"), on.iv_app);
      for (const group of ["iv_pay", "iv_job", "iv_ops"]) assert.equal((await on[group]!.tx((q) => q("select current_user::text as now")))[0]!.now, group);
    });
  } finally { for (const [name, group] of names) await d.sql.unsafe(`grant ${group} to ${name} with inherit false, set true`); }
});

/** 從伺服器端看，它的連線都結束了才能比對。 */
const settled = async (d: At) => { for (let i = 0; (await d.root.unsafe("select 1 from pg_stat_activity where datname = current_database() and usename = 'iv_boss'")).length; i++) { assert.ok(i < 500, "它的連線沒有結束"); await sleep(10); } };
/** 四個登入都還沒開過的樣子。 */
const forget = async (d: At) => { for (const { n } of await d.root.unsafe("select rolname as n from pg_roles where rolname = any($1)", [["staging_site", "staging_pay", "staging_job", "staging_ops"]])) await d.root.unsafe(`drop role ${n}`); };

test("setup：在任何兩句之間斷線，套件換了新連線也一樣：不是全部做完就是什麼都沒有，沒做完不留檔", { timeout: 120_000 }, async () => {
  await tool();
  const d = await ready(), then = Promise.prototype.then;
  await forget(d);
  let was = await state(d), codes = new Set<string>(), ended = false;
  for (let k = 1; !ended; k++) {
    assert.ok(k < 200, "停不下來");
    const file = join(place(), ".env.staging"), what = `第 ${k} 句之後斷線`;
    let n = 0, busy = false, cut = false;
    // 每一句的結果交給程式之前先停一下，第 k 句停的時候切斷，等這一邊也知道斷了。作法和 tests/migrate.test.ts 一樣
    Promise.prototype.then = function (this: Promise<any>, ok: any, no: any) {
      if (busy || cut || this.constructor.name !== "Query" || typeof ok !== "function" || ++n !== k) return then.call(this, ok, no) as any;
      return then.call(this, async (v: unknown) => {
        busy = cut = true;
        await d.root.unsafe("select pg_terminate_backend(pid, 2000) from pg_stat_activity where datname = current_database() and usename = 'iv_boss'");
        await sleep(20);
        busy = false;
        ok(v);
      }, no) as any;
    };
    let r;
    try { r = await run(["setup", "--yes", HOST, file], given(d)); } finally { Promise.prototype.then = then; }
    await settled(d);
    if (r.exit === 0) {
      // 提交之後才斷的
      ended = true;
      assert.ok(cut && k > 10, "沒有真的切到");
      assert.deepEqual(Object.keys(read(file)).sort(), [...NAMES].sort(), what);
      await site({ ...read(file), ...read(`${file}.ops`) }, async (on) => { assert.equal(Object.keys(on).length, 4); });
      continue;
    }
    assert.equal(r.exit, 1, what);
    codes.add(/沒有做（(\w+)）：/.exec(r.text)?.[1] ?? r.text);
    assert.deepEqual(filesIn(join(file, "..")), [], `${what}：留下檔案`);
    const now = await state(d);
    assert.equal(now, was, `${what}：寫到一半\n${r.text}`);
  }
  // 第一句之後斷的可以說連不上；提交還沒送出去的不能說不確定
  assert.deepEqual([...codes].filter((c) => c !== "connect"), ["failed"]);
  assert.equal((await companies(d)).length, 2);
});

test("setup：送出那一句時斷線：做到一半是 failed；提交時是 unsure，做了沒做都不留檔，再打一次就好", T, async () => {
  await tool();
  const write = Socket.prototype.write;
  for (const [what, words, code, sent, kept] of [
    ["開公司時", /insert into iv\.quota_ledger/, "failed", true, false], ["開帳號時", /create role|alter role/, "failed", true, false],
    ["提交送到了", /\bcommit\b/i, "unsure", true, true], ["提交沒送到", /\bcommit\b/i, "unsure", false, false]
  ] as const) {
    const d = await ready(), file = join(place(), ".env.staging"), port = Number(new URL(d.url).port), was = await state(d);
    let hit = false;
    Socket.prototype.write = function (this: Socket, data: any, ...more: any[]) {
      const now = !hit && this.remotePort === port && words.test(Buffer.from(data).toString("latin1")), out = now && !sent ? true : (write as any).call(this, data, ...more);
      // 先停止收，資料庫的回覆才不會搶在斷線之前被讀到
      if (now) { hit = true; this.pause(); setImmediate(() => this.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))); }
      return out;
    } as typeof write;
    let r;
    try { r = await run(["setup", "--yes", HOST, file], given(d)); } finally { Socket.prototype.write = write; }
    assert.ok(hit, `${what}：沒有切到`);
    await settled(d);
    assert.equal(r.exit, 1, what);
    assert.match(r.text, new RegExp(`沒有做（${code}）：`), what);
    assert.ok(!r.text.includes("EPIPE"));
    assert.deepEqual(filesIn(join(file, "..")), [], `${what}：留下檔案`);
    const made = await companies(d);
    if (kept) assert.equal(made.length, 2, "這個案例沒有測到要測的"); else assert.equal(await state(d), was, `${what}：寫到一半`);
    await done(d);
    if (kept) assert.deepEqual(await companies(d), made, "又開了一次公司");
    assert.deepEqual((await d.root.unsafe("select sum(amount)::int as n from iv.quota_ledger group by tenant_id")).map((x) => x.n), [20, 20], what);
  }
});

// ---- setup：做成了 ----

test("setup：兩個檔只有自己讀得到，名稱剛好是文件那一串，密鑰都不同，OPS_DATABASE_URL 只在 .ops", T, async () => {
  const doc = readFileSync(join(ROOT, "docs/STAGING.md"), "utf8"), listed = /`setup` 寫進設定檔的：(.*?)。/.exec(doc)![1]!.match(/[A-Z_]+/g);
  assert.deepEqual(listed, NAMES, "文件的設定名稱改了，要先改這裡");
  const d = await ready(), mask = process.umask(0);
  let r;
  try { r = await done(d); } finally { process.umask(mask); }
  const { file, conf, ops } = r;
  for (const f of [file, `${file}.ops`]) assert.equal(statSync(f).mode & 0o777, 0o600, `${basename(f)} 別人也讀得到`);
  assert.equal(readdirSync(join(file, "..")).length, 2, "多了別的檔");
  assert.deepEqual(Object.keys(conf).sort(), [...NAMES].sort());
  assert.deepEqual(Object.keys(ops), ["OPS_DATABASE_URL"]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /OPS_/);
  assert.equal(conf.PUBLIC_BASE_URL, SITE);
  const pass = LOGINS.map(([n]) => decodeURIComponent(new URL({ ...conf, ...ops }[n]!).password)), all = [...KEYS.map((k) => conf[k]!), ...pass];
  assert.equal(new Set(all).size, all.length, "有兩把一樣");
  for (const k of KEYS) assert.ok(conf[k]!.length >= 32, `${k} 太短`);
  for (const p of pass) assert.ok(p.length >= 24, "密碼太短");
  // 本機的主機不加 -pooler
  for (const [n] of LOGINS) { const u = new URL({ ...conf, ...ops }[n]!); assert.deepEqual([u.hostname, u.port, u.pathname], [HOST, new URL(d.url).port, `/${d.name}`], n); }
});

/** 用 core/db.ts 打開四種連線；它自己會拒絕權限不符的帳號。 */
async function site<R>(all: Record<string, string>, use: (on: Record<string, Db>) => Promise<R>): Promise<R> {
  const kept = globalThis as Record<string, unknown>, was = { ...process.env }, on: Record<string, Db> = {}, clear = () => { for (const k of ["ivDb", "ivJob", "ivPay"]) delete kept[k]; };
  clear();
  try {
    for (const [n] of LOGINS) if (n !== "OPS_DATABASE_URL") process.env[n] = all[n];
    on.iv_app = await db(); on.iv_pay = await payDb(); on.iv_job = await jobDb(); on.iv_ops = await opsDb(all.OPS_DATABASE_URL!);
    return await use(on);
  } finally {
    for (const x of Object.values(on)) await x.end();
    clear();
    for (const [n] of LOGINS) if (was[n] === undefined) delete process.env[n]; else process.env[n] = was[n];
  }
}

test("setup：四個登入都是 NOINHERIT、什麼都不能開、只屬於一個群組；core/db.ts 收得下；互相切不成", T, async () => {
  const d = await ready(), { all } = await done(d), names = LOGINS.map(([n]) => new URL(all[n]!).username);
  assert.equal(new Set(names).size, 4, "帳號有重複");
  for (const [i, [n, group]] of LOGINS.entries()) {
    const [r] = await d.root.unsafe(`select rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls,
      array(select g.rolname::text || m.admin_option from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid) as groups from pg_roles r where rolname = $1`, [names[i]!]);
    assert.deepEqual({ ...r }, { rolcanlogin: true, rolsuper: false, rolinherit: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false, groups: [`${group}false`] }, n);
    for (const role of ["iv_app", "iv_pay", "iv_job", "iv_ops", "iv_owner", "iv_boss", ...names.filter((x) => x !== names[i])]) {
      const turn = to(all[n]!).begin((t) => t.unsafe(`set local role "${role}"`));
      if (role === group) await turn; else await assert.rejects(turn, { code: "42501" }, `${n} 切得成 ${role}`);
    }
  }
  await site(all, async (on) => {
    for (const [i, [n, group]] of LOGINS.entries()) {
      const [me] = await on[group]!.tx((q) => q("select session_user::text as who, current_user::text as now"));
      assert.deepEqual({ ...me }, { who: names[i], now: group === "iv_app" ? names[i] : group }, n);
    }
  });
});

test("setup：甲乙兩家公司、四個人的角色、每家 20 場；乙公司看不到甲公司的東西；沒有人先同意條款", T, async () => {
  const d = await ready(), { all } = await done(d), { a, b } = await pair(d), jia = await members(d, a.id), yi = await members(d, b.id);
  const who = (email: string, list = jia) => list.find((m) => m.email === email)!;
  assert.equal(jia.length, 4);
  assert.deepEqual(EMAILS.map((e) => { const m = who(e); return [m.is_admin, m.can_hire, m.active]; }), [[true, true, true], [false, true, true], [false, false, true], [false, false, true]], "依序是管理員（也能招募）、招募負責人、面試官、面試官");
  assert.deepEqual(yi.filter((m) => EMAILS.includes(m.email)).map((m) => [m.email, m.is_admin, m.active]), [[EMAILS[0], true, true]]);
  assert.equal(who(EMAILS[0]!, yi).account_id, who(EMAILS[0]!).account_id, "同一個人要是同一個帳號");
  assert.deepEqual((await d.root.unsafe("select tenant_id, sum(amount)::int as n from iv.quota_ledger group by 1")).map((r) => [r.tenant_id, r.n]).sort(), [[a.id, 20], [b.id, 20]].sort());
  assert.equal((await d.root.unsafe("select 1 from iv.agreements")).length, 0, "條款要自己同意");
  await site(all, async (on) => {
    const lead = { me: who(EMAILS[1]!).account_id, tenant: a.id }, same = who(EMAILS[0]!).account_id;
    await as(lead, (q) => addJob(q, lead, "甲公司的虛構職缺", ""), on.iv_app);
    const list = (me: string, tenant: string) => as({ me, tenant }, async (q) => [(await jobs(q)).length, (await q("select id from iv.tenants")).map((r) => r.id)], on.iv_app);
    assert.deepEqual(await list(lead.me, a.id), [1, [a.id]]);
    assert.deepEqual(await list(same, b.id), [0, [b.id]], "乙公司看到甲公司的東西");
    assert.deepEqual(await list(lead.me, b.id), [0, []], "不是乙公司的人看到乙公司");
  });
});

test("setup：Email 沒給滿的用 example.com 補，給的那幾位照順序", T, async () => {
  const d = await ready();
  await done(d, { STAGING_EMAILS: ` ${EMAILS[0]!.toUpperCase()} , ${EMAILS[1]} ` });
  const jia = await members(d, (await pair(d)).a.id), fake = jia.filter((m) => !EMAILS.includes(m.email));
  assert.deepEqual(jia.filter((m) => EMAILS.includes(m.email)).map((m) => [m.email, m.is_admin, m.can_hire]).sort(), [[EMAILS[0], true, true], [EMAILS[1], false, true]]);
  assert.equal(fake.length, 2);
  for (const m of fake) assert.match(m.email, /^[^@]+@example\.com$/);
});

test("setup：再跑一次，密碼和密鑰全部換新、舊的馬上不能用；公司不重開、資料留著", T, async () => {
  const d = await ready(), one = await done(d), { a } = await pair(d), lead = (await members(d, a.id)).find((m) => m.email === EMAILS[1])!;
  const me = { me: lead.account_id, tenant: a.id };
  await site(one.all, (on) => as(me, (q) => addJob(q, me, "留著的虛構職缺", ""), on.iv_app));
  const all = () => d.root.unsafe("select 't' as k, id::text as n, name as x from iv.tenants union all select 'm', tenant_id::text || account_id, email || is_admin || can_hire || active from iv.memberships union all select 'q', id::text, tenant_id::text || amount from iv.quota_ledger union all select 'a', id::text, email from iv.accounts union all select 'j', id::text, title from iv.jobs order by 1, 2");
  const was = [...(await all())], two = await done(d);
  assert.deepEqual([...(await all())], was);
  const old = new Set([...KEYS.map((k) => one.conf[k]), ...LOGINS.map(([n]) => new URL(one.all[n]!).password)]);
  for (const s of [...KEYS.map((k) => two.conf[k]), ...LOGINS.map(([n]) => new URL(two.all[n]!).password)]) assert.ok(!old.has(s), "有一把沒有換");
  for (const [n] of LOGINS) {
    const sql = postgres(one.all[n]!, { max: 1 });
    try { await assert.rejects(sql`select 1`, { code: "28P01" }, `舊的 ${n} 還能用`); } finally { await sql.end({ timeout: 1 }); }
  }
  await site(two.all, async (on) => { assert.equal(Object.keys(on).length, 4); });
});

test("setup：沒設 STAGING_EMAILS 就全部用假信箱", T, async () => {
  for (const none of [undefined, ""]) {
    const d = await ready();
    await done(d, { STAGING_EMAILS: none });
    const { a, b } = await pair(d), jia = await members(d, a.id), yi = await members(d, b.id);
    assert.deepEqual([jia.length, new Set(jia.map((m) => m.email)).size, yi.filter((m) => m.is_admin).length], [4, 4, 1]);
    for (const m of [...jia, ...yi]) assert.match(m.email, /^[^@]+@example\.com$/);
    assert.deepEqual(jia.map((m) => `${m.is_admin} ${m.can_hire}`).sort(), ["false false", "false false", "false true", "true true"]);
  }
});

test("setup：換了 STAGING_EMAILS 再跑，成員與帳號都不變", T, async () => {
  const d = await ready(), all = async () => [...(await d.root.unsafe("select 'm' as k, m::text as x from iv.memberships m union all select 'a', a::text from iv.accounts a order by 1, 2"))];
  await done(d);
  const was = await all();
  for (const x of ["new@staging.test", [...EMAILS].reverse().join(","), undefined]) { await done(d, { STAGING_EMAILS: x }); assert.deepEqual(await all(), was); }
});

test("setup：甲公司照網站的流程真的刪掉之後再跑：不重開，乙公司還在，密碼照常換", T, async () => {
  const d = await ready(), one = await done(d), { a, b } = await pair(d), boss = { me: (await members(d, a.id)).find((m) => m.email === EMAILS[0])!.account_id, tenant: a.id };
  await site(one.all, async (on) => {
    await as(boss, (q) => askLeave(q, a.name, one.conf.LEAVE_MARK_KEY!), on.iv_app);
    await d.root.unsafe("update iv.leavings set asked_at = asked_at - interval '8 days', due_at = due_at - interval '8 days'");
    await sweepLeave(on.iv_job!, null);
  });
  const rows = async () => [...(await d.root.unsafe("select t::text as x from iv.tenants t union all select m::text from iv.memberships m union all select q::text from iv.quota_ledger q order by 1"))], was = await rows();
  assert.deepEqual((await d.root.unsafe("select id, status from iv.tenants order by status")).map((t) => [t.id, t.status]), [[b.id, "active"], [a.id, "deleted"]], "這個案例沒有真的刪掉");
  const two = await done(d);
  assert.deepEqual(await rows(), was);
  await site(two.all, async (on) => { assert.equal(Object.keys(on).length, 4); });
});

test("只有 .neon.tech 的主機加 -pooler，其他都不動", async () => {
  const { pooled } = await part<{ pooled: (url: string) => string }>("scripts/staging.ts", "pooled");
  const host = (h: string) => new URL(pooled(`postgres://u:p%2F1@${h}/x`));
  const neon = host("ep-a-1.ap-southeast-1.aws.neon.tech");
  assert.deepEqual([neon.hostname, neon.username, neon.password, neon.pathname], ["ep-a-1-pooler.ap-southeast-1.aws.neon.tech", "u", "p%2F1", "/x"]);
  for (const h of ["127.0.0.1:5433", "localhost", "db.example.com", "ep-a-1.example-neon.tech", "neon.tech.example.com", "ep-a-1-pooler.ap-southeast-1.aws.neon.tech"]) assert.equal(host(h).host, h);
});

// ---- 指令打錯 ----

/** 只數有幾條連線進來，不回話。 */
async function counter() {
  let n = 0;
  const s = listen((x) => { n++; x.destroy(); });
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, HOST, ok));
  return { port: (s.address() as AddressInfo).port, hits: () => n };
}
/** 真的執行檔案。環境只有給的這些。 */
const cli = (args: string[], env: Env = {}) => spawnSync(process.execPath, [join(ROOT, "scripts/staging.ts"), ...args], { cwd: ROOT, encoding: "utf8", timeout: 15_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } as unknown as NodeJS.ProcessEnv });

test("指令打錯：結束碼 2，不連線、不寫檔、不建置", T, async () => {
  const c = await counter(), dir = place(), file = join(dir, ".env.typo"), url = `postgres://u:p@${HOST}:${c.port}/x`;
  writeFileSync(file, `PUBLIC_BASE_URL=http://${HOST}:${c.port}\n`);
  // VERCEL_ENV：萬一沒看懂 build 後面多的字，也不會真的在這裡建置
  const env = { STAGING_DATABASE_URL: url, STAGING_SITE: SITE, STAGING_EMAILS: EMAILS[0], VERCEL_ENV: "production" }, fresh = join(dir, ".env.new"), was = filesIn(dir);
  for (const args of [[], ["stpu"], ["--yes", HOST, fresh], ["setup"], ["setup", fresh], ["setup", HOST, fresh], ["setup", "--yes", HOST], ["setup", "--yse", HOST, fresh], ["setup", "--yes", HOST, fresh, "more"], ["check"], ["check", file, "more"], ["check", "--yes"], ["build", "more"], ["build", "--force"]]) assert.equal((await run(args, env)).exit, 2, args.join(" "));
  assert.equal(c.hits(), 0, "指令打錯還是連線了");
  assert.deepEqual(filesIn(dir), was);
  // 真的執行檔案，結束碼也一樣；只認 STAGING_DATABASE_URL
  const typo = cli(["setup"], env), none = cli(["setup", "--yes", HOST, fresh], { ...env, STAGING_DATABASE_URL: "", DATABASE_URL: url, MIGRATE_DATABASE_URL: url });
  assert.deepEqual([typo.status, none.status], [2, 1], typo.stderr + none.stderr);
  assert.match(none.stdout + none.stderr, /沒有做（no_url）/);
  assert.equal(c.hits(), 0);
});

// ---- build：拒絕（真的建置在 tests/staging-verify.ts） ----

test("build：不是預覽就 not_preview，core/legal-text.ts 碰都沒碰", T, async () => {
  await tool();
  // ctime 也比：換過又換回來也算碰過
  const look = () => ["core/legal-text.ts", "next-env.d.ts"].map((f) => { const p = join(ROOT, f), s = statSync(p, { bigint: true }); return [f, readFileSync(p, "utf8"), s.ctimeNs, s.ino]; }), was = look();
  for (const env of [{ VERCEL: "1", VERCEL_ENV: "production" }, { VERCEL_ENV: "production" }, { VERCEL: "1" }, { VERCEL: "1", VERCEL_ENV: "" }, { VERCEL: "1", VERCEL_ENV: "development" }, { VERCEL_ENV: "development" }, { VERCEL: "1", VERCEL_ENV: "Preview" }, { VERCEL_ENV: "preview2" }]) {
    const r = cli(["build"], env), what = JSON.stringify(env);
    assert.equal(r.status, 1, `${what}：${r.stdout}${r.stderr}`);
    assert.match(r.stdout + r.stderr, /沒有做（not_preview）：.*[一-鿿]/, what);
    assert.deepEqual(look(), was, what);
  }
});

/**
 * 整個專案的副本，next 換成假的：只在副本裡換文字，真的 core/legal-text.ts 碰不到。
 * 假的 next 把看到的文字與環境記下來，改掉 next-env.d.ts，等 go 出現（有 wait 時），再照 fail 決定結束碼。
 */
function copy() {
  const dir = place();
  for (const f of ["core", "scripts"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  for (const f of ["package.json", "next-env.d.ts"]) cpSync(join(ROOT, f), join(dir, f));
  mkdirSync(join(dir, "node_modules/next/dist/bin"), { recursive: true });
  for (const [at, but] of [["node_modules", "next"], ["node_modules/next", "dist"], ["node_modules/next/dist", "bin"]] as const) for (const f of readdirSync(join(ROOT, at))) if (f !== but && !f.startsWith(".")) symlinkSync(join(ROOT, at, f), join(dir, at, f));
  writeFileSync(join(dir, "node_modules/next/dist/bin/next"), `const fs = require("node:fs");
fs.copyFileSync("core/legal-text.ts", "seen.ts");
fs.writeFileSync("next-env.d.ts", "// 建置改過的\\n");
const t = setInterval(() => { if (fs.existsSync("wait") && !fs.existsSync("go")) return; clearInterval(t); process.exitCode = fs.existsSync("fail") ? 1 : 0; }, 20);\n`);
  const at = (f: string) => join(dir, f), text = (f: string) => readFileSync(at(f), "utf8");
  const start = (env: Env = {}) => {
    const p = spawn(process.execPath, [at("scripts/staging.ts"), "build"], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
    let out = "";
    for (const s of [p.stdout, p.stderr]) s.on("data", (x) => { out += x; });
    return new Promise<{ status: number | null; out: string }>((ok, no) => p.once("error", no).once("close", (status) => ok({ status, out })));
  };
  return { at, text, start, files: () => ["core/legal-text.ts", "next-env.d.ts"].map(text) };
}
test("build：預覽與自己的電腦可以；建好、沒建好（not_built）都換回來", T, async () => {
  await tool();
  const c = copy(), was = c.files(), real = ["core/legal-text.ts", "next-env.d.ts"].map((f) => readFileSync(join(ROOT, f), "utf8"));
  for (const env of [{}, { VERCEL: "1", VERCEL_ENV: "preview" }]) {
    const r = await c.start(env);
    assert.equal(r.status, 0, r.out);
    assert.match(c.text("seen.ts"), /虛構[\s\S]*測試環境/, "建置時不是虛構的文字");
    assert.deepEqual(c.files(), was);
  }
  writeFileSync(c.at("fail"), "");
  const r = await c.start();
  assert.equal(r.status, 1);
  assert.match(r.out, /沒有做（not_built）：.*[一-鿿]/);
  assert.deepEqual(c.files(), was);
  assert.deepEqual(["core/legal-text.ts", "next-env.d.ts"].map((f) => readFileSync(join(ROOT, f), "utf8")), real, "動到真的檔了");
});

test("build：core/legal-text.ts 已經是虛構的（另一個正在跑、上次被強制關掉、csp-verify 留下的）是 not_restored，什麼都不動", T, async () => {
  await tool();
  const c = copy(), was = c.files();
  const no = async (what: string) => {
    const now = c.files(), r = await c.start();
    assert.equal(r.status, 1, `${what}：${r.out}`);
    assert.match(r.out, /沒有做（not_restored）：.*[一-鿿]/, what);
    assert.deepEqual(c.files(), now, what);
  };
  writeFileSync(c.at("wait"), "");
  const first = c.start();
  for (let i = 0; !existsSync(c.at("seen.ts")) || !c.text("next-env.d.ts").includes("建置改過的"); i++) { assert.ok(i < 500, "等不到第一個開始"); await sleep(20); }
  try { await no("另一個正在跑"); } finally { writeFileSync(c.at("go"), ""); }
  assert.equal((await first).status, 0);
  assert.deepEqual(c.files(), was, "第一個要換回真的那一份");
  const left = c.text("seen.ts");
  rmSync(c.at("seen.ts"));
  writeFileSync(c.at("core/legal-text.ts"), left);
  await no("上次被強制關掉");
  // tests/csp-verify.ts 建置時換上的，樣子不同，也是虛構的
  writeFileSync(c.at("core/legal-text.ts"), `export const TEXTS = ${JSON.stringify({ user: { version: "2026-01-05", approved: "2026-01-05", privacy: "虛構的說明", terms: "虛構的條款" }, company: { version: "2026-01-05", approved: "2026-01-05", dpa: "虛構的約定" } })};\n`);
  await no("csp-verify 留下的");
  assert.ok(!existsSync(c.at("seen.ts")), "拒絕了還是去建置");
});

const texts = async () => {
  const { STAGING_TEXTS: t } = await part<{ STAGING_TEXTS: Texts }>("scripts/staging.ts", "staging");
  assert.ok(t?.user && t.company, "scripts/staging.ts 還沒有 STAGING_TEXTS");
  return t;
};
test("建置用的文字：正式版收得下，每一段都看得出是虛構的測試環境", async () => {
  const t = await texts();
  assert.equal(legal({ NODE_ENV: "production", DATABASE_URL: "x" }, t).state, "ready");
  for (const x of [t.user.privacy, t.user.terms, t.company.dpa]) { assert.match(x, /虛構/); assert.match(x, /測試環境/); }
});

// ---- 部署時上傳哪些 ----

test(".vercelignore 擋掉每一種 .env 檔，不擋建置要用的", T, () => {
  // 語法和 .gitignore 一樣，所以借 git 來比：空的 repo，只有這一份規則
  const dir = place(), git = (args: string[], input = "") => spawnSync("git", ["-C", dir, "-c", "core.excludesFile=/dev/null", ...args], { encoding: "utf8", input });
  assert.equal(git(["init", "-q"]).status, 0);
  cpSync(join(ROOT, ".vercelignore"), join(dir, ".gitignore"));
  const blocked = (paths: string[]) => { const r = git(["check-ignore", "--no-index", "-z", "--stdin"], paths.join("\0")); assert.ok(r.status === 0 || r.status === 1, r.stderr); return r.stdout.split("\0").filter(Boolean); };
  const secret = [".env", ".env.local", ".env.staging", ".env.staging.ops", ".env.production", ".env.staging-2", ".env.staging-2.ops", "scripts/.env.staging", "app/.env.staging.ops"];
  assert.deepEqual(blocked(secret), secret);
  const need = [...["app", "core", "components", "db", "scripts"].flatMap((d) => readdirSync(join(ROOT, d), { recursive: true, encoding: "utf8" }).filter((f) => statSync(join(ROOT, d, f)).isFile() && !basename(f).startsWith(".")).map((f) => `${d}/${f}`)),
    "public/logo.svg", "package.json", "package-lock.json", "next.config.mjs", "tsconfig.json", "next-env.d.ts", "proxy.ts", "instrumentation.ts"];
  assert.ok(need.length > 100, "沒有真的列到檔案");
  assert.deepEqual(blocked(need), []);
});

// ---- check：假的網站 ----

type Reply = { status: number; headers?: Record<string, string>; body?: string };
type Fault = (path: string, auth: string | undefined) => Reply | undefined;
type Got = { method: string; url: string; headers: IncomingHttpHeaders };
const SWEEPS: Record<string, string> = { "/pay/sweep": "CRON_SECRET", "/closing/sweep": "JOB_CRON_SECRET", "/signup/sweep": "SIGNUP_CRON_SECRET", "/leave/sweep": "LEAVE_CRON_SECRET" };
const page = (title: string, body: string) => `<!DOCTYPE html><html lang="zh-Hant"><head><title>${title}</title></head><body>${body}</body></html>`;
const paras = (t: string) => t.trim().split(/\n[^\S\n]*\n\s*/).map((p) => `<p>${p}</p>`).join("");
const docs = (t: Texts) => page("說明與條款", `<main><h1>OpenSaid 的說明與條款</h1>${[["隱私說明", t.user.version, t.user.privacy], ["服務條款", t.user.version, t.user.terms], ["資料處理約定", t.company.version, t.company.dpa]].map(([h, v, x]) => `<section><h2>${h}</h2><p>版本 <!-- -->${v}</p><div>${paras(x!)}</div></section>`).join("")}</main>`);
/** 標頭與內容照真的網站（proxy.ts、next.config.mjs、app/）。fault 有回傳就用它的。 */
async function web(conf: Record<string, string>, fault: Fault = () => undefined) {
  const got: Got[] = [], t = await texts();
  const s = createServer((req, res) => {
    got.push({ method: req.method!, url: req.url!, headers: req.headers });
    const path = new URL(req.url!, "http://x").pathname, auth = req.headers.authorization, key = SWEEPS[path];
    const nonce = Buffer.from(`${got.length}`.padStart(24, "n")).toString("base64");
    const headers: Record<string, string> = {
      "content-security-policy": `default-src 'self'; script-src 'self' 'nonce-${nonce}' 'strict-dynamic'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "cross-origin-opener-policy": "same-origin", "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate", "content-type": "text/html; charset=utf-8"
    };
    const bad = fault(path, auth);
    const r: Reply = bad ?? (key ? (auth === `Bearer ${conf[key]}` ? { status: 200, body: path === "/pay/sweep" ? "OK" : '{"done":true}', headers: { "content-type": path === "/pay/sweep" ? "text/plain" : "application/json" } } : { status: 401, body: "", headers: { "content-type": "text/plain" } })
      : path === "/login" ? { status: 200, body: page("面試官", '<main><h1>面試官</h1><a href="/api/google/start">用 Google 帳號登入</a><a href="/signup">註冊公司，試用 3 場</a></main>') }
      : path === "/legal" ? { status: 200, body: docs(t) }
      : path === "/signup" ? { status: 200, body: page("註冊公司", `<main><h1>註冊公司，試用 3 場面試</h1><p class="note bad">${signupSay("signup_off")}</p></main>`) }
      : path === "/" ? { status: 307, headers: { location: "/login" } } : { status: 404, body: page("404", "<h1>404</h1>") });
    const all = { ...headers, ...r.headers };
    res.writeHead(r.status, Object.fromEntries(Object.entries(all).filter(([, v]) => v !== "")));
    res.end(r.body ?? "");
  });
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, HOST, ok));
  return { base: `http://${HOST}:${(s.address() as AddressInfo).port}`, got };
}
const BYPASS = "bypass-0123456789abcdefghijklmnop";
/** 開一個假網站，用一份假設定檔驗一次。 */
async function verify(fault?: Fault, env: Env = { STAGING_BYPASS: BYPASS }) {
  const c = await counter(), conf: Record<string, string> = Object.fromEntries(KEYS.map((k, i) => [k, `${i}key-`.repeat(12)]));
  for (const [n, g] of LOGINS) if (g !== "iv_ops") conf[n] = `postgres://login-${g}:pass-${g}@${HOST}:${c.port}/x`;
  const w = await web(conf, fault), file = join(place(), ".env.staging");
  conf.PUBLIC_BASE_URL = w.base;
  writeFileSync(file, NAMES.map((n) => `${n}=${conf[n]}\n`).join(""), { mode: 0o600 });
  const was = filesIn(join(file, "..")), r = await run(["check", file], env, [...secretsOf(conf), BYPASS]);
  assert.deepEqual([c.hits(), filesIn(join(file, ".."))], [0, was], "只讀網站：不碰資料庫，也不寫檔");
  return { ...r, ...w, conf };
}
/** 每一種不對：名稱、假網站怎麼壞、說明裡要認得出的字。 */
const html = { "content-type": "text/html; charset=utf-8" }, only = (path: string, r: Reply): Fault => (p) => (p === path ? r : undefined);
const FAULTS: [string, Fault, RegExp][] = [
  ["登入頁 500", only("/login", { status: 500, body: "壞了" }), /登入|\/login/],
  ["沒有 CSP", only("/login", { status: 200, headers: { "content-security-policy": "" }, body: page("面試官", "<h1>面試官</h1>用 Google 帳號登入") }), /標頭|安全規則|Content-Security-Policy/i],
  ["條款還是占位", only("/legal", { status: 200, body: page("說明與條款", "<p>說明與條款還沒準備好，請晚一點再來看。</p>") }), /條款|\/legal/],
  ["條款不是虛構的那一份", only("/legal", { status: 200, body: docs({ user: { version: "2026-01-01", approved: "2026-01-01", privacy: "別的說明", terms: "別的條款" }, company: { version: "2026-01-01", approved: "2026-01-01", dpa: "別的約定" } }) }), /條款|\/legal/],
  ["註冊開放了", only("/signup", { status: 200, body: page("註冊公司", '<h1>註冊公司，試用 3 場面試</h1><form><input name="company"><button>寄驗證碼給我</button></form>') }), /註冊|\/signup(?!\/)/],
  ...Object.keys(SWEEPS).map((p): [string, Fault, RegExp] => [`${p} 做不完`, (path, auth) => (path === p && auth?.startsWith(`Bearer ${KEYS.indexOf(SWEEPS[p]!)}key-`) ? { status: 500, body: `Not finished ${auth}`, headers: html } : undefined), new RegExp(p)]),
  ["對的密鑰也 401", only("/closing/sweep", { status: 401 }), /\/closing\/sweep/],
  ["別的排程的密鑰叫得動", (p, auth) => (p === "/leave/sweep" && Object.values(SWEEPS).some((k) => auth?.startsWith(`Bearer ${KEYS.indexOf(k)}key-`)) ? { status: 200, body: "{}" } : undefined), /\/leave\/sweep/]
];
/** 比全對時多出來的那幾行。 */
const extra = (text: string, good: string) => { const had = new Set(good.split("\n")); return text.split("\n").filter((l) => !had.has(l)); };

test("check：全對才印 STAGING ok；每個要求都帶放行的標頭，沒設就不帶；只用讀的", T, async () => {
  const r = await verify();
  assert.equal(r.exit, 0, r.text);
  assert.match(r.text, /STAGING ok/);
  for (const g of r.got) { assert.equal(g.headers["x-vercel-protection-bypass"], BYPASS, g.url); assert.match(g.method, /^(GET|HEAD)$/); assert.ok(!g.url.includes(BYPASS) && !g.url.includes("key-"), "密鑰放在網址裡"); }
  for (const [path, k] of Object.entries(SWEEPS)) {
    const sent = r.got.filter((g) => g.url === path).map((g) => g.headers.authorization);
    assert.equal(sent.filter((x) => x === `Bearer ${r.conf[k]}`).length, 1, `${path} 用對的密鑰叫一次就好`);
    assert.ok(sent.some((x) => x && x !== `Bearer ${r.conf[k]}`), `${path} 沒有用別的密鑰試`);
  }
  // 排程以外的頁面用不到密鑰
  assert.ok(r.got.filter((g) => !SWEEPS[g.url]).every((g) => !g.headers.authorization));
  const none = await verify(undefined, {});
  assert.equal(none.exit, 0, none.text);
  assert.ok(none.got.every((g) => !("x-vercel-protection-bypass" in g.headers)));
});

test("check：一項不對就不過，說得出是哪一項；兩項不對都列出來，不只第一項", T, async () => {
  const good = (await verify()).text, found: string[][] = [];
  const bad = async (fault: Fault, what: string) => { const r = await verify(fault); assert.equal(r.exit, 1, `${what}：${r.text}`); assert.doesNotMatch(r.text, /STAGING ok/, what); return extra(r.text, good); };
  for (const [what, fault, word] of FAULTS) {
    const lines = (await bad(fault, what)).filter((l) => word.test(l));
    assert.ok(lines[0], `「${what}」沒有說是哪一項`);
    found.push(lines);
  }
  // 頭尾、相鄰、中間各配一對
  for (const [i, j] of [[0, FAULTS.length - 1], [1, 3], [2, 4], [4, 5], [5, 8], [6, 7]] as const) {
    const [a, b] = [FAULTS[i]!, FAULTS[j]!], what = `${a[0]}＋${b[0]}`, lines = await bad((p, x) => a[1](p, x) ?? b[1](p, x), what);
    for (const [n, word] of [a, b].map((x) => [x[0], x[2]] as const)) assert.ok(lines.some((l) => word.test(l)), `${what}：沒有列出「${n}」\n${lines.join("\n")}`);
  }
  const all = await bad((p, x) => { for (const f of FAULTS) { const r = f[1](p, x); if (r) return r; } return undefined; }, "全部");
  for (const word of [/登入|\/login/, /條款|\/legal/, /註冊|\/signup(?!\/)/, ...Object.keys(SWEEPS).map((p) => new RegExp(p))]) assert.ok(all.some((l) => word.test(l)), `全部都壞時沒有列出 ${word}`);
});

test("check：轉址到別的網站不跟，密鑰與放行的標頭都不外送；算不過", T, async () => {
  const other = await web({});
  const away = (status: number, path = "/x"): Reply => ({ status, headers: { location: `${other.base}${path}` } });
  for (const [what, fault] of [
    ["登入頁", only("/login", away(302))], ["條款", only("/legal", away(301))], ["註冊", only("/signup", away(308))],
    ["排程", (p) => (SWEEPS[p] ? away(307, p) : undefined)],
    ["先轉到自己再轉出去", (p) => (p === "/login" ? { status: 302, headers: { location: "/hop" } } : p === "/hop" ? away(302) : undefined)],
    ["全部，像 Protection 擋下來時", () => away(302, "/sso")]
  ] as [string, Fault][]) {
    const r = await verify(fault);
    assert.equal(r.exit, 1, `${what}：${r.text}`);
    assert.doesNotMatch(r.text, /STAGING ok/);
    assert.deepEqual(other.got, [], `${what}：跟到別的網站了`);
  }
});

test("check：設定檔不在、缺任何一欄或空的是 bad_settings，不連線；連不上說沒過，不丟錯", T, async () => {
  const c = await counter(), dir = place(), base = `http://${HOST}:${c.port}`, key = "k".repeat(40);
  const put = (name: string, less = "", empty = "") => { writeFileSync(join(dir, name), NAMES.filter((n) => n !== less).map((n) => `${n}=${n === empty ? "" : n === "PUBLIC_BASE_URL" ? base : key}\n`).join("")); return name; };
  for (const f of [".env.none", ".", ...NAMES.flatMap((n) => [put(`.env.no.${n}`, n), put(`.env.empty.${n}`, "", n)])]) {
    const r = await run(["check", join(dir, f)], { STAGING_BYPASS: BYPASS }, [key, BYPASS]);
    assert.equal(r.exit, 1, f);
    assert.match(r.text, /沒有做（bad_settings）：.*[一-鿿]/, f);
  }
  assert.equal(c.hits(), 0, "設定不對還是連線了");
  const dead = await run(["check", join(dir, put(".env.dead"))], { STAGING_BYPASS: BYPASS }, [key, BYPASS]);
  assert.equal(dead.exit, 1);
  assert.match(dead.text, /[一-鿿]/);
  assert.doesNotMatch(dead.text, /STAGING ok/);
  assert.ok(c.hits() > 0);
});
