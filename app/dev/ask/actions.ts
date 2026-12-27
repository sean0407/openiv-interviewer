"use server";
// 只給頁面測試（page.dev.tsx 才會用到，正式版沒有）。
import { act, type Result } from "../../../core/act.ts";

export const save = async (f: FormData): Promise<Result> =>
  act("已儲存。", f, (q) => q("update iv.jobs set description = $2 where id = $1", [f.get("job"), f.get("text")]));
