"use server";
// 會改資料的動作。來源檢查由 Next 的 server action 處理；權限由資料庫規則決定。
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { Query } from "../core/db.ts";
import { as } from "../core/db.ts";
import { codeOf, messageOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { begin, context, devLogin, finish, signedIn } from "../core/session.ts";

export type Result = { error?: string; ok?: string };

async function act(ok: string, form: FormData, f: (q: Query, who: { me: string; tenant: string }) => Promise<unknown>): Promise<Result> {
  const c = await context();
  // 表單是替哪家公司開的就只能寫進那一家；另一個分頁切換過公司時要擋下
  if (form.get("tenant") !== c.who.tenant) return { error: messageOf("other_company")! };
  try {
    await c.run((q) => f(q, c.who));
  } catch (e) {
    return { error: messageOf(codeOf(e))! };
  }
  revalidatePath("/", "layout");
  return { ok };
}

export async function addJob(form: FormData): Promise<Result> {
  let made = "";
  const r = await act("", form, async (q, who) => { made = await h.addJob(q, who, form.get("title"), form.get("description")); });
  if (r.error) return r;
  redirect(`/jobs/${made}`);
}
export const editJob = async (f: FormData) => act("已儲存。", f, (q) => h.editJob(q, f.get("job"), f.get("version"), f.get("title"), f.get("description")));
export const setStatus = async (f: FormData) => act("狀態已更新。", f, (q) => h.setStatus(q, f.get("job"), f.get("status")));
export const assign = async (f: FormData) => act("已更新。", f, (q, who) => h.assign(q, who.tenant, f.get("job"), f.get("account"), f.get("lead") === "1"));
export const unassign = async (f: FormData) => act("已移除。", f, (q) => h.unassign(q, f.get("job"), f.get("account")));
export const addPerson = async (f: FormData) => act("已加入。對方用這個 Email 的 Google 帳號就能登入。", f, (q) => h.addPerson(q, f.get("email"), f.get("name"), f.has("admin"), f.has("hire")));
export const editPerson = async (f: FormData) => act("已儲存。", f, (q) => h.editPerson(q, f.get("account"), f.get("version"), f.has("admin"), f.has("hire"), f.has("active")));

export async function switchCompany(form: FormData) {
  const s = await signedIn();
  const to = s.all.find((t) => t.tenant_id === form.get("tenant"));
  if (!to) redirect("/choose");
  await begin({ me: s.me, tenant: to.tenant_id }, s.exp);
  redirect("/");
}
export async function signOut() {
  await finish();
  redirect("/login");
}
/** 只在本機開發有效：用假帳號登入。 */
export async function signInDev(form: FormData) {
  if (!(await devLogin())) redirect("/login");
  const email = String(form.get("email"));
  if (!email.endsWith(".test")) redirect("/login?error=not_allowed");
  const me = (await as({ me: null, tenant: null }, (q) => q("select iv.sign_in($1, $2) as id", [email, `dev:${email}`])))[0]!.id as string | null;
  if (!me) redirect("/login?error=not_allowed");
  await begin({ me, tenant: null });
  redirect("/");
}
