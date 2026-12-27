// 錯誤通知：只有固定代碼、次數、時間、訂單編號，沒有錯誤內容。約定見 CONTRACT.md「營運工具」。
// 這裡出錯只印 [alert] 與固定的字，不能叫 codeOf() 或 tell()，不然會一直繞。
import { as, db, type Db, type Query } from "./db.ts";

export type Mail = { to: string; subject: string; text: string };
/** 寄送服務。沒寄成就丟錯。之後選好服務，寫一個新的實作，在 current() 接上。 */
export type Sender = { send(m: Mail): Promise<void> };
/** wait：等寄送或資料庫最久幾毫秒，預設 5 秒。 */
export type Alerts = { to: string | null; sender: Sender | null; on: Db; now: () => number; wait?: number };
type Item = { code: string; count: number; first_at: Date; last_at: Date; orders: string[] };

const SAY: Record<string, string> = {
  db_down: "連不上資料庫",
  db_error: "資料庫或程式出錯，使用者看到「暫時無法使用」",
  page_error: "有一頁打不開",
  ai_failed: "AI 沒有給出能用的回覆",
  ai_usage_lost: "有 AI 費用沒有記到",
  mail_failed: "驗證信沒有寄出",
  pay_config: "收款設定缺少或寫錯",
  pay_error: "付款、退款或發票有一步沒有成功",
  pay_stuck: "退款或發票卡住，要人處理",
  sweep_stopped: "付款的排程停了，現在不能下單",
  other: "其他錯誤"
};
const HOUR = 3600_000, RETRY = 5 * 60_000;
const broken = (what: string) => console.error("[alert]", what);

/** 測試用的寄送替身。 */
export function fakeSender(): Sender & { mails: Mail[]; mode: "ok" | "fail" | "hang" } {
  const box: Sender & { mails: Mail[]; mode: "ok" | "fail" | "hang" } = {
    mails: [], mode: "ok",
    send: async (m) => {
      if (box.mode === "hang") await new Promise(() => {});
      if (box.mode === "fail") throw new Error("fake sender is off");
      box.mails.push(m);
    }
  };
  return box;
}
/** 只讀 ALERT_TO，只收一個信箱。wrong 只說變數名稱，不帶值。 */
export function setup(env: Record<string, string | undefined>): { to: string | null; wrong: string | null } {
  const to = env.ALERT_TO?.trim();
  if (!to) return { to: null, wrong: null };
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to) ? { to, wrong: null } : { to: null, wrong: "ALERT_TO is invalid" };
}

// next 會把模組載入好幾份，狀態放在 globalThis 才是同一份
type Memo = Item & { sent: number; tried: number };
const kept = globalThis as unknown as { ivAlerts?: Alerts | null; ivAlertMemory?: Map<string, Memo>; ivAlertBusy?: Set<Promise<void>>; ivTell?: typeof tell };
const memory = (): Map<string, Memo> => (kept.ivAlertMemory ??= new Map());
const busy = (): Set<Promise<void>> => (kept.ivAlertBusy ??= new Set());
/** 測試用；null 回到預設。 */
export function use(a: Alerts | null): void {
  kept.ivAlerts = a;
  memory().clear();
}
function current(): Alerts | null {
  if (kept.ivAlerts) return kept.ivAlerts;
  if (process.env.NODE_ENV !== "production") return null;
  const { to, wrong } = setup(process.env);
  if (wrong) broken(wrong);
  return { to, sender: null, on: { tx: async (run) => (await db()).tx(run), end: async () => {} }, now: Date.now };
}

const time = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short", timeStyle: "medium" }).format(d);
const letter = (to: string, list: Item[]): Mail => ({
  to,
  subject: `面試官網站有錯誤：${list.map((x) => `${x.code} ${x.count} 次`).join("、")}`,
  text: list.map((x) => [`${SAY[x.code] ?? SAY.other}（${x.code}）`, `次數：${x.count}`, `第一次：${time(x.first_at)}`, `最後一次：${time(x.last_at)}`,
    ...(x.orders.length ? [`訂單編號：${x.orders.join("、")}`] : [])].join("\n")).join("\n\n")
});

async function inTime<T>(work: Promise<T>, wait: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, late) => { timer = setTimeout(late, wait, new Error("timeout")); })]);
  } finally { clearTimeout(timer); }
}
const waitOf = (a: Alerts) => a.wait ?? 5000;
const run = <T>(a: Alerts, f: (q: Query) => Promise<T>) => inTime(as({ me: null, tenant: null }, f, a.on), waitOf(a));
async function post(a: Alerts, list: Item[]): Promise<boolean> {
  try {
    await inTime(a.sender!.send(letter(a.to!, list)), waitOf(a));
    return true;
  } catch {
    broken("not sent");
    return false;
  }
}

/** 領出資料庫裡該寄的，寄一封。沒寄成就不叫 alert_sent，次數留著，5 分鐘後領得到。 */
async function deliver(a: Alerts) {
  if (!a.to || !a.sender) return;
  const list = (await run(a, (q) => q("select code, count, first_at, last_at, orders from iv.alert_take($1)", [new Date(a.now())]))) as Item[];
  if (!list.length || !(await post(a, list))) return;
  await run(a, async (q) => { for (const x of list) await q("select iv.alert_sent($1, $2, $3, $4)", [x.code, x.count, x.orders, new Date(a.now())]); });
}
/** 資料庫記不了的時候記在記憶體，另外算一次 db_down。 */
function remember(a: Alerts, code: string, order: string | null) {
  const at = new Date(a.now());
  for (const c of new Set([code, "db_down"])) {
    const x = memory().get(c) ?? { code: c, count: 0, first_at: at, last_at: at, orders: [], sent: -Infinity, tried: -Infinity };
    if (!x.count) x.first_at = at;
    x.count += 1;
    x.last_at = at;
    if (c === code && order && !x.orders.includes(order) && x.orders.length < 20) x.orders.push(order);
    memory().set(c, x);
  }
}
/** 和資料庫裡的同一套規則：一小時最多一封，沒寄成的 5 分鐘後再試，寄的時候又發生的留到下一次。 */
async function deliverRemembered(a: Alerts) {
  const now = a.now(), due = [...memory().values()].filter((x) => x.count > 0 && x.sent <= now - HOUR && x.tried <= now - RETRY);
  if (!due.length || !a.to || !a.sender) return;
  const list = due.map((x) => ({ ...x, orders: [...x.orders] }));
  for (const x of due) x.tried = now;
  if (!(await post(a, list))) return;
  for (const [i, x] of due.entries()) Object.assign(x, { sent: now, tried: -Infinity, count: x.count - list[i]!.count, first_at: x.last_at, orders: x.orders.filter((o) => !list[i]!.orders.includes(o)) });
}

async function record(given: string, trade_no: unknown) {
  try {
    const a = current();
    if (!a) return;
    const code = Object.hasOwn(SAY, given) ? given : "other", order = typeof trade_no === "string" && /^IV[0-9A-F]{18}$/.test(trade_no) ? trade_no : null;
    let due: boolean;
    try {
      due = (await run(a, (q) => q("select iv.alert_add($1, $2, $3) as due", [code, order, new Date(a.now())])))[0]!.due as boolean;
    } catch {
      remember(a, code, order);
      return await deliverRemembered(a);
    }
    if (due) await deliver(a);
  } catch { broken("failed"); }
}
/** 記一次，該寄就寄。永遠不丟錯；網站的程式不要等它，寄送卡住時使用者才不用跟著等。 */
export function tell(code: string, trade_no?: string): Promise<void> {
  const job = record(code, trade_no);
  busy().add(job);
  void job.finally(() => busy().delete(job));
  return job;
}
/** 排程叫：把等著的寄出去，包括剛剛才發生的。不丟錯，最多等 3 倍的 wait。 */
export async function flush(): Promise<void> {
  try {
    const a = current();
    if (!a) return;
    await inTime((async () => {
      await idle();
      try { await deliver(a); } catch { broken("failed"); }
      await deliverRemembered(a);
    })(), 3 * waitOf(a));
  } catch { broken("failed"); }
}
/** 所有還沒做完的 tell 都做完。 */
export async function idle(): Promise<void> {
  while (busy().size) await Promise.all(busy());
}

// core/errors.ts 在瀏覽器也會載入，不能引用這裡，所以由這裡登記給 codeOf() 叫
kept.ivTell = tell;
