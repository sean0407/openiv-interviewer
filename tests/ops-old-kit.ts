// 停在舊版的資料庫，檢查還原到舊版時共用。約定見 CONTRACT.md「備份與還原」與「套用資料庫檔案」。寫功能的人不能改 tests/ops*。
// 都開在同一台 Postgres：身分是整台共用的，每個資料庫自己有自己的 iv。
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db, Query, Row } from "../core/db.ts";
import { migrate } from "../scripts/migrate.ts";
import { main } from "../scripts/restore.ts";
import { asOps, type World } from "./ops-kit.ts";

export const DB = join(import.meta.dirname, "../db"), FILES = readdirSync(DB).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort(), LATEST = FILES.at(-1)!.slice(0, 4);
/** 和 scripts/restore.ts 的連線一樣，不然 jsonb 會被多包一層。 */
const json = { to: 114, from: [114, 3802], serialize: (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)), parse: (v: string) => JSON.parse(v) as unknown };
let made = 0;

/** 一個空的資料庫，擁有者是 iv_boss。 */
export async function site(w: World) {
  const name = await w.another(`old_${++made}`), urls = (user: string) => { const u = new URL(w.urlOf(user)); u.pathname = `/${name}`; return u.toString(); };
  // 資料庫很多、連線有限：一個帳號一份，不用就放掉
  const kept = new Map<string, Db>();
  const as = (user: string): Db => {
    const had = kept.get(user); if (had) return had;
    const sql = w.link(user, { database: name, max: 3, idle_timeout: 1, types: { json } }), db: Db = { tx: (run) => sql.begin((t) => run(async (text, params) => [...(await t.unsafe(text, (params ?? []) as any[]))] as Row[])) as Promise<any>, end: async () => {} };
    kept.set(user, db);
    return db;
  };
  const owner = as("iv_boss");
  return { name, urls, host: new URL(urls("iv_boss")).hostname, as, owner, app: as("iv_login"), sean: asOps(as("ops_sean")), sys: ((sql, params) => owner.tx((q) => q(sql, params))) as Query };
}
export type Site = Awaited<ReturnType<typeof site>>;
/** 給 firm()、act() 這些用：同一台，換成這個資料庫。 */
export const world = (w: World, s: Site): World => ({ ...w, owner: s.owner, app: s.app, sean: s.sean, sys: s.sys });

/** 真的用工具套用。folder 不給就是 db/。 */
export async function apply(s: Site, args: string[], folder?: string) {
  const out: string[] = [], exit = await migrate(args, { url: s.urls("iv_boss"), folder, say: (l) => { out.push(l); } });
  return { exit, text: out.join("\n") };
}
/** 到 version 為止的那幾個檔，和當時的程式一樣。 */
export function until(home: string, version: string) {
  const dir = mkdtempSync(join(home, "db-"));
  for (const f of FILES) if (f.slice(0, 4) <= version) copyFileSync(join(DB, f), join(dir, f));
  return dir;
}
/** 當時的程式套用好的。byHand：以前手動照順序套用的，沒有 public.migrations。 */
export async function at(w: World, home: string, version: string, byHand = false): Promise<Site> {
  const s = await site(w), dir = until(home, version);
  if (byHand) for (const f of FILES.filter((x) => x.slice(0, 4) <= version)) await s.owner.tx(async (q) => q(readFileSync(join(DB, f), "utf8")));
  else { const r = await apply(s, ["--yes", s.host], dir); assert.equal(r.exit, 0, r.text); }
  return s;
}
/** 網站、收款、排程的帳號各自真的去讀：關著的時候連 iv 都進不去，兩個開關也停著。 */
export async function shutNow(s: Site, what = "") {
  for (const [user, role] of [["iv_login", "iv_app"], ["pay_login", "iv_pay"], ["job_login", "iv_job"]] as const)
    await assert.rejects(s.as(user).tx(async (q) => { await q(`set local role ${role}`); return q("select 1 from iv.candidates"); }), /permission denied for schema iv/, `${what} ${role} 還進得去`);
  assert.deepEqual(await s.sys("select name, stopped from iv.ops_switches order by name"), [{ name: "ai", stopped: true }, { name: "signup", stopped: true }], `${what} 開關沒有停`);
}
/** 開著的：三個都進得去（收款與排程看不到應徵者，但不是被關在外面）。 */
export async function openNow(s: Site, what = "") {
  assert.deepEqual((await s.sys("select has_schema_privilege('iv_app', 'iv', 'usage') as a, has_schema_privilege('iv_pay', 'iv', 'usage') as p, has_schema_privilege('iv_job', 'iv', 'usage') as j"))[0], { a: true, p: true, j: true }, `${what} 沒有開`);
}
/** 這個資料庫裡全部的東西：每一張表的內容，和每個物件有沒有被動過。 */
export async function whole(s: Site): Promise<string> {
  const names = (await s.sys("select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('iv', 'iv_restore', 'public') order by 1")).map((r) => r.t as string);
  const rows = []; for (const t of names) rows.push([t, (await s.sys(`select coalesce(json_agg(x::text order by x::text), '[]')::text as x from ${t} x`))[0]!.x]);
  return JSON.stringify([rows, await s.sys(`select 'r' as k, oid::regclass::text as n, xmin::text as x from pg_class where relnamespace::regnamespace::text in ('iv', 'iv_restore', 'public')
    union all select 's', nspname, xmin::text || coalesce(nspacl::text, '') from pg_namespace where nspname !~ '^pg_(toast_)?temp' union all select 'p', oid::regprocedure::text, xmin::text from pg_proc where pronamespace::regnamespace::text in ('iv', 'iv_restore', 'public')
    union all select 'd', objoid::text || classoid::regclass::text, description from pg_description where objoid in (select oid from pg_namespace) order by 1, 2`)]);
}
/** scripts/restore.ts 的一個指令，用網址自己連。印出來的不能有帳號、密碼與網址。 */
export async function restoring(s: Site, file: string, args: string[], link?: () => Promise<Db>) {
  const env = { RESTORE_DATABASE_URL: s.urls("iv_boss"), JOURNAL_DATABASE_URL: s.urls("journal_mac"), JOURNAL_FILE: file }, was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])), out: string[] = [];
  Object.assign(process.env, env);
  let exit: number;
  try { exit = await main(args, (l) => { out.push(l); }, link); } finally { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const text = out.join("\n");
  for (const x of ["postgres://", "iv_boss", "test-only"]) assert.ok(!text.includes(x), `印出來的有不該出現的「${x}」`);
  return { exit, text };
}
