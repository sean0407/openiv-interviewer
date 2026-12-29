// leave*.test.ts 與 tests/pages/leave.ts 共用的假資料（全部虛構），與 core/leave.ts 的約定。寫功能的人不能改這個檔。
//
// CONTRACT.md「公司停止使用」以外、這裡先定下來的（型別在 core/leave.ts）：
//  view(q)                不是啟用中的公司管理員、公司已開始刪：null。credits 是還沒用的場次。export_* 是我自己最近一次還沒過期的匯出。
//  ask(q, name, key)      name 去頭尾空白後一字不差，否則 bad_company_name。已有等待中的：leave_asked。key 是 null：unavailable；直接叫資料庫、少於 32 字：refused。回傳到期時間。
//  cancel(q)              任何一位管理員，真的開始刪之前都可以。沒有等待中的：leave_none；開始刪了：leave_started。
//  makeExport(q, name)    回 { id, parts }。24 小時後 export_expired。
//  exportPart(q, id, n)   同一個人重新產生後，前一次的一律 not_found。iv.leave_part 回的列 n 是 0 的是公司（公司太大時前面好幾份都是），其他是應徵者；分成好幾份的內容變了是 export_changed。只有申請的本人；別人、別家、範圍外的一律 not_found。CSV 第一列是 COLUMNS，格式和公司留存檔一樣。檔名 公司資料-<台灣日期>-第N份-共M份.csv。
//                         公司那幾份（平常只有第 1 份）的類別是 COMPANY 其中之一；後面每一份的類別是 closing-kit 的 KINDS 或「說明」。
//  sweep(on, years)       一直叫 iv.leave_run() 到 more 是 false，每次各自一個交易，只看時間、不限次數。deleted 是加總，waiting、failed 是最後一次的。
//  markKey(env)、keepYears(env)   見 CONTRACT.md 的環境變數。keepYears 沒設是 null，亂填就丟錯。
//  iv.leave_run(limit, years)     一次只做一家公司的一批。codes 是刪不動的那幾家的 SQLSTATE。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Db, Query, Who } from "../core/db.ts";
import * as h from "../core/hiring.ts";
import * as l from "../core/leave.ts";
import type { Staff } from "../core/scores.ts";
import { closingKit, jobDb } from "./closing-kit.ts";
import { taxId } from "./signup-kit.ts";
import { firm } from "./wire.ts";

export const UP = join(import.meta.dirname, "leave/0015_leave.sql"), DOWN = join(import.meta.dirname, "leave/0015_leave.rollback.sql");
export const KEY = "test-only-mark-key-".padEnd(40, "k");
export const COMPANY = ["公司", "成員", "職缺", "職缺成員", "評分標準", "告知", "場次", "付款"];
export const NOBODY: Who = { me: null, tenant: null };
/** 刪完還會留下這家公司的列的表。其他有 tenant_id 的表一列都不能剩；之後新加的表也一樣。 */
export const LEFT = ["audit", "leavings", "pay_invoices", "pay_orders"];

export function leaveKit(on: () => Db, app?: () => Db) {
  const k = closingKit(on, app), { sys, run, f } = k;
  type Setup = { active?: boolean; tag?: string };
  /** 一家公司，每一張有 tenant_id 的表都有資料，每段文字都帶著只有這家才有的 tag。shared 這個人也在另一家公司。 */
  async function full({ tag = `標${randomUUID().slice(0, 8)}` }: Setup = {}) {
    const mail = (who: string) => `${who}-${tag.slice(1)}@leave.test`, tax = taxId();
    const people = [["admin", "管理員", { admin: true }], ["second", "第二位管理員", { admin: true }], ["gone", "離職管理員", { admin: true }], ["lead", "負責人", { hire: true }], ["other", "別的負責人", { hire: true }], ["on", "職缺成員", {}], ["iv", "面試官", {}]] as const;
    const name = `${tag}虛構公司`;
    const { tenant, ids } = await firm(on(), name, people.map(([who, called, more]) => ({ email: mail(who), name: `${tag}${called}`, ...more })));
    const [admin, second, gone, lead, other, onJob, iv] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff, Staff, Staff, Staff, Staff], t = { tenant_id: tenant };
    await sys("update iv.tenants set tax_id = $2 where id = $1", [tenant, tax]);
    await sys("update iv.accounts set google_sub = 'sub-' || id where id = any($1)", [ids]);
    const elsewhere = await firm(on(), `隔壁${tag.slice(1)}`, [{ email: `next-${tag.slice(1)}@leave.test`, name: "隔壁管理員", admin: true }, { email: mail("iv"), name: "隔壁面試官" }]);
    const job = (who: Staff, title: string) => run(who, (q) => h.addJob(q, who, `${tag}${title}`, `${tag}職缺內容`));
    const first = await job(lead, "門市主管"), c = await k.company({ tenant, admin, lead, other, onJob, iv, job: first, job2: await job(other, "會計") }, tag);
    await run(lead, (q) => h.assign(q, tenant, first, onJob.me, false));
    const one = await k.interview(c, { name: `${tag}應徵者`, email: mail("person"), talk: ["interviewer", "candidate", "interviewer", "candidate", "interviewer", "candidate", "interviewer", "candidate"].map((who, i) => [who, `${tag}第${i}句`] as never) });
    await f.add("resumes", { ...t, candidate_id: one.candidate, body: `${tag}履歷`, follow_ups: JSON.stringify([]) });
    await f.add("requests", { ...t, candidate_id: one.candidate, kind: "correct", body: `${tag}要求` });
    await k.put(one, iv, [3, 4, 2, 5], true, `${tag}理由`); await k.put(one, onJob, [4, 4, null, 5], true, `${tag}理由`);
    await k.putAi(one, [5, 4, 3, null], `${tag}機器`);
    await k.decide(one, lead, { reason: `${tag}決定的理由` });
    const shut = await k.interview(c, { name: `${tag}結案的人`, email: mail("shut"), talk: [] });
    await k.shut(lead, [shut]);
    const device = (await f.add("devices", { ...t, account_id: iv.me, token_hash: randomUUID().replaceAll("-", "").repeat(2) })).id;
    await f.add("recorders", { ...t, interview_id: one.id, device_id: device });
    await f.add("ai_usage", { ...t, day: "2026-01-02", purpose: "score", micro_usd: 7 });
    await f.add("quota_ledger", { ...t, kind: "trial", amount: 3 });
    if (!(await sys("select 1 from iv.past_leads where tenant_id = $1", [tenant]))[0]) await f.add("past_leads", { ...t, job_id: first, account_id: other.me });
    const order = await buy({ tenant, admin }, { tax, name: `${tag}抬頭` });
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [tenant, gone.me]);
    const x = { tenant, name, tag, tax, admin, second, gone, lead, other, onJob, iv, c, one, shut, order, elsewhere, accounts: ids };
    // db/0018_agree.sql 套用之後才有
    if ((await sys("select to_regclass('iv.agreements') is not null as ok"))[0]!.ok) await f.add("agreements", { ...t, account_id: iv.me, kind: "user", version: "2026-01-05" });
    // db/0019_tax.sql 套用之後才有：改過一次統編
    if ((await sys("select to_regclass('iv.tax_claims') is not null as ok"))[0]!.ok) await f.add("tax_claims", { ...t, tax_id: taxId(), reserved: false, closed_at: new Date() });
    // db/0020_ai_running.sql 套用之後才有：正在跑的一次
    if ((await sys("select to_regclass('iv.ai_running') is not null as ok"))[0]!.ok) await run(iv, (q) => q("select iv.ai_start(gen_random_uuid())"));
    // db/0023_role_notices.sql 套用之後才有：一則人員變動通知與它的收件人
    if ((await sys("select to_regclass('iv.role_notices') is not null as ok"))[0]!.ok) {
      const notice = (await f.add("role_notices", { ...t, actor: admin.me, account_id: lead.me, job_id: first, was: "none", now: "lead", alone: false })).id;
      await f.add("role_notice_people", { ...t, notice_id: notice, account_id: second.me });
    }
    // 要求過又取消的一次、匯出過一次
    await asks(x); await run(admin, l.cancel); await run(admin, (q) => l.makeExport(q, name));
    return x;
  }
  type Full = Awaited<ReturnType<typeof full>>;
  type Co = { tenant: string; name: string; admin: Staff };
  let serial = 0;
  /** 一筆已付款、發票開好的訂單；more 改欄位，bill 改發票狀態（null 是沒有發票）。 */
  async function buy(x: { tenant: string; admin: Staff }, { tax = taxId(), name = "抬頭", bill = "issued", days = 30, ...more }: Record<string, any> = {}) {
    const no = `L${Date.now().toString(36).toUpperCase()}${++serial}`, at = new Date(Date.now() - days * 86400_000), paid = !["pending", "failed", "expired"].includes(more.status);
    const id = (await f.add("pay_orders", { tenant_id: x.tenant, trade_no: no, plan: "pack20", credits: 20, amount: 2490, status: "paid", tax_id: tax, buyer_name: name, carrier: "mobile", barcode: "/ABC1234", created_by: x.admin.me, created_at: at,
      ...(paid && { ecpay_no: `E${no}`, auth_no: "123", paid_at: at }), closings: JSON.stringify([{ at: "2026-01-01", by: x.admin.me, result: "issued", reason: `${name}的理由` }]), ...more })).id as string;
    if (paid && bill && !(await sys("select 1 from iv.pay_invoices where order_id = $1", [id]))[0]) await f.add("pay_invoices", { order_id: id, tenant_id: x.tenant, relate_no: `R${no}` });
    if (bill && bill !== "todo") await sys("update iv.pay_invoices set status = $2, number = $3, issued_at = now() where order_id = $1", [id, bill, `AB${String(++serial).padStart(8, "0")}`]);
    return id;
  }
  /** 再加一位管理員。 */
  async function admin(x: { tenant: string }, name: string, active = true): Promise<Staff> {
    const email = `a-${randomUUID()}@example.com`, me = (await f.add("accounts", { email })).id as string;
    await f.add("memberships", { tenant_id: x.tenant, account_id: me, email, name, is_admin: true, active });
    return { me, tenant: x.tenant };
  }
  /** 小公司：兩位管理員、一位負責人與面試官，一位應徵者有一場排好的面試，10 場。 */
  async function small() {
    const c = await k.company(), boss = await admin(c, "另一位管理員");
    await f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: 10 });
    const name = (await sys("select name from iv.tenants where id = $1", [c.tenant]))[0]!.name as string;
    return { ...c, name, second: boss, meet: await k.interview(c, { status: "planned" }) };
  }
  const asks = (x: Co, who: Who = x.admin, name: unknown = x.name, key: string | null = KEY) => run(who, (q) => l.ask(q, name, key));
  /** 讓等待中的要求已經到期。 */
  const due = (x: { tenant: string }) => sys("update iv.leavings set asked_at = asked_at - interval '7 days 1 minute', due_at = due_at - interval '7 days 1 minute' where tenant_id = $1 and canceled_at is null and done_at is null", [x.tenant]);
  const job = () => jobDb(on());
  const once = async (limit = 200, years: number | null = null) => (await job().tx((q) => q("select * from iv.leave_run($1, $2)", [limit, years])))[0]! as { deleted: number; waiting: number; failed: number; more: boolean; codes: string[] };
  const status = async (x: { tenant: string }) => (await sys("select status from iv.tenants where id = $1", [x.tenant]))[0]!.status as string;
  /** 有 tenant_id 的每一張表，這家公司各有幾列。 */
  async function counts(tenant: string): Promise<Record<string, number>> {
    const names = (await sys("select c.relname as t from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' where c.relnamespace = 'iv'::regnamespace and c.relkind in ('r', 'p') order by 1")).map((r) => r.t as string);
    // 每張表的查詢合成一句；順序照上面的表名
    const rows = await sys(names.map((t) => `select '${t}' as t, count(*)::int as n from iv.${t} where tenant_id = $1`).join(" union all "), [tenant]);
    return Object.fromEntries(names.map((t) => [t, rows.find((r) => r.t === t)!.n as number]));
  }
  /** 這家公司的每一列，連順序都固定；用來確認一個字都沒動。 */
  async function all(tenant: string): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {};
    const names = Object.keys(await counts(tenant));
    for (const t of names) out[t] = [];
    for (const r of await sys(names.map((t) => `select '${t}' as t, to_jsonb(x)::text as v from iv.${t} x where tenant_id = $1`).join(" union all ") + " order by 1, 2", [tenant])) out[r.t]!.push(r.v);
    out.tenants = (await sys("select to_jsonb(x)::text as v from iv.tenants x where id = $1", [tenant])).map((r) => r.v);
    out.accounts = (await sys("select to_jsonb(a)::text as v from iv.accounts a join iv.memberships m on m.account_id = a.id where m.tenant_id = $1 order by 1", [tenant])).map((r) => r.v);
    return out;
  }
  const log = (tenant: string) => sys("select actor, action, target, detail from iv.audit where tenant_id = $1 order by id", [tenant]);
  /** 刪乾淨了：逐張表看，再全資料庫找字。 */
  async function wiped(x: Full) {
    const left = await counts(x.tenant);
    assert.deepEqual(Object.keys(left).filter((t) => left[t]! > 0), LEFT, "還有資料沒刪");
    // 面試官也在隔壁公司，所以他的帳號留著；其他人的 Email 全部找不到。抬頭是發票的一部分
    const mails = ["admin", "second", "gone", "lead", "other", "on", "person", "shut"].map((who) => `${who}-${x.tag.slice(1)}@`);
    assert.deepEqual(await k.where([x.tag, ...mails]), [`iv.pay_orders: ${x.tag}`], "還找得到這家公司的字");
    const people = x.accounts.filter((a) => a !== x.iv.me);
    assert.deepEqual(await k.where([...people, x.one.candidate, x.shut.candidate]), [], "還找得到人的編號");
  }
  return { ...k, full, small, addAdmin: admin, buy, asks, due, job, once, status, counts, all, log, wiped };
}
export type Full = Awaited<ReturnType<ReturnType<typeof leaveKit>["full"]>>;
export const script = (q: Query, text: string) => q(`do $whole_file$ begin execute $the_text$${text}$the_text$; end $whole_file$`);
