// 套用資料庫檔案的工具（scripts/migrate.ts）。約定見 CONTRACT.md「套用資料庫檔案」。寫功能的人不能改這個檔。
// 真的 Postgres；擁有者不是超級使用者，和 Neon 的權限相近。每個案例開自己的資料庫。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";
import { part, type Pg } from "./ops-kit.ts";
import { openPostgres } from "./quota-kit.ts";

type Sql = postgres.Sql<any>;
type Migrate = (args: string[], d: { url: string | undefined; folder?: string; say: (line: string) => void }) => Promise<number>;
const HOST = "127.0.0.1", GO = ["--yes", HOST], T = { timeout: 30_000 }, REAL = join(import.meta.dirname, "../db");
let pg: Pg, home: string, site: string, boss: string, made = 0;
const links = new Map<string, Sql>();
before(async () => {
  pg = await openPostgres();
  site = (await pg.login("site_login", "iv_app")).url;
  boss = site.replace("site_login", "iv_boss");
  home = mkdtempSync(join(tmpdir(), "iv-migrate-"));
}, { timeout: 60_000 });
after(async () => {
  await Promise.all([...links.values()].map((s) => s.end({ timeout: 1 })));
  await pg?.close();
  if (home) rmSync(home, { recursive: true, force: true });
});

const to = (url: string): Sql => {
  if (!links.has(url)) links.set(url, postgres(url, { max: 2, prepare: false, onnotice: () => {} }));
  return links.get(url)!;
};
/** 一個空的資料庫，擁有者是 iv_boss。 */
async function empty() {
  const name = `site_${++made}`;
  await to(boss).unsafe(`create database ${name}`);
  const url = boss.replace(/\/iv$/, `/${name}`);
  return { name, url, sql: to(url) };
}
function folder(files: Record<string, string>) {
  const dir = join(home, `f${++made}`);
  mkdirSync(dir);
  for (const [n, text] of Object.entries(files)) writeFileSync(join(dir, n), text);
  return dir;
}
const put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text);
/** 編的內容，只有三個小檔。第一個建 iv，和真的一樣。 */
const A = "0001_a.sql", B = "0002_b.sql", C = "0003_c.sql";
const SMALL = { [A]: "create schema iv;\ncreate table iv.a (n int);\n", [B]: "create table iv.b (n int);\ninsert into iv.b values (2);\n", [C]: "create table iv.c (n int);\n" };

/** 印出來的（包括套件自己印的）都不能有這些。 */
const SECRET = ["test-only", "iv_boss", "site_login", "postgres://", "虛構秘密"];
const tool = () => part<{ migrate: Migrate }>("scripts/migrate.ts", "migrate");
async function run(url: string | undefined, args: string[], dir: string) {
  const { migrate } = await tool();
  const out: string[] = [], was = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const keep = (...x: unknown[]) => { out.push(x.map(String).join(" ")); };
  Object.assign(console, { log: keep, error: keep, warn: keep, info: keep });
  let exit: number;
  try { exit = await migrate(args, { url, folder: dir, say: (l) => { out.push(l); } }); } finally { Object.assign(console, was); }
  const text = out.join("\n");
  for (const s of SECRET) assert.ok(!text.includes(s), `印出來的有不該出現的「${s}」`);
  return { exit, text };
}
/** 這個資料庫裡全部的東西；拒絕之後要一模一樣。 */
const all = async (sql: Sql) => JSON.stringify(await sql.unsafe(`select 'r' as k, c.oid::regclass::text as n, c.xmin::text as x from pg_class c where c.relnamespace::regnamespace::text !~ '^(pg_|information_schema)'
  union all select 's', nspname, xmin::text from pg_namespace union all select 'p', oid::regprocedure::text, xmin::text from pg_proc where pronamespace::regnamespace::text !~ '^(pg_|information_schema)' order by 1, 2`));
const applied = async (sql: Sql) => (await sql.unsafe("select to_regclass('public.migrations') is not null as yes"))[0]!.yes
  ? (await sql.unsafe("select name from public.migrations order by name")).map((r) => r.name as string) : null;
/** 被這個代碼拒絕，而且資料庫完全沒有變。 */
async function refused(code: string, sql: Sql, url: string | undefined, dir: string, args = GO) {
  const was = await all(sql), r = await run(url, args, dir);
  assert.equal(r.exit, 1, r.text);
  assert.match(r.text, new RegExp(`沒有做（${code}）：.*[一-鿿]`), `應該是 ${code}`);
  assert.equal(await all(sql), was, `${code} 之後資料庫變了`);
  return r;
}

test("先看會套用哪些，什麼都不寫；--yes 主機名才做；再做一次沒有東西要做", T, async () => {
  const d = await empty(), dir = folder(SMALL), was = await all(d.sql);
  const see = await run(d.url, [], dir);
  assert.equal(see.exit, 0, see.text);
  for (const x of [HOST, d.name, A, B, C]) assert.ok(see.text.includes(x), `沒有說 ${x}`);
  assert.equal(await all(d.sql), was, "只是看，卻寫了東西");
  const go = await run(d.url, GO, dir);
  assert.equal(go.exit, 0, go.text);
  assert.deepEqual(await applied(d.sql), [A, B, C]);
  const rows = await d.sql.unsafe("select * from public.migrations order by name");
  assert.deepEqual(rows.map((r) => r.hash), Object.values(SMALL).map((x) => createHash("sha256").update(x).digest("hex")));
  assert.ok(rows.every((r) => r.applied_at instanceof Date));
  const again = await run(d.url, GO, dir), look = await run(d.url, [], dir);
  assert.deepEqual([again.exit, look.exit], [0, 0], again.text);
  assert.ok(!look.text.includes(C), "已經套用的還列在要套用的");
  assert.deepEqual(await d.sql.unsafe("select * from public.migrations order by name"), rows);
  // 之後多一個檔，只套用那一個
  put(dir, "0004_d.sql", "create table iv.d (n int);");
  assert.equal((await run(d.url, GO, dir)).exit, 0);
  assert.deepEqual([(await applied(d.sql))!.length, (await d.sql.unsafe("select n from iv.b")).length], [4, 1]);
});

test("一個檔一個交易，紀錄在同一個交易裡", T, async () => {
  const d = await empty();
  assert.equal((await run(d.url, GO, folder(SMALL))).exit, 0);
  const rows = await d.sql.unsafe("select m.name, m.xmin::text as noted, c.xmin::text as made from public.migrations m join pg_class c on c.relname = substr(m.name, 6, 1) and c.relnamespace = 'iv'::regnamespace order by 1");
  assert.equal(rows.length, 3);
  for (const r of rows) assert.equal(r.noted, r.made, `${r.name} 的紀錄和內容不在同一個交易`);
  assert.equal(new Set(rows.map((r) => r.made)).size, 3, "好幾個檔放在同一個交易");
});

test("失敗：那一個檔整個取消，前面的留著，後面的不做；說哪個檔與代碼，不印原文；改好後接著做", T, async () => {
  const d = await empty(), dir = folder({ ...SMALL, [B]: "create table iv.b (n int);\ndo $$ begin raise notice '虛構秘密'; raise exception '虛構秘密 %', 1 using errcode = '22023'; end $$;\n" });
  const bad = await run(d.url, GO, dir);
  assert.equal(bad.exit, 1);
  assert.match(bad.text, /沒有做（failed）：/);
  assert.ok(bad.text.includes(B) && bad.text.includes("22023"), bad.text);
  assert.deepEqual(await applied(d.sql), [A]);
  assert.deepEqual((await d.sql.unsafe("select to_regclass('iv.b')::text as b, to_regclass('iv.c')::text as c"))[0], { b: null, c: null });
  // 到提交時才發現的錯也一樣
  put(dir, B, "create table iv.b (n int primary key, m int references iv.b deferrable initially deferred);\ninsert into iv.b values (1, 9);\n");
  assert.equal((await run(d.url, GO, dir)).exit, 1);
  assert.deepEqual(await applied(d.sql), [A]);
  put(dir, B, SMALL[B]!);
  assert.equal((await run(d.url, GO, dir)).exit, 0);
  assert.deepEqual(await applied(d.sql), [A, B, C]);
});

test("檔案自己等鎖等不到就取消（0009 那一種），可以直接重跑", T, async () => {
  const d = await empty(), dir = folder({ [A]: SMALL[A]!, [B]: "set local lock_timeout = '200ms';\nlock table iv.a in access exclusive mode;\ncreate table iv.b (n int);\n" });
  assert.equal((await run(d.url, GO, folder({ [A]: SMALL[A]! }))).exit, 0);
  await d.sql.begin(async (t) => {
    await t.unsafe("lock table iv.a in access share mode");
    const r = await run(d.url, GO, dir);
    assert.equal(r.exit, 1);
    assert.ok(r.text.includes("55P03"), r.text);
  });
  assert.deepEqual(await applied(d.sql), [A]);
  assert.equal((await run(d.url, GO, dir)).exit, 0);
});

test("做到一半斷線：沒有記成做完；再執行一次接得上", T, async () => {
  await tool();
  const d = await empty(), dir = folder({ ...SMALL, [B]: `select pg_sleep(1);\n${SMALL[B]}` });
  const going = run(d.url, GO, dir);
  going.catch(() => {});
  let hit = 0;
  for (let i = 0; !hit; i++) {
    assert.ok(i < 300, "等不到它開始套用第二個");
    await sleep(10);
    hit = (await d.sql.unsafe("select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'")).length;
  }
  const cut = await going;
  assert.equal(cut.exit, 1, cut.text);
  assert.match(cut.text, /沒有做（(failed|unsure)）：/);
  assert.deepEqual(await applied(d.sql), [A]);
  assert.equal((await run(d.url, GO, dir)).exit, 0);
  assert.deepEqual(await applied(d.sql), [A, B, C]);
});

/** 真的做成了哪些：內容與紀錄要一起在或一起不在，不然就是檔案在自己的交易外面跑過。 */
async function truth(sql: Sql, at: string) {
  const noted = (await applied(sql)) ?? [], made = (await sql.unsafe("select relname as t from pg_class where relnamespace = to_regnamespace('iv') and relkind = 'r' order by 1")).map((r) => `iv.${r.t}`);
  assert.deepEqual(made, noted.map((f) => `iv.${f.slice(5, 6)}`), `${at}：內容和紀錄對不起來`);
  return noted;
}
/** 說的要和真的一樣：說做好的真的在，說取消的真的不在。 */
function honest(r: { exit: number; text: string }, noted: string[], files: string[], at: string) {
  for (const l of r.text.split("\n").filter((x) => x.includes("好了"))) for (const f of files) if (l.includes(f)) assert.ok(noted.includes(f), `${at}：說 ${f} 套用好了，其實沒有\n${r.text}`);
  if (r.exit === 0) assert.deepEqual(noted, files, `${at}：結束碼 0，其實沒有做完\n${r.text}`);
  const no = /沒有做（(\w+)）：(\d{4}_\w+\.sql)?/.exec(r.text);
  if (r.exit !== 0) assert.ok(no, `${at}：沒有說沒做成\n${r.text}`);
  if (no?.[1] === "failed") assert.ok(!noted.includes(no[2]!), `${at}：說取消了，其實提交了\n${r.text}`);
}

test("在任何兩句之間斷線，套件自己換了一條新連線：不會說做好了，檔案不會跑在交易外面；再執行一次接得上", { timeout: 60_000 }, async () => {
  await tool();
  const files = { [A]: SMALL[A]!, [B]: SMALL[B]! }, names = [A, B], dir = folder(files), then = Promise.prototype.then;
  let cut = true;
  for (let k = 1; cut; k++) {
    assert.ok(k < 100, "停不下來");
    const d = await empty(), at = `第 ${k} 句之後斷線`;
    await d.sql.unsafe("select 1");
    let n = 0, busy = false;
    cut = false;
    // 每一句的結果交給程式之前先停一下，第 k 句停的時候把連線切斷，等這一邊也知道斷了
    Promise.prototype.then = function (this: Promise<any>, ok: any, no: any) {
      if (busy || cut || this.constructor.name !== "Query" || typeof ok !== "function" || ++n !== k) return then.call(this, ok, no) as any;
      return then.call(this, async (v: unknown) => {
        busy = cut = true;
        await d.sql.unsafe("select pg_terminate_backend(pid, 2000) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()");
        await sleep(20);
        busy = false;
        ok(v);
      }, no) as any;
    };
    let r;
    try { r = await run(d.url, GO, dir); } finally { Promise.prototype.then = then; }
    honest(r, await truth(d.sql, at), names, at);
    const again = await run(d.url, GO, dir);
    assert.equal(again.exit, 0, `${at}：${again.text}`);
    assert.deepEqual(await truth(d.sql, at), names);
    if (!cut) assert.ok(k > 8, "沒有真的切到");
  }
});

test("送出那一句時斷線（EPIPE 也是五個字，但不是資料庫說的）：提交已經送到的說 unsure，還沒提交的說 failed，不把它當成 SQLSTATE 印", T, async () => {
  await tool();
  const write = Socket.prototype.write;
  for (const [what, code, left] of [[/\bcommit\b/i, "unsure", [A]], [/create table iv\.a/, "failed", []]] as const) {
    const d = await empty(), dir = folder({ [A]: SMALL[A]! }), port = Number(new URL(d.url).port);
    await d.sql.unsafe("select 1");
    let hit = false;
    // 先停止收，機器忙的時候資料庫的回覆才不會搶在斷線之前被讀到
    Socket.prototype.write = function (this: Socket, data: any, ...more: any[]) {
      const sent = (write as any).call(this, data, ...more);
      if (!hit && this.remotePort === port && what.test(Buffer.from(data).toString("latin1"))) { hit = true; this.pause(); setImmediate(() => this.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))); }
      return sent;
    } as typeof write;
    let r;
    try { r = await run(d.url, GO, dir); } finally { Socket.prototype.write = write; }
    assert.ok(hit, "沒有切到");
    for (let i = 0; (await d.sql.unsafe("select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle'")).length; i++) { assert.ok(i < 300); await sleep(10); }
    assert.deepEqual(await truth(d.sql, code), left, "這個案例沒有測到要測的");
    assert.equal(r.exit, 1);
    assert.match(r.text, new RegExp(`沒有做（${code}）：${A}`));
    assert.ok(!r.text.includes("EPIPE"), r.text);
  }
});

test("兩個人同時執行：一個做，另一個馬上被告知，每個檔只套用一次", T, async () => {
  await tool();
  const d = await empty(), dir = folder({ ...SMALL, [A]: `select pg_sleep(2);\n${SMALL[A]}` });
  let over = false;
  const first = run(d.url, GO, dir).finally(() => { over = true; });
  first.catch(() => {});
  for (let i = 0; !(await d.sql.unsafe("select 1 from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'")).length; i++) { assert.ok(i < 300, "等不到第一個開始"); await sleep(10); }
  const second = await run(d.url, GO, dir);
  assert.equal(second.exit, 1);
  assert.match(second.text, /沒有做（busy）：/);
  assert.ok(!over, "排隊等了第一個");
  assert.equal((await first).exit, 0);
  assert.deepEqual([await applied(d.sql), (await d.sql.unsafe("select n from iv.b")).length], [[A, B, C], 1]);
  // 做完要放開
  assert.equal((await run(d.url, GO, dir)).exit, 0);
});

test("套用過的檔改了內容、少了檔、中間缺一個：一個都不套用", T, async () => {
  const d = await empty(), dir = folder(SMALL), next = { "0004_d.sql": "create table iv.d (n int);" };
  assert.equal((await run(d.url, GO, dir)).exit, 0);
  for (const args of [GO, []]) {
    await refused("changed", d.sql, d.url, folder({ ...SMALL, [B]: `${SMALL[B]}-- 多一行註解\n`, ...next }), args);
    await refused("unknown", d.sql, d.url, folder({ [A]: SMALL[A]!, [B]: SMALL[B]! }), args);
    await refused("unknown", d.sql, d.url, folder({ [A]: SMALL[A]!, [B]: SMALL[B]!, "0003_renamed.sql": SMALL[C]!, ...next }), args);
    await refused("gap", d.sql, d.url, folder({ ...SMALL, "0005_e.sql": next["0004_d.sql"] }), args);
  }
  // 後面的套用了、前面的沒有
  await d.sql.unsafe("delete from public.migrations where name = $1", [B]);
  await refused("gap", d.sql, d.url, dir);
});

test("資料夾不對：編號重複、不從 0001 起、檔名不對、檔裡自己切交易；rollback 資料夾和別種檔不管", T, async () => {
  const d = await empty(), { [A]: a, [B]: b } = SMALL as Record<string, string>;
  await refused("gap", d.sql, d.url, folder({ [B]: b!, [C]: SMALL[C]! }));
  for (const [name, text] of [["0002_x.sql", "select 1;"], ["notes.sql", "select 1;"], ["3_c.sql", "select 1;"], ["0003_C.sql", "select 1;"]] as const) await refused(name === "0002_x.sql" ? "(gap|bad_file)" : "bad_file", d.sql, d.url, folder({ [A]: a!, [B]: b!, [name]: text }));
  for (const text of ["create table iv.c (n int);\ncommit;\nselect 1/0;", "BEGIN;\nselect 1;", "select 1;\n  rollback ;"]) await refused("bad_file", d.sql, d.url, folder({ [A]: a!, [B]: b!, [C]: text }));
  const dir = folder({ [A]: a!, "README.md": "說明" });
  mkdirSync(join(dir, "rollback"));
  put(join(dir, "rollback"), A, "drop schema iv cascade;");
  assert.equal((await run(d.url, GO, dir)).exit, 0);
  assert.deepEqual(await applied(d.sql), [A]);
});

test("以前手動套用的、別人的、標成測試用的資料庫：拒絕，不猜也不補紀錄", T, async () => {
  const dir = folder(SMALL);
  // openPostgres() 就是手動套用的樣子：有 iv，沒有紀錄
  await refused("mismatch", to(boss), boss, REAL);
  await refused("mismatch", to(boss), boss, REAL, []);
  // 本機那種只有檔名、沒有 hash 的紀錄
  const old = await empty();
  await old.sql.unsafe(`${SMALL[A]} create table public.migrations (name text primary key); insert into public.migrations values ('${A}')`);
  await refused("mismatch", old.sql, old.url, dir);
  // 有紀錄，iv 卻不見了
  const lost = await empty();
  assert.equal((await run(lost.url, GO, dir)).exit, 0);
  await lost.sql.unsafe("drop schema iv cascade");
  await refused("mismatch", lost.sql, lost.url, dir);
  const theirs = await empty();
  await theirs.sql.unsafe("create table public.orders (n int)");
  await refused("not_ours", theirs.sql, theirs.url, dir);
  const toy = await empty();
  await toy.sql.unsafe(`comment on database ${toy.name} is 'iv-throwaway'`);
  await refused("throwaway", toy.sql, toy.url, dir);
});

test("登入的不是擁有者（網站的帳號、超級使用者）：拒絕", T, async () => {
  const d = await empty(), dir = folder(SMALL), at = (name: string) => d.url.replace("iv_boss", name);
  for (const name of ["site_login", "postgres"]) await refused("owner", d.sql, at(name), dir);
  await refused("owner", to(boss), site, REAL);
});

test("網址不對、關掉 TLS、連線池、主機名打錯：拒絕；遠端沒有 TLS 就不連", T, async () => {
  const d = await empty(), dir = folder(SMALL), far = "db.example.com", u = (host: string, more = "") => `postgres://iv_boss:test-only@${host}/x${more}`;
  for (const url of [undefined, "", "  "]) await refused("no_url", d.sql, url, dir);
  for (const url of ["不是網址", `https://${far}/x`, ...["disable", "allow", "prefer"].map((x) => u(far, `?sslmode=${x}`))]) await refused("bad_url", d.sql, url, dir, ["--yes", far]);
  await refused("pooler", d.sql, u("ep-a-1-pooler.example.neon.tech"), dir, ["--yes", "ep-a-1-pooler.example.neon.tech"]);
  for (const host of ["localhost", "127.0.0.2", d.name]) await refused("wrong_host", d.sql, d.url, dir, ["--yes", host]);
  // 0.0.0.0 連到的就是這台沒有 TLS 的伺服器，但不算本機的寫法，所以要 TLS
  const open = d.url.replace(HOST, "0.0.0.0");
  await refused("connect", d.sql, open, dir, ["--yes", "0.0.0.0"]);
  await refused("connect", d.sql, open, dir, []);
  await refused("connect", d.sql, d.url.replace("test-only", "wrong-pass"), dir);
});

test("指令打錯：結束碼 2，不連線", T, async () => {
  const d = await empty(), dir = folder(SMALL), was = await all(d.sql);
  for (const args of [["--yse", HOST], ["--yes"], ["--yes", HOST, "more"], ["0001_a.sql"], ["--yes", HOST, "--yes", HOST], ["--force"]]) assert.equal((await run(d.url, args, dir)).exit, 2, args.join(" "));
  assert.equal(await all(d.sql), was);
  // 真的執行檔案：只認 MIGRATE_DATABASE_URL，不會改用別的
  const cli = (env: Record<string, string>) => spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/migrate.ts")], { encoding: "utf8", env: { PATH: process.env.PATH!, ...env } as unknown as NodeJS.ProcessEnv });
  const none = cli({ DATABASE_URL: d.url, OPS_DATABASE_URL: d.url }), see = cli({ MIGRATE_DATABASE_URL: d.url });
  assert.equal(none.status, 1);
  assert.match(none.stdout + none.stderr, /沒有做（no_url）/);
  assert.equal(see.status, 0, see.stderr);
  for (const s of SECRET) assert.ok(!(none.stdout + none.stderr + see.stdout + see.stderr).includes(s), s);
});

test("--to：只到那個檔為止；不加 --yes 只看；再做一次沒有東西要做；之後不加 --to 接著套完", T, async () => {
  const d = await empty(), dir = folder(SMALL), was = await all(d.sql);
  const see = await run(d.url, ["--to", "0002"], dir);
  assert.equal(see.exit, 0, see.text);
  assert.deepEqual([A, B, C].map((x) => see.text.includes(x)), [true, true, false], see.text);
  assert.equal(await all(d.sql), was, "只是看，卻寫了東西");
  const go = await run(d.url, ["--to", "0002", ...GO], dir);
  assert.equal(go.exit, 0, go.text);
  assert.deepEqual([await applied(d.sql), await truth(d.sql, "--to")], [[A, B], [A, B]]);
  // 已經剛好到那裡：沒有東西要做，不是錯
  const there = await all(d.sql);
  for (const args of [["--to", "0002"], ["--to", "0002", ...GO]]) { const r = await run(d.url, args, dir); assert.equal(r.exit, 0, r.text); assert.ok(!r.text.includes(C), r.text); }
  assert.equal(await all(d.sql), there);
  await refused("wrong_host", d.sql, d.url, dir, ["--to", "0003", "--yes", "localhost"]);
  const rest = await run(d.url, GO, dir);
  assert.equal(rest.exit, 0, rest.text);
  assert.deepEqual([await applied(d.sql), await truth(d.sql, "接著做"), (await d.sql.unsafe("select n from iv.b")).length], [[A, B, C], [A, B, C], 1]);
});

test("--to 的編號不對：沒有這個檔、不是四位數、資料庫已經比它新，都是 bad_to，一個都不套用", T, async () => {
  const d = await empty(), dir = folder(SMALL);
  const wrong = async (to: string) => { for (const args of [["--to", to], ["--to", to, ...GO]]) await refused("bad_to", d.sql, d.url, dir, args); };
  for (const to of ["0004", "0000", "2", "02", "00002", "abcd", "0002_b", B, "2.00", "+002"]) await wrong(to);
  assert.equal((await run(d.url, ["--to", "0002", ...GO], dir)).exit, 0);
  for (const to of ["0001", "0004", "2"]) await wrong(to);
  assert.deepEqual(await truth(d.sql, "--to"), [A, B]);
});

test("--to 後面的檔也照樣查：不連號、檔名不對、自己切交易、改過套用好的，一個都不套用", T, async () => {
  const d = await empty(), to = ["--to", "0002"], bad = { [C]: "create table iv.c (n int);\ncommit;\n" };
  for (const args of [to, [...to, ...GO]]) {
    await refused("bad_file", d.sql, d.url, folder({ ...SMALL, ...bad }), args);
    await refused("bad_file", d.sql, d.url, folder({ ...SMALL, "notes.sql": "select 1;" }), args);
    await refused("gap", d.sql, d.url, folder({ [A]: SMALL[A]!, [B]: SMALL[B]!, "0004_d.sql": "select 1;" }), args);
  }
  assert.equal((await run(d.url, ["--to", "0001", ...GO], folder(SMALL))).exit, 0);
  await refused("changed", d.sql, d.url, folder({ ...SMALL, [A]: `${SMALL[A]}-- 多一行註解\n` }), [...to, ...GO]);
  await refused("bad_file", d.sql, d.url, folder({ ...SMALL, ...bad }), [...to, ...GO]);
  assert.deepEqual(await truth(d.sql, "--to"), [A]);
});

test("--to 打錯：結束碼 2，不連線，說明裡有 --to", T, async () => {
  const dir = folder(SMALL);
  let came = 0;
  // 只會說不行的伺服器（Postgres 的錯誤訊息格式）；直接斷線的話，套件會一直重連
  const no = Buffer.from("SFATAL\0C28P01\0Mno\0\0"), size = Buffer.alloc(4);
  size.writeInt32BE(no.length + 4);
  const server = createServer((c) => { came++; c.on("error", () => {}); c.once("data", () => c.end(Buffer.concat([Buffer.from("E"), size, no]))); });
  await new Promise<void>((r) => { server.listen(0, HOST, r); });
  try {
    const url = `postgres://iv_boss:test-only@${HOST}:${(server.address() as AddressInfo).port}/x`;
    for (const args of [["--to"], ["--to", "--yes", HOST], ["--to", "0002", "--yes"], ["--to", "0002", "0003"], ["--to", "0002", "--to", "0002"], ["--to", "0002", ...GO, "more"], ["--to", "0002", ...GO, ...GO], ["--to=0002"], ["0002"]]) {
      const r = await run(url, args, dir);
      assert.equal(r.exit, 2, `${args.join(" ")}：${r.text}`);
      assert.match(r.text, /--to <NNNN>/, "說明沒有 --to");
    }
    assert.equal(came, 0, "指令打錯還是連線了");
    // 對的就會連：這個檢查才有意義
    assert.match((await run(url, ["--to", "0002"], dir)).text, /沒有做（connect）/);
    assert.ok(came > 0);
  } finally { server.close(); }
});

test("真的 db/*.sql：套用後和手動照順序套用的一模一樣；網站的帳號碰不到紀錄", { timeout: 60_000 }, async () => {
  const d = await empty(), files = readdirSync(REAL).filter((f) => f.endsWith(".sql")).sort();
  const r = await run(d.url, GO, REAL);
  assert.equal(r.exit, 0, r.text);
  assert.deepEqual(await applied(d.sql), files);
  assert.ok(readFileSync(join(REAL, files[0]!)).length > 0);
  const shape = (sql: Sql) => sql.unsafe(`select 'f' as k, p.oid::regprocedure::text as n, pg_get_functiondef(p.oid) || p.proowner::regrole || coalesce(p.proacl::text, '') as d from pg_proc p where p.pronamespace = 'iv'::regnamespace
    union all select 'c', c.relname || '.' || a.attname, format_type(a.atttypid, a.atttypmod) || a.attnotnull || coalesce(a.attacl::text, '') from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'iv'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
    union all select 't', t.tgrelid::regclass::text || t.tgname, pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'iv'::regnamespace and not t.tgisinternal
    union all select 'p', polrelid::regclass::text || polname, coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), '') from pg_policy
    union all select 'r', relname, relowner::regrole || coalesce(relacl::text, '') || relrowsecurity from pg_class where relnamespace = 'iv'::regnamespace and relkind in ('r', 'i') order by 1, 2`);
  assert.deepEqual([...(await shape(d.sql))], [...(await shape(to(boss)))]);
  const web = to(d.url.replace("iv_boss", "site_login"));
  for (const sql of ["select 1 from public.migrations", "delete from public.migrations"]) await assert.rejects(web.unsafe(sql), { code: "42501" });
  await assert.rejects(web.begin(async (t) => { await t.unsafe("set local role iv_app"); await t.unsafe("select 1 from public.migrations"); }), { code: "42501" });
});
