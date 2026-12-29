// 公司註冊：申請、寄驗證碼、輸入驗證碼、開通。規則在資料庫（db/0005_signup.sql），約定見 CONTRACT.md「公司註冊」。
// 這裡不碰 next/*：讀 cookie、讀標頭、轉頁都在 app/signup/actions.ts。
import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { tell } from "./alert.ts";
import { as, type Db, type Query } from "./db.ts";
import { codeOf, messageOf, UserError } from "./errors.ts";
import { markKey } from "./leave.ts";
import { legal } from "./legal.ts";
import { mailbox, mailService } from "./mail.ts";

export type Mail = { to: string; subject: string; text: string };
/** 寄信服務。沒寄成功就丟錯。真的服務在 mail.ts，由 site() 接上。 */
export type Mailer = { send: (mail: Mail) => Promise<void> };
/** 次數限制。hit 記一次，回傳能不能繼續；被擋下的那次不算。丟錯就不放行。 */
export type Limiter = { hit: (what: "start" | "code", ip: string | null) => boolean | Promise<boolean> };

/** mailer 是 null 代表還沒開放註冊；on 是資料庫，不給就用網站的；ip 是 ipOf() 的結果。 */
export type Deps = { mailer: Mailer | null; limits: Limiter; ip: string | null; on?: Db; /** 等寄信最久幾毫秒，預設 10 秒，超過當作沒寄出 */ wait?: number };
/** 使用者填的原文，還沒檢查。agreed 是勾選時畫面上那一版說明與條款；本機沒有設定假文字時不用。 */
export type Fields = { company: unknown; tax: unknown; email: unknown; name: unknown; agreed?: unknown };

/** code 一定是 say() 有句子的代碼。驗證碼本身不能出現在任何回傳值或記錄裡。 */
export type No = { ok: false; code: string };
/** sent 是 false：申請成立了，但信沒寄出，要請他重寄。email 是資料庫回傳的那一個。 */
export type Started = { ok: true; token: string; email: string; sent: boolean };

const no = (code: string): No => ({ ok: false, code });
/** 沒有身分的一個交易。 */
const run = <T>(d: Deps, f: (q: Query) => Promise<T>) => as({ me: null, tenant: null }, f, d.on);
/** 成功是 null，被拒絕是代碼。 */
const refusal = (p: Promise<unknown>) => p.then(() => null, codeOf);

/** 給頁面用：營運是不是停止了新公司登記。問不到也是 true，不丟錯。 */
export const signupStopped = (on?: Db): Promise<boolean> =>
  as({ me: null, tenant: null }, (q) => q("select iv.switch_on('signup') as yes"), on).then(([r]) => r!.yes !== true, (e) => { codeOf(e); return true; });

/** 太長的不送進資料庫；\0 資料庫收不了，也當作那一欄不正確。 */
function raw(v: unknown, code: string) {
  if (typeof v !== "string" || v.length > 1000 || v.includes("\0")) throw new UserError(code);
  return v;
}
/** 不放使用者填的公司與姓名，不然別人可以借這封信寄垃圾內容。 */
const letter = (to: string, code: string): Mail => ({
  to, subject: "OpenSaid：註冊公司的驗證碼",
  text: `你的驗證碼是 ${code}\n\n請在 10 分鐘內，回到註冊的畫面輸入。如果收到好幾封，請用最新的一封。\n\n如果不是你申請的，請不用理會這封信，也不要把驗證碼告訴別人。`
});
async function deliver(mailer: Mailer, mail: Mail, wait: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([mailer.send(mail), new Promise((_, late) => { timer = setTimeout(late, wait, new Error("timeout")); })]);
    return true;
  } catch {
    // 寄信服務的錯誤可能帶著整封信，所以不記內容
    console.error("[mail] not sent");
    void tell("mail_failed");
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 申請與重寄。順序：沒有 mailer 或說明與條款還沒準備好 → signup_off；沒勾 → agree_tick；勾的不是現在這一版 → agree_changed；超過 IP 次數 → signup_ip（除了記次數，都不碰資料庫）；
 * 申請的交易提交之後才寄，只寄到資料庫回傳的 email。單一欄位的原文超過 1,000 字，直接當作那一欄不正確。
 */
export async function start(d: Deps, f: Fields): Promise<Started | No> {
  const now = legal();
  if (!d.mailer || now.state === "missing") return no("signup_off");
  if (now.state === "ready" && f.agreed !== now.user.version) return no(f.agreed ? "agree_changed" : "agree_tick");
  try {
    if (!(await d.limits.hit("start", d.ip))) return no("signup_ip");
    const given = [raw(f.company, "bad_company"), raw(f.tax, "bad_tax_id"), raw(f.email, "bad_signup_email"), raw(f.name, "bad_name")];
    const [made] = await run(d, (q) => q("select token, code, email from iv.signup_start($1, $2, $3, $4)", given));
    const { token, code, email } = made as { token: string; code: string; email: string };
    return { ok: true, token, email, sent: await deliver(d.mailer, letter(email, code), d.wait ?? 10_000) };
  } catch (e) {
    return no(codeOf(e));
  }
}

/**
 * 輸入驗證碼並開通：check 與 open 是兩個交易。沒有 token → signup_lost；說明與條款還沒準備好 → signup_off；agreed（申請時勾的那一版）不是現在這一版 → agree_changed；
 * 超過 IP 次數 → signup_ip（除了記次數，都不碰資料庫，申請留著，之後同一個驗證碼還能用）。
 * 已經猜對、只是上次開通時斷線的，就算驗證碼過期或次數用完，1 小時內再按一次仍要能開通。
 */
export async function enter(d: Deps, token: string | null, code: unknown, agreed?: unknown): Promise<{ ok: true; trial?: false } | No> {
  if (!token) return no("signup_lost");
  const now = legal();
  if (now.state === "missing") return no("signup_off");
  if (now.state === "ready" && agreed !== now.user.version) return no("agree_changed");
  try {
    if (!(await d.limits.hit("code", d.ip))) return no("signup_ip");
    const typed = raw(code, "bad_code");
    const checked = await refusal(run(d, (q) => q("select iv.signup_check($1, $2)", [token, typed])));
    // 過期或次數用完時，之前可能已經猜對，所以還是試著開通
    if (checked && checked !== "signup_expired" && checked !== "signup_tries") return no(checked);
    let done = false, trial = true;
    const opened = await refusal(run(d, async (q) => { trial = (await q("select iv.signup_open($1, $2) as trial", [token, markKey()]))[0]!.trial; done = true; }));
    if (!opened) return trial ? { ok: true } : { ok: true, trial: false };
    // 開通那一步跑完、提交時才斷線：不知道成立了沒有。更早失敗的一定沒有開通
    if (done && opened === "unavailable") return no("signup_unsure");
    // 沒猜對過的，要說這次真正的原因
    return no(opened === "bad_code" && checked ? checked : opened);
  } catch (e) {
    return no(codeOf(e));
  }
}

const SAY: Record<string, string> = {
  signup_off: "目前還沒開放註冊，請過一陣子再來看看。",
  // 輸入驗證碼那一頁沒有勾選框，重新整理沒有用
  signup_retick: "說明與條款剛換了新版，所以沒有送出。填過的都還在，請按「重新勾選」，看過新版之後再送出一次。",
  signup_ip: "這個網路在一小時內試了太多次，請一小時後再試。",
  signup_lost: "找不到你的申請，可能是超過一小時，或瀏覽器清掉了紀錄。請重新填寫一次。",
  signup_other: "你在另一個分頁用了別的 Email 申請，這次沒有送出。請重新整理這一頁，再繼續。",
  signup_mail: "驗證信沒有寄出，請按「重寄驗證碼」再試一次。",
  // 猜對過、已經開通的申請會刪掉，所以真的過期和「其實已經開好」分不出來，兩種都要說
  signup_expired: "這組驗證碼已失效，請按「重寄驗證碼」。如果之前按確認後沒看到結果，公司可能已經開好了，請先試著登入。",
  signup_unsure: "沒有收到結果，公司可能已經開好了。請先試著登入；登不進去，再按一次「確認」。"
};
/** 給人看的一句話，包含下一步。errors.ts 有的用那一句；這裡另外有 signup_off、signup_ip、signup_lost、signup_other、signup_mail、signup_unsure。 */
export const say = (code: string): string => (Object.hasOwn(SAY, code) ? SAY[code]! : messageOf(code || "unavailable")!);
/** 統編被別人先註冊時，請對方寄信到哪裡。沒設或寫錯是 null：不能答應有地方可以申訴。 */
export const claimTo = (env: Record<string, string | undefined> = process.env): string | null => mailbox(env.CLAIM_EMAIL);
/** 輸入驗證碼那一頁，按下確認或重寄之後的說明。換了新版時 data 是 tick，畫面要給回去勾選的連結。開通可能已經成立、只是沒收到回覆時，data 是 login，畫面要給登入的連結。只看代碼，不會透露別人的統編或 Email 註冊過沒有。 */
export function afterEnter(code: string): { error: string; data?: "login" | "tick" } {
  if (code === "agree_changed") return { error: say("signup_retick"), data: "tick" };
  const to = code === "tax_id_taken" ? claimTo() : null;
  return { error: say(code) + (to ? `如果你們公司沒有人註冊過，請寄信到 ${to}。` : ""), ...(["signup_expired", "signup_unsure", "tax_id_taken"].includes(code) && { data: "login" as const }) };
}

/**
 * 只相信部署平台自己寫的標頭；使用者能自己填的（X-Forwarded-For 等）一律不看。認不出來就是 null。
 * Vercel 文件（2026-11-20 版）：X-Forwarded-For 由平台覆寫，不轉送外面給的 IP，用意就是防止偽造；x-vercel-forwarded-for 和它相同，
 * 差別是前面另有代理時不會被改掉。https://vercel.com/docs/headers/request-headers
 * 例外是企業方案另外買的 Trusted Proxy，開了就要重看這裡。不在 Vercel 上，這個標頭也是使用者能填的，所以要看 VERCEL。
 */
export function ipOf(headers: Headers, env: Record<string, string | undefined> = process.env): string | null {
  const ip = env.VERCEL === "1" ? headers.get("x-vercel-forwarded-for") : null;
  return ip && isIP(ip) ? ip : null;
}

const HOUR = 3600_000, MOST = { start: 10, code: 30 };
/** 同一個來源的寫法都變成同一個：IPv6 只看前 64 位元，包成 IPv6 的 IPv4 還原。 */
function source(ip: string | null): string {
  if (!ip || isIP(ip) !== 6) return ip ?? "";
  // URL 會把 IPv6 變成標準寫法
  const [a = [], b = []] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::").map((x) => (x ? x.split(":") : []));
  const all = [...a, ...Array<string>(8 - a.length - b.length).fill("0"), ...b];
  if (all.slice(0, 6).join(":") !== "0:0:0:0:0:ffff") return all.slice(0, 4).join(":");
  return all.slice(6).flatMap((x) => { const n = parseInt(x, 16); return [n >> 8, n & 255]; }).join(".");
}
/**
 * 記在記憶體的次數限制，只給本機開發用：每個 IP 一小時 10 次申請、30 次輸入碼，分開算。認不出 IP 的全部算同一個。IPv6 以 /64 計。
 * store 的鍵只能是加了隨機鹽的雜湊；過了一小時的要清掉，一分鐘最多掃一次，不然來源一多，每次都要全部看過。
 * 最多記 most 筆，同一來源的申請與輸入碼各佔一筆；再多的新來源和認不出 IP 的算同一個：寧可擋到人，也不讓記憶體一直長。
 */
export function memoryLimits({ now = Date.now, store = new Map(), most = 10_000 }: { now?: () => number; store?: Map<string, number[]>; most?: number } = {}): Limiter {
  const salt = randomBytes(32);
  const name = (what: string, ip: string | null) => createHmac("sha256", salt).update(`${what} ${source(ip)}`).digest("base64url");
  let swept = -Infinity;
  return {
    hit(what, ip) {
      const at = now();
      if (at - swept >= 60_000) {
        swept = at;
        for (const [k, times] of store) if (times.at(-1)! <= at - HOUR) store.delete(k);
      }
      let key = name(what, ip);
      if (!store.has(key) && store.size >= most) key = name(what, null);
      const recent = (store.get(key) ?? []).filter((t) => t > at - HOUR);
      if (recent.length >= MOST[what]) return false;
      store.set(key, [...recent, at]);
      return true;
    }
  };
}

/**
 * 所有主機共用的次數限制，記在資料庫（db/0022_signup_shared.sql），次數和上面一樣。自己一個交易：後面的申請被拒絕，這次仍然算。
 * 資料庫只看得到用 AUTH_SECRET 算的比對值，沒有 IP；IPv4 只有 43 億個，沒有密鑰的雜湊一下子就試得出來。沒有密鑰、資料庫連不上都丟錯，不放行。
 */
export function sharedLimits({ on, secret = process.env.AUTH_SECRET }: { on?: Db; secret?: string } = {}): Limiter {
  return {
    async hit(what, ip) {
      if (!secret || secret.length < 32) {
        console.error("[signup] AUTH_SECRET is missing or too short");
        throw new Error("no secret");
      }
      const key = createHmac("sha256", secret).update(`signup-ip ${what} ${source(ip)}`).digest("base64url");
      return (await as({ me: null, tenant: null }, (q) => q("select iv.signup_hit($1, $2) as ok", [what, key]), on))[0]!.ok === true;
    }
  };
}

/** 本機假信箱。mode 只給測試用：fail 寄不出去，off 等於沒有設定寄信服務。 */
export type FakeMail = Mailer & { mails: Mail[]; mode: "ok" | "fail" | "off" };
export function fakeMail(): FakeMail {
  const box: FakeMail = {
    mails: [], mode: "ok",
    send: async (mail) => {
      if (box.mode !== "ok") throw new Error("fake mail is off");
      box.mails.push(mail);
    }
  };
  return box;
}
export type Site = { mailer: Mailer | null; limits: Limiter; box: FakeMail | null };
const kept = globalThis as unknown as { ivSignup?: { limits: Limiter; box: FakeMail } };
/**
 * 網站用的那一份，放在 globalThis（next dev 每個路由各載入一次模組）。
 * 只有 NODE_ENV 是 development 而且沒有 DATABASE_URL 才有假信箱（box）與記在記憶體的次數；其他情況用寄信服務（不能寄就是 mailer: null）與共用的次數。
 */
export function site(env: Record<string, string | undefined> = process.env): Site {
  const { limits, box } = (kept.ivSignup ??= { limits: memoryLimits(), box: fakeMail() });
  if (env.NODE_ENV !== "development" || env.DATABASE_URL?.trim()) return { mailer: mailService(env), limits: sharedLimits({ secret: env.AUTH_SECRET }), box: null };
  return { mailer: box.mode === "off" ? null : box, limits, box };
}
/** 只給 app/signup/dev/route.dev.ts：清空信箱、mode 改回 ok、次數歸零。 */
export function forget(): void { delete kept.ivSignup; }

export const COOKIE = "iv_signup";
/** 進行中的申請；重寄要用原本填的。 */
export type Waiting = { token: string; email: string; sent: boolean; form: { company: string; tax: string; email: string; name: string; agreed?: string } };
/** cookie 的內容：進行中的申請，或已經開通的 Email。 */
export type Kept = Waiting | { done: string; trial?: false };
export const pack = (k: Kept): string => Buffer.from(JSON.stringify(k)).toString("base64url");
/** 看不懂的一律 null，不丟錯。 */
export function unpack(v: string | undefined): Kept | null {
  try {
    const { done, trial, token, email, sent, form } = JSON.parse(Buffer.from(v ?? "", "base64url").toString());
    if (typeof done === "string") return trial === false ? { done, trial } : { done };
    const { company, tax, email: typed, name, agreed } = form;
    if (typeof sent !== "boolean" || ![token, email, company, tax, typed, name].every((x) => typeof x === "string")) return null;
    return { token, email, sent, form: { company, tax, email: typed, name, ...(typeof agreed === "string" && { agreed }) } };
  } catch {
    return null;
  }
}
export const cookieOptions = (env: Record<string, string | undefined> = process.env): { httpOnly: boolean; secure: boolean; sameSite: "lax" | "strict"; path: string; maxAge: number } =>
  ({ httpOnly: true, secure: env.NODE_ENV === "production", sameSite: "lax", path: "/signup", maxAge: 3600 });

/** 清掉過期、沒完成的申請與寄送紀錄。排程每小時叫一次，見 app/signup/sweep/route.ts。 */
export const purge = async (): Promise<void> => void (await as({ me: null, tenant: null }, (q) => q("select iv.signup_purge()")));
