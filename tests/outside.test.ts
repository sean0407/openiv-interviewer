// 在外部的 Postgres 上跑隔離與並行測試（tests/outside.ts、tests/remote-verify.ts、tests/quota-kit.ts 的 openPostgres）。約定見 CONTRACT.md「在真的 Postgres 上跑隔離與並行測試」。寫功能的人不能改這個檔。
// 這裡另外開一台本機的 Postgres 當成外部的；登入的帳號不是超級使用者，只能開資料庫與身分。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import { as } from "../core/db.ts";
import { part } from "./ops-kit.ts";
import { company, openPostgres, settle } from "./quota-kit.ts";
import { failed } from "./tap.ts";

type Sql = postgres.Sql<any>;
type Env = Record<string, string | undefined>;
type Outside = (env?: Env) => Promise<{ close: () => Promise<void> } | null>;
const PASS = "secret-of-outsider", MARK = "iv-throwaway", T = { timeout: 60_000 };
let dir: string, port: number, server: EmbeddedPostgres, root: Sql, n = 0;
const links: Sql[] = [];
const link = (url: string) => { const s = postgres(url, { max: 1, prepare: false, onnotice: () => {} }); links.push(s); return s; };
const at = (db: string, user = "outsider", pass = PASS, host = "127.0.0.1") => `postgres://${user}:${pass}@${host}:${port}/${db}`;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "iv-outside-"));
  port = await new Promise<number>((resolve, reject) => {
    const x = createServer().once("error", reject);
    x.listen(0, "127.0.0.1", () => { const p = (x.address() as AddressInfo).port; x.close(() => resolve(p)); });
  });
  server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"), port, user: "postgres", password: PASS, persistent: false, initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "fsync=off", "-c", "max_connections=80", "-c", "deadlock_timeout=200ms"], onLog: () => {}, onError: () => {}
  });
  await server.initialise();
  await server.start();
  root = link(at("postgres", "postgres"));
  await root.unsafe(`create role outsider login password '${PASS}' nosuperuser createrole createdb`);
  await root.unsafe(`create role guest login password '${PASS}'`);
  // 並行測試要看得到別人在等鎖、切得斷別人的連線；Neon 的擁有者也有這兩種
  await root.unsafe("grant pg_read_all_stats, pg_signal_backend to outsider");
  // 同一台上別人的資料庫：從頭到尾都不能動
  await root.unsafe("create database bystander owner outsider");
  await root.unsafe("create database iv_test_mine owner outsider");
  for (const name of ["bystander", "iv_test_mine"]) await link(at(name)).unsafe("create table public.precious (n int); insert into public.precious values (7)");
}, T);
after(async () => {
  await Promise.all(links.map((s) => s.end({ timeout: 1 })));
  await server?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
const NAMES = ["TEST_DATABASE_URL", "DATABASE_URL", "JOB_DATABASE_URL", "PAY_DATABASE_URL", "OPS_DATABASE_URL", "JOURNAL_DATABASE_URL", "RESTORE_DATABASE_URL", "MIGRATE_DATABASE_URL", "STAGING_DATABASE_URL"];
beforeEach(() => { for (const x of NAMES) delete process.env[x]; });

async function scratch() { const name = `scratch_${++n}`; await root.unsafe(`create database ${name} owner outsider`); return { name, url: at(name), sql: link(at(name)) }; }
/** 整台伺服器：有哪些資料庫、註解、身分。 */
const world = async () => JSON.stringify([await root.unsafe("select datname, shobj_description(oid, 'pg_database') as c, datacl::text from pg_database order by 1"), await root.unsafe("select rolname from pg_roles order by 1")]);
const inside = async (sql: Sql) => (await sql.unsafe("select c.oid::regclass::text as t, c.xmin::text as x from pg_class c where c.relnamespace::regnamespace::text !~ '^(pg_|information_schema)' order by 1")).map((r) => `${r.t} ${r.x}`);
const outside = async () => (await part<{ outside: Outside }>("tests/outside.ts", "outside")).outside;
/** 被這個代碼拒絕：訊息只有代碼，伺服器上什麼都沒變。 */
async function refused(code: string, url: string, more: Env = {}) {
  const go = await outside(), was = await world(), { error, value } = await settle(go({ TEST_DATABASE_URL: url, ...more }));
  await value?.close();
  assert.equal(error?.message, code);
  assert.equal(await world(), was, `${code} 之後伺服器變了`);
}

test("沒設網址：照舊用內建的 Postgres", T, async () => {
  assert.equal(await (await outside())({}), null);
  assert.equal(await (await outside())({ TEST_DATABASE_URL: " " }), null);
  const pg = await openPostgres();
  try { assert.notEqual((await pg.owner.tx((q) => q("select inet_server_port() as p")))[0]!.p, port); } finally { await pg.close(); }
});

test("不是空的：表、檢視、函式、型別、schema 有一個就不行；已經有別的註解也不行；內容都不動", T, async () => {
  for (const sql of ["create table public.t (n int)", "create view public.v as select 1 as n", "create function public.f() returns int language sql as 'select 1'", "create type public.m as enum ('a')", "create schema other"]) {
    const d = await scratch();
    await d.sql.unsafe(sql);
    const was = await inside(d.sql);
    await refused("not_empty", d.url);
    assert.deepEqual(await inside(d.sql), was, sql);
  }
  const d = await scratch();
  await d.sql.unsafe(`comment on database ${d.name} is '正式'`);
  await refused("not_empty", d.url);
  await refused("not_empty", at("bystander"));
  await refused("not_empty", at("iv_test_mine")); // 名字像測試用的不算標過
});

test("和網站、排程、營運、還原用的是同一台：不行，換資料庫名或連線池主機也一樣", T, async () => {
  const d = await scratch();
  for (const name of NAMES.slice(1)) await refused("same_server", d.url, { [name]: at("bystander", "guest") });
  const far = (host: string) => `postgres://outsider:${PASS}@${host}/x`;
  await refused("same_server", far("ep-a-1.example.neon.tech"), { DATABASE_URL: far("ep-a-1-pooler.example.neon.tech") });
});

test("網址不對、關掉 TLS、連線池、遠端沒有 TLS、不是擁有者、不能開資料庫：不行", T, async () => {
  const d = await scratch();
  for (const url of ["不是網址", "https://db.example.com/x", ...["disable", "allow", "prefer"].map((x) => `postgres://outsider:${PASS}@db.example.com/x?sslmode=${x}`), `postgres://outsider:${PASS}@ep-a-1-pooler.example.neon.tech/x`]) await refused("test_url", url);
  // 0.0.0.0 連到的就是這台沒有 TLS 的伺服器，但不算本機的寫法
  await refused("connect", at(d.name, "outsider", PASS, "0.0.0.0"));
  await refused("connect", at(d.name, "outsider", "wrong"));
  await refused("test_owner", at(d.name, "guest"));
  await refused("test_owner", at(d.name, "postgres"));
  await root.unsafe("create database guests owner guest");
  await refused("test_owner", at("guests", "guest"));
});

test("同一台有資料庫真的在用 iv_* 身分：不行，標過的也一樣", T, async () => {
  const d = await scratch(), real = await scratch();
  await real.sql.unsafe("create role iv_owner nologin");
  await real.sql.unsafe("grant iv_owner to current_user");
  await real.sql.unsafe("create schema iv authorization iv_owner");
  try {
    await refused("shared_server", d.url);
    await d.sql.unsafe(`comment on database ${d.name} is '${MARK}'`);
    await refused("shared_server", d.url);
  } finally { await real.sql.unsafe("drop schema iv"); await real.sql.unsafe("drop role iv_owner"); }
});

test("openPostgres() 開在外面：網站身分、換帳號、看得到等鎖、切得斷都照舊；只用自己開的資料庫，做完清乾淨；同時只能一個", T, async () => {
  const d = await scratch(), was = JSON.parse(await world()), others = [link(at("bystander")), link(at("iv_test_mine"))], before = await Promise.all(others.map(inside));
  process.env.TEST_DATABASE_URL = d.url;
  for (let round = 0; round < 2; round++) { // 第二次給的是標過的
    const pg = await openPostgres();
    try {
      const [o] = await pg.owner.tx((q) => q("select inet_server_port() as port, current_database() as db, shobj_description((select oid from pg_database where datname = current_database()), 'pg_database') as mark"));
      assert.deepEqual([o!.port, o!.mark], [port, MARK], "沒有開在外面");
      assert.match(o!.db, /^iv_test_/);
      assert.notEqual(o!.db, "iv_test_mine");
      assert.deepEqual((await root.unsafe("select shobj_description(oid, 'pg_database') as c from pg_database where datname = $1", [d.name]))[0]!.c, MARK);
      assert.deepEqual(await inside(d.sql), [], "給的資料庫只當通行證，不放東西");
      const [r] = await pg.app.tx((q) => q("select rolsuper or rolbypassrls or rolinherit or rolcreaterole as wide, array(select g.rolname::text from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid) as groups from pg_roles r where rolname = session_user"));
      assert.deepEqual(r, { wide: false, groups: ["iv_app"] });
      const c = await company(pg.owner, 3), lock = (q: Parameters<Parameters<typeof as>[1]>[0]) => q("select pg_advisory_xact_lock(1)");
      const both = await pg.inTurn([c.lead, lock], [c.iv, lock]);
      assert.deepEqual([both.first.error, both.second.error], [undefined, undefined]);
      const p = await pg.program();
      await p.kill();
      const ops = await pg.login("ops_try", "iv_ops");
      assert.ok(new URL(ops.url).port === String(port) && !ops.url.includes("test-only"), "外面的密碼要隨機產生");
      assert.equal((await ops.db.tx((q) => q("select session_user::text as u")))[0]!.u, "ops_try");
      if (!round) {
        const second = await settle(openPostgres());
        await second.value?.close();
        assert.equal(second.error?.message, "busy");
      }
    } finally { await pg.close(); }
    const now = JSON.parse(await world());
    assert.deepEqual(now[1], was[1], "身分沒有清乾淨");
    assert.deepEqual(now[0], was[0].map((x: { datname: string }) => (x.datname === d.name ? { ...x, c: MARK } : x)), "資料庫沒有清乾淨，或動到別的");
  }
  assert.deepEqual(await Promise.all(others.map(inside)), before);
  for (const o of others) assert.deepEqual([...(await o.unsafe("select n from public.precious"))], [{ n: 7 }]);
});

test("上一次中途斷掉留下的會清掉", T, async () => {
  const d = await scratch(), roles = async () => (await root.unsafe("select rolname from pg_roles where rolname like 'iv\\_%'")).length;
  await d.sql.unsafe(`comment on database ${d.name} is '${MARK}'`);
  await d.sql.unsafe("create database iv_test_left");
  await d.sql.unsafe(`comment on database iv_test_left is '${MARK}'`);
  const left = link(at("iv_test_left"));
  for (const sql of ["create role iv_owner nologin", "grant iv_owner to current_user", "create schema iv authorization iv_owner", "create role iv_app nologin", "grant usage on schema iv to iv_app", "create role iv_login login"]) await left.unsafe(sql);
  await left.end();
  process.env.TEST_DATABASE_URL = d.url;
  const pg = await openPostgres();
  try { assert.equal((await pg.owner.tx((q) => q("select inet_server_port() as p")))[0]!.p, port); } finally { await pg.close(); }
  assert.deepEqual([await roles(), (await root.unsafe("select 1 from pg_database where datname = 'iv_test_left'")).length, (await root.unsafe("select 1 from pg_database where datname = 'iv_test_mine'")).length], [0, 0, 1]);
});

test("設了網址但不能用：失敗，不會退回內建的", T, async () => {
  process.env.TEST_DATABASE_URL = at("bystander");
  const r = await settle(openPostgres());
  await r.value?.close();
  assert.equal(r.error?.message, "not_empty");
});

/** 外部要跑的檔。 */
const FILES = ["isolation", ...readdirSync(import.meta.dirname).filter((f) => /parallel\.test\.ts$/.test(f)).map((f) => f.replace(".test.ts", ""))];
test("隔離與並行測試都從 openPostgres() 拿連線：沒有自己開的 Postgres，也沒有寫死本機的主機", () => {
  assert.equal(FILES.length, 14);
  for (const f of ["unbind-parallel", "ai-running-parallel", "candidates-twice-parallel"]) assert.ok(FILES.includes(f), f);
  for (const f of FILES) {
    const text = readFileSync(join(import.meta.dirname, `${f}.test.ts`), "utf8");
    assert.doesNotMatch(text, /embedded-postgres|127\.0\.0\.1|test-only|datname = 'iv'|localDb\(\)[^;]*;\n  A = /, f);
    assert.match(text, /openPostgres|openPay|openOps|openRunning/, f);
  }
});

test("沒過的每一條一行；超過整條時限的寫明幾秒，別的原因不寫，也不印錯誤的內容", () => {
  const block = (error: string) => `  ---\n  duration_ms: 1\n  error: '${error}'\n  ...`;
  const tap = ["# Subtest: 甲", "ok 1 - 甲", block("祕密一"), "not ok 2 - 乙", block("test timed out after 40000ms"), "not ok 3 - 丙", block("祕密二"), "    ok 1 - 丁 # SKIP", "    not ok 2 - 戊", "ok 4 - 己", block("test timed out after 9000ms")].join("\n");
  assert.deepEqual(failed(tap), ["not ok 2 - 乙（超過時限 40 秒，沒跑完）", "not ok 3 - 丙", "ok 1 - 丁 # SKIP", "not ok 2 - 戊"]);
});

const verify = (env: Env, ...args: string[]) => new Promise<{ exit: number | null; text: string }>((resolve) => {
  const x = spawn(process.execPath, [join(import.meta.dirname, "remote-verify.ts"), ...args], { cwd: join(import.meta.dirname, ".."), env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } as unknown as NodeJS.ProcessEnv });
  let text = "";
  for (const s of [x.stdout, x.stderr]) s.on("data", (d) => { text += d; });
  x.on("close", (exit) => resolve({ exit, text }));
});
test("node tests/remote-verify.ts：真的在外面跑；沒設網址或不能用就失敗；只跑一部分不印 VERIFY；不印網址", { timeout: 120_000 }, async () => {
  await part("tests/outside.ts", "outside");
  const d = await scratch(), work = async () => Number((await root.unsafe("select sessions::int as n from pg_stat_database where datname = $1", [d.name]))[0]!.n);
  const none = await verify({ DATABASE_URL: d.url }, "decisions-parallel"), bad = await verify({ TEST_DATABASE_URL: at("bystander") }, "decisions-parallel"), typo = await verify({ TEST_DATABASE_URL: d.url }, "nothing");
  assert.deepEqual([none.exit, typo.exit], [2, 2], none.text + typo.text);
  assert.equal(bad.exit, 1);
  assert.match(bad.text, /not_empty/);
  const had = await work(), was = JSON.parse(await world())[1], r = await verify({ TEST_DATABASE_URL: d.url }, "decisions-parallel", "isolation");
  assert.equal(r.exit, 0, r.text);
  assert.match(r.text, /^和資料庫來回一趟約 \d+\.\d 毫秒$/m);
  for (const f of ["decisions-parallel", "isolation"]) assert.match(r.text, new RegExp(`^ok ${f}：過 \\d+、失敗 0、略過 0、取消 0，\\d+\\.\\d 秒$`, "m"));
  assert.ok((await work()) - had >= 2, "沒有真的連到外面");
  for (const x of [none, bad, typo, r]) { assert.doesNotMatch(x.text, /VERIFY cases/); assert.ok(!x.text.includes(PASS)); }
  assert.deepEqual(JSON.parse(await world())[1], was);
});
