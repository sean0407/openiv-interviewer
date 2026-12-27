// 職缺的能力、題目與評分標準：AI 產生草稿、人修改、定案、開新版本。規則見 CONTRACT.md 與 db/0002_hiring.sql。
//
// 寫法約定（tests/jobs*.test.ts 照這個測）：
//  * rev 是「看到的那一份」的代號，由 board() 給，內容不透明。任何人改了能力的任何一欄、順序、狀態或版本，它就要變。
//    save、finalize、openVersion 都要帶它；和資料庫現況不同就丟 UserError("changed")，什麼都不寫。比對與寫入要在鎖住之後一起做。
//  * 沒有權限、不存在、被別人改過、已定案：丟 UserError（forbidden、not_found、changed、standard_final）。
//  * 內容本身的問題，以及 AI 停用、失敗：不丟錯，回 { ok: false, message, problems }，畫面才能指出是哪一項並改用手動。
//  * AI 只給草稿，不寫資料庫。人看過、按下儲存才經過 save；等 AI 時被別人改過或定案，也由 save 的 rev 擋下。
//  * 位置一律從 0 起算；levels[0] 是 1 分的描述。message 是給人看的句子。
import type { Ai } from "./ai.ts";
import type { Db, Query } from "./db.ts";

export type Staff = { me: string; tenant: string };
export type Skill = { name: string; description: string; questions: string[]; levels: string[] };
/** AI 的原始回覆長這樣；也是 fakeAi 與 IV_FAKE_AI 裡 standard 的內容。levels 是 1 到 5 分，共 5 個。 */
export type Reply = { skills: Skill[] };
export type Standard = { id: string; version: number; status: "draft" | "final"; skills: Skill[] };

export type Problem = {
  /** 第幾項能力；整份的問題（例如項數不對）是 null */
  skill: number | null;
  part: "count" | "name" | "description" | "question" | "level";
  /** 第幾題或哪一個分數；不是題目或分數時是 null */
  index: number | null;
  /** 有問題的那段原文，沒有就是空字串 */
  text: string;
  message: string;
};
/** versions 由新到舊，看不到的版本不會在裡面；warnings 是最新一版裡和工作無關的題目或標準，只提醒、不擋。 */
export type Board = { rev: string; versions: Standard[]; warnings: Problem[] };
export type Saved = { ok: true; board: Board } | { ok: false; message: string; problems: Problem[] };
/**
 * skills 是還沒存的草稿，拿去填進畫面。outdated：等 AI 的時候職缺名稱或內容被改過，草稿是照舊的寫的，畫面要提示。
 * problems 指出 AI 那份哪裡不合格（why 是 bad_reply 時）；草稿本身不給。
 */
export type Made =
  | { ok: true; skills: Skill[]; outdated: boolean }
  | { ok: false; why: "limit" | "failed" | "bad_reply" | "no_description"; message: string; problems: Problem[] };

/** 題目、說明、名稱與分數描述裡，問到或參考了和工作無關的個人事項的地方（就業服務法第 5 條、性別平等工作法）。 */
export function concerns(skills: Skill[]): Problem[] {
  throw new Error("todo");
}

export async function board(q: Query, jobId: unknown): Promise<Board> {
  throw new Error("todo");
}

/**
 * 依職缺內容請 AI 寫一份草稿，只回傳，不寫資料庫（用量由 ask 記）。最新一版已定案就丟 standard_final，不問 AI。
 * 先查權限、職缺內容與有沒有定案再問；等 AI 時不能開著交易；回來後重查權限與職缺內容。不合格、有和工作無關的題目就不給。
 * 交給 ask 的 schema 一定要有 json（結構化輸出用的 JSON schema）。
 */
export async function generate(c: { who: Staff; jobId: unknown; ai: Ai; signal?: AbortSignal; on?: Db }): Promise<Made> {
  throw new Error("todo");
}

/** 整份換成 skills（順序就是陣列順序）；還沒有標準就建第 1 版。草稿可以還沒填完，但資料庫放不下的（沒有名稱、過長、題數不對）不存。 */
export async function save(q: Query, who: Staff, jobId: unknown, rev: unknown, skills: unknown): Promise<Saved> {
  throw new Error("todo");
}

/** 定案 rev 指的那份草稿。要 4–6 項，每一題與每個分數都填了。和工作無關的題目不擋，由人決定。 */
export async function finalize(q: Query, who: Staff, jobId: unknown, rev: unknown): Promise<Saved> {
  throw new Error("todo");
}

/** 最新一版已定案時，開下一版草稿並帶入內容。 */
export async function openVersion(q: Query, who: Staff, jobId: unknown, rev: unknown): Promise<Board> {
  throw new Error("todo");
}
