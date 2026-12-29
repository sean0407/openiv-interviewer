// 錯誤通知：只有固定代碼、次數、時間、訂單編號，沒有錯誤內容。約定見 CONTRACT.md「營運工具」。
// 這裡出錯只印 [alert] 與固定的字，不能叫 codeOf() 或 tell()，不然會一直繞。
import { randomUUID } from "node:crypto";
import { after } from "next/server.js"; // 有副檔名，不經過打包的檢查也載入得到
import { as, db, type Db, type Query } from "./db.ts";
import { mailbox, mailService, type Mail } from "./mail.ts";

export type { Mail };
/** 寄送服務。沒寄成就丟錯。真的服務在 mail.ts，由 current() 接上。 */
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
  pay_deleted: "公司已經刪了才收到錢，要人決定退款或收下",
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
  const to = mailbox(env.ALERT_TO);
  return { to, wrong: to || !env.ALERT_TO?.trim() ? null : "ALERT_TO is invalid" };
}

// next 會把模組載入好幾份，狀態放在 globalThis 才是同一份
/** told：哪一次寄出的時間已經寫進資料庫。 */
type Memo = Item & { sent: number; tried: number; told: number };
/** 正要寫進資料庫的一批。沒寫成、或不確定有沒有寫成，都留著用同一個編號再送，資料庫認得就不會多加；fresh 是還沒算過 db_down 的筆數。mailed：這一項已經從記憶體寄出，資料庫加過就扣掉、沒加過就不加；是編號，只扣一次。 */
type Batch = { id: string; items: Map<string, Item & { mailed?: string }>; fresh: number };
/** 通知正在用的那條連線。free：做完了，或逾時了；逾時的（stuck）沒有真的結束前還是占著。 */
type Open = { stuck: boolean; free: Promise<void> };
const kept = globalThis as unknown as { ivAlerts?: Alerts | null; ivAlertMemory?: Map<string, Memo>; ivAlertBusy?: Set<Promise<void>>; ivAlertQueue?: Item[]; ivAlertOpen?: Open; ivAlertBatch?: Batch; ivAlertPosting?: boolean; ivTell?: typeof tell };
const memory = (): Map<string, Memo> => (kept.ivAlertMemory ??= new Map());
const busy = (): Set<Promise<void>> => (kept.ivAlertBusy ??= new Set());
/** 等著寫進資料庫的。 */
const queue = (): Item[] => (kept.ivAlertQueue ??= []);
/** 測試用；null 回到預設。 */
export function use(a: Alerts | null): void {
  kept.ivAlerts = a;
  memory().clear();
  kept.ivAlertQueue = kept.ivAlertOpen = kept.ivAlertBatch = kept.ivAlertPosting = undefined;
}
/** 網站啟動時檢查一次（instrumentation.ts）：ALERT_TO 寫錯只記一行，不等到第一次通知。 */
export function checkAlert(): void {
  const { wrong } = setup(process.env);
  if (wrong && process.env.NODE_ENV === "production") broken(wrong);
}
function current(): Alerts | null {
  if (kept.ivAlerts) return kept.ivAlerts;
  if (process.env.NODE_ENV !== "production") return null;
  const { to, wrong } = setup(process.env);
  if (wrong) broken(wrong);
  return { to, sender: mailService(), on: { tx: async (run) => (await db()).tx(run), end: async () => {} }, now: Date.now };
}

const time = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short", timeStyle: "medium" }).format(d);
const letter = (to: string, list: Item[]): Mail => ({
  to,
  subject: `OpenSaid 網站有錯誤：${list.map((x) => `${x.code} ${x.count} 次`).join("、")}`,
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
/** 一次只用一條連線，別的先等；占用的那一筆卡住了就丟錯，不再開。輪到時 need 說不用了，就不連線、回 null。 */
async function run<T>(a: Alerts, f: (q: Query) => Promise<T>, need = () => true): Promise<T | null> {
  while (kept.ivAlertOpen) {
    if (kept.ivAlertOpen.stuck) throw new Error("stuck");
    await kept.ivAlertOpen.free;
  }
  if (!need()) return null;
  let free!: () => void;
  const mine: Open = { stuck: false, free: new Promise((r) => { free = r; }) };
  kept.ivAlertOpen = mine;
  const work = as({ me: null, tenant: null }, f, a.on), over = () => { if (kept.ivAlertOpen === mine) kept.ivAlertOpen = undefined; free(); };
  void work.then(over, over);
  try { return await inTime(work, waitOf(a)); } catch (e) {
    mine.stuck = true;
    free();
    throw e;
  }
}
/** 兩台互相卡住、被資料庫取消的：沒有寫進去，也不是資料庫壞掉。 */
const clash = (e: unknown) => /^40(001|P01)$/.test(String((e as { code?: unknown })?.code));
async function again<T>(f: () => Promise<T>): Promise<T> {
  for (let left = 2; ; left--) try { return await f(); } catch (e) { if (!clash(e) || !left) throw e; }
}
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
  list.sort(byCode);
  await again(() => run(a, async (q) => { for (const x of list) await q("select iv.alert_sent($1, $2, $3, $4)", [x.code, x.count, x.orders, new Date(a.now())]); }));
}
/** 和資料庫的 "C" 順序一樣；每一台都照同一個順序鎖，才不會互相等。 */
const byCode = (x: Item, y: Item) => (x.code < y.code ? -1 : 1);
/** 兩份合成一份，和資料庫裡的同一套規則。 */
function join(x: Item | undefined, y: Item): Item {
  if (!x?.count) return { code: y.code, count: y.count, first_at: y.first_at, last_at: y.last_at, orders: [...y.orders] };
  if (!y.count) return join(undefined, x);
  return {
    code: x.code, count: x.count + y.count, first_at: x.first_at < y.first_at ? x.first_at : y.first_at, last_at: x.last_at > y.last_at ? x.last_at : y.last_at,
    orders: [...new Set([...x.orders, ...y.orders])].slice(0, 20)
  };
}
/** 記在記憶體。 */
function remember(x: Item) {
  const m = memory().get(x.code);
  memory().set(x.code, { sent: -Infinity, tried: -Infinity, told: -Infinity, ...m, ...join(m, x) });
}
/** 資料庫記不了時從記憶體寄。和資料庫裡的同一套規則：一小時最多一封，沒寄成的 5 分鐘後再試，寄的時候又發生的留到下一次。 */
async function deliverRemembered(a: Alerts) {
  // 有一批正在寫，就等它有結果；不然同一筆會寄一次、又寫進資料庫一次
  if (!a.to || !a.sender || kept.ivAlertPosting || (kept.ivAlertOpen && !kept.ivAlertOpen.stuck)) return;
  const now = a.now(), items = kept.ivAlertBatch?.items;
  const due = [...memory().values()].flatMap((x) => {
    const old = items?.get(x.code), all = join(old?.mailed ? undefined : old, x);
    return all.count > 0 && x.sent <= now - HOUR && x.tried <= now - RETRY ? [{ x, old, all, count: x.count }] : [];
  });
  if (!due.length) return;
  for (const { x } of due) x.tried = now;
  kept.ivAlertPosting = true;
  try {
    if (!(await post(a, due.map((d) => d.all)))) return;
    for (const { x, old, all, count } of due) {
      if (old) old.mailed ??= randomUUID();
      const m = memory().get(x.code);
      if (m) Object.assign(m, { sent: now, tried: -Infinity, count: m.count - count, first_at: m.last_at, orders: m.orders.filter((o) => !all.orders.includes(o)) });
    }
  } finally { kept.ivAlertPosting = false; }
}

/** 下一批：上次沒寫成的那一批；沒有的話，把等著的和記憶體裡的全部收成一批，不管現在該不該寄。 */
function batch(): Batch | undefined {
  if (kept.ivAlertBatch) return kept.ivAlertBatch;
  const items: Batch["items"] = new Map(), fresh = queue().splice(0);
  for (const x of memory().values()) if (x.count > 0 || x.sent > x.told) {
    items.set(x.code, join(undefined, x));
    Object.assign(x, { count: 0, orders: [] });
  }
  for (const x of fresh) items.set(x.code, join(items.get(x.code), x));
  return items.size ? (kept.ivAlertBatch = { id: randomUUID(), items, fresh: fresh.length }) : undefined;
}
/**
 * 寫進資料庫，回傳現在要不要寄。給 mine 的，那一筆有人處理了就好；沒給就全部寫完。
 * 寫不進去的留著，新的那幾筆另外各算一次 db_down。
 */
async function save(a: Alerts, mine?: Item): Promise<boolean> {
  const time = (n: number) => (Number.isFinite(n) ? new Date(n) : null);
  let due = false;
  for (;;) {
    let now: Batch | undefined, sent: [Memo, number][] = [];
    // 記憶體裡的正在寄，寄完才知道要扣多少，先不寫
    const need = () => !kept.ivAlertPosting && !!(now ??= mine && !queue().includes(mine) ? undefined : batch());
    try {
      const got = await again(() => run(a, async (q) => {
        sent = [];
        const items = [...now!.items.values()].sort(byCode).map((x) => {
          const m = memory().get(x.code);
          if (m) sent.push([m, m.sent]);
          return { ...x, sent_at: time(m?.sent ?? -Infinity), trying_at: time(m?.tried ?? -Infinity) };
        });
        return (await q("select iv.alert_add($1, $2, $3) as due", [now!.id, JSON.stringify(items), new Date(a.now())]))[0]!.due as boolean;
      }, need));
      if (got === null) {
        if (kept.ivAlertPosting) for (const x of queue().splice(0)) remember(x);
        return due;
      }
      if (kept.ivAlertBatch === now) kept.ivAlertBatch = undefined;
      for (const [m, at] of sent) m.told = at;
      due ||= got;
    } catch (e) {
      if (clash(e)) return due; // 資料庫好好的，這一批等下一次再寫
      const lost = queue().splice(0), at = new Date(a.now());
      for (const x of lost) remember(x);
      const count = lost.length + (now?.fresh ?? 0);
      if (now) now.fresh = 0;
      // 這一批的也要有一格，寄的時候才算得到
      for (const code of now?.items.keys() ?? []) remember({ code, count: 0, first_at: at, last_at: at, orders: [] });
      if (count) remember({ code: "db_down", count, first_at: at, last_at: at, orders: [] });
      await deliverRemembered(a);
      return false;
    }
  }
}
async function record(given: string, trade_no: unknown) {
  try {
    const a = current();
    if (!a) return;
    const at = new Date(a.now());
    const mine: Item = { code: Object.hasOwn(SAY, given) ? given : "other", count: 1, first_at: at, last_at: at, orders: typeof trade_no === "string" && /^IV[0-9A-F]{18}$/.test(trade_no) ? [trade_no] : [] };
    queue().push(mine);
    if (await save(a, mine)) await deliver(a);
  } catch { broken("failed"); }
}
/** 請平台等這件事做完才停掉程序；回應照樣先送出。不在要求裡（排程腳本、測試）就不用。 */
function hold(job: Promise<void>) {
  try { after(job); } catch {
    // 網址自己丟出來的錯誤，Next 叫 onRequestError 時已經不能用 after()；改用它底下的同一個東西（next/dist/docs 的 after「Platform Support」）
    try {
      (globalThis as any)[Symbol.for("@next/request-context")]?.get?.()?.waitUntil?.(job);
    } catch { broken("not held"); }
  }
}
/** 記一次，該寄就寄。永遠不丟錯；網站的程式不要等它，寄送卡住時使用者才不用跟著等。 */
export function tell(code: string, trade_no?: string): Promise<void> {
  const job = record(code, trade_no);
  busy().add(job);
  void job.finally(() => busy().delete(job));
  hold(job);
  return job;
}
/** 排程叫：把等著的寄出去，包括剛剛才發生的。不丟錯，最多等 3 倍的 wait。 */
export async function flush(): Promise<void> {
  try {
    const a = current();
    if (!a) return;
    await inTime((async () => {
      await idle();
      await save(a);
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
