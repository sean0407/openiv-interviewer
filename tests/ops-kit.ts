// 營運工具測試共用。約定見 CONTRACT.md「營運工具」。寫功能的人不能改 tests/ops*。
// 真的 Postgres；營運人員用自己的登入帳號（ops_sean、ops_amy），只屬於 iv_ops，和正式環境一樣。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Db, Query, Row } from "../core/db.ts";
import { company, openPostgres as openPlain, type Company } from "./quota-kit.ts";
import { taxId } from "./signup-kit.ts";

/** 還沒併進 db/0011_ops.sql 的提案。併了之後函式已經在，就不再套用。 */
export async function openPostgres() {
  const pg = await openPlain(), plan = new URL("./ops/restore-proposal.sql", import.meta.url);
  try {
    if (existsSync(plan)) await pg.owner.tx(async (q) => { if (!(await q("select to_regprocedure('iv.ops_settle_refund(uuid, text, text, text, timestamptz)') is not null as ok"))[0]!.ok) await q(readFileSync(plan, "utf8")); });
    return pg;
  } catch (e) { await pg.close(); throw e; }
}
export type Pg = Awaited<ReturnType<typeof openPostgres>>;
/** 每個交易先切成 iv_ops，和 core/db.ts 的 opsDb() 一樣。 */
export const asOps = (on: Db): Db => ({ end: async () => {}, tx: (run) => on.tx(async (q) => { await q("set local role iv_ops"); return run(q); }) });
export async function openOps() {
  const pg = await openPostgres();
  try {
    const has = (await pg.owner.tx((q) => q("select to_regprocedure('iv.ops_begin(text, text, text)') is not null as ok")))[0]!.ok as boolean;
    const sean = await pg.login("ops_sean", "iv_ops"), amy = await pg.login("ops_amy", "iv_ops");
    const need = () => assert.ok(has, "還沒有 db/0011_ops.sql");
    return { ...pg, need, sean: asOps(sean.db), amy: asOps(amy.db), url: sean.url, sys: ((sql, params) => pg.owner.tx((q) => q(sql, params))) as Query };
  } catch (e) { await pg.close(); throw e; }
}
export type World = Awaited<ReturnType<typeof openOps>>;

export const HOUR = 3600_000, DAY = 24 * HOUR;
/** 一家有統編的公司；公司名稱、Email 都看得出來是哪些字，才查得到有沒有外洩。 */
export async function firm(w: World, credits = 0): Promise<Company & { tax: string; secrets: string[] }> {
  const c = await company(w.owner, credits), tax = taxId(), name = `虛構秘密公司${randomUUID().slice(0, 6)}`;
  await w.sys("update iv.tenants set tax_id = $2, name = $3 where id = $1", [c.tenant, tax, name]);
  const people = await w.sys("select name, email from iv.memberships where tenant_id = $1", [c.tenant]);
  return { ...c, name, tax, secrets: [name, tax, "虛構買受人", ...people.map((p) => p.email as string)] };
}
export type Firm = Awaited<ReturnType<typeof firm>>;
/** 一張已付款的訂單：場次、發票都有，和 iv.pay_paid 做出來的一樣。ago 是多久以前付的。 */
export async function paid(w: World, f: Firm, ago = 0, plan: "pack20" | "pack60" = "pack20", auth: string | null = "123456") {
  const at = new Date(Date.now() - ago), [credits, amount] = plan === "pack20" ? [20, 2490] : [60, 5990];
  const no = `IV${randomUUID().replaceAll("-", "").slice(0, 18).toUpperCase()}`;
  const id = (await w.sys(`insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, barcode, created_by, created_at)
    values ($1, $2, $3, $4, $5, $6, '虛構買受人', 'mobile', '/AB+1-.9', $7, $8) returning id`, [f.tenant, no, plan, credits, amount, f.tax, f.admin.me, at]))[0]!.id as string;
  assert.equal((await w.sys("select iv.pay_paid($1, $2, $3, $5, $4) as first", [no, amount, `E${no}`.slice(0, 20), at, auth]))[0]!.first, true);
  return { id, no };
}
export const order = async (w: World, id: string) => (await w.sys("select * from iv.pay_orders where id = $1", [id]))[0]!;
/** 還沒寫的檔案或功能：那一條檢查自己失敗，不會整個檔案載入失敗。 */
export async function part<T>(file: string, ...names: string[]): Promise<T> {
  let m: Record<string, unknown>;
  try { m = (await import(new URL(`../${file}`, import.meta.url).href)) as Record<string, unknown>; } catch (e) {
    if ((e as { code?: string }).code === "ERR_MODULE_NOT_FOUND" && String((e as Error).message).includes(file)) assert.fail(`還沒有 ${file}`);
    throw e;
  }
  for (const n of names) assert.equal(typeof m[n], "function", `${file} 還沒有 ${n}()`);
  return m as T;
}
/** 用到 what 的查詢就出錯，像資料庫斷線；給 after 時，做完、提交之後才斷線。 */
export const failing = (db: Db, what: RegExp, after = false): Db => ({
  end: async () => {}, tx: async (run) => {
    const down = () => Object.assign(new Error("connection lost to 虛構秘密"), { code: "08006" });
    let hit = false;
    const r = await db.tx((q) => run(async (sql, params) => { if (what.test(sql)) { hit = true; if (!after) throw down(); } return q(sql, params); }));
    if (hit) throw down();
    return r;
  }
});
/** 交易不限時等鎖：測試的連線平常 4 秒就放棄，這裡要看的是一直等的那一種。 */
export const patient = (on: Db): Db => ({ end: async () => {}, tx: (run) => on.tx(async (q) => { await q("set local lock_timeout = 0"); await q("set local statement_timeout = 0"); return run(q); }) });
/** 占住這家公司那一列，直到 free()。stuck() 等到真的有人卡在鎖上。 */
export async function hold(w: World, tenant: string) {
  let free!: () => void, ready!: () => void;
  const gate = new Promise<void>((r) => { free = r; }), locked = new Promise<void>((r) => { ready = r; });
  const held = patient(w.owner).tx(async (q) => { await q("select 1 from iv.tenants where id = $1 for update", [tenant]); ready(); await gate; });
  await Promise.race([locked, held]);
  return {
    free: async () => { free(); await held; },
    stuck: async () => { for (let i = 0; !(await w.sys("select 1 from pg_locks where not granted")).length; i++) { assert.ok(i < 300, "沒有人卡在鎖上"); await new Promise((r) => setTimeout(r, 10)); } }
  };
}
/** 全部的紀錄，舊的在前。 */
export const log = (w: World, run?: string) => w.sys(`select run, who, action, target, reason, code, at from iv.ops_log ${run ? "where run = $1" : ""} order by id`, run ? [run] : []);
/** 先留紀錄。 */
export async function begin(on: Db, action: string, target: string | null, reason: string | null = "客服要求") {
  const [r] = await on.tx((q) => q("select run, code from iv.ops_begin($1, $2, $3)", [action, target, reason]));
  return r as { run: string; code: string | null };
}
/** 先留紀錄，再在另一個交易執行；參數接在 run 後面。 */
export async function act(on: Db, action: string, target: string | null, call: string, params: unknown[] = [], reason: string | null = "客服要求"): Promise<Row[]> {
  const { run, code } = await begin(on, action, target, reason);
  assert.equal(code, null, `理由被拒絕：${code}`);
  return on.tx((q) => q(`select * from iv.${call}`, [run, ...params]));
}
export const stop = (w: World, name: "ai" | "signup", stopped = true) => act(w.sean, `${name}.${stopped ? "stop" : "start"}`, name, "ops_switch($1, $2, $3)", [name, stopped]);
/** 這些字一個都不能出現。 */
export function clean(what: string, v: unknown, secrets: string[]) {
  const text = typeof v === "string" ? v : JSON.stringify(v);
  for (const s of secrets) assert.ok(!text.includes(s), `${what}有不該出現的「${s}」`);
}
