// 每小時的排程叫這裡：清掉過期、沒完成的公司註冊。約定見 CONTRACT.md「公司註冊」與「上線要做：排程」。
import { createHash, timingSafeEqual } from "node:crypto";
import { flush } from "../../../core/alert.ts";
import { codeOf, messageOf } from "../../../core/errors.ts";
import { purge } from "../../../core/signup.ts";

const say = (body: object, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const hash = (s: string) => createHash("sha256").update(s).digest();
/** 先算成一樣長再比，花的時間不會透露對了幾個字。 */
function allowed(request: Request) {
  const key = process.env.SIGNUP_CRON_SECRET?.trim();
  if (!key) console.error("[signup] SIGNUP_CRON_SECRET is missing");
  // 和別的排程一樣就等於沒分開：這一把外流，收款、停用與刪除公司也叫得動
  const own = !!key && ![process.env.CRON_SECRET, process.env.JOB_CRON_SECRET, process.env.LEAVE_CRON_SECRET].some((other) => other?.trim() === key);
  if (key && !own) console.error("[signup] SIGNUP_CRON_SECRET must differ from CRON_SECRET, JOB_CRON_SECRET and LEAVE_CRON_SECRET");
  return own && timingSafeEqual(hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${key}`));
}

export async function GET(request: Request): Promise<Response> {
  if (!allowed(request)) return say({ error: messageOf("forbidden") }, 401);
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
