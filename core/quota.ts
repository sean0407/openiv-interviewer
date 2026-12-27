// 場次與扣場。能不能開、什麼時候扣，全部由資料庫決定（CONTRACT.md「扣場與用量」）；這裡只檢查輸入、把結果整理成畫面與桌面 App 要的樣子。
// 失敗一律丟錯，不回傳：交易才會整個取消。給人看的句子用 core/errors.ts 的 codeOf 與 messageOf；開場失敗用 notStarted。
// 每個函式都在呼叫端的 as() 交易裡執行，不自己開交易、不自己重試，也不會自己換成手動。
import type { Line } from "./contract.ts";
import type { Query } from "./db.ts";

export type Staff = { me: string; tenant: string };
/** left：帳上餘額。pending：進行中還沒扣的。free：現在還能開幾場（left 減 pending，最少 0）。三個都是 number。 */
export type Quota = { left: number; pending: number; free: number };

/** 管理員與至少負責一個職缺的人看得到；其他人丟 forbidden。 */
export async function quota(_q: Query): Promise<Quota> {
  throw new Error("todo");
}

/**
 * 開場，回傳開始時間；同一種方式重送，結果相同。mode 是 room、call、manual。
 * 會丟：not_found、bad_mode、no_consent、no_interviews_left、candidate_closed、already_started（已用別種方式開始）、interview_ended。
 */
export async function startInterview(_q: Query, _interviewId: unknown, _mode: unknown): Promise<Date> {
  throw new Error("todo");
}

/**
 * 開場失敗時給畫面的說明。manual 是 true：這一場還沒開始，可以請使用者按「改用手動記錄」，再以 manual 呼叫 startInterview。
 * 只有 no_interviews_left 與 no_consent 是 true。只能用在 startInterview 丟的錯：寫句子時的 no_consent 已經開場，不能再換方式。
 */
export function notStarted(_error: unknown): { code: string; message: string; manual: boolean } {
  throw new Error("todo");
}

/**
 * 寫逐字稿，一次最多 MAX_LINES 句，全部成功或全部不寫。第一句存進去時資料庫扣 1 場。
 * 回傳不用再送的 client_id，順序和送來的一樣、不重複：這次存的、以前存過的（內容不會被改），以及只有空白的句子（不存，也不會因此扣場）。
 * 文字裡資料庫存不了的 \0 去掉再存。內容不合規定丟 refused；沒有權限丟 forbidden；另外會丟 not_live、no_consent、candidate_closed。
 */
export async function saveLines(_q: Query, _who: Staff, _interviewId: unknown, _lines: Line[]): Promise<string[]> {
  throw new Error("todo");
}

/** 結束，或取消還沒開始的，回傳結束時間；重送相同。一句都沒有就不扣，佔用的那一場放回來。看不到這一場丟 not_found。 */
export async function endInterview(_q: Query, _interviewId: unknown): Promise<Date> {
  throw new Error("todo");
}
