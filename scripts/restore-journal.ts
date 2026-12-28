// 不隨資料庫還原的紀錄：一行一筆 JSON，只有種類、編號、時間。約定見 tests/ops/RESTORE.md。
// 每一行帶前一行的雜湊，中間被改、被拿掉都看得出來；最後面少掉的，會變成「記到的時間」比較早。
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, copyFileSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Db } from "../core/db.ts";

/** install 裝的那一份，和它的雜湊；雜湊寫在 schema iv_restore 的註解。 */
export const SETUP = readFileSync(new URL("./restore.sql", import.meta.url), "utf8"), SETUP_HASH = createHash("sha256").update(SETUP).digest("hex");

/** 公司停止使用：編號是公司、哪一次要求、那一次的到期日。同一次要求後面的蓋過前面的，見 restore.ts 的 leaving()。 */
export const LEAVE = ["leave_asked", "leave_canceled", "leave_deleted"];
/** 公司開始刪之後才收到的錢，和人怎麼處理的。 */
export const GONE = ["gone_paid", "gone_refunded", "gone_kept"];
/** 這些做了就不會變回來；從資料庫消失只代表那個人或那家公司被刪了，或（unbound）同一個人又解除了一次。 */
const FOREVER = ["deleted", "closed", "disabled", "ended", "invite", "request", "unbound", "refunded", ...LEAVE, ...GONE];
export const KINDS = [...FOREVER, "withdrawn", "job_closed", "company", "member", "member_ops", "not_admin", "not_hire", "job", "not_lead", "assignment", "tax_lost", "refunding"];
/** at 是資料庫說的時間。seen 是記到它的那一次，所以最晚那時已經寫進資料庫；還沒記完的是 null。 */
export type Fact = { kind: string; id: string; at: string; seen: string | null };
export type Gap = { at: string; from: string | null; why: string; old?: string; unread?: true };
export type Mark = { audit: string; audit_at: string };
export type Journal = {
  /** 現在算數的 */
  facts: Fact[];
  /** 每一次收緊（on）與放寬，照順序 */
  changes: (Fact & { on: boolean; /** 補做、開放之後第一次記到的：那時沒處理完的，也會變成不算數 */ redone?: true })[];
  /** 這個時間以前提交的都記到了；一次都沒記完是 null */
  covered: string | null;
  marks: Mark[];
  /** 補做完寫回來的每一次，見 bookOf() */
  restored: string[];
  /** 換過檔案的地方：從哪裡到哪裡是接起來的。old 是舊檔的雜湊；unread：舊檔有一段讀不到，裡面可能還有更早的缺口 */
  gaps: Gap[];
  /** torn：前面都對，只有最後一行沒寫完 */
  damaged: boolean; torn: boolean;
  /** 沒壞的那一段原文 */
  good: string; n: number; h: string;
};
const digest = (before: string, body: object) => createHash("sha256").update(before + JSON.stringify(body)).digest("hex");
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
/** 認得出是哪一次補做：那個交易的時間，和當時最後一筆稽核。 */
export const bookOf = (x: Mark & { now: string }) => [x.now, x.audit, x.audit_at].join(" ");
export const keyOf = (x: { kind: string; id: string }) => `${x.kind}:${x.id}`;

/** 檔案不在是 null。壞掉的只回壞掉以前的內容。 */
export function readJournal(file: string): Journal | null {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as { code?: string }).code === "ENOENT") return null; throw e; }
  const on = new Map<string, Fact>(), j: Journal = { facts: [], changes: [], covered: null, marks: [], restored: [], gaps: [], damaged: false, torn: false, good: "", n: 0, h: "" }, lines = text.split("\n");
  // 最後一定是換行；不是的話那一行沒寫完
  const rest = lines.pop()!;
  let batch: Fact[] = [], redone = false;
  for (const line of lines) {
    try {
      const { h, ...x } = JSON.parse(line) as Record<string, any>;
      if (x.n !== j.n + 1 || h !== digest(j.h, x) || !TIME.test(x.at)) throw new Error();
      if (x.k === "gap") {
        j.gaps.push({ at: x.at, from: x.from, why: x.why, old: x.old, ...(x.unread === true && { unread: true }) });
        if (x.audit) j.marks.push({ audit: x.audit, audit_at: x.audit_at });
      } else if (x.k === "seen" || x.k === "restored") {
        j.marks.push({ audit: x.audit, audit_at: x.audit_at });
        for (const y of batch) y.seen = x.at;
        batch = [];
        if (x.k === "seen") j.covered = x.at; else j.restored.push(bookOf({ now: x.at, audit: x.audit, audit_at: x.audit_at }));
        redone = x.k === "restored";
      } else {
        if (!KINDS.includes(x.k)) throw new Error();
        const y = { kind: x.k, id: x.id, at: x.at, seen: null, on: x.on === true, ...(redone && { redone }) };
        j.changes.push(y); batch.push(y);
        if (y.on) on.set(keyOf(y), y); else on.delete(keyOf(y));
      }
      j.n = x.n; j.h = h; j.good += `${line}\n`;
    } catch { j.damaged = true; break; }
  }
  j.torn = !j.damaged && rest !== "" && j.n > 0;
  if (rest !== "" || !lines.length) j.damaged = true;
  j.facts = [...on.values()];
  return j;
}

/**
 * damaged 之後的不能全信。sure：那之前就決定的。ask：那之後才有的，要有人決定（undone：後來又被放寬）。ignored：那之前決定、之後被放寬的，放寬不採信。
 * 用「記到的時間」分，不用資料庫說的時間：出錯的腳本可以亂填時間。跨在兩邊的那一次算之後。damaged 是 null 代表沒有誤操作，照最後的樣子。
 */
export function split(j: Journal, damaged: Date | null): { sure: Fact[]; ask: (Fact & { undone?: boolean })[]; ignored: Fact[] } {
  if (!damaged) return { sure: j.facts, ask: [], ignored: [] };
  const sure = new Map<string, Fact>(), ask = new Map<string, Fact & { undone?: boolean }>(), ignored = new Map<string, Fact>();
  for (const { on, redone: _, ...x } of j.changes) {
    const key = keyOf(x), had = sure.get(key), asked = ask.get(key);
    if (x.seen && Date.parse(x.seen) <= damaged.getTime()) { if (on) sure.set(key, x); else sure.delete(key); }
    else if (on) { if (!had && !asked) ask.set(key, x); }
    else if (had) ignored.set(key, had);
    else if (asked) asked.undone = true;
  }
  return { sure: [...sure.values()], ask: [...ask.values()], ignored: [...ignored.values()] };
}

/** 錢已經動了，不看從什麼時候開始壞，也不能選。 */
export const MONEY = ["refunded", "refunding"];
/** refunds：這一次退款在紀錄裡的時間（開始退、退完），只拿來認是哪一次，不比先後。off：後來說不退了，是哪一次記到的；redone 是補做、開放之後才變的 */
export type Money = { id: string; kind: string; at: string; refunds: string[]; off: { at: string; redone: boolean } | null };
/** 每一張退過款的訂單，最後一次記到的那一筆。 */
export function money(j: Journal): Money[] {
  const last = new Map<string, Money>();
  for (const x of j.changes) {
    if (!MONEY.includes(x.kind)) continue;
    const was = last.get(x.id);
    if (x.on) last.set(x.id, { id: x.id, kind: x.kind, at: x.at, refunds: [...(x.kind === "refunded" && was?.kind === "refunding" && !was.off ? was.refunds : []), x.at], off: null });
    // 退完的不會變回來：不算數只代表那時的資料庫沒有處理完
    else if (x.kind === "refunding" && was?.kind === x.kind) was.off = { at: x.at, redone: !!x.redone };
  }
  return [...last.values()];
}

type Line = { at: string; k: string } & Record<string, unknown>;
const render = ({ n, h }: Pick<Journal, "n" | "h">, lines: Line[]) => lines.map((x) => { const body = { n: ++n, ...x }; h = digest(h, body); return `${JSON.stringify({ ...body, h })}\n`; }).join("");
/** 一次寫完並確定寫進硬碟才算。 */
function put(file: string, text: string, flag: "a" | "ax" | "w") {
  const f = openSync(file, flag, 0o600);
  try { for (let b = Buffer.from(text); b.length;) b = b.subarray(writeSync(f, b)); fsyncSync(f); } finally { closeSync(f); }
}
const sync = (path: string) => { const f = openSync(path, "r"); try { fsyncSync(f); } finally { closeSync(f); } };
const holds = (j: Journal, x: Fact) => j.facts.some((y) => keyOf(y) === keyOf(x));
/** 每次都不同名：兩個同時寫，也不會換上別人寫到一半的。 */
const beside = (file: string, end: string) => `${file}.${randomBytes(6).toString("hex")}.${end}`;
/** 這台電腦這次開機的時間；重新開機之後，同一個程序編號就不是同一個程序。 */
const boot = () => Math.round(Date.now() / 1000 - uptime());
function alive(text: string): boolean {
  try {
    const x = JSON.parse(text) as { pid: number; host: string; boot: number };
    if (x.host !== hostname()) return true; // 別台電腦的看不出來，不能搶
    if (Math.abs(x.boot - boot()) > 120) return false;
    process.kill(x.pid, 0);
    return true;
  } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}
/**
 * 一個紀錄檔同時只有一個人在寫：從讀到改名完都占著，journal 與補做用同一把。資料庫的鎖管不到：補做連的是另一個資料庫。
 * 斷電或被強制停掉留下的，看得出那個程序已經不在就接手，順便清掉沒換上去的暫存檔。回傳放開的函式。
 */
export function lock(file: string): () => void {
  const at = `${file}.lock`, mine = beside(file, "lock"), me = JSON.stringify({ pid: process.pid, host: hostname(), boot: boot(), id: basename(mine) });
  try { put(mine, me, "ax"); } catch (e) {
    const code = (e as { code?: string }).code;
    throw code === "ENOENT" ? new Error("journal_missing") : code === "EACCES" || code === "EPERM" || code === "EROFS" ? new Error("journal_readonly") : e;
  }
  const read = (path: string) => { try { return readFileSync(path, "utf8"); } catch (e) { if ((e as { code?: string }).code === "ENOENT") return null; throw e; } };
  try {
    for (;;) {
      try { linkSync(mine, at); break; } catch (e) { if ((e as { code?: string }).code !== "EEXIST") throw e; }
      const had = read(at);
      if (had === null) continue;
      if (alive(had)) throw Object.assign(new Error("journal_busy"), { lock: `${at}：${had.slice(0, 300)}` });
      // 先搬開再看一次：搬到的如果是別人剛接手的，放回去
      const aside = beside(file, "lock");
      try { renameSync(at, aside); } catch (e) { if ((e as { code?: string }).code === "ENOENT") continue; throw e; }
      const same = read(aside) === had;
      if (!same) try { linkSync(aside, at); } catch { /* 又有人占了 */ }
      rmSync(aside, { force: true });
      if (!same) throw new Error("journal_busy");
    }
  } finally { rmSync(mine, { force: true }); }
  const left = new RegExp(`^${basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f]{12}\\.next$`);
  for (const x of readdirSync(dirname(file))) if (left.test(x)) rmSync(join(dirname(file), x), { force: true });
  return () => { if (read(at) === me) rmSync(at, { force: true }); };
}
/** 補做要寫回去，所以動資料庫之前先看寫不寫得了。封存的舊檔是唯讀。 */
export function writable(file: string): void {
  try { accessSync(file, constants.W_OK); accessSync(dirname(file), constants.W_OK); } catch { throw new Error("journal_readonly"); }
}
/**
 * 補做完接著記，連同和紀錄不一樣的決定。不記的話，說過不做的，下一次出事又會被當成要補。
 * 整份先寫成暫存檔（資料庫提交之前），done() 才換上去：寫不了就不提交；斷電時是舊的或新的那一份，不會有半行。叫的人要先 lock()，放到 done() 之後。
 */
export function writeRestored(file: string, j: Journal, mark: Mark & { now: string }, yes: Fact[], no: Fact[]): { done: () => void; drop: () => void } {
  const next = beside(file, "next"), drop = () => rmSync(next, { force: true });
  if (readFileSync(file, "utf8") !== j.good) throw new Error("journal_busy");
  try {
    put(next, j.good + render(j, [...yes.filter((x) => !holds(j, x)).map((x) => ({ at: x.at, k: x.kind, id: x.id, on: true })), ...no.filter((x) => holds(j, x)).map((x) => ({ at: mark.now, k: x.kind, id: x.id, on: false })), { at: mark.now, k: "restored", audit: mark.audit, audit_at: mark.audit_at }]), "ax");
  } catch (e) { drop(); throw e; }
  return { done: () => { renameSync(next, file); sync(dirname(file)); }, drop };
}

/** 舊檔原封不動另存（唯讀），確定寫好了才換上新的；中途斷電，原本的檔名一直都在。回傳舊檔的新名字。 */
function swap(file: string, text: string, now: string): string {
  const old = `${file}.${now.replace(/[-:.]/g, "")}.old`, next = beside(file, "next");
  put(next, text, "ax");
  copyFileSync(file, old, constants.COPYFILE_EXCL);
  chmodSync(old, 0o400);
  sync(old);
  renameSync(next, file);
  sync(dirname(file));
  return basename(old);
}

/** new：第一次。resume：最後一行沒寫完，封存舊檔後接著記。restart：中間壞了或接不上，封存舊檔、開新檔。 */
export type How = "new" | "resume" | "restart";
/** 把資料庫現在的決定補進檔案，回傳新增幾行。任何不對都丟錯：沒有說 how，就不會自己開新檔、不會自己修。on 是只屬於 iv_journal 的連線。 */
export async function journal(on: Db, file: string, how?: How): Promise<{ added: number; covered: string; archived: string | null }> {
  const free = lock(file);
  try { return await write(on, file, how); } finally { free(); }
}
async function write(on: Db, file: string, how?: How) {
  return on.tx(async (q) => {
    await q("set transaction isolation level repeatable read, read only");
    if (!(await q("select pg_try_advisory_xact_lock(hashtext('iv_restore.journal')) as ok"))[0]!.ok) throw new Error("journal_busy");
    // 裝的是別的版本：可能少記一種，寧可停下來
    if ((await q("select obj_description(to_regnamespace('iv_restore'), 'pg_namespace') as v"))[0]!.v !== SETUP_HASH) throw new Error("old_install");
    const m = (await q("select * from iv_restore.mark()"))[0] as Mark & { now: string; closed: boolean; redone: string | null };
    if (m.closed) throw new Error("site_closed");
    const old = readJournal(file), known = async (x: Mark) => (await q("select iv_restore.known($1::jsonb, true) as ok", [JSON.stringify([x])]))[0]!.ok as boolean;
    if (how === "new" ? old : !old) throw new Error(how === "new" ? "journal_exists" : "journal_missing");
    if (!how && old!.damaged) throw new Error(old!.torn ? "journal_torn" : "journal_damaged");
    // 資料庫比紀錄舊：還原過卻沒有補做。接著記的話，會把之前的決定當成取消了。補做並開放過的可以換檔，因為有人看過了
    const last = old?.marks.at(-1), fits = !last || last.audit === "0" || (await known(last)), redone = !!m.redone && m.redone > (old?.covered ?? "");
    if (!fits && !redone) throw new Error("database_went_back");
    if (!fits && !how) throw new Error("journal_apart");
    if ((how === "resume" && !old!.torn) || (how === "restart" && fits && (!old!.damaged || old!.torn))) throw new Error("journal_fine");
    const now = (await q("select kind, id, at from iv_restore.facts() order by at, kind, id")) as Fact[];
    for (const x of now) if (!KINDS.includes(x.kind) || !/^[0-9A-Za-z:_-]{1,120}$/.test(x.id) || !TIME.test(x.at)) throw new Error("journal_refused");
    const base = how === "restart" || !old ? { n: 0, h: "", facts: [] } : old, had = new Map(base.facts.map((x) => [keyOf(x), x.at])), have = new Set(now.map(keyOf));
    const lines: Line[] = [
      // 退款的時間變了，是中間結掉過、又退了一次：要記新的時間，補做才分得出和人工決定的先後
      ...now.filter((x) => !had.has(keyOf(x)) || (MONEY.includes(x.kind) && had.get(keyOf(x)) !== x.at)).map((x) => ({ at: x.at, k: x.kind, id: x.id, on: true })),
      // 補做後第一次記，以補做好的資料庫為準：決定不做的才會拿掉。刪完的公司要真的有人說不刪（記成取消）才拿掉
      ...base.facts.filter((x) => !have.has(keyOf(x)) && (redone ? x.kind !== "leave_deleted" || have.has(`leave_canceled:${x.id}`) : !FOREVER.includes(x.kind))).map((x) => ({ at: m.now, k: x.kind, id: x.id, on: false })),
      { at: m.now, k: "seen", audit: m.audit, audit_at: m.audit_at }
    ], done = { added: lines.length - 1, covered: m.now };
    if (!old || !how) { put(file, render(base, lines), old ? "a" : "ax"); return { ...done, archived: null }; }
    // 帶著舊檔最早的那個記號，之後才認得出是同一個網站
    const first = how === "restart" ? old.marks[0] : undefined, mark = first && (await known(first)) ? first : {};
    const gap = { at: m.now, k: "gap", why: how, from: old.covered, old: createHash("sha256").update(readFileSync(file)).digest("hex"), ...(how === "restart" && old.damaged && { unread: true }), ...mark };
    // 更早的缺口還沒有人確認過，要跟著走；讀不到的那一段有沒有，只能說不知道
    const before = how === "restart" ? old.gaps.map((g) => ({ k: "gap", ...g })) : [];
    return { ...done, archived: swap(file, (how === "resume" ? old.good : "") + render(base, [...before, gap, ...lines]), m.now) };
  });
}
