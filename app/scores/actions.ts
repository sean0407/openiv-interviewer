"use server";
// 面試官評分頁會改資料的動作。權限與規則在 core/scores.ts 和資料庫；問 AI 在 ask/route.ts。
import { act, type Result } from "../../core/act.ts";
import { messageOf } from "../../core/errors.ts";
import * as s from "../../core/scores.ts";

/** 沒有這個欄位或格式不對都是 undefined，由 core 拒絕。 */
const parse = (v: unknown): any => {
  try {
    return typeof v === "string" ? JSON.parse(v) : undefined;
  } catch {
    return undefined;
  }
};
/** 自己的分數只有自己能改，所以「被別人改過」其實是自己在別的分頁改的。 */
const told = <R extends Result>(r: R): R => (r.error === messageOf("changed") ? { ...r, error: "這次沒有儲存：你在別的分頁改過這場的評分。請先複製這裡的內容，重新整理後再改。" } : r);

/** data 是存好之後的新記號，畫面要拿它才能接著存。 */
export const store = async (f: FormData): Promise<Result<string>> =>
  told(await act("草稿已儲存，只有你和職缺負責人看得到。", f, async (q, who) => ({ ok: true, data: await s.saveDraft(q, who, f.get("interview"), f.get("mark"), parse(f.get("items"))) })));
export const hand = async (f: FormData): Promise<Result> =>
  told(await act("已交分。", f, (q, who) => s.submit(q, who, f.get("interview"), f.get("mark"), parse(f.get("items")))));
