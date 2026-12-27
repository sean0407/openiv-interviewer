// 資料庫連線。每次查詢都在一個交易裡，先切成 iv_app 並帶上身分，RLS 才會生效。
// 沒設 DATABASE_URL 時用本機資料庫（PGlite，資料在 .data/），只給開發與測試。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type Row = Record<string, any>;
export type Query = (sql: string, params?: unknown[]) => Promise<Row[]>;
export type Who = { me: string | null; tenant: string | null };
export type Db = { tx: <T>(run: (q: Query) => Promise<T>) => Promise<T>; end: () => Promise<void> };

export async function localDb(dir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = await PGlite.create(dir);
  await lite.exec("create table if not exists public.migrations (name text primary key)");
  const have = new Set((await lite.query<Row>("select name from public.migrations")).rows.map((r) => r.name));
  const folder = join(process.cwd(), "db");
  for (const name of readdirSync(folder).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
    if (have.has(name)) continue;
    await lite.transaction(async (t) => {
      await t.exec(readFileSync(join(folder, name), "utf8"));
      await t.query("insert into public.migrations values ($1)", [name]);
    });
  }
  return {
    tx: (run) => lite.transaction((t) => run(async (sql, params) => (await t.query<Row>(sql, params as any[])).rows)) as Promise<any>,
    end: () => lite.close()
  };
}

/** 只取主機、帳號與資料庫名稱；網址後面的參數不用，憑證檢查由這裡決定，不能被網址關掉。 */
export function remote(url: string) {
  const u = new URL(url);
  const near = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  u.search = "";
  return { url: u.toString(), ssl: near ? (false as const) : ("verify-full" as const) };
}
type Role = "iv_app" | "iv_job" | "iv_pay" | "iv_ops";
async function remoteDb(raw: string, role: Role): Promise<Db> {
  const { default: postgres } = await import("postgres");
  const { url, ssl } = remote(raw);
  // 這個套件會把字串再轉一次，JSON.stringify 過的就變成一個 JSON 字串；改成和本機資料庫一樣：字串當作已經是 JSON，照原樣送
  const json = { to: 114, from: [114, 3802], serialize: (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)), parse: (v: string) => JSON.parse(v) as unknown };
  const sql = postgres(url, { ssl, prepare: false, max: 5, idle_timeout: 20, types: { json } });
  // 連線帳號權限太大時 RLS 會失效，所以不對就不啟動
  const [r] = await sql`select rolsuper or rolbypassrls or rolcreaterole or rolreplication or rolinherit
      or exists (select 1 from pg_auth_members m where m.member = r.oid and m.admin_option) as wide,
    array(select g.rolname::text from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid) as groups
    from pg_roles r where rolname = session_user`;
  if (!r || r.wide || r.groups.join() !== role) {
    await sql.end();
    console.error("[db] 連線帳號權限不符，拒絕啟動");
    throw new Error(`the database login must be a plain NOINHERIT member of ${role} only`);
  }
  return {
    tx: (run) => sql.begin((t) => run(async (text, params) => [...(await t.unsafe(text, (params ?? []) as any[]))])) as Promise<any>,
    end: () => sql.end()
  };
}

// next dev 會重新載入模組，連線放在 globalThis 才不會開好幾個
const kept = globalThis as unknown as { ivDb?: Promise<Db>; ivJob?: Promise<Db>; ivPay?: Promise<Db> };
export function db(): Promise<Db> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url && process.env.NODE_ENV === "production") throw new Error("DATABASE_URL is missing");
  if (kept.ivDb) return kept.ivDb;
  const opening = url ? remoteDb(url, "iv_app") : localDb(process.env.IV_DATA || join(process.cwd(), ".data"));
  // 連不上就不要記住，下一次再試
  opening.catch(() => { if (kept.ivDb === opening) kept.ivDb = undefined; });
  return (kept.ivDb = opening);
}

/**
 * 每天排程的連線：每個交易都先切成 iv_job，只能執行 iv.closing_run，讀不到任何一張表。
 * 帳號和網站的分開（JOB_DATABASE_URL），網站那個帳號切不成 iv_job。本機沒有設定時共用同一個本機資料庫。
 */
export function jobDb(): Promise<Db> {
  const url = process.env.JOB_DATABASE_URL?.trim();
  if (!url && (process.env.DATABASE_URL?.trim() || process.env.NODE_ENV === "production")) throw new Error("JOB_DATABASE_URL is missing");
  if (kept.ivJob) return kept.ivJob;
  const opening = (url ? remoteDb(url, "iv_job") : db()).then((on): Db => ({
    tx: (run) => on.tx(async (q) => { await q("set local role iv_job"); return run(q); }),
    end: () => (url ? on.end() : Promise.resolve())
  }));
  opening.catch(() => { if (kept.ivJob === opening) kept.ivJob = undefined; });
  return (kept.ivJob = opening);
}

/**
 * 收款的連線：每個交易都先切成 iv_pay，只能執行 iv.pay_* 裡給它的函式。只用來記綠界的回覆（通知、查詢、退款、發票）與排程；下單和開始退款要走 as()，資料庫才查得到是誰。
 * 帳號和網站的分開（PAY_DATABASE_URL），網站那個帳號切不成 iv_pay。本機沒有設定時共用同一個本機資料庫。
 */
export function payDb(): Promise<Db> {
  const url = process.env.PAY_DATABASE_URL?.trim();
  if (!url && (process.env.DATABASE_URL?.trim() || process.env.NODE_ENV === "production")) throw new Error("PAY_DATABASE_URL is missing");
  if (kept.ivPay) return kept.ivPay;
  const opening = (url ? remoteDb(url, "iv_pay") : db()).then((on): Db => ({
    tx: (run) => on.tx(async (q) => { await q("set local role iv_pay"); return run(q); }),
    end: () => on.end()
  }));
  opening.catch(() => { if (kept.ivPay === opening) kept.ivPay = undefined; });
  return (kept.ivPay = opening);
}

/** 營運指令（scripts/ops.ts）專用：每個交易都先切成 iv_ops。網址一定要給，不會改用別的資料庫；網站的程式不能引用。 */
export async function opsDb(url: string): Promise<Db> {
  const on = await remoteDb(url, "iv_ops");
  return { tx: (run) => on.tx(async (q) => { await q("set local role iv_ops"); return run(q); }), end: () => on.end() };
}

/** 以這個人、這家公司的身分執行。 */
export async function as<T>(who: Who, run: (q: Query) => Promise<T>, on?: Db): Promise<T> {
  return (on ?? (await db())).tx(async (q) => {
    await q("select set_config('app.me', $1, true), set_config('app.tenant', $2, true)", [who.me ?? "", who.tenant ?? ""]);
    await q("set local role iv_app");
    return run(q);
  });
}
