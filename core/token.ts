// 登入 cookie：內容加 HMAC 簽章。只放帳號、公司與到期時間；權限每次都回資料庫查。
import { createHmac, timingSafeEqual } from "node:crypto";

export type Session = { me: string; tenant: string | null; exp: number };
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
    return typeof s.me === "string" && (s.tenant === null || typeof s.tenant === "string") && typeof s.exp === "number" && s.exp > now ? s : null;
  } catch {
    return null;
  }
}

/** 測試登入：只限本機開發、本機網址，而且沒有接真的資料庫。 */
export const devAllowed = (env: Record<string, string | undefined>, host: string | null) =>
  env.NODE_ENV === "development" && env.DEV_LOGIN === "1" && !env.DATABASE_URL?.trim() && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host ?? "");
