// 公司註冊：申請、寄驗證碼、輸入驗證碼、開通。規則在資料庫（db/0005_signup.sql），約定見 CONTRACT.md「公司註冊」。
// 這裡不碰 next/*：讀 cookie、讀標頭、轉頁都在 app/signup/actions.ts。
import type { Db } from "./db.ts";

const todo = (): never => { throw new Error("todo"); };

export type Mail = { to: string; subject: string; text: string };
/** 寄信服務。沒寄成功就丟錯。之後選好服務，寫一個新的實作，在 site() 接上。 */
export type Mailer = { send: (mail: Mail) => Promise<void> };
/** 次數限制。hit 記一次，回傳能不能繼續；被擋下的那次不算。之後可以換成部署平台的版本。 */
export type Limiter = { hit: (what: "start" | "code", ip: string | null) => boolean | Promise<boolean> };

/** mailer 是 null 代表還沒開放註冊；on 是資料庫，不給就用網站的；ip 是 ipOf() 的結果。 */
export type Deps = { mailer: Mailer | null; limits: Limiter; ip: string | null; on?: Db; /** 等寄信最久幾毫秒，預設 10 秒，超過當作沒寄出 */ wait?: number };
/** 使用者填的原文，還沒檢查。 */
export type Fields = { company: unknown; tax: unknown; email: unknown; name: unknown };

/** code 一定是 say() 有句子的代碼。驗證碼本身不能出現在任何回傳值或記錄裡。 */
export type No = { ok: false; code: string };
/** sent 是 false：申請成立了，但信沒寄出，要請他重寄。email 是資料庫回傳的那一個。 */
export type Started = { ok: true; token: string; email: string; sent: boolean };

/**
 * 申請與重寄。順序：沒有 mailer → signup_off；超過 IP 次數 → signup_ip（這兩種都不碰資料庫）；
 * 申請的交易提交之後才寄，只寄到資料庫回傳的 email。單一欄位的原文超過 1,000 字，直接當作那一欄不正確。
 */
export async function start(_d: Deps, _f: Fields): Promise<Started | No> { return todo(); }

/**
 * 輸入驗證碼並開通：check 與 open 是兩個交易。沒有 token → signup_lost；超過 IP 次數 → signup_ip（都不碰資料庫）。
 * 已經猜對、只是上次開通時斷線的，就算驗證碼過期或次數用完，1 小時內再按一次仍要能開通。
 */
export async function enter(_d: Deps, _token: string | null, _code: unknown): Promise<{ ok: true } | No> { return todo(); }

/** 給人看的一句話，包含下一步。errors.ts 有的用那一句；這裡另外有 signup_off、signup_ip、signup_lost、signup_other、signup_mail。 */
export function say(_code: string): string { return todo(); }

/** 只相信部署平台自己寫的標頭；使用者能自己填的（X-Forwarded-For 等）一律不看。認不出來就是 null。 */
export function ipOf(_headers: Headers, _env: Record<string, string | undefined> = process.env): string | null { return todo(); }

/**
 * 記在記憶體的次數限制：每個 IP 一小時 10 次申請、30 次輸入碼，分開算。認不出 IP 的全部算同一個。IPv6 以 /64 計。
 * store 的鍵只能是加了隨機鹽的雜湊；過了一小時的要清掉。
 */
export function memoryLimits(_o: { now?: () => number; store?: Map<string, number[]> } = {}): Limiter { return todo(); }

/** 本機假信箱。mode 只給測試用：fail 寄不出去，off 等於沒有設定寄信服務。 */
export type FakeMail = Mailer & { mails: Mail[]; mode: "ok" | "fail" | "off" };
export function fakeMail(): FakeMail { return todo(); }
export type Site = { mailer: Mailer | null; limits: Limiter; box: FakeMail | null };
/**
 * 網站用的那一份，放在 globalThis（next dev 每個路由各載入一次模組）。
 * 只有 NODE_ENV 是 development 而且沒有 DATABASE_URL 才有假信箱（box）；其他情況沒設定寄信服務就是 mailer: null。
 */
export function site(_env: Record<string, string | undefined> = process.env): Site { return todo(); }
/** 只給 app/signup/dev/route.dev.ts：清空信箱、mode 改回 ok、次數歸零。 */
export function forget(): void { return todo(); }

export const COOKIE = "iv_signup";
/** cookie 的內容：進行中的申請（重寄要用原本填的），或已經開通的 Email。 */
export type Kept = { token: string; email: string; sent: boolean; form: { company: string; tax: string; email: string; name: string } } | { done: string };
export function pack(_k: Kept): string { return todo(); }
/** 看不懂的一律 null，不丟錯。 */
export function unpack(_v: string | undefined): Kept | null { return todo(); }
export function cookieOptions(_env: Record<string, string | undefined> = process.env): { httpOnly: boolean; secure: boolean; sameSite: "lax" | "strict"; path: string; maxAge: number } { return todo(); }
