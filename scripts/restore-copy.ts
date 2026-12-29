// 邏輯備份與還原（約定見 tests/ops/RESTORE.md）。平常靠 Neon 的時間點還原；這是另外一份，Neon 整個不能用時才靠它。
// 由 scripts/restore.ts 的 backup 與 load 執行，連線用資料庫擁有者的帳號。
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db, Query } from "../core/db.ts";

/** version：備份時套用到 db/ 的第幾號；沒有套用紀錄是 null，更舊的備份沒有這一欄。 */
export type Manifest = { at: string; version?: string | null; shape: string; tables: Record<string, { rows: number; hash: string }> };
const name = (s: string) => { if (!/^[a-z_]+$/.test(s)) throw new Error("bad name"); return s; };
const hash = (rows: string[]) => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
const tables = async (q: Query) => (await q("select relname::text as t from pg_class where relnamespace = 'iv'::regnamespace and relkind = 'r' order by 1")).map((r) => name(r.t));
/** 套用過哪些 db/ 的檔（scripts/migrate.ts 記的）；不是用它套用的是 null。 */
export const applied = async (q: Query) => (await q("select to_regclass('public.migrations') is not null as ok"))[0]!.ok ? (await q("select name from public.migrations order by name")).map((r) => r.name as string) : null;
const version = async (q: Query) => (await applied(q))?.at(-1)?.slice(0, 4) ?? null;
/** 備份資料夾裡的字不能照印。 */
const known = (v: unknown) => (typeof v === "string" && /^\d{4}$/.test(v) ? `${v} 那一版` : "不知道哪一版");
/** 讀和寫都固定用同一種寫法，換一台機器也一樣。 */
const plain = async (q: Query) => { for (const s of ["timezone to 'UTC'", "datestyle to 'ISO, YMD'", "intervalstyle to 'postgres'", "extra_float_digits to 1", "statement_timeout to 0"]) await q(`set local ${s}`); };
const read = async (q: Query, t: string) => (await q(`select t::text as x from iv.${name(t)} t order by 1`)).map((r) => r.x as string);

/** 結構與權限的指紋：欄位、限制、索引、觸發器（有沒有開）、函式、RLS 規則、誰能用什麼。 */
export async function shape(q: Query): Promise<string> {
  const rows = await q(`select 'column' as k, c.relname || '.' || a.attnum || a.attname as n, concat_ws(' ', format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated, (select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d where d.adrelid = a.attrelid and d.adnum = a.attnum), (select string_agg(x::text, ',' order by x::text) from unnest(a.attacl) x)) as d
      from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'iv'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
    union all select 'table', relname, concat_ws(' ', relrowsecurity, relforcerowsecurity, relowner::regrole, (select string_agg(x::text, ',' order by x::text) from unnest(relacl) x)) from pg_class where relnamespace = 'iv'::regnamespace and relkind = 'r'
    union all select 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid) from pg_constraint where connamespace = 'iv'::regnamespace
    union all select 'index', indexname, indexdef from pg_indexes where schemaname = 'iv'
    union all select 'trigger', tgrelid::regclass || '.' || tgname, pg_get_triggerdef(t.oid) || tgenabled::text from pg_trigger t join pg_class c on c.oid = tgrelid where c.relnamespace = 'iv'::regnamespace and not tgisinternal
    union all select 'function', p.oid::regprocedure::text, pg_get_functiondef(p.oid) || proowner::regrole || coalesce((select string_agg(x::text, ',' order by x::text) from unnest(proacl) x), '-') from pg_proc p where pronamespace = 'iv'::regnamespace
    union all select 'policy', tablename || '.' || policyname, concat_ws(' ', permissive, roles::text, cmd, qual, with_check) from pg_policies where schemaname = 'iv'
    order by 1, 2, 3`);
  return createHash("sha256").update(JSON.stringify(rows.map((r) => [r.k, r.n, r.d]))).digest("hex");
}

/** 整份在同一個時間點讀，備份時網站照常使用。資料夾要是新的，檔案只有自己讀得到。 */
export async function backup(on: Db, dir: string): Promise<Manifest> {
  mkdirSync(dir, { mode: 0o700 });
  return on.tx(async (q) => {
    await q("set transaction isolation level repeatable read, read only");
    await plain(q);
    const m: Manifest = { at: (await q("select now() as at"))[0]!.at.toISOString(), version: await version(q), shape: await shape(q), tables: {} };
    for (const t of await tables(q)) {
      const rows = await read(q, t);
      m.tables[t] = { rows: rows.length, hash: hash(rows) };
      writeFileSync(join(dir, `${t}.json`), JSON.stringify(rows), { mode: 0o600, flag: "wx" });
    }
    // 最後才寫：中途失敗的備份沒有這個檔，還原會拒絕
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(m), { mode: 0o600, flag: "wx" });
    return m;
  });
}

/** 還原到剛套用同一版 db/*.sql 的空資料庫。全部在一個交易裡，有一點不對就整個取消。最後在同一個交易裡關起來（shut），所以還原好的資料庫沒有一刻是開放的。 */
export async function restore(on: Db, dir: string, shut: (q: Query) => Promise<void>): Promise<Manifest> {
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  const data = Object.fromEntries(Object.entries(m.tables).map(([t, x]) => {
    const rows = JSON.parse(readFileSync(join(dir, `${name(t)}.json`), "utf8")) as string[];
    if (rows.length !== x.rows || hash(rows) !== x.hash) throw new Error(`backup file is damaged: ${t}`);
    return [t, rows];
  }));
  await on.tx(async (q) => {
    await plain(q);
    const all = await tables(q);
    if ((await shape(q)) !== m.shape || all.join() !== Object.keys(m.tables).join()) throw new Error(`the schema differs from the backup（備份是${known(m.version)}，資料庫是${known(await version(q))}）`);
    for (const t of all) if (!["pay_state", "ops_switches"].includes(t) && (await q(`select 1 from iv.${t} limit 1`)).length) throw new Error(`the database is not empty: ${t}`);
    // 觸發器會改時間、扣場、記稽核，還原時不能再跑一次；外鍵與其他限制照樣檢查
    for (const t of all) await q(`alter table iv.${t} disable trigger user`);
    await q("delete from iv.pay_state");
    await q("delete from iv.ops_switches");
    const refs = await q("select conrelid::regclass::text as t, confrelid::regclass::text as r from pg_constraint where connamespace = 'iv'::regnamespace and contype = 'f' and conrelid <> confrelid");
    const bare = (x: string) => x.replace(/^iv\./, ""), left = new Set(all);
    while (left.size) {
      const next = [...left].filter((t) => !refs.some((r) => bare(r.t) === t && left.has(bare(r.r))));
      if (!next.length) throw new Error("tables refer to each other");
      for (const t of next) {
        left.delete(t);
        const cols = (await q("select quote_ident(attname) as c from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped and attgenerated = '' order by attnum", [`iv.${t}`])).map((r) => r.c as string);
        const rows = data[t]!;
        for (let i = 0; i < rows.length; i += 500)
          await q(`insert into iv.${t} (${cols.join(", ")}) overriding system value select ${cols.map((c) => `(r).${c}`).join(", ")} from (select x::iv.${t} as r from jsonb_array_elements_text($1::jsonb) x) s`, [JSON.stringify(rows.slice(i, i + 500))]);
      }
    }
    for (const t of all) {
      const now = await read(q, t);
      if (now.length !== m.tables[t]!.rows || hash(now) !== m.tables[t]!.hash) throw new Error(`restored rows differ: ${t}`);
      await q(`alter table iv.${t} enable trigger user`);
    }
    // 流水號接著最大的往下：不只 identity，iv.consent_seq 也要（它決定哪一次同意才算數）
    for (const r of await q(`select s.oid::regclass::text as s, c.relname::text as t, a.attname::text as c from pg_class s join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.deptype in ('a', 'i') and d.refclassid = 'pg_class'::regclass
      join pg_class c on c.oid = d.refobjid join pg_attribute a on a.attrelid = c.oid and a.attnum = d.refobjsubid where s.relkind = 'S' and s.relnamespace = 'iv'::regnamespace`))
      await q(`select setval($1::regclass, coalesce(max(${name(r.c)}), 0) + 1, false) from iv.${name(r.t)}`, [r.s]);
    if ((await shape(q)) !== m.shape) throw new Error("the schema changed while restoring");
    await shut(q);
  });
  return m;
}
