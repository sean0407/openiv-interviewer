// 「同時送出」的檢查共用（db/0020_ai_running.sql、core/ai.ts）。約定見 CONTRACT.md「內部介面」的「同時送出」。寫功能的人不能改 tests/ai-running*。
// 時間那一欄的名稱約定沒寫，這裡自己找：表上唯一的 timestamptz。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AiOff, aiWith, type Purpose, type Send } from "../core/ai.ts";
import { as, type Db, type Query, type Who } from "../core/db.ts";
import type { Staff } from "../core/quota.ts";
import { company, openPostgres } from "./quota-kit.ts";
import { far, one, shot } from "./wire.ts";

export const SEATS = 10, EACH = 200_000;
export const UP = "db/0020_ai_running.sql", DOWN = "db/rollback/0020_ai_running.sql";
export const off = (why: string) => (e: unknown) => e instanceof AiOff && (e.why as string) === why;
/** 開一道門：大家都停在 gate，直到 open()。 */
export function door() {
  let open!: () => void;
  return { gate: new Promise<void>((r) => { open = r; }), open: () => open() };
}
export async function until(what: string, ok: () => boolean | Promise<boolean>) {
  for (let i = 0; !(await ok()); i++) { assert.ok(i < 300, what); await new Promise((r) => setTimeout(r, 10)); }
}

export async function openRunning() {
  const pg = await openPostgres(), sys = one(pg.owner);
  const has = (await sys("select to_regclass('iv.ai_running') is not null as ok").catch(async (e) => { await pg.close(); throw e; }))[0]!.ok as boolean;
  const start = async (who: Who, run: string = randomUUID(), on: Db = pg.app) => (await as(who, (q) => q("select iv.ai_start($1) as x", [run]), on))[0]!.x as string | null;
  const done = (who: Who, run: string, on: Db = pg.app) => as(who, (q) => q("select iv.ai_done($1)", [run]), on);
  return {
    ...pg, sys, start, done, /** 平常就是 app，照正式程式的走法。資料庫在別的地方時，問一次只要一趟：不然每個都拿著鎖多等一趟。 */ near: far() ? shot(pg.link("iv_login", { max: 24, connection: { lock_timeout: 4000, statement_timeout: 6000 } })) : pg.app, need: () => assert.ok(has, `還沒有 ${UP}`),
    /** 一家公司；limit 是每月上限，used 是這個月已經用的，都是百萬分之一美元。 */
    firm: async (limit?: number, used = 0) => {
      const c = await company(pg.owner, 0), t = c.tenant;
      if (limit !== undefined) await sys("update iv.tenants set ai_limit_micro_usd = $2 where id = $1", [t, limit]);
      const use = (n: number) => sys("insert into iv.ai_usage (tenant_id, purpose, micro_usd) values ($1, 'score', $2)", [t, n]);
      if (used) await use(used);
      return {
        ...c, use,
        spent: async () => Number((await sys("select coalesce(sum(micro_usd), 0) as n from iv.ai_usage where tenant_id = $1", [t]))[0]!.n),
        held: async () => (await sys("select count(*)::int as n from iv.ai_running where tenant_id = $1", [t]))[0]!.n as number,
        /** 讓這家正在跑的都再早這麼久開始。 */
        older: async (by: string) => {
          const [at] = await sys("select column_name as c from information_schema.columns where table_schema = 'iv' and table_name = 'ai_running' and data_type = 'timestamp with time zone'");
          await sys(`update iv.ai_running set ${at!.c} = ${at!.c} - $2::interval where tenant_id = $1`, [t, by]);
        }
      };
    }
  };
}
export type Running = Awaited<ReturnType<typeof openRunning>>;

const schema = {
  json: { type: "object", properties: { ok: { type: "integer" } }, required: ["ok"] },
  parse: (v: unknown) => { if ((v as { ok?: number } | null)?.ok !== 1) throw new Error("bad"); return 1; }
};
/** 記下送出幾次的模型；cost 是回覆之後才知道的費用。 */
export function model(on: Db, reply: (n: number) => unknown = () => ({ ok: 1 }), cost = 0) {
  const m = { sent: 0 };
  const send: Send = async (_, spend) => { const n = ++m.sent; try { return await reply(n); } finally { spend(cost); } };
  const ai = aiWith(send, on);
  return Object.assign(m, {
    ask: (who: Staff, more: { signal?: AbortSignal; purpose?: Purpose; consent?: () => Promise<boolean> } = {}) =>
      ai.ask({ who, purpose: "score", system: "s", material: [], person: { name: "林測試", email: "" }, consent: async () => true, schema, ...more })
  });
}
/** 每一句查詢完成後叫 seen；before 是送出去之前。 */
export const watched = (db: Db, seen: (sql: string) => unknown, before?: (sql: string) => unknown): Db => ({
  end: async () => {}, tx: async (run) => {
    const all: string[] = [];
    const r = await db.tx((q) => run(async (sql, params) => { before?.(sql); const x = await q(sql, params); all.push(sql); return x; }));
    for (const sql of all) await seen(sql); // 提交之後才算
    return r;
  }
});
