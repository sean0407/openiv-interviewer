"use server";
// 面試頁會改資料的動作。權限由資料庫規則決定；桌面 App 走 app/api/desk/。
import { redirect } from "next/navigation";
import { act, actInBrowser, isForm, NOT_FORM, type Result } from "../../core/act.ts";
import { assigned, deskCode, plan, request, setSpeaker } from "../../core/live.ts";
import { endInterview, startInterview } from "../../core/quota.ts";
import { begin, signedIn } from "../../core/session.ts";

export async function schedule(f: FormData): Promise<Result> {
  let made = "";
  const r = await act("", f, async (q, who) => { made = await plan(q, who, f.get("candidate")); });
  if (r.error) return r;
  redirect(`/interviews/${made}`);
}
/** 只有被指派的人能開始或結束，和桌面 App 一樣。換了新版的說明與條款時，進行中的那一場還能結束、改說話的人。 */
export const manual = async (f: FormData): Promise<Result> => act("已改用手動記錄。", f, async (q) => { await startInterview(q, await assigned(q, f.get("interview")), "manual"); });
export const finish = async (f: FormData): Promise<Result> => !isForm(f) ? NOT_FORM : act("面試已結束。", f, async (q) => { await endInterview(q, await assigned(q, f.get("interview"))); }, { interview: f.get("interview") });
export const fixSpeaker = async (f: FormData): Promise<Result> => !isForm(f) ? NOT_FORM : act("", f, (q) => setSpeaker(q, f.get("interview"), f.get("line"), f.get("speaker")), { interview: f.get("interview") });

/** 本人按下「數字一樣，允許登入」。data 是回到 App 的連結；憑證要等 App 用自己的祕密來換才會建立。 */
export const allow = async (f: FormData): Promise<Result<string>> =>
  actInBrowser("", f, async (_, who) => {
    const r = request(f.get("challenge"), f.get("state"));
    if (!r) return { ok: false, message: "這個登入連結不完整。請回到 OpenSaid App 重新按「登入」。" };
    return { ok: true, data: `opensaid://login?code=${deskCode(who, r.challenge)}&state=${r.state}` };
  }, true);
/** 屬於好幾家公司的人，在允許之前選 App 要用哪一家。和 app/actions.ts 的 switchCompany 一樣，只是回到這一次請求。 */
export async function choose(f: FormData) {
  if (!isForm(f)) redirect("/");
  const s = await signedIn(), r = request(f.get("challenge"), f.get("state")), to = s.all.find((c) => c.tenant_id === f.get("tenant"));
  if (!r) redirect("/");
  if (to) await begin({ me: s.me, tenant: to.tenant_id, device: s.device, at: s.at, key: s.key, id: s.id }, s.exp);
  redirect(`/interviews/device?challenge=${r.challenge}&state=${r.state}`);
}
