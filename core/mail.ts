// 寄信服務（Resend）：驗證信與錯誤通知共用。約定見 CONTRACT.md「寄信服務」。換一家只改這個檔。
// 這裡不引用別的檔：alert.ts 要用它，反過來引用會繞成一圈。
type Env = Record<string, string | undefined>;
export type Mail = { to: string; subject: string; text: string };

/** 只收一個信箱；空的、寫錯、有控制字元、不只一個都是 null。 */
export const mailbox = (v: string | undefined): string | null => { const to = v?.trim() ?? ""; return /^[^\s\p{Cc}@,;<>]+@[^\s\p{Cc}@,;<>]+\.[^\s\p{Cc}@,;<>]+$/u.test(to) ? to : null; };
/** 換行與控制字元，包括 U+2028、U+2029。 */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
/** 信箱，或 名稱 <信箱>。 */
const sender = (v: string) => !CONTROL.test(v) && mailbox(/^[^<>,;@"]+ <(\S+)>$/.exec(v)?.[1] ?? v) !== null;

/** key 是 null 就不能寄；wrong 只說變數名稱，不帶值。只有 VERCEL_ENV 剛好是 production 才寄：自己電腦的 next start 也是 NODE_ENV=production。別的值當作沒設；沒有它要說，換主機才不會悄悄關著。 */
function setup(env: Env): { key: string; from: string; wrong: null } | { key: null; wrong: string | null } {
  const key = env.MAIL_KEY?.trim(), from = env.MAIL_FROM?.trim(), where = env.VERCEL_ENV?.trim() ? env.VERCEL_ENV : null;
  if (env.NODE_ENV !== "production" || (where && where !== "production") || (!key && !from)) return { key: null, wrong: null };
  const wrong = [
    !where && "VERCEL_ENV is missing",
    !key ? "MAIL_KEY is missing" : !/^[!-~]+$/.test(key) && "MAIL_KEY is invalid",
    !from ? "MAIL_FROM is missing" : !sender(from) && "MAIL_FROM is invalid"
  ].filter(Boolean).join(", ");
  return key && from && !wrong ? { key, from, wrong: null } : { key: null, wrong };
}
/** 哪些變數缺少或寫錯；沒問題或都沒設是 null。 */
export const mailWrong = (env: Env = process.env): string | null => setup(env).wrong;
/** 網站啟動時檢查一次（instrumentation.ts）。有問題只記一行，不丟錯。 */
export function checkMail(env: Env = process.env): void {
  const wrong = mailWrong(env);
  if (wrong) console.error("[mail]", wrong);
}

/** null 是不能寄。wait：最久幾毫秒，連讀回覆一起算；要比 alert.ts 等的 5 秒短，外面放棄時要求已經結束。 */
export function mailService(env: Env = process.env, wait = 4500): { send(m: Mail): Promise<void> } | null {
  const s = setup(env);
  if (s.key === null) return null;
  return {
    async send({ to, subject, text }) {
      try {
        if (mailbox(to) !== to || CONTROL.test(subject)) throw new Error();
        const r = await globalThis.fetch("https://api.resend.com/emails", {
          method: "POST", headers: { authorization: `Bearer ${s.key}`, "content-type": "application/json" },
          body: JSON.stringify({ from: s.from, to, subject, text }), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(wait)
        });
        const { id } = await r.json();
        if (r.status !== 200 || typeof id !== "string" || !id.trim()) throw new Error();
      } catch {
        // 服務的錯誤可能帶著金鑰或整封信，所以什麼都不帶
        throw new Error("mail_failed");
      }
    }
  };
}
