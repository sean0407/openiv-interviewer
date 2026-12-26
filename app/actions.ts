"use server";
// 會改資料的動作。來源檢查由 Next 的 server action 處理；權限由資料庫規則決定。
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { Query } from "../core/db.ts";
import { as } from "../core/db.ts";
import { codeOf, messageOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { begin, context, devLogin, finish } from "../core/session.ts";

export type Result = { error?: string; ok?: string };

async function act(ok: string, f: (q: Query, who: { me: string; tenant: string }) => Promise<unknown>): Promise<Result> {
  const c = await context();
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
  const r = await act("", async (q, who) => { made = await h.addJob(q, who, form.get("title"), form.get("description")); });
  if (r.error) return r;
  redirect(`/jobs/${made}`);
}
export const editJob = async (f: FormData) => act("已儲存。", (q) => h.editJob(q, f.get("job"), f.get("version"), f.get("title"), f.get("description")));
export const setStatus = async (f: FormData) => act("狀態已更新。", (q) => h.setStatus(q, f.get("job"), f.get("status")));
export const assign = async (f: FormData) => act("已更新。", (q, who) => h.assign(q, who.tenant, f.get("job"), f.get("account"), f.get("lead") === "1"));
export const unassign = async (f: FormData) => act("已移除。", (q) => h.unassign(q, f.get("job"), f.get("account")));
export const addPerson = async (f: FormData) => act("已加入。對方用這個 Email 的 Google 帳號就能登入。", (q) => h.addPerson(q, f.get("email"), f.get("name"), f.has("admin"), f.has("hire")));
export const editPerson = async (f: FormData) => act("已儲存。", (q) => h.editPerson(q, f.get("account"), f.has("admin"), f.has("hire"), f.has("active")));

export async function switchCompany(form: FormData) {
  const c = await context();
  const to = c.all.find((t) => t.tenant_id === form.get("tenant"));
  if (to) await begin({ me: c.who.me, tenant: to.tenant_id }, c.exp);
  redirect("/");
}
export async function signOut() {
  await finish();
  redirect("/login");
}
/** 只在本機開發有效：用假帳號登入。 */
export async function signInDev(form: FormData) {
  if (!devLogin()) redirect("/login");
  const email = String(form.get("email"));
  const me = (await as({ me: null, tenant: null }, (q) => q("select iv.sign_in($1, $2) as id", [email, `dev:${email}`])))[0]!.id as string | null;
  if (!me) redirect("/login?error=not_allowed");
  await begin({ me, tenant: null });
  redirect("/");
}
