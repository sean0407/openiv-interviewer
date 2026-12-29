"use server";
// 結案與刪除。只有這兩個動作；能不能做由資料庫決定，規則在 core/closing.ts。沒同意說明與條款也能做。
import { act, type Result } from "../../core/act.ts";
import * as c from "../../core/closing.ts";
import { messageOf } from "../../core/errors.ts";

export async function close(f: FormData): Promise<Result> {
  const r = await act("已結案。", f, (q) => c.closeCandidates(q, f.getAll("candidate"), f.getAll("live")), true);
  return r.error === messageOf("changed") ? { error: "這次沒有結案：畫面打開之後情況變了，可能剛開始一場面試。請重新整理，看過再按一次。" } : r;
}
export const remove = async (f: FormData): Promise<Result> => act("已刪除。", f, (q) => c.deleteCandidate(q, f.get("candidate"), f.get("name")), true);
