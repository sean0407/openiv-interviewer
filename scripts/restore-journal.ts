// 不隨資料庫還原的紀錄：一行一筆 JSON，只有種類、編號、時間。約定見 tests/ops/RESTORE.md。
// 每一行帶前一行的雜湊，中間被改、被拿掉都看得出來；最後面少掉的，會變成「記到的時間」比較早。
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import type { Db } from "../core/db.ts";

/** 這些做了就不會變回來；從資料庫消失只代表那個人被刪了。 */
const FOREVER = ["deleted", "closed", "disabled", "invite", "request", "refunded"];
const KINDS = [...FOREVER, "withdrawn", "company", "member", "member_ops", "not_admin", "not_hire", "job", "not_lead", "assignment", "refunding"];
export type Fact = { kind: string; id: string; at: string };
export type Mark = { audit: string; audit_at: string };
export type Journal = {
  facts: Fact[];
  /** 這個時間以前提交的都記到了；一次都沒記完是 null */
  covered: string | null;
  marks: Mark[]; damaged: boolean; n: number; h: string;
};
const digest = (before: string, body: object) => createHash("sha256").update(before + JSON.stringify(body)).digest("hex");
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;

/** 檔案不在是 null。壞掉的只回壞掉以前的內容。 */
export function readJournal(file: string): Journal | null {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as { code?: string }).code === "ENOENT") return null; throw e; }
  const on = new Map<string, Fact>(), j: Journal = { facts: [], covered: null, marks: [], damaged: false, n: 0, h: "" }, lines = text.split("\n");
  // 最後一定是換行；不是的話那一行沒寫完
  if (lines.pop() !== "" || !lines.length) j.damaged = true;
  for (const line of lines) {
    try {
      const { h, ...x } = JSON.parse(line) as Record<string, any>;
      if (x.n !== j.n + 1 || h !== digest(j.h, x) || !TIME.test(x.at)) throw new Error();
      if (x.k === "seen" || x.k === "restored") {
        j.marks.push({ audit: x.audit, audit_at: x.audit_at });
        if (x.k === "seen") j.covered = x.at;
      } else {
        if (!KINDS.includes(x.k)) throw new Error();
        if (x.on) on.set(`${x.k} ${x.id}`, { kind: x.k, id: x.id, at: x.at }); else on.delete(`${x.k} ${x.id}`);
      }
      j.n = x.n; j.h = h;
    } catch { j.damaged = true; break; }
  }
  j.facts = [...on.values()];
  return j;
}

type Line = { at: string; k: string } & Record<string, unknown>;
/** 一次寫完並確定寫進硬碟才算。 */
function append(file: string, j: Pick<Journal, "n" | "h">, lines: Line[], fresh: boolean) {
  let { n, h } = j;
  const text = lines.map((x) => { const body = { n: ++n, ...x }; h = digest(h, body); return `${JSON.stringify({ ...body, h })}\n`; }).join("");
  const f = openSync(file, fresh ? "ax" : "a", 0o600);
  try { writeSync(f, text); fsyncSync(f); } finally { closeSync(f); }
}
export const appendRestored = (file: string, j: Journal, mark: Mark & { now: string }) =>
  append(file, j, [{ at: mark.now, k: "restored", audit: mark.audit, audit_at: mark.audit_at }], false);

/** 把資料庫現在的決定補進檔案，回傳新增幾行。任何不對都丟錯，不會自己開新檔、不會自己修。on 是只屬於 iv_journal 的連線。 */
export async function journal(on: Db, file: string, fresh = false): Promise<{ added: number; covered: string }> {
  return on.tx(async (q) => {
    await q("set transaction isolation level repeatable read, read only");
    if (!(await q("select pg_try_advisory_xact_lock(hashtext('iv_restore.journal')) as ok"))[0]!.ok) throw new Error("journal_busy");
    const m = (await q("select * from iv_restore.mark()"))[0] as Mark & { now: string; closed: boolean };
    if (m.closed) throw new Error("site_closed");
    const old = readJournal(file);
    if (fresh ? old : !old) throw new Error(fresh ? "journal_exists" : "journal_missing");
    if (old?.damaged) throw new Error("journal_damaged");
    const last = old?.marks.at(-1);
    // 資料庫比紀錄舊：還原過卻沒有補做。接著記的話，會把之前的決定當成取消了
    if (last && last.audit !== "0" && !(await q("select iv_restore.known($1::jsonb) as ok", [JSON.stringify([last])]))[0]!.ok) throw new Error("database_went_back");
    const now = (await q("select kind, id, at from iv_restore.facts() order by at, kind, id")) as Fact[];
    for (const x of now) if (!KINDS.includes(x.kind) || !/^[0-9A-Za-z:_-]{1,120}$/.test(x.id) || !TIME.test(x.at)) throw new Error("journal_refused");
    const key = (x: Fact) => `${x.kind} ${x.id}`, had = new Set(old?.facts.map(key)), have = new Set(now.map(key));
    const lines: Line[] = [
      ...now.filter((x) => !had.has(key(x))).map((x) => ({ at: x.at, k: x.kind, id: x.id, on: true })),
      ...(old?.facts ?? []).filter((x) => !have.has(key(x)) && !FOREVER.includes(x.kind)).map((x) => ({ at: m.now, k: x.kind, id: x.id, on: false })),
      { at: m.now, k: "seen", audit: m.audit, audit_at: m.audit_at }
    ];
    append(file, old ?? { n: 0, h: "" }, lines, fresh);
    return { added: lines.length - 1, covered: m.now };
  });
}
