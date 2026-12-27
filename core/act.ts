// 伺服器動作共用的外層：核對登入與公司、在一個交易裡做事、把錯誤變成給人看的一句話。各資料夾的 actions.ts 都經過這裡。
import { revalidatePath } from "next/cache";
import type { Query } from "./db.ts";
import { codeOf, messageOf } from "./errors.ts";
import { forForm } from "./session.ts";

export type Result = { error?: string; ok?: string };

/** f 在資料庫交易裡執行，不能在裡面等 AI。 */
export async function act(ok: string, form: FormData, f: (q: Query, who: { me: string; tenant: string }) => Promise<unknown>): Promise<Result> {
  try {
    const c = await forForm(form.get("tenant"));
    await c.run((q) => f(q, c.who));
  } catch (e) {
    return { error: messageOf(codeOf(e))! };
  }
  revalidatePath("/", "layout");
  return { ok };
}
