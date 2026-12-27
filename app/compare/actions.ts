"use server";
// 做決定。只有這一個動作，也只有這裡能呼叫 core 的 decide；規則在 core/decisions.ts 和資料庫。
import { act, type Result } from "../../core/act.ts";
import * as d from "../../core/decisions.ts";

export const decide = async (f: FormData): Promise<Result> => act("決定已儲存。", f, async (q, who) => {
  const seen = f.get("seen");
  // 空字串是「看到的是還沒有決定」；少了這個欄位不算
  await d.decide(q, who, { candidate: f.get("candidate"), decision: f.get("decision"), reason: f.get("reason"), seen: seen === "" ? null : (seen ?? undefined) });
});
