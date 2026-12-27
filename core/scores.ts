// 各自評分與 AI 參考分數。能不能看、能不能寫由資料庫決定（CONTRACT.md「誰看得到什麼」）；這裡檢查輸入，並把結果整理成畫面要的樣子。
// 畫面與測試的約定寫在 tests/scores-kit.ts 開頭。錯誤一律是 UserError（core/errors.ts 要有給人看的句子）或 AiOff。
import type { Ai } from "./ai.ts";
import type { Mode, Speaker } from "./contract.ts";
import type { Db, Query } from "./db.ts";

const todo = (): never => { throw new Error("todo"); };

export type Staff = { me: string; tenant: string };
/** 自己的進度：none 沒被指派（負責人），todo 還沒寫，draft 有草稿，done 已交分。 */
export type Progress = "none" | "todo" | "draft" | "done";
export type Listed = { id: string; candidate_name: string; job_title: string | null; mode: Mode; status: "planned" | "live" | "ended"; started_at: Date | null; mine: Progress };
export type Skill = { id: string; name: string; description: string; questions: string[]; levels: string[] };
export type Said = { id: string; speaker: Speaker; text: string; start_ms: number; end_ms: number };
/** score 是 null 代表「證據不足」。還沒選的不能送出來，也不會出現在 sheet 裡。 */
export type Item = { skill_id: string; score: number | null; reason: string };
/** quotes 是應徵者的原話（整句）。沒有原話就沒有分數。moved：引用的句子後來不再是應徵者說的，這時 score 是 null、reason 是空的、quotes 是空的。 */
export type AiScore = { skill_id: string; score: number | null; reason: string; quotes: { line_id: string; text: string }[]; moved: boolean };
/** submitted_at 是 null 就是草稿，只有負責人看得到。name 看不到時是 null。 */
export type Other = { account_id: string; name: string | null; submitted_at: Date | null; scores: Item[] };
export type Sheet = {
  id: string; candidate_name: string; job_title: string | null; mode: Mode; status: Listed["status"]; started_at: Date | null;
  skills: Skill[]; lines: Said[];
  mine: { progress: Progress; scores: Item[]; submitted_at: Date | null; mark: string };
  /** null：我被指派但還沒交分。這時整張 sheet 不能因為別人或 AI 打了分而有任何不同。ai 是空的代表還沒請 AI 評分。 */
  rest: { others: Other[]; ai: AiScore[] } | null;
};
export type Submitted = { ok: true; submitted_at: Date } | { ok: false; message: string; problems: { skill_id: string; message: string }[] };
/** 用途是 score。AI 的回覆格式；IV_FAKE_AI 與 fakeAi 的劇本照這個寫。skill 與 line 都從 1 起算，照 Sheet 的 skills 與 lines 的順序。 */
export type ScoreReply = { scores: { skill: number; score: number | null; reason: string; quotes: { line: number; text: string }[] }[] };

export const interviews = async (_q: Query): Promise<Listed[]> => todo();
export const sheet = async (_q: Query, _interview: unknown): Promise<Sheet> => todo();
export const saveDraft = async (_q: Query, _who: Staff, _interview: unknown, _mark: unknown, _items: Item[]): Promise<string> => todo();
export const submit = async (_q: Query, _who: Staff, _interview: unknown, _mark: unknown, _items: Item[]): Promise<Submitted> => todo();
export const scoreByAi = async (_c: { who: Staff; ai: Ai; on?: Db; signal?: AbortSignal }, _interview: unknown): Promise<AiScore[]> => todo();
