"use server";
// 應徵者用自己的連結送出的動作。不看登入，只憑連結；能做什麼由 iv.invite_* 函式決定。
import { actPublic, type Result } from "../../../core/act.ts";
import { answer, ITEMS, submitRequest, type Answer, type Item } from "../../../core/candidates.ts";
import { messageOf } from "../../../core/errors.ts";

const SEEN: Record<string, boolean> = { yes: true, no: false };
/** data 是真的記下來的項目，畫面要拿它更新「目前的狀態」。 */
export async function choose(f: FormData): Promise<Result<Item[]>> {
  const token = f.get("token");
  const all = ITEMS.map((item): Answer => ({ item, granted: f.has(item), seen: SEEN[String(f.get(`seen_${item}`))] ?? null }));
  // 不同意與撤回先存，自成一筆：新的同意就算被擋下（例如公司停用中），撤回也一定算數
  const no = all.filter((a) => !a.granted), yes = all.filter((a) => a.granted);
  const saved: Item[] = [];
  for (const part of [no, yes]) {
    if (!part[0]) continue;
    const r = await actPublic("", (q) => answer(q, token, part));
    if (r.error) {
      const why = r.error === messageOf("changed") ? "有些選擇在別的地方改過了，例如另一個分頁，所以這次新的同意沒有存。請重新整理，看過目前的選擇再送出。" : r.error;
      return { error: saved[0] ? `沒有勾選的項目已經記下。${why}` : why, data: saved };
    }
    saved.push(...part.map((a) => a.item));
  }
  return { ok: "已記下你的選擇。連結有效時，用同一個連結就能再改。", data: saved };
}
export const request = async (f: FormData): Promise<Result> =>
  actPublic("已提出。公司回覆後，你會在下面看到。", async (q) => { await submitRequest(q, f.get("token"), f.get("kind"), f.get("body")); });
