// 在外部的 Postgres 上開測試用的資料庫。約定見 CONTRACT.md「在真的 Postgres 上跑隔離與並行測試」。
// 給的資料庫只當通行證：確認過之後只在它上面加註解。測試用的另外開，叫 iv_test_…、有同樣的註解，做完連同 iv_* 身分刪掉。
// 身分是整台伺服器共用的，所以同一台不能有正式的資料庫。丟出去的錯只有代碼，不能有網址、密碼或資料庫的原文。
import { randomBytes } from "node:crypto";
import { remote } from "../core/db.ts";
import { address, single } from "../scripts/migrate.ts";

export const MARK = "iv-throwaway";
const OTHERS = ["DATABASE_URL", "JOB_DATABASE_URL", "PAY_DATABASE_URL", "OPS_DATABASE_URL", "JOURNAL_DATABASE_URL", "RESTORE_DATABASE_URL", "MIGRATE_DATABASE_URL", "STAGING_DATABASE_URL"];
const CODES = ["test_url", "same_server", "connect", "test_owner", "not_empty", "shared_server", "busy"];
/** 只有主機與埠，其他（帳號、sslmode）怎麼寫都不管。看不懂的是 null。 */
const serverOf = (raw: string) => { try { const u = new URL(raw); u.search = ""; u.username ||= "x"; u.pathname = "/x"; return address(u.toString())?.server ?? null; } catch { return null; } };
const no = (code: string): never => { throw new Error(code); };
type Sql = ReturnType<typeof single>;

const MINE = `shobj_description(d.oid, 'pg_database') = '${MARK}' and d.datname like 'iv\\_test\\_%'`;
/** 沒有標過的資料庫用到 iv_*：是擁有者，或裡面有東西屬於它、給過它權限。給的那一個只當通行證，用到了也算。 */
const SHARED = `select 1 from pg_shdepend s join pg_roles r on s.refclassid = 'pg_authid'::regclass and s.refobjid = r.oid and r.rolname like 'iv\\_%'
    join pg_database d on d.oid = case when s.dbid <> 0 then s.dbid when s.classid = 'pg_database'::regclass then s.objid end where (${MINE}) is not true
  union all select 1 from pg_database d join pg_roles r on r.oid = d.datdba and r.rolname like 'iv\\_%' where (${MINE}) is not true limit 1`;
/** 連同測試替自己開的登入帳號（ops_try 那一種）：開它的是 iv_boss，所以 iv_boss 管得到。 */
const ROLES = `select r.rolname::text as name from pg_roles r where r.rolname like 'iv\\_%'
  or exists (select 1 from pg_auth_members m join pg_roles b on b.oid = m.member where m.roleid = r.oid and m.admin_option and b.rolname = 'iv_boss') order by r.rolname = 'iv_boss', 1`;
async function clean(sql: Sql): Promise<void> {
  for (const { name } of await sql.unsafe(`select d.datname::text as name from pg_database d where ${MINE}`)) await sql`drop database if exists ${sql(name)} with (force)`;
  const roles = (await sql.unsafe(ROLES)).map((r) => r.name as string);
  // 一句一起刪：它們互相給過身分。iv_boss 排最後：別的都是它開的，先刪它就沒有權限刪別的
  if (roles.length) await sql.unsafe(`drop role ${roles.map((r) => `"${r.replaceAll('"', '""')}"`).join(", ")}`);
}

export type Outside = {
  /** 連線用的，host 是給套件的寫法 */
  host: string; port: number; ssl: false | "verify-full";
  /** 測試的主資料庫 */
  database: string;
  /** 網址裡的帳號，和給的那個資料庫的名稱 */
  user: string; pass: string;
  secret: (name: string) => string; urlOf: (name: string) => string;
  /** 再開一個空的，回傳名稱 */ another: () => Promise<string>; close: () => Promise<void>;
};
/** 沒設 TEST_DATABASE_URL 是 null。設了但不能用就丟錯，訊息只有代碼；那時伺服器上什麼都沒改。 */
export async function outside(env: Record<string, string | undefined> = process.env): Promise<Outside | null> {
  const url = env.TEST_DATABASE_URL?.trim();
  if (!url) return null;
  const at = address(url);
  if (!at || at.pooler) return no("test_url");
  for (const name of OTHERS) {
    const other = env[name]?.trim();
    // 看不懂的網址沒辦法證明不是同一台
    if (other && [at.server, null].includes(serverOf(other))) no("same_server");
  }
  const u = new URL(url), pass = `${randomBytes(24).toString("base64url")}Aa1`, sql = single(url, at.port);
  try {
    let me;
    try { [me] = await sql`select d.datname::text as db, session_user::text as name, session_user = pg_get_userbyid(d.datdba) and r.rolcreatedb and r.rolcreaterole as able, shobj_description(d.oid, 'pg_database') as mark
      from pg_database d, pg_roles r where d.datname = current_database() and r.rolname = session_user`; } catch { no("connect"); }
    if (!me!.able) no("test_owner");
    // 這種鎖只管自己這個資料庫；身分是整台共用的，所以也看別的資料庫有沒有人拿著同一把
    const [k] = await sql`select pg_try_advisory_lock(hashtext('iv.outside'), 1) as ok`;
    if (!k!.ok || (await sql`select 1 from pg_locks where locktype = 'advisory' and classid::bigint = hashtext('iv.outside')::bigint & 4294967295 and objid = 1 and objsubid = 2 and granted and pid <> pg_backend_pid()`).length) no("busy");
    if (me!.mark !== MARK && (me!.mark !== null || (await sql`select 1 from pg_class where relnamespace = to_regnamespace('public') union all select 1 from pg_proc where pronamespace = to_regnamespace('public')
      union all select 1 from pg_type where typnamespace = to_regnamespace('public') union all select 1 from pg_namespace where nspname !~ '^pg_' and nspname not in ('public', 'information_schema') limit 1`).length)) no("not_empty");
    if ((await sql.unsafe(SHARED)).length) no("shared_server");

    await sql`comment on database ${sql(me!.db)} is ${sql.unsafe(`'${MARK}'`)}`;
    await clean(sql);
    await sql.unsafe(`create role iv_boss login password '${pass}' nosuperuser createrole createdb nobypassrls noreplication`);
    await sql`grant iv_boss to current_user with inherit true, set true`;
    const another = async () => {
      const name = `iv_test_${randomBytes(6).toString("hex")}`;
      await sql`create database ${sql(name)} owner iv_boss`;
      await sql`comment on database ${sql(name)} is ${sql.unsafe(`'${MARK}'`)}`;
      return name;
    };
    const database = await another(), user = decodeURIComponent(u.username), given = decodeURIComponent(u.password), secret = (name: string) => (name === user ? given : pass);
    return {
      host: u.hostname.replace(/^\[|\]$/g, ""), port: at.port, ssl: remote(url).ssl, database, user, pass: me!.db, secret, another,
      urlOf: (name) => `postgres://${encodeURIComponent(name)}:${encodeURIComponent(secret(name))}@${u.hostname}:${at.port}/${database}`,
      close: async () => { try { await clean(sql); } finally { await sql.end({ timeout: 1 }); } }
    };
  } catch (e) {
    await sql.end({ timeout: 1 }).catch(() => {});
    // 其他的只留代碼；原文可能有帳號
    const { message, code } = e as { message: string; code?: unknown };
    throw CODES.includes(message) ? e : new Error(`outside_failed（${typeof code === "string" && /^[0-9A-Z_]{1,30}$/.test(code) ? code : "unknown"}）`);
  }
}
