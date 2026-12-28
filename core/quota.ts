// 場次與扣場。能不能開、什麼時候扣，全部由資料庫決定（CONTRACT.md「扣場與用量」）；這裡只檢查輸入、把結果整理成畫面與桌面 App 要的樣子。
// 失敗一律丟錯，不回傳：交易才會整個取消。給人看的句子用 core/errors.ts 的 codeOf 與 messageOf；開場失敗用 notStarted。
// 每個函式都在呼叫端的 as() 交易裡執行，不自己開交易、不自己重試，也不會自己換成手動。
import { MAX_LINES, type Line, type Mode, type Speaker } from "./contract.ts";
import type { Query } from "./db.ts";
import { codeOf, messageOf, UserError } from "./errors.ts";
import { id as uuid } from "./hiring.ts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MODES: unknown[] = ["room", "call", "manual"] satisfies Mode[];
const SPEAKERS: unknown[] = ["candidate", "interviewer", "unknown"] satisfies Speaker[];

export type Staff = { me: string; tenant: string };
/** left：帳上餘額。pending：進行中還沒扣的。free：現在還能開幾場（left 減 pending，最少 0）。三個都是 number。 */
export type Quota = { left: number; pending: number; free: number };

/** 管理員與至少負責一個職缺的人看得到；其他人丟 forbidden。 */
export async function quota(q: Query): Promise<Quota> {
  const [row] = await q("select interviews_left, interviews_pending from iv.company_overview()");
  if (!row) throw new UserError("forbidden");
  // 正式連線的 bigint 是字串
  const left = Number(row.interviews_left), pending = Number(row.interviews_pending);
  return { left, pending, free: Math.max(0, left - pending) };
}

/**
 * 開場，回傳開始時間；同一種方式重送，結果相同。mode 是 room、call、manual。
 * 會丟：not_found、bad_mode、no_consent、no_call_consent（線上會議沒有另外同意）、no_interviews_left、candidate_closed、already_started（已用別種方式開始）、interview_ended。
 */
export async function startInterview(q: Query, interviewId: unknown, mode: unknown): Promise<Date> {
  const at = uuid(interviewId);
  if (!MODES.includes(mode)) throw new UserError("bad_mode");
  return (await q("select iv.start_interview($1, $2) as started_at", [at, mode]))[0]!.started_at as Date;
}

/**
 * 開場失敗時給畫面的說明。manual 是 true：這一場還沒開始，可以請使用者按「改用手動記錄」，再以 manual 呼叫 startInterview。
 * 只有 no_interviews_left、no_consent 與 no_call_consent 是 true。只能用在 startInterview 丟的錯：寫句子時的 no_consent 已經開場，不能再換方式。
 */
export function notStarted(error: unknown): { code: string; message: string; manual: boolean } {
  const code = codeOf(error);
  return { code, message: messageOf(code)!, manual: ["no_interviews_left", "no_consent", "no_call_consent"].includes(code) };
}

/** 和資料庫 iv.lines 的規則一樣；先擋下來才說得出是內容有問題。 */
function checked(v: unknown): Line {
  const { client_id, speaker, text, start_ms, end_ms, way } = (v ?? {}) as Partial<Line>;
  if (typeof client_id !== "string" || !UUID.test(client_id) || !SPEAKERS.includes(speaker) || typeof text !== "string") throw new UserError("refused");
  if (!Number.isInteger(start_ms) || !Number.isInteger(end_ms) || start_ms! < 0 || end_ms! < start_ms! || end_ms! >= 2 ** 31) throw new UserError("refused");
  if (way !== undefined && way !== "room" && way !== "call") throw new UserError("refused");
  const words = text.replaceAll("\0", "").replace(/\p{Surrogate}/gu, "\ufffd");
  // 一個字最多兩個單位：明顯過長的先擋，不展開；\0 已經去掉，不會誤擋
  if (words.length > 20_000 || [...words].length > 10_000) throw new UserError("refused");
  return { client_id, speaker: speaker!, text: words, start_ms: start_ms!, end_ms: end_ms!, way };
}

/**
 * 寫逐字稿，一次最多 MAX_LINES 句，全部成功或全部不寫。第一句存進去時資料庫扣 1 場。
 * 回傳不用再送的 client_id，順序和送來的一樣、不重複：這次存的、以前存過的（內容不會被改），以及只有空白或看不見的字元的句子（不存，也不會因此扣場）。
 * 文字裡資料庫存不了的 \0 去掉再存。內容不合規定丟 refused；沒有權限丟 forbidden；另外會丟 not_live、no_consent、no_call_consent、candidate_closed。
 * call：網站有沒有開放線上會議。沒開放時，新的句子只要有一句是線上會議收的就整批不存。
 */
export async function saveLines(q: Query, who: Staff, interviewId: unknown, lines: Line[], call = true): Promise<string[]> {
  const at = uuid(interviewId);
  if (!Array.isArray(lines) || lines.length > MAX_LINES) throw new UserError("refused");
  // 大小寫不同的 uuid 是同一個；回傳時照送來的寫法，App 才對得上
  const ids = new Map<string, string>(), fresh = new Map<string, Line>();
  for (const l of Array.from(lines, checked)) {
    const key = l.client_id.toLowerCase();
    if (!ids.has(key)) ids.set(key, l.client_id);
    // 只有空白或看不見的字元（例如零寬空格）就不存；句子裡夾著的照原樣留
    if (/[^\s\p{C}]/u.test(l.text) && !fresh.has(key)) fresh.set(key, l);
  }
  if (fresh.size) {
    // 存過的由資料庫略過（check_line），其他不能存的一律出錯，所以沒丟錯就是全部都不用再送
    const made = await q(`insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms, way)
      select $1, $2, x.client_id, x.speaker, x.text, x.start_ms, x.end_ms, x.way
      from jsonb_to_recordset($3::jsonb) as x(client_id uuid, speaker text, text text, start_ms integer, end_ms integer, way text) returning way`, [who.tenant, at, JSON.stringify([...fresh.values()])]);
    // 沒說怎麼收的，資料庫照這一場的方式填好了；丟了就整批取消
    if (!call && made.some((l) => l.way === "call")) throw new UserError("no_call_consent");
  } else if (!(await q("select iv.assigned_interview($1) as yes", [at]))[0]!.yes) throw new UserError("forbidden"); // 沒有要存的，資料庫不會查權限
  return [...ids.values()];
}

/** 結束，或取消還沒開始的，回傳結束時間；重送相同。一句都沒有就不扣，佔用的那一場放回來。看不到這一場丟 not_found。 */
export async function endInterview(q: Query, interviewId: unknown): Promise<Date> {
  const at = [uuid(interviewId)];
  const [row] = await q("update iv.interviews set status = 'ended' where id = $1 and status <> 'ended' returning ended_at", at);
  if (row) return row.ended_at as Date;
  // 改到 0 筆：已經結束，或看不到
  const [ended] = await q("select ended_at from iv.interviews where id = $1 and status = 'ended'", at);
  if (!ended) throw new UserError("not_found");
  return ended.ended_at as Date;
}
