// 從 /interviews/device 來登入的人，登入後要回到同一次請求。只記得住那一頁的 challenge 與 state，去哪裡是寫死的，所以不會變成任意轉址。
import { request, type Request } from "../../../core/live.ts";

export const COOKIE = "iv_device";
/** 從 /leave 來登入的，值是那一次登入的 state。 */
export const LEAVE = "iv_leave";
/** 只送給 /api/google 底下；10 分鐘，和登入的 iv_state 一樣。 */
export const OPTIONS = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/google", maxAge: 600 } as const;

/** oauth 是這一次 Google 登入的 state：別次登入帶來的請求不算。 */
export const pack = (oauth: string, r: Request) => [oauth, r.challenge, r.state].join(".");
export function unpack(value: string | undefined, oauth: string | undefined): Request | null {
  const [mine, challenge, state, more] = (value ?? "").split(".");
  return oauth && mine === oauth && more === undefined ? request(challenge, state) : null;
}
/** 登入後（或登入失敗，error 是代碼）去哪裡。沒有請求、格式不對就回首頁。 */
export function next(r: Request | null, error?: string, leave = false) {
  if (!r && leave) return error ? `/login?for=leave&error=${error}` : "/leave";
  if (!r) return error ? `/login?error=${error}` : "/";
  return `/interviews/device?challenge=${r.challenge}&state=${r.state}${error ? `&error=${error}` : ""}`;
}
/** 帶著請求來登入，只收自己網站的頁面按過來的：先看過那一頁的說明才會走到這裡。 */
export const fromUs = (headers: Headers) => ["same-origin", null].includes(headers.get("sec-fetch-site"));
