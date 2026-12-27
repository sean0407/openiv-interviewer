import { assigned, hold } from "../../../../../../core/live.ts";
import { startInterview } from "../../../../../../core/quota.ts";
import { desk } from "../../../desk.ts";

// 失敗就是失敗，不自己改成手動：要不要改由面試官決定。
// 先開始再佔住，在同一個交易：開始不了（已結束、沒同意、沒場數）就說那個原因，也不會佔著；別台正在收就連開始一起取消
export const POST = desk(async ({ q, id, auth, body }) => {
  const at = await assigned(q, id), started_at = await startInterview(q, at, body.mode);
  await hold(q, at, auth, true);
  return { started_at };
});
