// closing*.test.ts 與 tests/pages/closing.ts 共用的假資料（全部虛構），與 core/closing.ts 的約定。寫功能的人不能改這個檔。
//
// CONTRACT.md「結案、匯出、刪除」以外、這裡先定下來的（型別在 core/closing.ts）：
//  overview(q)            jobs：我負責的職缺；管理員是全公司的。people 只有我負責的職缺裡：已結案、已停用、有刪除要求，或職缺已結案但人還在進行中的。
//                         順序：有刪除要求的 → 已停用 → 已結案（最後一天早的在前）→ 進行中 → 本人同意留用的在最後；同一組照加入先後。
//  person(q, id)          不是負責人、不存在、亂打的 id 一律 not_found。owing 只列開始過的面試，照姓名；同一個人只列一次。
//  closeCandidates        ids、live 不是陣列或 ids 是空的：refused。id 重複算一位；超過 200 位 too_many_closed。有一位不行就整批不動。
//  deleteCandidate        name 去掉頭尾空白後要一字不差。
//  exportFile             kind 只有 copy、company，其他 refused。看不到的一律 not_found。公司留存檔：我欠分是 own_scores_first，停用是 candidate_disabled。
//                         被拒絕的不留匯出紀錄。
//    copy                 純文字 UTF-8（開頭有 BOM），檔名 應徵者資料副本-<台灣日期>.txt。
//                         有：公司、職缺、姓名、Email、履歷全文、每一筆同意（項目、同意或不同意、時間、告知版本）、每一筆要求與回覆、每場面試的時間與逐字稿（說話者寫「你／面試官／不確定」）。
//                         沒有：任何分數、評分理由、AI 分數、決定、追問、面試官與其他成員的姓名與 Email、內部編號。檔案裡要寫明「評分與決定沒有放在這份檔案」與聯絡 Email。
//    company              CSV UTF-8（開頭有 BOM）、換行 \r\n、每一格都加雙引號，檔名 公司留存檔-<台灣日期>.csv。第一列是 COLUMNS，每一列都是同樣幾欄。
//                         類別是 KINDS 其中之一。有：上面 copy 的內容，加上交過的分數與理由、AI 分數與理由與引用、每一筆決定。
//                         沒有：還沒交的分數（連有草稿都不能說）、追問、連結的 token、內部編號。
//                         每一格拿掉開頭的空白與看不見的字元後，是 = + - @ 或全形 ＝＋－＠，或開頭是 tab、換行的，前面加一個半形單引號。一格最多 30,000 字，超過就分成好幾列，接起來一字不少。
//  sweep(on)              一直叫 iv.closing_run() 到 more 是 false，每次各自一個交易，最多 50 次；沒做完 done 是 false。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as c from "../core/closing.ts";
import type { Db, Query, Who } from "../core/db.ts";
import { decisionKit } from "./decisions-kit.ts";

export const COLUMNS = ["類別", "時間", "面試", "項目", "人", "分數", "內容"];
export const KINDS = ["基本資料", "履歷", "同意", "要求", "逐字稿", "評分", "AI 評分", "決定"];
export const SITE = { closing: "/closing", run: "/closing/sweep" };

const file = (name: string) => join(import.meta.dirname, "closing", name);
export const PROPOSAL = file("db-proposal.sql"), ROLLBACK = file("db-proposal-rollback.sql");
/** 整個檔案當一句執行：網站的連線一次只收一句。 */
export const script = (q: Query, path: string) => q(`do $whole_file$ begin execute $the_text$${readFileSync(path, "utf8")}$the_text$; end $whole_file$`);
/** db/ 裡還沒有 0009 時，先套用提案，檢查才量得到。總控把提案搬進 db/ 之後，這裡什麼都不做。 */
export async function propose(on: Db): Promise<Db> {
  await on.tx(async (q) => {
    if ((await q("select to_regprocedure('iv.closing_run(integer)') as f"))[0]!.f) return;
    assert.ok(existsSync(PROPOSAL), "db/ 與 tests/closing/ 都沒有結案的資料庫檔");
    await script(q, PROPOSAL);
  });
  return on;
}
/** 每天的排程用的身分：只有 iv_job，沒有人也沒有公司。 */
export const jobDb = (on: Db): Db => ({ tx: (run) => on.tx(async (q) => { await q("set local role iv_job"); return run(q); }), end: async () => {} });

/** 照 RFC 4180 讀回來。格式不對就失敗。 */
export function csv(body: string): string[][] {
  assert.equal(body[0], "\ufeff", "開頭要有 BOM，Excel 才不會變亂碼");
  const out: string[][] = [];
  let row: string[] = [], at = 1;
  while (at < body.length) {
    assert.equal(body[at], '"', `每一格都要加雙引號（第 ${at} 個字）`);
    let cell = "";
    for (at += 1; ; at += 1) {
      assert.ok(at < body.length, "雙引號沒有關");
      if (body[at] !== '"') { cell += body[at]; continue; }
      if (body[at + 1] !== '"') break;
      cell += '"'; at += 1;
    }
    row.push(cell);
    at += 1;
    if (body[at] === ",") { at += 1; continue; }
    assert.equal(body.slice(at, at + 2), "\r\n", "每一列用 \\r\\n 結束");
    at += 2; out.push(row); row = [];
  }
  assert.deepEqual(row, []);
  return out;
}
/** 試算表會當成公式的開頭。 */
export const FORMULA = /^(?:[\t\r\n]|[\s\p{C}\p{Z}]*[=+\-@＝＋－＠])/u;

export function closingKit(on: () => Db, app?: () => Db) {
  const d = decisionKit(on, app), { sys, run } = d;
  type R = { candidate: string };
  const list = (who: Who) => run(who, (q) => c.overview(q));
  const person = (who: Who, r: R) => run(who, (q) => c.person(q, r.candidate));
  const shut = (who: Who, rs: R[], live: unknown = []) => run(who, (q) => c.closeCandidates(q, rs.map((r) => r.candidate), live));
  const drop = (who: Who, r: R, name: unknown = "林測試") => run(who, (q) => c.deleteCandidate(q, r.candidate, name));
  const save = (who: Who, r: R, kind: unknown) => run(who, (q) => c.exportFile(q, r.candidate, kind));
  const status = async (r: R) => (await sys("select status from iv.candidates where id = $1", [r.candidate]))[0]?.status as string | undefined;
  const closing = async (r: R) => (await sys("select * from iv.closings where candidate_id = $1", [r.candidate]))[0];
  /** 改成 days 天前（台灣日期）的 clock 結案。 */
  const aged = (r: R, days: number, clock = "12:00") => sys(`update iv.closings set closed_at = ((now() at time zone 'Asia/Taipei')::date - $2::int + $3::time) at time zone 'Asia/Taipei' where candidate_id = $1`, [r.candidate, days, clock]);
  /** 直接叫資料庫的函式，不經過 core/closing.ts。 */
  const raw = {
    close: (who: Who, ids: string[], live: string[] | null = []) => run(who, async (q) => (await q("select iv.close_candidates($1::uuid[], $2::uuid[]) as n", [ids, live]))[0]!.n as number),
    drop: (who: Who, id: string, name = "林測試") => run(who, (q) => q("select iv.delete_candidate($1, $2)", [id, name])),
    note: (who: Who, id: string, kind = "copy") => run(who, (q) => q("select iv.note_export($1, $2)", [id, kind])),
    counts: (who: Who) => run(who, (q) => q("select * from iv.closing_counts()"))
  };
  const daily = async (limit = 200) => (await jobDb(on()).tx((q) => q("select * from iv.closing_run($1)", [limit])))[0]! as { disabled: number; reminded: number; more: boolean };
  /** 找遍每一張表（包括之後新加的）、每一欄，哪裡還有這段字。 */
  async function where(words: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const { t } of await sys("select format('%I.%I', n.nspname, c.relname) as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'm', 'p') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_' order by 1"))
      for (const w of words) if ((await sys(`select 1 from ${t} x where strpos(to_jsonb(x)::text, $1) > 0 limit 1`, [w]))[0]) out.push(`${t}: ${w}`);
    return out;
  }
  const audits = (target: string) => sys("select actor, action, target, detail from iv.audit where target = $1 order by id", [target]);
  /** 同一個職缺的另一位負責人（decisions-kit 的 person）。 */
  const person_ = (x: Parameters<typeof d.person>[0], name: string) => d.person(x, name, true);
  return { ...d, person_, list, person, shut, drop, save, status, closing, aged, raw, daily, where, audits };
}
