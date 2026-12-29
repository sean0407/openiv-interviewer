"use server";
// 會改資料的動作。來源檢查由 Next 的 server action 處理；權限由資料庫規則決定。
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { after } from "next/server.js";
import { act, actInBrowser, isForm, type Result } from "../core/act.ts";
import { as, type Query } from "../core/db.ts";
import * as h from "../core/hiring.ts";
import { signInKey } from "../core/leave.ts";
import { deliver, see, told } from "../core/roles.ts";
import { begin, devLogin, finish, signedIn } from "../core/session.ts";

export type { Result };

export async function addJob(form: FormData): Promise<Result> {
  let made = "";
  const r = await act("", form, async (q, who) => { made = await h.addJob(q, who, form.get("title"), form.get("description")); });
  if (r.error) return r;
  redirect(`/jobs/${made}`);
}
export const editJob = async (f: FormData) => act("已儲存。", f, (q) => h.editJob(q, f.get("job"), f.get("version"), f.get("title"), f.get("description")));
export const setStatus = async (f: FormData) => act("狀態已更新。", f, (q) => h.setStatus(q, f.get("job"), f.get("status")));
/** 會動到別人身分的：在同一個交易問通知了幾個人，接在結果後面；提交之後才寄信，寄信不讓人等，也不影響結果。 */
async function moving(run: typeof act, ok: string, f: FormData, g: (q: Query, who: { me: string; tenant: string }) => Promise<unknown>): Promise<Result> {
  let mail: { me: string; tenant: string } | null = null, said = "";
  const r = await run(ok, f, async (q, who) => { await g(q, who); said = await told(q); if (said) mail = who; });
  if (r.error !== undefined) return { error: r.error };
  if (mail) after(deliver("mine", { who: mail }));
  return { ok: ok + said };
}
export const assign = async (f: FormData) => moving(act, "已更新。", f, (q, who) => h.assign(q, who.tenant, f.get("job"), f.get("account"), f.get("lead") === "1"));
export const unassign = async (f: FormData) => moving(act, "已移除。", f, (q) => h.unassign(q, f.get("job"), f.get("account")));
/** 人員變動通知按「知道了」。 */
export const seeRoles = async (f: FormData) => act("已記下。之後有新的變動，會再出現在這裡。", f, (q) => see(q, f.get("ids")));
export const addPerson = async (f: FormData) => moving(actInBrowser, "已加入。對方用這個 Email 的 Google 帳號就能登入。", f, (q) => h.addPerson(q, f.get("email"), f.get("name"), f.has("admin"), f.has("hire")));
export const editPerson = async (f: FormData) => moving(actInBrowser, "已儲存。", f, (q) => h.editPerson(q, f.get("account"), f.get("version"), f.has("admin"), f.has("hire"), f.has("active")));

export async function switchCompany(form: FormData) {
  if (!isForm(form)) redirect("/choose");
  const s = await signedIn();
  const to = s.all.find((t) => t.tenant_id === form.get("tenant"));
  if (!to) redirect("/choose");
  await begin({ me: s.me, tenant: to.tenant_id, device: s.device, at: s.at, key: s.key, id: s.id }, s.exp);
  redirect("/");
}
export async function signOut() {
  redirect((await finish()) ? "/login" : "/login?error=sign_out_partly");
}
/** 只在本機開發有效：用假帳號登入。 */
export async function signInDev(form: FormData) {
  if (!(await devLogin()) || !isForm(form)) redirect("/login");
  const email = String(form.get("email"));
  if (!email.endsWith(".test")) redirect("/login?error=not_allowed");
  const leave = form.get("for") === "leave", login = leave ? "/login?for=leave&error=" : "/login?error=";
  const who = await as({ me: null, tenant: null }, (q) => signInKey(q, email, `dev:${email}`, leave));
  if (!who) redirect(`${login}not_allowed`);
  await begin({ ...who, tenant: null, at: Date.now(), id: randomUUID() });
  redirect(leave ? "/leave" : "/");
}
