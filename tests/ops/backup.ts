// 邏輯備份與還原（約定見 tests/ops/RESTORE.md）。平常靠 Neon 的時間點還原；這是另外一份，Neon 整個不能用時才靠它。
// 目前只有演練的檢查在用。要排程執行時，由寫功能的人搬到 scripts/，連線用資料庫擁有者的帳號。
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db, Query } from "../../core/db.ts";

export type Manifest = { at: string; shape: string; tables: Record<string, { rows: number; hash: string }> };
const name = (s: string) => { if (!/^[a-z_]+$/.test(s)) throw new Error("bad name"); return s; };
const hash = (rows: string[]) => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
const tables = async (q: Query) => (await q("select relname::text as t from pg_class where relnamespace = 'iv'::regnamespace and relkind = 'r' order by 1")).map((r) => name(r.t));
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
    const m: Manifest = { at: (await q("select now() as at"))[0]!.at.toISOString(), shape: await shape(q), tables: {} };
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

/** 還原到剛套用同一版 db/*.sql 的空資料庫。全部在一個交易裡，有一點不對就整個取消。兩個開關一律停止，等人確認過再開。 */
export async function restore(on: Db, dir: string): Promise<Manifest> {
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  const data = Object.fromEntries(Object.entries(m.tables).map(([t, x]) => {
    const rows = JSON.parse(readFileSync(join(dir, `${name(t)}.json`), "utf8")) as string[];
    if (rows.length !== x.rows || hash(rows) !== x.hash) throw new Error(`backup file is damaged: ${t}`);
    return [t, rows];
  }));
  await on.tx(async (q) => {
    await plain(q);
    const all = await tables(q);
    if ((await shape(q)) !== m.shape || all.join() !== Object.keys(m.tables).join()) throw new Error("the schema differs from the backup");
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
    await q("insert into iv.ops_switches (name, stopped, changed_at, changed_by) values ('ai', true, now(), 'restore'), ('signup', true, now(), 'restore') on conflict (name) do update set stopped = true, changed_at = now(), changed_by = 'restore'");
    if ((await shape(q)) !== m.shape) throw new Error("the schema changed while restoring");
  });
  return m;
}

/** 備份之後才發生、還原會倒退回去的個資決定。從舊的資料庫（還讀得到的話）找，只有代號。 */
export type Since = { deleted: string[]; withdrawn: { candidate: string; item: string }[]; invites: string[]; devices: string[];
  /** 停用的成員與公司、被移出的職缺成員與面試官：不補做的話，離職的人又進得來 */
  members: string[]; companies: string[]; jobs: string[]; assignments: string[] };
export const since = (old: Db, at: string): Promise<Since> => old.tx(async (q) => {
  const ids = async (sql: string) => (await q(sql, [at])).map((r) => r.id as string);
  return {
    // 稽核的對象第一段是應徵者代號
    deleted: await ids("select distinct split_part(target, ':', 1) as id from iv.audit where action = 'candidates.delete' and at >= $1"),
    // 只看最後一次的選擇：撤回之後又重新同意的不算
    withdrawn: (await q("select candidate, item from (select distinct on (candidate_id, item) candidate_id::text as candidate, item, granted, at from iv.consents order by candidate_id, item, seq desc) c where not granted and at >= $1", [at])) as Since["withdrawn"],
    members: (await q("select tenant_id || ':' || account_id as id from iv.memberships where not active")).map((r) => r.id as string),
    companies: (await q("select id::text from iv.tenants where status = 'suspended'")).map((r) => r.id as string),
    jobs: await ids("select distinct target as id from iv.audit where action = 'job_members.delete' and at >= $1 and not exists (select 1 from iv.job_members m where m.job_id || ':' || m.account_id = target)"),
    assignments: await ids("select distinct target as id from iv.audit where action = 'assignments.delete' and at >= $1 and not exists (select 1 from iv.assignments m where m.candidate_id || ':' || m.account_id = target)"),
    invites: await ids("select id::text from iv.invites where revoked_at >= $1"),
    devices: await ids("select id::text from iv.devices where revoked_at >= $1")
  };
});
/** 在還原好的資料庫補做：刪掉的再刪一次、撤回的再撤回一次、作廢的連結與裝置再作廢一次。重複執行沒有影響。 */
export const redo = (on: Db, s: Since): Promise<void> => on.tx(async (q) => {
  const list = (x: string[]) => [JSON.stringify(x)];
  await q("delete from iv.candidates where id::text in (select jsonb_array_elements_text($1::jsonb))", list(s.deleted));
  await q("update iv.invites set revoked_at = now() where revoked_at is null and id::text in (select jsonb_array_elements_text($1::jsonb))", list(s.invites));
  await q("update iv.devices set revoked_at = now() where revoked_at is null and id::text in (select jsonb_array_elements_text($1::jsonb))", list(s.devices));
  await q("update iv.tenants set status = 'suspended' where status <> 'suspended' and id::text in (select jsonb_array_elements_text($1::jsonb))", list(s.companies));
  await q("update iv.memberships set active = false where active and tenant_id || ':' || account_id in (select jsonb_array_elements_text($1::jsonb))", list(s.members));
  await q("delete from iv.job_members where job_id || ':' || account_id in (select jsonb_array_elements_text($1::jsonb))", list(s.jobs));
  await q("delete from iv.assignments where candidate_id || ':' || account_id in (select jsonb_array_elements_text($1::jsonb))", list(s.assignments));
  // 照上一次同意時看到的告知記；從來沒有同意過的，沒有東西要撤回
  await q(`insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id)
    select c.tenant_id, c.candidate_id, c.item, false, c.notice_id from (select distinct on (candidate_id, item) * from iv.consents order by candidate_id, item, seq desc) c
      join jsonb_to_recordset($1::jsonb) as w (candidate uuid, item text) on w.candidate = c.candidate_id and w.item = c.item where c.granted`, [JSON.stringify(s.withdrawn)]);
});
