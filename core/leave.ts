// 公司停止使用：匯出整家公司、要求刪除、取消、到期真的刪。約定在 CONTRACT.md「公司停止使用」與 tests/leave-kit.ts 開頭。能不能做由資料庫決定（db/0015_leave.sql）。
// 檔案內容只在記憶體，不寫進磁碟，也不寫進紀錄。
import { randomBytes } from "node:crypto";
import { COLUMNS as ONE, rowsOf, sheet, type File } from "./closing.ts";
import type { Db, Query, Row } from "./db.ts";
import { UserError } from "./errors.ts";
import { id as uuid } from "./hiring.ts";
import { loginKey } from "./token.ts";

/** pending 付款還沒確定、refund 退款處理中、invoice 發票還沒處理完。 */
export type Stuck = "pending" | "refund" | "invoice";
export type View = {
  status: "active" | "suspended"; asked_name: string | null; asked_at: Date | null; due_at: Date | null; stuck: Stuck[]; credits: number; people: number; backup_days: number | null;
  export_id: string | null; export_at: Date | null; export_until: Date | null; export_parts: number | null;
  /** 匯出的前面幾份是公司，其他是應徵者。 */
  export_company: number | null;
};
export type Swept = { deleted: number; waiting: number; failed: number; done: boolean };
const text = (v: unknown) => (typeof v === "string" ? v : null);

const local = globalThis as unknown as { ivMarkKey?: string };
/** 統編比對值用的密鑰。沒設、太短，或和 AUTH_SECRET 一樣都是 null：不能要求刪除，註冊照常。沒有寫死的預設值。 */
export function markKey(env: Record<string, string | undefined> = process.env): string | null {
  const key = env.LEAVE_MARK_KEY?.trim() ?? "";
  if (key.length >= 32 && key !== env.AUTH_SECRET?.trim()) return key;
  // 只有本機開發、沒有接真的資料庫時不用設：每次啟動隨機一把，放在 globalThis（next dev 每個路由各載入一次模組）
  if (!key && env.NODE_ENV === "development" && !env.DATABASE_URL?.trim()) return (local.ivMarkKey ??= randomBytes(32).toString("hex"));
  console.error("[leave] LEAVE_MARK_KEY is missing, too short, or the same as AUTH_SECRET");
  return null;
}
/** 付款與發票留幾年。沒設是 null：還沒定，一律不刪。寫錯就丟錯，不猜。 */
export function keepYears(env: Record<string, string | undefined> = process.env): number | null {
  const v = env.LEAVE_KEEP_YEARS?.trim() ?? "";
  if (!v) return null;
  if (!/^[1-9]\d?$/.test(v) || Number(v) > 50) throw new Error("LEAVE_KEEP_YEARS is not valid");
  return Number(v);
}

/** 登入。leave：從停止使用那一頁來的，停權公司的管理員也可以。 */
export async function signIn(q: Query, email: string, sub: string, leave: boolean): Promise<string | null> {
  const me = (await q("select iv.sign_in($1, $2) as id", [email, sub]))[0]!.id as string | null;
  return me || !leave ? me : (await q("select iv.leave_sign_in($1, $2) as id", [email, sub]))[0]!.id;
}
/** 登入，連同要放進登入 cookie 的 login_key。一定要同一個交易：分開讀的話，剛好在中間解除綁定，舊的 Google 帳號會拿到新的 key。 */
export async function signInKey(q: Query, email: string, sub: string, leave: boolean): Promise<{ me: string; key?: string } | null> {
  const me = await signIn(q, email, sub, leave);
  return me === null ? null : { me, key: await loginKey(q, me) };
}
/** 不是啟用中的管理員，或公司已經開始刪：null。 */
export async function view(q: Query): Promise<View | null> {
  const [r] = await q("select status, asked_name, asked_at, due_at, stuck, credits::int, people::int, backup_days, export_id, export_at, export_until, export_parts, export_company from iv.leave_view()");
  return (r as View | undefined) ?? null;
}
export async function ask(q: Query, name: unknown, key: string | null = markKey()): Promise<Date> {
  if (!key) throw new UserError("unavailable");
  return (await q("select iv.leave_ask($1, $2) as due", [text(name), key]))[0]!.due;
}
export async function cancel(q: Query): Promise<void> { await q("select iv.leave_cancel()"); }
export async function makeExport(q: Query, name: unknown): Promise<{ id: string; parts: number }> {
  const [r] = await q("select id, parts from iv.leave_export($1)", [text(name)]);
  return r as { id: string; parts: number };
}

// ---- 檔案 ----
export const COLUMNS = ["職缺", "應徵者編號", "應徵者", ...ONE];
const KIND: Record<string, string> = { trial: "試用贈送", purchase: "購買", refund: "退回", use: "使用" };
const PAID: Record<string, string> = { pending: "待付款", paid: "已付款", failed: "沒有付成", expired: "逾期", refunding: "退款中", refunded: "已退款" };
const BILL: Record<string, string> = { todo: "還沒開", issued: "已開立", void: "已作廢", allowance: "已折讓", none: "不用開" };
const JOB: Record<string, string> = { draft: "草稿", open: "開放中", closed: "已關閉" };
const yes = (v: unknown) => (v ? "是" : "否");
/** 公司的部分：和人有關的只有成員；每一列前三欄只有職缺會有字。 */
function companyRows(x: Row): string[][] {
  const row = (kind: string, at: string | null, item: string, who: string, body: string, job = "") => [job, "", "", kind, at ?? "", "", item, who, "", body];
  return [
    row("公司", x.at, "公司名稱", "", x.name), row("公司", "", "統一編號", "", x.tax_id ?? ""),
    ...x.members.map((m: Row) => row("成員", m.at, m.email, m.name, `公司管理員：${yes(m.admin)}\n可開職缺：${yes(m.hire)}\n啟用中：${yes(m.active)}`)),
    ...x.jobs.flatMap((j: Row) => [
      // 能力太多時同一個職缺會切成好幾段，職缺那一列只在第一段
      ...(j.more ? [] : [row("職缺", j.at, JOB[j.status] ?? "", "", j.body, j.title)]),
      ...j.team.map((t: Row) => row("職缺成員", "", t.lead ? "負責人" : "面試官", t.name, "", j.title)),
      ...j.skills.map((s: Row) => row("評分標準", "", `第 ${s.version} 版${s.final ? "" : "（草稿）"}：${s.name}`, "", [s.body, ...s.questions.map((v: string) => `題目：${v}`), ...s.levels.map((v: string, i: number) => `${i + 1} 分：${v}`)].join("\n"), j.title))
    ]),
    ...x.notices.map((n: Row) => row("告知", n.at, `第 ${n.version} 版${n.at ? "" : "（草稿）"}`, "", `${n.body}\n備份保留 ${n.days} 天\n聯絡 Email：${n.contact}`)),
    ...x.ledger.map((l: Row) => row("場次", l.at, KIND[l.kind] ?? "其他", "", String(l.amount))),
    ...x.orders.map((o: Row) => row("付款", o.at, o.no, o.by ?? "", [`${o.credits} 場，${o.amount} 元，${PAID[o.status] ?? "其他"}`, `抬頭：${o.buyer ?? ""}`, `統一編號：${o.tax_id ?? ""}`,
      ...(o.paid ? [`付款時間：${o.paid}`] : []), ...(o.refunded ? [`退款時間：${o.refunded}`] : []), ...(o.invoice_status ? [`發票：${o.invoice ?? ""} ${BILL[o.invoice_status] ?? ""}`] : [])].join("\n")))
  ];
}
function personRows({ n, x }: { n: number; x: Row }): string[][] {
  if (x.stopped) return [[x.job, String(n), "", "說明", "", "", "", "", "", "這位應徵者已停用，資料沒有放進來。"]];
  return [...(x.locked ? [["說明", "", "", "", "", "", "匯出的人還沒交出自己的評分，所以評分、AI 評分與決定沒有放進來。"]] : []), ...rowsOf(x)].map((r) => [x.job, String(n), x.name, ...r]);
}
/** 平台一次最多回 4.5 MB。 */
const TOP = 4_200_000;
/** 要在一個交易裡叫：丟錯時下載紀錄也不會留下。 */
export async function exportPart(q: Query, id: unknown, part: unknown): Promise<File> {
  const at = Number(part), one = uuid(id);
  if (!Number.isInteger(at) || at < 1 || at > 100_000) throw new UserError("not_found");
  const rows = (await q("select n, x from iv.leave_part($1, $2)", [one, at])) as { n: number; x: Row }[];
  const [e] = await q("select to_char(export_at at time zone 'Asia/Taipei', 'YYYY-MM-DD') as day, export_parts as parts from iv.leave_view() where export_id = $1", [one]);
  // 重新產生過，舊的那一次就不給：查不到它共幾份，而且新舊兩次分法不同，混在一起會漏人
  if (!e) throw new UserError("not_found");
  const body = sheet(COLUMNS, at === 1 ? companyRows(rows[0]!.x) : rows.flatMap((r) => (r.n === 0 ? companyRows(r.x) : personRows(r))));
  // 產生之後多了很多，平台會送不出去：說清楚，不要默默失敗。看真的寫出來多大，不看原始資料：已停用、欠分的人原始資料大，檔案很小
  if (Buffer.byteLength(body) > TOP) throw new UserError("export_changed");
  return { name: `公司資料-${e.day}-第${at}份-共${e.parts}份.csv`, type: "text/csv; charset=utf-8", body };
}

// ---- 到期真的刪 ----
/** 一批最多 25 秒，過了 150 秒就不再開新的一批：加起來最多 175 秒，加上寄錯誤通知的 15 秒，還在排程那個路由的 maxDuration（200 秒）以內。 */
const BATCH = "25s", ALL = 150_000;
/** on 的每個交易都已經是 iv_job（core/db.ts 的 jobDb）。一批一個交易；斷掉或時間到時，做好的都還在，下次接著做。 */
export async function sweep(on: Db, years: number | null = keepYears(), clock: () => number = Date.now): Promise<Swept> {
  const sum: Swept = { deleted: 0, waiting: 0, failed: 0, done: false }, start = clock();
  let codes: string[] = [];
  // 不限批數：50 萬筆稽核的公司一家就要將近 80 批。每一批都有進度或記下刪不動，不會空轉；時間到就停
  while (!sum.done && clock() - start < ALL) {
    const [r] = await on.tx(async (q) => {
      // 函式自己設不了：太慢的那一家會被資料庫停下來、記下代碼，下一批做別家
      await q("select set_config('statement_timeout', $1, true)", [BATCH]);
      return q("select deleted, waiting, failed, more, codes from iv.leave_run(200, $1)", [years]);
    });
    sum.deleted += r!.deleted; sum.waiting = r!.waiting; sum.failed = r!.failed; sum.done = !r!.more; codes = r!.codes;
  }
  // 只有數字與 SQLSTATE：刪不動時要看得出是等鎖、太慢還是別的
  const line = JSON.stringify({ ...sum, codes });
  if (sum.done && !sum.failed) console.info("[leave]", line); else console.error("[leave]", line);
  return sum;
}
