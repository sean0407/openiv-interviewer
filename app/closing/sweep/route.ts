// 每天的排程叫這裡：停用到期的人、記下提醒。約定見 CONTRACT.md「結案、匯出、刪除」。
import { flush, tell } from "../../../core/alert.ts";
import { sweep } from "../../../core/closing.ts";
import { cronAllowed } from "../../../core/cron.ts";
import { jobDb } from "../../../core/db.ts";
import { codeOf, messageOf } from "../../../core/errors.ts";
import { deliver } from "../../../core/roles.ts";

export const maxDuration = 200; // 補寄通知最多 40 秒加最後一封，其餘留給停用與提醒
const say = (body: object, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
export async function GET(request: Request): Promise<Response> {
  if (!cronAllowed(request, "JOB_CRON_SECRET", "closing")) return say({ error: messageOf("forbidden") }, 401);
  try {
    const on = await jobDb(), got = await sweep(on);
    await deliver("all", { on }); // 補寄還沒寄成的人員變動通知；不丟錯，不影響上面的結果
    if (!got.done) console.error("[closing] more to do, call again");
    return say(got, got.done ? 200 : 500);
  } catch (e) {
    // 錯誤內容可能有主機或帳號，只認得出自己寫的這一句
    const known = (e as Error)?.message === "JOB_DATABASE_URL is missing";
    console.error("[closing] the daily run stopped", known ? "JOB_DATABASE_URL is missing" : codeOf(e));
    // codeOf() 自己會通知；認得的這一句不經過它
    if (known) void tell("other");
    return say({ error: messageOf("unavailable") }, 500);
  } finally {
    await flush(); // 把等著的錯誤通知寄出去；不丟錯，回覆不變
  }
}
