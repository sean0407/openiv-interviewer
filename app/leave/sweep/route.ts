// 每天的排程叫這裡：刪除到期的公司。約定見 CONTRACT.md「公司停止使用」與「上線要做：排程」。
import { createHash, timingSafeEqual } from "node:crypto";
import { jobDb } from "../../../core/db.ts";
import { codeOf, messageOf } from "../../../core/errors.ts";
import { keepYears, sweep } from "../../../core/leave.ts";

export const maxDuration = 180;
const say = (body: object, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const hash = (s: string) => createHash("sha256").update(s).digest();
const KNOWN = ["JOB_DATABASE_URL is missing", "LEAVE_KEEP_YEARS is not valid"];
/** 先算成一樣長再比，花的時間不會透露對了幾個字。這一把叫得動刪除，所以不能和任何一把一樣。 */
function allowed(request: Request) {
  const key = process.env.LEAVE_CRON_SECRET?.trim();
  if (!key || key.length < 32) {
    console.error("[leave] LEAVE_CRON_SECRET is missing or too short");
    return false;
  }
  const own = ![process.env.CRON_SECRET, process.env.JOB_CRON_SECRET, process.env.SIGNUP_CRON_SECRET, process.env.AUTH_SECRET, process.env.LEAVE_MARK_KEY].some((other) => other?.trim() === key);
  if (!own) console.error("[leave] LEAVE_CRON_SECRET must differ from every other secret");
  return own && timingSafeEqual(hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${key}`));
}

export async function GET(request: Request): Promise<Response> {
  if (!allowed(request)) return say({ error: messageOf("forbidden") }, 401);
  try {
    const years = keepYears();
    if (years === null) console.warn("[leave] LEAVE_KEEP_YEARS is not set, no payment record is deleted");
    const got = await sweep(await jobDb(), years), ok = got.done && got.failed === 0;
    if (!ok) console.error("[leave] not finished", got.failed);
    return say(got, ok ? 200 : 500);
  } catch (e) {
    const known = KNOWN.find((m) => m === (e as Error)?.message);
    console.error("[leave] the daily run stopped", known ?? codeOf(e));
    return say({ error: messageOf("unavailable") }, 500);
  }
}
