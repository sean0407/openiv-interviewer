// 四個排程網址共用的核對（CONTRACT.md「上線要做：排程」）。
import { createHash, timingSafeEqual } from "node:crypto";
import { tell } from "./alert.ts";

const CRON = ["CRON_SECRET", "JOB_CRON_SECRET", "SIGNUP_CRON_SECRET", "LEAVE_CRON_SECRET"] as const, ALL = [...CRON, "AUTH_SECRET", "LEAVE_MARK_KEY"];
const hash = (s: string) => createHash("sha256").update(s).digest();
/** 這個要求可不可以跑。設定不對時只印變數名稱，不印值；tag 是哪個排程。有設但不能用的另外通知：排程會一直 401，要有人知道。沒設的不通知，那個排程可能還沒用到。 */
export function cronAllowed(request: Request, name: (typeof CRON)[number], tag: string): boolean {
  const key = process.env[name]?.trim() ?? "";
  if (key.length < 32) {
    console.error(`[${tag}] ${name} is missing or too short`);
    if (key) void tell("other");
    return false;
  }
  // 和別把一樣就等於沒分開：一把外流，別的也叫得動
  const same = ALL.filter((n) => n !== name && process.env[n]?.trim() === key);
  if (same.length) {
    console.error(`[${tag}] ${name} must differ from ${same.join(", ")}`);
    void tell("other");
    return false;
  }
  // 先算成一樣長再比，花的時間不會透露對了幾個字
  return timingSafeEqual(hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${key}`));
}
