// 登入 cookie：內容加 HMAC 簽章。只放帳號、公司、到期時間、登入時的 login_key，App 的還有是哪一張裝置憑證；權限每次都回資料庫查。
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Query } from "./db.ts";

/** device：桌面 App 用裝置憑證換來的登入才有，是那張憑證的雜湊。沒有就是瀏覽器登入。 */
/** at：真的走過 Google 登入的那一刻。切換公司照抄，App 換來的登入與以前發的 cookie 沒有。 */
export type Session = { me: string; tenant: string | null; exp: number; device?: string; at?: number; key?: string };
/** key：登入那一刻的 iv.accounts.login_key；切換公司照抄。解除 Google 綁定會換掉它，不同就是解除之前的登入。從來沒解除過的沒有。 */
export async function loginKey(q: Query, me: string): Promise<string | undefined> { return (await q("select iv.login_key($1) as key", [me]))[0]!.key ?? undefined; }
/** 剛登入：10 分鐘內，而且不是 App。要求刪除公司、產生整家公司的匯出都要。 */
export const FRESH = 10 * 60_000;
export const isFresh = (s: Session, now = Date.now()) => s.device === undefined && s.at !== undefined && s.at <= now && now - s.at <= FRESH;
const mac = (body: string, secret: string) => createHmac("sha256", secret).update(body).digest();

export function seal(s: Session, secret: string) {
  const body = Buffer.from(JSON.stringify(s)).toString("base64url");
  return `${body}.${mac(body, secret).toString("base64url")}`;
}
export function open(token: string | undefined, secret: string, now = Date.now()): Session | null {
  const [body, sign, more] = (token ?? "").split(".");
  if (!body || !sign || more !== undefined) return null;
  const given = Buffer.from(sign, "base64url"), want = mac(body, secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString()) as Session;
    return typeof s.me === "string" && (s.tenant === null || typeof s.tenant === "string") && typeof s.exp === "number" && s.exp > now
      // 裝置的記號不完整就整張不認，不能當成權限比較大的瀏覽器登入
      && (s.device === undefined || (typeof s.device === "string" && s.device !== "" && s.tenant !== null))
      && (s.at === undefined || typeof s.at === "number")
      && (s.key === undefined || (typeof s.key === "string" && s.key !== "")) ? s : null;
  } catch {
    return null;
  }
}

/** 測試登入：只限本機開發、本機網址，而且沒有接真的資料庫。 */
export const devAllowed = (env: Record<string, string | undefined>, host: string | null) =>
  env.NODE_ENV === "development" && env.DEV_LOGIN === "1" && !env.DATABASE_URL?.trim() && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host ?? "");
