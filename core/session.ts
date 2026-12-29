// 每個頁面與動作都從 context() 取身分。帳號、公司是否還有效，每次都重新查，停用立刻生效。
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server.js";
import { cache } from "react";
import { as, type Query } from "./db.ts";
import { codeOf, UserError } from "./errors.ts";
import { blocked } from "./legal.ts";
import { letters } from "./visible.ts";
import { devAllowed, isFresh, open, seal, stands, type Session } from "./token.ts";

const HOURS = 12;
const COOKIE = "iv_session";
export const devLogin = async () => devAllowed(process.env, (await headers()).get("host"));

export function secret() {
  const s = process.env.AUTH_SECRET ?? "";
  if (s.length < 32) throw new Error("AUTH_SECRET is missing or too short");
  return s;
}
export async function begin(s: Omit<Session, "exp">, exp = Date.now() + HOURS * 3600_000) {
  (await cookies()).set(COOKIE, seal({ ...s, exp }, secret()), {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", expires: new Date(exp)
  });
}
/** 登出。App 的登入連那張裝置憑證一起作廢，不然它馬上又能換一張；作廢不了就丟錯，不說已經登出。
 * 瀏覽器的一定刪掉自己的 cookie；沒能記進資料庫（被複製走的還能用到到期）回 false。 */
export async function finish(): Promise<boolean> {
  const jar = await cookies(), s = open(jar.get(COOKIE)?.value, secret());
  if (s?.device) await as(s, (q) => q("update iv.devices set revoked_at = now() where token_hash = $1 and revoked_at is null", [s.device]));
  jar.delete(COOKIE);
  if (!s || s.device || s.id === undefined) return true;
  // 多留 1 小時：資料庫的鐘快一點，紀錄才不會比登入先過期
  const kept = as({ me: s.me, tenant: null }, (q) => q("select iv.sign_out($1, $2)", [s.id, new Date(s.exp + 3600_000)])).then(() => true, (e) => { codeOf(e); return false; });
  try { after(kept); } catch { /* 不在要求裡 */ }
  // 刪 cookie 要等這裡回應才送得到瀏覽器，所以資料庫卡住時不能一直等
  let stop: NodeJS.Timeout | undefined;
  return Promise.race([kept, new Promise<boolean>((done) => { stop = setTimeout(() => { console.error("[db] sign_out_slow"); done(false); }, 5000); })]).finally(() => clearTimeout(stop));
}

/** tax：名單裡有同名的才有，用來分辨是哪一家。 */
export type Company = { tenant_id: string; tenant_name: string; tax?: string; name: string; email: string; is_admin: boolean; can_hire: boolean };
/** 任何人都能註冊同名的公司、把別人加進去：看起來同名的（全形半形、大小寫、空白與看不見的字都不算差別）要寫統編。 */
async function told<C extends { tenant_id: string; tenant_name: string }>(q: Query, all: C[]): Promise<(C & { tax?: string })[]> {
  const looks = all.map((c) => letters(c.tenant_name.normalize("NFKC")).flat.toLowerCase()), same = looks.map((x) => looks.indexOf(x) !== looks.lastIndexOf(x));
  if (!same.includes(true)) return all;
  const ids = await q("select tenant_id, tax_id from iv.my_tax_ids()");
  return all.map((c, i) => {
    if (!same[i]) return c;
    const id = ids.find((x) => x.tenant_id === c.tenant_id)?.tax_id;
    return { ...c, tax: id ? `統編 ${id}` : "沒有登記統編" };
  });
}
const current = cache(async () => {
  const s = open((await cookies()).get(COOKIE)?.value, secret());
  if (!s) return null;
  const all = await as({ me: s.me, tenant: s.device ? s.tenant : null }, async (q) => {
    if (s.device) await q("select iv.device_seen($1)", [s.device]);
    // App 的登入：憑證每次都查，作廢、過期、停用就等同沒登入；而且只有憑證的那一家公司
    if (s.device && !(await q("select 1 from iv.devices where token_hash = $1 and revoked_at is null and expires_at > now()", [s.device])).length) return null;
    // 瀏覽器的登入：登出、解除 Google 綁定之後就不算數。App 的不用比，那時憑證已經作廢
    if (!s.device && !(await stands(q, s))) return null;
    // App 只有一家，但還是要和本人的其他家比過，同名的才寫得出統編
    const mine = await told(q, (await q("select * from iv.my_tenants()")) as Company[]);
    return s.device ? mine.filter((c) => c.tenant_id === s.tenant) : mine;
  });
  if (!all) return null;
  // 不替使用者猜公司：有好幾家或原本那家已經不能用，就請他自己選
  const here = s.tenant ? all.find((c) => c.tenant_id === s.tenant) : all.length === 1 ? all[0] : undefined;
  return { ...s, all, here };
});
const enter = <W extends { me: string; tenant: string }>(who: W) => ({ who, run: <T,>(f: (q: Query) => Promise<T>) => as(who, f) });

/** 沒同意說明與條款也能用的（CONTRACT.md「在伺服器擋」列的那些）：true 是一律可以；interview 是換了新版時，進行中的那一場做得完。沒寫就是要擋。 */
export type Open = true | { interview: unknown };
const stopped = cache((me: string, tenant: string, interview?: unknown) => as({ me, tenant }, (q) => blocked(q, interview)));

/** 頁面用：沒登入或沒有公司就轉走。這裡不看同意了沒有，一般的頁面要用 context()。 */
export async function signedIn() {
  const s = (await current()) ?? redirect("/login");
  if (!s.all[0]) redirect("/login?error=not_allowed");
  return s;
}
/** stop()：還沒同意時是哪個代碼，給 open 的頁面決定要不要放連到別頁的連結。inApp：桌面 App 的登入。管理的頁面在 App 裡不能用，看到它就改畫 components/browser-only.tsx。還沒同意說明與條款就轉到 /agree，open 是例外。 */
export async function context(open?: Open) {
  const { me, all, here, device } = await signedIn();
  if (!here) redirect("/choose");
  if (open !== true && (await stopped(me, here.tenant_id, open?.interview))) redirect("/agree");
  return { here, all, inApp: device !== undefined, stop: () => stopped(me, here.tenant_id, undefined), ...enter({ me, tenant: here.tenant_id }) };
}
/** 停止使用那一頁：公司停權也進得來，所以不看 my_tenants，只看我管理哪幾家。沒登入是 null。 */
export const forLeave = cache(async () => {
  const s = open((await cookies()).get(COOKIE)?.value, secret());
  if (!s) return null;
  if (s.device) return { me: s.me, inApp: true, fresh: false, companies: [] };
  const companies = await as({ me: s.me, tenant: null }, async (q) => (!(await stands(q, s)) ? null : told(q, (await q("select tenant_id, tenant_name, status from iv.leave_companies()")) as { tenant_id: string; tenant_name: string; status: string }[])));
  if (!companies) return null;
  return { me: s.me, inApp: false, fresh: isFresh(s), companies };
});
/** 停止使用的表單與下載：App 不行；公司由表單帶，要是我管理的那幾家之一。needFresh：要剛登入。 */
export async function forLeaveForm(tenant: unknown, needFresh = false) {
  const s = await forLeave();
  if (!s) throw new UserError("signed_out");
  if (s.inApp) throw new UserError("browser_only");
  const at = s.companies.find((c) => c.tenant_id === tenant);
  if (!at) throw new UserError("forbidden");
  if (needFresh && !s.fresh) throw new UserError("login_again");
  return enter({ me: s.me, tenant: at.tenant_id });
}
/** 表單用：不轉走，讓畫面留著使用者打的字。表單是替哪家公司開的，就只能寫進那一家。browserOnly：App 的登入不能做的事。open：沒同意說明與條款也能做的。who.key 只有登入帶著的才有，給 deskCode 用。 */
export async function forForm(tenant: unknown, browserOnly = false, open?: Open) {
  const s = await current();
  if (!s) throw new UserError("signed_out");
  if (browserOnly && s.device) throw new UserError("browser_only");
  if (!s.here || s.here.tenant_id !== tenant) throw new UserError("other_company");
  const why = open === true ? null : await stopped(s.me, s.here.tenant_id, open?.interview);
  if (why) throw new UserError(why);
  return enter<{ me: string; tenant: string; key?: string }>({ me: s.me, tenant: s.here.tenant_id, ...(s.key !== undefined && { key: s.key }) });
}
