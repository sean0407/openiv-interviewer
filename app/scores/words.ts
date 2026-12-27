// 評分頁共用的字。只放純文字的東西，瀏覽器也能用。
import type { Item, Listed, Progress, Skill } from "../../core/scores.ts";

export const MINE: Record<Progress, string> = { todo: "還沒評分", draft: "草稿", done: "已交分", none: "只能看" };
/** 顏色沿用職缺狀態的樣式。 */
export const TONE: Record<Progress, string> = { todo: "", draft: "draft", done: "open", none: "closed" };
export const SPEAKER = { candidate: "應徵者", interviewer: "面試官", unknown: "不確定" } as const;
/** 沒開始就取消的，狀態也是 ended，要看 started_at。 */
export const state = ({ status, started_at }: Pick<Listed, "status" | "started_at">) => (!started_at ? (status === "ended" ? "已取消" : "還沒開始") : status === "ended" ? "已結束" : "進行中");
export const points = (score: Item["score"]) => (score === null ? "證據不足" : `${score} 分`);
export const title = (skills: Skill[], i: number) => `能力 ${i + 1}：${skills[i]!.name}`;
/** 逐字稿的時間：分:秒。 */
export const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
