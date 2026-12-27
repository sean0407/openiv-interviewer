// 每天的排程叫這裡：停用到期的人、記下提醒。約定見 CONTRACT.md「結案、匯出、刪除」。
import { createHash, timingSafeEqual } from "node:crypto";
import { sweep } from "../../../core/closing.ts";
import { jobDb } from "../../../core/db.ts";
import { codeOf, messageOf } from "../../../core/errors.ts";

const say = (body: object, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const hash = (s: string) => createHash("sha256").update(s).digest();
/** 先算成一樣長再比，花的時間不會透露對了幾個字。 */
function allowed(request: Request) {
  const key = process.env.CRON_SECRET?.trim();
  if (!key) console.error("[closing] CRON_SECRET is missing");
  return !!key && timingSafeEqual(hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${key}`));
}

export async function GET(request: Request): Promise<Response> {
  if (!allowed(request)) return say({ error: messageOf("forbidden") }, 401);
  try {
    const got = await sweep(await jobDb());
    if (!got.done) console.error("[closing] more to do, call again");
    return say(got, got.done ? 200 : 500);
  } catch (e) {
    // 錯誤內容可能有主機或帳號，只認得出自己寫的這一句
    console.error("[closing] the daily run stopped", (e as Error)?.message === "JOB_DATABASE_URL is missing" ? "JOB_DATABASE_URL is missing" : codeOf(e));
    return say({ error: messageOf("unavailable") }, 500);
  }
}
