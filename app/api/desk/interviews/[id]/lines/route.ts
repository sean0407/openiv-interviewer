import { callOpen } from "../../../../../../core/call.ts";
import type { Line } from "../../../../../../core/contract.ts";
import { saveLines } from "../../../../../../core/quota.ts";
import { desk } from "../../../desk.ts";

// 權限、同意、扣場都在 saveLines 與資料庫；body.lines 是什麼樣子也由它檢查
export const POST = desk(async ({ q, who, id, body }) => ({ saved: await saveLines(q, who, id, body.lines as Line[], callOpen()) }), undefined, true);
