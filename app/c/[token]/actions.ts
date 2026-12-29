"use server";
// 應徵者用自己的連結送出的動作。不看登入，只憑連結；能做什麼由 iv.invite_* 函式決定。
import { actPublic, isForm, NOT_FORM, type Result } from "../../../core/act.ts";
import { answer, ITEMS, submitRequest, visit, type Answer, type Choices } from "../../../core/candidates.ts";
import { messageOf } from "../../../core/errors.ts";

// 共用的句子有些是寫給公司人員看的，這裡換成應徵者看得懂的
const WHY = new Map([
  [messageOf("changed"), "你的選擇剛剛有更新，例如在另一個分頁改過，或公司替你登記了撤回，所以這次新的同意沒有存。請看過現在的狀態，再送出一次。"],
  [messageOf("old_notice"), "公司更新了說明，這是舊的連結，不能新增同意。請改用公司最後一次給你的連結。用這個連結還是可以撤回同意或提出要求。"],
  [messageOf("candidate_closed"), "這次應徵已經結束，不能再新增同意。你還是可以撤回同意或提出要求。"]
]);
/** data 是送出後公司記下的狀態，不管有沒有成功都給，畫面才接得下去；讀不到就沒有。 */
export async function choose(f: FormData): Promise<Result<Choices>> {
  if (!isForm(f)) return NOT_FORM;
  const token = f.get("token");
  const all = ITEMS.map((item): Answer => ({ item, granted: f.has(item), seen: String(f.get(`seen_${item}`) ?? "") || null }));
  // 舊分頁沒有線上會議這一項，不能當成不同意
  if (f.has("seen_call")) all.push({ item: "call", granted: f.has("call"), seen: String(f.get("seen_call")) || null, wording: Number(f.get("wording")) });
  // 不同意與撤回先存，自成一筆：新的同意就算被擋下（例如公司停用中），撤回也一定算數
  const no = all.filter((a) => !a.granted), yes = all.filter((a) => a.granted);
  const now = async () => (await actPublic("", async (q) => ({ ok: true, data: (await visit(q, token))?.choices }))).data;
  let saved = false;
  for (const part of [no, yes]) {
    if (!part[0]) continue;
    const r = await actPublic("", (q) => answer(q, token, part));
    if (r.error) {
      const why = WHY.get(r.error) ?? r.error;
      return { error: saved ? `沒有勾選的項目已經記下。${why}` : why, data: await now() };
    }
    saved = true;
  }
  return { ok: "已記下你的選擇。連結有效時，用同一個連結就能再改。", data: await now() };
}
export const request = async (f: FormData): Promise<Result> =>
  !isForm(f) ? NOT_FORM : actPublic("已提出。公司回覆後，你會在下面看到。", async (q) => { await submitRequest(q, f.get("token"), f.get("kind"), f.get("body")); });
