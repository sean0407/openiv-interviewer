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

async function remoteDb(url: string): Promise<Db> {
  const { default: postgres } = await import("postgres");
  const sql = postgres(url, { prepare: false, max: 5, idle_timeout: 20 });
  return {
    tx: (run) => sql.begin((t) => run(async (text, params) => [...(await t.unsafe(text, (params ?? []) as any[]))])) as Promise<any>,
    end: () => sql.end()
  };
}

// next dev 會重新載入模組，連線放在 globalThis 才不會開好幾個
const kept = globalThis as unknown as { ivDb?: Promise<Db> };
export function db(): Promise<Db> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url && process.env.NODE_ENV === "production") throw new Error("DATABASE_URL is missing");
  return (kept.ivDb ??= url ? remoteDb(url) : localDb(process.env.IV_DATA || join(process.cwd(), ".data")));
}

/** 以這個人、這家公司的身分執行。 */
export async function as<T>(who: Who, run: (q: Query) => Promise<T>, on?: Db): Promise<T> {
  return (on ?? (await db())).tx(async (q) => {
    await q("select set_config('app.me', $1, true), set_config('app.tenant', $2, true)", [who.me ?? "", who.tenant ?? ""]);
    await q("set local role iv_app");
    return run(q);
  });
}
