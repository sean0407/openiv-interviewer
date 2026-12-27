import { assigned } from "../../../../../../core/live.ts";
import { startInterview } from "../../../../../../core/quota.ts";
import { desk } from "../../../desk.ts";

// 失敗就是失敗，不自己改成手動：要不要改由面試官決定
export const POST = desk(async ({ q, id, body }) => ({ started_at: await startInterview(q, await assigned(q, id), body.mode) }));
