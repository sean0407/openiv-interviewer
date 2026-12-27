// 多人比較與人工決定。約定在 CONTRACT.md「比較與決定」與 tests/decisions-kit.ts 開頭。這是空的骨架：檢查先寫好，功能還沒有。
// 這個檔不能引用 AI；只有 app/compare/actions.ts 能呼叫 decide。
import type { Mode } from "./contract.ts";
import type { Query } from "./db.ts";
import type { AiScore, Other, Staff } from "./scores.ts";

export type Choice = "hire" | "again" | "no";
/** by 是做決定的人的姓名。previous_id 是改之前的那一筆，第一筆是 null。 */
export type Decision = { id: string; decision: Choice; reason: string; at: Date; by: string | null; previous_id: string | null };
/** 一場開始過的面試。waiting：我被指派但還沒交分，這時 people 與 ai 一定是空的，不管別人打了沒。
 * people：被指派的人與交過分的人；還沒交的 submitted_at 是 null、scores 是空的。 */
export type Met = { id: string; standard_id: string; mode: Mode; started_at: Date; waiting: boolean; people: Other[]; ai: AiScore[] };
/** locked：我還有開始過的面試沒交分，這時 latest 一定是 null，不管有沒有決定。 */
export type Compared = { id: string; name: string; status: "active" | "closed" | "disabled"; interviews: Met[]; locked: boolean; latest: Decision | null };
/** standards 是這些面試用到的版本，照版本排；超過一個就是標準不同。all 是可以選的人。都照加入的先後，不是排名。 */
export type Comparison = {
  job: { id: string; title: string };
  standards: { id: string; version: number; skills: { id: string; name: string }[] }[];
  candidates: Compared[];
  all: { id: string; name: string }[];
};
/** 一位應徵者的決定紀錄，新的在前。 */
export type History = { id: string; name: string; status: Compared["status"]; job: { id: string; title: string }; locked: boolean; decisions: Decision[] };
/** seen：畫面上看到的最後一筆決定的 id，還沒有決定是 null。 */
export type Input = { candidate: unknown; decision: unknown; reason: unknown; seen: unknown };

export const MOST = 10;
export async function compare(_q: Query, _job: unknown, _ids?: unknown): Promise<Comparison> { throw new Error("todo"); }
export async function history(_q: Query, _candidate: unknown): Promise<History> { throw new Error("todo"); }
export async function decide(_q: Query, _who: Staff, _x: Input): Promise<Decision> { throw new Error("todo"); }
