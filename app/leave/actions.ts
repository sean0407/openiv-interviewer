"use server";
// 停止使用的三個動作。能不能做由資料庫決定，規則在 core/leave.ts。
import { actLeave, type Result } from "../../core/act.ts";
import * as l from "../../core/leave.ts";

export const ask = async (f: FormData): Promise<Result> => actLeave("已收到，7 天內都可以取消。", f, true, (q) => l.ask(q, f.get("name")));
export const cancel = async (f: FormData): Promise<Result> => actLeave("已取消，公司資料不會刪除。", f, false, l.cancel);
export const prepare = async (f: FormData): Promise<Result> => actLeave("已準備好，請下載每一份。", f, true, (q) => l.makeExport(q, f.get("name")));
