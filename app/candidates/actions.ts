"use server";
// 負責人與管理員在應徵者頁會改資料的動作。權限由資料庫規則決定；問 AI 在 suggest/route.ts。
import { redirect } from "next/navigation";
import { act, type Result } from "../../core/act.ts";
import * as c from "../../core/candidates.ts";
import { messageOf } from "../../core/errors.ts";

const parse = (v: unknown): any => {
  try {
    return JSON.parse(String(v));
  } catch {
    return undefined;
  }
};

export async function add(f: FormData): Promise<Result> {
  let made = "";
  const r = await act("", f, async (q, who) => { made = await c.addCandidate(q, who, f.get("job"), f.get("name"), f.get("email")); });
  if (r.error) return r;
  redirect(`/candidates/${made}`);
}
/** data 是存好之後的新記號，畫面要拿它才能接著存。 */
export const storeResume = async (f: FormData): Promise<Result<string>> =>
  act("履歷已儲存。", f, async (q, who) => ({ ok: true, data: await c.saveResume(q, who, f.get("candidate"), f.get("mark"), f.get("body")) }));
export async function storeFollowUps(f: FormData): Promise<Result<string>> {
  const r = await act("追問已儲存。", f, async (q, who) => ({ ok: true, data: await c.saveFollowUps(q, who, f.get("candidate"), f.get("mark"), parse(f.get("items")), f.get("ai") === "1") }));
  // 只有 AI 的草稿會被同意擋下，要說清楚怎麼樣才存得了其他的
  return r.error === messageOf("no_consent") ? { error: "應徵者沒有同意 AI 輔助，或已經撤回，所以 AI 的草稿不能存，這次都沒有儲存。刪掉標著「AI 草稿」的格子，就能存其他的追問。" } : r;
}
/** 改姓名與 Email。data 是存好的樣子。 */
export const rename = async (f: FormData): Promise<Result<{ name: string; email: string }>> =>
  act("已儲存。", f, async (q) => ({ ok: true, data: await c.renameCandidate(q, f.get("candidate"), { name: f.get("seen_name"), email: f.get("seen_email") }, f.get("name"), f.get("email")) }));
/** 只給負責人自己看，還沒送出去。 */
export const preview = async (f: FormData): Promise<Result<{ text: string; mark: string; seen: string }>> =>
  act("", f, async (q) => ({ ok: true, data: await c.previewResume(q, f.get("candidate")) }));

export const assign = async (f: FormData): Promise<Result> => act("已指派。", f, (q, who) => c.assignInterviewer(q, who, f.get("candidate"), f.get("account")));
export const unassign = async (f: FormData): Promise<Result> => act("已移除。", f, (q) => c.unassignInterviewer(q, f.get("candidate"), f.get("account")));

/** token 只在這一次的回覆裡出現，不寫進網址、紀錄或資料庫。 */
export const invite = async (f: FormData): Promise<Result<{ id: string; token: string }>> =>
  act("連結做好了。請複製後傳給應徵者。", f, async (q, who) => ({ ok: true, data: await c.createInvite(q, who, f.get("candidate")) }));
export const revoke = async (f: FormData): Promise<Result> => act("連結已作廢。", f, (q) => c.revokeInvite(q, f.get("invite")));
export const withdraw = async (f: FormData): Promise<Result> => act("已登記撤回。", f, (q) => c.withdrawFor(q, f.get("candidate"), f.get("item")));
export const reply = async (f: FormData): Promise<Result> =>
  act("已回覆，應徵者用原本的連結就看得到。", f, async (q, who) => {
    const seen = parse(f.get("seen"));
    return seen === null || typeof seen === "string" ? c.handleRequest(q, who, f.get("request"), seen, f.get("result")) : { ok: false };
  });
/** data 是發布後的版本號，畫面要拿它才能接著發布。 */
export const publish = async (f: FormData): Promise<Result<number>> =>
  act("已發布。之後產生的連結都會用這一版。", f, async (q, who) => ({ ok: true, data: await c.publishNotice(q, who, f.get("body"), f.get("days"), f.get("contact"), f.get("seen")) }));
