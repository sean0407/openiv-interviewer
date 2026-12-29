"use server";
// 公司註冊的動作。讀寫 cookie、取 IP、轉頁在這裡，其他都在 core/signup.ts。
import { cookies, headers } from "next/headers";
import { redirect, RedirectType } from "next/navigation";
import { isForm, NOT_FORM, type Result } from "../../core/act.ts";
import { afterEnter, COOKIE, cookieOptions, enter, ipOf, pack, say, site, start, unpack, type Deps, type Kept, type Waiting } from "../../core/signup.ts";

const deps = async (): Promise<Deps> => {
  const { mailer, limits } = site();
  return { mailer, limits, ip: ipOf(await headers()) };
};
const keep = async (k: Kept) => void (await cookies()).set(COOKIE, pack(k), cookieOptions());
/** 重畫輸入驗證碼那一頁，不多一筆瀏覽紀錄，上一頁才回得去。 */
const again = () => redirect("/signup/code", RedirectType.replace);

/** 進行中的申請。cookie 不見了或已經開通就重畫，那一頁會說怎麼辦；和畫面上寫的 Email 不同就是 null。 */
async function waiting(f: FormData): Promise<Waiting | null> {
  const kept = unpack((await cookies()).get(COOKIE)?.value) ?? again();
  if (f.get("email") !== ("done" in kept ? kept.done : kept.email)) return null;
  return "done" in kept ? again() : kept;
}

/** 填表送出。成功（包括信沒寄出）就轉到 /signup/code。 */
export async function apply(f: FormData): Promise<Result> {
  if (!isForm(f)) return NOT_FORM;
  const form = { company: f.get("company"), tax: f.get("tax"), email: f.get("email"), name: f.get("name"), agreed: f.get("agreed") };
  const r = await start(await deps(), form);
  if (!r.ok) return { error: say(r.code) };
  // 收下的欄位一定是文字。去掉多餘的空白，cookie 才不會超過 4 KB 被瀏覽器丟掉
  const { company, tax, name, agreed } = form as Waiting["form"];
  await keep({ token: r.token, email: r.email, sent: r.sent, form: { company: company.trim(), tax: tax.normalize("NFKC").replace(/[\s-]/g, ""), email: r.email, name: name.trim(), ...(agreed && { agreed }) } });
  redirect("/signup/code");
}
/** 輸入驗證碼。 */
export async function confirm(f: FormData): Promise<Result> {
  if (!isForm(f)) return NOT_FORM;
  const now = await waiting(f);
  if (!now) return { error: say("signup_other") };
  const r = await enter(await deps(), now.token, f.get("code"), now.form.agreed);
  if (!r.ok) return afterEnter(r.code);
  await keep({ done: now.email, ...(r.trial === false && { trial: false as const }) });
  return again();
}
/** 清掉這個瀏覽器記得的申請，回到空白的表單。 */
export async function clear(): Promise<Result> {
  const { path } = cookieOptions();
  (await cookies()).delete({ name: COOKIE, path });
  redirect("/signup", RedirectType.replace);
}
/** 用原本填的內容再寄一次。 */
export async function resend(f: FormData): Promise<Result> {
  if (!isForm(f)) return NOT_FORM;
  const now = await waiting(f);
  if (!now) return { error: say("signup_other") };
  const r = await start(await deps(), now.form);
  if (!r.ok) return r.code === "agree_changed" ? afterEnter(r.code) : { error: say(r.code) };
  await keep({ ...now, token: r.token, email: r.email, sent: r.sent });
  return r.sent ? { ok: "已重寄驗證碼。請用最新的一封，之前的不能用了。" } : { error: say("signup_mail") };
}
