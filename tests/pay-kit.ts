// 付款測試共用：真的 Postgres、網站與收款兩種身分、綠界替身（pay-ecpay.ts）、可以往後撥的時鐘。
// 下面的型別就是 core/pay.ts 的介面；資料庫函式、退款規則與身分以 CONTRACT.md「付款」為準。檔案還沒有時，每一條檢查各自失敗，不會整個檔案載入失敗。
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import type { Db, Query } from "../core/db.ts";
import type { Staff } from "../core/quota.ts";
import { BILL, CARD, ecpay, SHOP, taipei, type Fields, type Trade } from "./pay-ecpay.ts";
import { company, openPostgres, settle, type Outcome } from "./quota-kit.ts";
import { taxId } from "./signup-kit.ts";

export type Plan = "pack20" | "pack60";
export type No = { ok: false; code: string };
export type Status = "pending" | "paid" | "failed" | "expired" | "refunding" | "refunded";
export type Order = {
  id: string; trade_no: string; plan: Plan; credits: number; amount: number; status: Status; created_at: Date;
  /** 綠界說的付款時間 */
  paid_at: Date | null;
  /** 現在能不能退；不能的話 code 是原因，say(code) 是給人看的句子 */
  refund: { ok: true } | No;
  invoice: { status: "todo" | "issued" | "void" | "allowance" | "none"; number: string | null } | null;
  /** 手機條碼開不成，發票已改存綠界載具 */
  moved: boolean;
};
/** 其他欄位由寫的人決定。base 是 PUBLIC_BASE_URL；seller 是收款單位，正式一定要有。 */
export type Config = { mode: "test" | "live"; base: string; seller: { name: string; tax_id: string } | null };
/**
 * on：網站的連線，經 as() 用；下單與開始退款走這裡。sys：收款的連線（core/db.ts 的 payDb()，每個交易已經切成 iv_pay），記綠界的回覆與排程走這裡。
 * config 是 null：還沒開放購買。sales 是 false：只停止下單，其他照常。wrong：設定哪裡寫錯（只有變數名稱），這時排程的 done 是 false。
 * 所有時間（存進資料庫的 created_at、期限、間隔、送給綠界的時間）一律用 now()，不用資料庫的時鐘。
 */
export type Deps = { on: Db; sys: Db; config: Config | null; fetch: typeof fetch; now: () => number; sales: boolean; wrong: string | null };
export type Swept = { done: boolean; stuck: { kind: "refund" | "auth" | "invoice" | "held"; trade_no: string; since: Date }[] };
export type PayModule = {
  PLANS: Record<Plan, { credits: number; amount: number }>;
  /** 沒有任何 ECPAY_ 設定回 null；設定不完整或混用就丟錯，訊息只能有變數名稱，不能有值。 */
  payConfig: (env: Record<string, string | undefined>) => Config | null;
  /** 不丟錯：設定有問題時 config 是 null、wrong 寫出變數名稱。網站與 site() 都用它。 */
  paySetup: (env: Record<string, string | undefined>) => Pick<Deps, "config" | "sales" | "wrong">;
  site: () => Deps;
  /** input 是表單原文 { plan, carrier, barcode, tax, buyer }（tax 是統編，buyer 是發票抬頭），其他欄位一律不看。成功後瀏覽器把 fields 用 POST 送到 action。 */
  buy: (d: Deps, who: Staff, input: Record<string, unknown>) => Promise<{ ok: true; id: string; action: string; fields: Fields } | No>;
  /** 綠界通知的原文。回傳要回給綠界的整段文字：收下是 1|OK，其他都代表沒收下（綠界會再送）。不丟錯。 */
  notify: (d: Deps, body: string) => Promise<string>;
  /** 自己公司的訂單，新的在前面。不是管理員丟 forbidden。 */
  orders: (d: Deps, who: Staff) => Promise<Order[]>;
  /** 全額退款。refunding：還沒有確定的結果，由 sweep 接著做完。 */
  refund: (d: Deps, who: Staff, id: unknown) => Promise<{ ok: true; status: "refunded" | "refunding" } | No>;
  /** 排程：補查沒收到通知的、做完退款、開發票與作廢或折讓；做完記下時間，並把卡住的筆數與訂單編號寫進記錄。一筆失敗不影響其他筆，不丟錯。 */
  sweep: (d: Deps) => Promise<Swept>;
  /** 代碼變成給人看的一句話 */
  say: (code: string) => string;
};

const file = new URL("../core/pay.ts", import.meta.url).href;
export async function payModule(): Promise<PayModule> {
  try {
    return (await import(file)) as PayModule;
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_MODULE_NOT_FOUND" && String((e as Error).message).includes("core/pay.ts")) assert.fail("還沒有 core/pay.ts");
    throw e;
  }
}

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** 測試環境的設定，全部是編的。 */
export const ENV: Record<string, string> = {
  ECPAY_MODE: "test", PUBLIC_BASE_URL: "https://pay.example.com",
  ECPAY_MERCHANT_ID: SHOP.merchant, ECPAY_HASH_KEY: SHOP.key, ECPAY_HASH_IV: SHOP.iv,
  ECPAY_INVOICE_MERCHANT_ID: BILL.merchant, ECPAY_INVOICE_HASH_KEY: BILL.key, ECPAY_INVOICE_HASH_IV: BILL.iv
};
export const PATH = { query: "/Cashier/QueryTradeInfo/V5", detail: "/1.0.0/CreditDetail/QueryTrade", act: "/CreditDetail/DoAction", issue: "/B2CInvoice/Issue", find: "/B2CInvoice/GetIssue", void: "/B2CInvoice/Invalid", allow: "/B2CInvoice/Allowance", code: "/B2CInvoice/CheckBarcode", tax: "/B2CInvoice/GetCompanyNameByTaxID" };

/** 程式印出來的每一行，最後檢查有沒有卡號、金鑰與個資。 */
const said: string[] = [];
for (const k of ["log", "info", "warn", "error", "debug"] as const) {
  const real = console[k].bind(console);
  console[k] = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 9 }))).join(" ")); real(...a); };
}
// 數字的要單獨出現才算：時間的微秒、隨機編號裡剛好有同樣的數字不算
const alone = (n: string) => `(?<![0-9A-Za-z.-])${n}(?![0-9A-Za-z-])`;
const SECRET = new RegExp([SHOP.key, SHOP.iv, BILL.key, BILL.iv, CARD.auth_code, ...[CARD.card6no, CARD.card4no].map(alone)].join("|"));
export const clean = (what: string, v: unknown) => assert.doesNotMatch(typeof v === "string" ? v : inspect(v, { depth: 9, maxArrayLength: null, maxStringLength: null }), SECRET, `${what}有卡號或金鑰`);

export type Pg = Awaited<ReturnType<typeof openPostgres>>;
export async function openPay(): Promise<Pg> {
  const pg = await openPostgres();
  try {
    // 功能還沒寫時沒有這個身分
    await pg.owner.tx((q) => q(`do $$ begin if exists (select 1 from pg_roles where rolname = 'iv_pay') then execute 'grant iv_pay to current_user with inherit false, set true'; end if;
      if exists (select 1 from pg_roles where rolname = 'iv_ops') then execute 'grant iv_ops to current_user with inherit false, set true'; end if; end $$`));
  } catch (e) { await pg.close(); throw e; }
  return pg;
}
const roleOf = (owner: Db, role: "iv_pay" | "iv_ops"): Db => ({ end: async () => {}, tx: (run) => owner.tx(async (q) => { await q(`set local role ${role}`); return run(q); }) });
/** 用到這個函式的交易就出錯，像資料庫斷線；其他照常。 */
export const broken = (db: Db, what: RegExp): Db => ({
  end: async () => {}, tx: (run) => db.tx((q) => run(async (sql, params) => { if (what.test(sql)) throw Object.assign(new Error("connection lost"), { code: "08006" }); return q(sql, params); }))
});

/** 讓第一個「看得到這種帳」的交易停在提交之前，等 go() 才提交。不看程式怎麼寫，只看帳本有沒有多一筆還沒提交的。kind 是 none：第一個用到 sql 的交易。 */
export function hold(db: Db, kind: "purchase" | "refund" | "none", tenant: string, sql = /./) {
  let go!: () => void, got!: () => void, used = false;
  const gate = new Promise<void>((r) => { go = r; }), reached = new Promise<void>((r) => { got = r; });
  const look = async (q: Query) => (await q("select 1 from iv.quota_ledger where tenant_id = $1 and kind = $2 and xmin::text = pg_current_xact_id()::xid::text", [tenant, kind])).length > 0;
  const mine = async (q: Query) => {
    if (kind === "none") return true;
    // 收款身分讀不到帳本：換回連線本身的帳號看（之後就提交了，不影響程式）。先問權限，不能讓查詢出錯：postgres 套件會因此取消整個交易
    if (!(await q("select has_table_privilege('iv.quota_ledger', 'select') as ok"))[0]!.ok) await q("set local role none");
    return look(q);
  };
  const it: Db = { end: async () => {}, tx: (run) => db.tx(async (q) => { let hit = false; const r = await run((text, params) => { hit ||= sql.test(text); return q(text, params); }); if (!used && hit && (await mine(q))) { used = true; got(); await gate; } return r; }) };
  return { db: it, reached, go };
}
/** 每個呼叫的第一個交易都到齊才一起往下。 */
export function meet(db: Db, n: number): () => Db {
  let here = 0, go!: () => void;
  const ready = new Promise<void>((r) => { go = r; });
  return () => {
    let first = true;
    return { end: async () => {}, tx: (run) => db.tx(async (q) => { if (first) { first = false; if (++here === n) go(); await ready; } return run(q); }) };
  };
}
/** first 停在提交前時開始 second，等到 second 真的卡在鎖上（waits 是 false 時，做完也可以）才放行。 */
export async function overlap<A, B>(pg: Pg, held: ReturnType<typeof hold>, first: Promise<A>, second: () => Promise<B>, waits = true): Promise<[Outcome<A>, Outcome<B>]> {
  const a = settle(first);
  let b: Promise<Outcome<B>>;
  try {
    const early = await Promise.race([held.reached, a]);
    if (early) assert.fail(`第一個沒有寫進帳本：${early.error?.message ?? inspect(early.value)}`);
    let done = false;
    b = settle(second()).finally(() => { done = true; });
    for (let i = 0; !(await pg.owner.tx((q) => q("select 1 from pg_locks where not granted"))).length; i++) {
      if (done && !waits) break;
      if (done) assert.fail(`第二個沒有等第一個：${inspect(await b)}`);
      assert.ok(i < 300, "等不到第二個卡在鎖上");
      await sleep(10);
    }
  } finally { held.go(); }
  return [await a, await b!];
}

export type Setup = { credits?: number; tax?: string | null; /** 固定的開始時間；不給就用現在 */ at?: string; live?: boolean };
export async function world(pg: Pg, { credits = 0, tax = taxId(), at, live = false }: Setup = {}) {
  const m = await payModule();
  // 帳本的時間是資料庫的時鐘，所以預設從現在開始；接下來兩小時會碰到 20:15–20:30 不能退款的時段就往前三小時（不能往後，會比帳本晚）。
  // 不然 later 撥到一半會多跳 20 分鐘，「還不到 1 小時」這種檢查在台灣時間 19:10 到 20:35 之間跑就會算錯
  const t = taipei(Date.now()).slice(11, 16), start = at ? Date.parse(at) : Date.now() - (t >= "18:00" && t < "20:35" ? 3 * HOUR : 0), began = Date.now();
  let ahead = 0;
  const now = () => start + ahead + Date.now() - began;
  const ec = ecpay({ now, live }), c = await company(pg.owner, credits);
  if (tax) await c.sys("update iv.tenants set tax_id = $1 where id = $2", [tax, c.tenant]);
  const env = live ? { ...ENV, PAY_DATABASE_URL: "postgres://fake", CRON_SECRET: "fake-cron-secret-0000-for-tests-only", ECPAY_MODE: "live", ECPAY_SELLER_NAME: "虛構收款有限公司", ECPAY_SELLER_TAX_ID: taxId(), NODE_ENV: "production" } : ENV;
  const d: Deps = { on: pg.app, sys: roleOf(pg.owner, "iv_pay"), config: m.payConfig(env), fetch: ec.fetch, now, sales: true, wrong: null };
  const from = said.length, own = () => said.slice(from), name = c.name, ops = roleOf(pg.owner, "iv_ops");
  const w = {
    m, c, d, ec, tax, now, ops, sys: c.sys,
    /** 排程剛跑完（真的網站每 10 分鐘一次）。沒有這個就不能下單。 */
    alive: () => d.sys.tx((q) => q("select iv.pay_swept($1)", [new Date(now())])),
    /** 排程上次跑完的時間；null 是從來沒跑過 */
    swept: async () => (await c.sys("select swept_at from iv.pay_state"))[0]!.swept_at as Date | null,
    neverSwept: () => c.sys("update iv.pay_state set swept_at = null"),
    /** 營運人員結案 */
    close: (t: Trade, done: boolean | null, reason: string | null = "ecpay_checked", on: Db = ops) => on.tx((q) => q("select iv.pay_close_refund($1, $2, $3, $4)", [t.no, done, reason, new Date(now())])),
    /** 營運人員補授權單號、處理發票 */
    setAuth: (t: Trade, auth: string, reason = "ecpay_checked") => ops.tx((q) => q("select iv.pay_set_auth($1, $2, $3, $4)", [t.no, auth, reason, new Date(now())])),
    toEcpay: (t: Trade, reason = "barcode_invalid") => ops.tx((q) => q("select iv.pay_invoice_ecpay($1, $2, $3)", [t.no, reason, new Date(now())])),
    byHand: (t: Trade, status: string, number: string | null, reason = "ecpay_checked") => ops.tx((q) => q("select iv.pay_invoice_by_hand($1, $2, $3, $4, $5, $6)", [t.no, status, number, number && new Date(now()), reason, new Date(now())])),
    /** 訂單整列，網站讀不到的也有 */
    row: async (o: { id: string }) => (await c.sys("select * from iv.pay_orders where id = $1", [o.id]))[0]!,
    /** 誰做了什麼、理由 */
    closings: async (o: { id: string }) => (await w.row(o)).closings as Record<string, string>[],
    /** 這段時間程式印出來的 */
    said: async (f: () => Promise<unknown>) => { const from = said.length; await f(); return said.slice(from); },
    /** 往後撥；碰到不能退款的時段就再多 20 分鐘 */
    later: (ms: number) => { ahead += ms; const x = taipei(now()).slice(11, 16); if (x >= "20:14" && x < "20:31") ahead += 20 * MIN; },
    /** 撥到這一刻 */
    until: (iso: string) => { ahead += Date.parse(iso) - now(); },
    /** 下單並送到綠界，還沒付。排程一直都有在跑；要測排程停了，直接用 m.buy */
    order: async (plan: Plan = "pack20", more: Record<string, unknown> = {}, who: Staff = c.admin): Promise<{ id: string; t: Trade }> => {
      await w.alive();
      const r = await m.buy(d, who, { plan, carrier: "ecpay", ...more });
      if (!r.ok) assert.fail(`不能下單：${r.code}`);
      clean("給瀏覽器的表單", r);
      return { id: r.id, t: ec.checkout(r.action, r.fields) };
    },
    /** 下單、付款、收到通知 */
    paid: async (plan: Plan = "pack20", more: Record<string, unknown> = {}) => {
      const o = await w.order(plan, more);
      assert.equal(await m.notify(d, ec.notice(ec.pay(o.t))), "1|OK");
      return o;
    },
    sweep: () => m.sweep(d),
    refund: (id: unknown, who: Staff = c.admin, more: Partial<Deps> = {}) => m.refund({ ...d, ...more }, who, id),
    show: async (id: string, who: Staff = c.admin) => {
      const o = (await m.orders(d, who)).find((x) => x.id === id);
      assert.ok(o, "看不到訂單");
      return o;
    },
    /** 訂單狀態、帳本加總、綠界實際退了多少，三邊一起核對 */
    books: async (left: number, all: [{ id: string; t: Trade }, Status][]) => {
      for (const [o, status] of all) {
        assert.equal((await w.show(o.id)).status, status, "訂單狀態");
        assert.equal(o.t.refunded, status === "refunded" ? o.t.amount : 0, "綠界退出去的錢");
      }
      assert.equal(await c.sum(), left, "帳本加總");
    },
    /** 用掉一場：開場、寫第一句。at 給的話，直接記一筆那時候扣的帳 */
    use: async (at?: number) => {
      const { id } = await c.planned();
      if (at) return void (await c.sys("insert into iv.quota_ledger (tenant_id, kind, amount, interview_id, at) values ($1, 'use', -1, $2, $3)", [c.tenant, id, new Date(at)]));
      const { saveLines, startInterview } = await import("../core/quota.ts"), { as } = await import("../core/db.ts"), { line } = await import("./quota-kit.ts");
      await as(c.iv, (q) => startInterview(q, id, "room"), pg.app);
      await as(c.iv, (q) => saveLines(q, c.iv, id, [line()]), pg.app);
    },
    /** 每一條檢查結束都要過：送給綠界的內容沒有錯，資料庫與記錄沒有卡號、金鑰，記錄也沒有個資與綠界的原文，餘額不是負的 */
    done: async () => {
      assert.deepEqual(ec.problems, []);
      clean("程式的記錄", said.join("\n"));
      const about = await c.sys("select email as x from iv.memberships where tenant_id = $1 union select name from iv.tenants where id = $1 union select tax_id from iv.pay_orders where tenant_id = $1 union select buyer_name from iv.pay_orders where tenant_id = $1 union select barcode from iv.pay_orders where tenant_id = $1", [c.tenant]);
      for (const x of [name, ...about.map((r) => r.x as string | null), "更新失敗", "訂單不存在", "Cant not find", "系統忙碌", "無效的手機條碼", "可折讓的金額", "檢查碼驗證失敗", "無法作廢", "Forbidden", "<html"]) if (x) assert.ok(!own().some((l) => l.includes(x)), `記錄裡有個資或綠界的原文：${x}`);
      const tables = await c.sys("select relname from pg_class where relnamespace = 'iv'::regnamespace and relkind = 'r'");
      for (const { relname } of tables) clean(`資料表 ${relname} `, (await c.sys(`select t::text as x from iv.${relname} t`)).map((r) => r.x).join("\n"));
      assert.ok((await c.sum()) >= 0, "餘額是負的");
    }
  };
  return w;
}
export type World = Awaited<ReturnType<typeof world>>;
/** 排程會處理所有公司的訂單：先把前面的檢查留下、還沒做完的收掉，不然會拿去問這一條的替身。 */
const quiet = (pg: Pg) => pg.owner.tx(async (q) => {
  if (!(await q("select to_regclass('iv.pay_orders') as t"))[0]!.t) return;
  await q("update iv.pay_invoices set status = 'none' where status = 'todo'");
  // 失敗與逾時的 7 天內還會再查，所以也要收掉
  await q("update iv.pay_orders set status = 'paid', ecpay_no = coalesce(ecpay_no, 'Q' || left(md5(id::text), 19)), paid_at = coalesce(paid_at, created_at) where status <> 'paid'");
  await q("update iv.pay_state set swept_at = null, paused_until = null");
  if ((await q("select 1 from pg_attribute where attrelid = 'iv.pay_state'::regclass and attname = 'checks_paused_until'")).length) await q("update iv.pay_state set checks_paused_until = null");
});
/** 一條檢查：開一家公司與一個綠界替身，做完再核對一次。 */
export const checks = (pg: () => Pg) => (name: string, f: (w: World) => Promise<void>, setup: Setup = {}) =>
  test(name, { timeout: 60_000 }, async () => {
    await payModule();
    await quiet(pg());
    const w = await world(pg(), setup);
    await w.alive();
    try { await f(w); } finally { w.ec.release(); }
    await w.done();
  });
export const no = (r: { ok: boolean }, code: string) => assert.deepEqual(r, { ok: false, code });
