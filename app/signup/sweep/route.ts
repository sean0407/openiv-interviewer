// 每小時的排程叫這裡：清掉過期、沒完成的公司註冊。約定見 CONTRACT.md「公司註冊」與「上線要做：排程」。
import { flush } from "../../../core/alert.ts";
import { cronAllowed } from "../../../core/cron.ts";
import { codeOf, messageOf } from "../../../core/errors.ts";
import { purge } from "../../../core/signup.ts";

const say = (body: object, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
export async function GET(request: Request): Promise<Response> {
  if (!cronAllowed(request, "SIGNUP_CRON_SECRET", "signup")) return say({ error: messageOf("forbidden") }, 401);
  try {
    await purge();
    return say({ done: true }, 200);
  } catch (e) {
    // 錯誤內容可能有主機或帳號，只記代碼；codeOf() 自己會通知
    console.error("[signup] the hourly run stopped", codeOf(e));
    return say({ error: messageOf("unavailable") }, 500);
  } finally {
    await flush(); // 把等著的錯誤通知寄出去；不丟錯，回覆不變
  }
}
