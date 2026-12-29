// 伺服器動作共用的外層：核對登入與公司、在一個交易裡做事、把錯誤變成給人看的一句話。各資料夾的 actions.ts 都經過這裡。
import { revalidatePath } from "next/cache";
import { as, type Query } from "./db.ts";
import { codeOf, messageOf } from "./errors.ts";
import { forForm, forLeaveForm, type Open } from "./session.ts";

/** 給畫面的結果：error 或 ok 是一句話；problems 是內容哪裡有問題，data 是動作明確要交給畫面的值。 */
export type Result<D = unknown, P = unknown> = { error?: string; ok?: string; problems?: P[]; data?: D };
/**
 * 做事的 f 可以回傳兩種有意義的東西，其他回傳值（例如資料列）一律不給畫面：
 * - { ok: false, message, problems? }：內容有問題。整個交易取消，畫面拿到 { error: message, problems }；沒寫 message 就用預設句子
 * - { ok: true, data }：成功，data 會送到瀏覽器，只放畫面需要的
 */
export type ResultOf<R> = Result<
  R extends { ok: boolean; data: infer D } ? D : never,
  R extends { ok: boolean; problems: (infer P)[] } ? P : never
>;

/** 把 f 的回傳值變成 Result；act 與 askRoute 共用。 */
export function resultOf<R>(ok: string, value: R): ResultOf<R> {
  const v = value as { ok?: unknown; message?: unknown; problems?: unknown; data?: unknown } | null | undefined;
  if (v?.ok === false) return { error: (typeof v.message === "string" && v.message.trim()) || messageOf("refused")!, ...(v.problems ? { problems: v.problems } : {}) } as ResultOf<R>;
  return { ok, ...(v?.ok === true && v.data !== undefined ? { data: v.data } : {}) } as ResultOf<R>;
}

/** 我們的頁面一定送表單。別人直接打動作的網址，送來的可能是任何東西（沒登入也送得到），不能當成程式錯誤去通知。 */
export const isForm = (f: unknown): f is FormData => f instanceof FormData;
/** 收到的不是表單時回的那一句。先讀 f.get 才做事的動作，第一行就要擋。 */
export const NOT_FORM = { error: messageOf("refused")! };

/** open 核對身分，回傳「在這個身分的交易裡執行」。 */
async function settle<R>(ok: string, open: () => Promise<(f: (q: Query) => Promise<ResultOf<R>>) => Promise<ResultOf<R>>>, f: (q: Query) => Promise<R>): Promise<ResultOf<R>> {
  let refused: ResultOf<R> | undefined, done: ResultOf<R>;
  try {
    const run = await open();
    done = await run(async (q) => {
      const r = resultOf(ok, await f(q));
      if (r.error === undefined) return r;
      refused = r;
      throw new Error("refused"); // 丟錯，交易才會取消
    });
  } catch (e) {
    return refused ?? { error: messageOf(codeOf(e))! };
  }
  revalidatePath("/", "layout");
  return done;
}

type Me = { me: string; tenant: string; key?: string };
/** 登入的人用。還沒同意說明與條款的一律擋下，open 是例外（core/session.ts）。f 在資料庫交易裡執行，不能在裡面等 AI（問 AI 用 core/ask.ts）。 */
export const act = <R,>(ok: string, form: FormData, f: (q: Query, who: Me) => Promise<R>, open?: Open) => staff(ok, form, f, false, open);
/** 和 act 一樣，但桌面 App 的登入不能做（代碼 browser_only）：成員管理、購買與退款、發布告知頁、允許別的 App 登入、登出電腦。 */
export const actInBrowser = <R,>(ok: string, form: FormData, f: (q: Query, who: Me) => Promise<R>, open?: Open) => staff(ok, form, f, true, open);
async function staff<R>(ok: string, form: FormData, f: (q: Query, who: Me) => Promise<R>, browserOnly: boolean, open?: Open): Promise<ResultOf<R>> {
  if (!isForm(form)) return NOT_FORM as ResultOf<R>;
  let who: Me;
  return settle(ok, async () => {
    const c = await forForm(form.get("tenant"), browserOnly, open);
    who = c.who;
    return c.run;
  }, (q) => f(q, who));
}
/** 停止使用那一頁用：公司停權也能做，App 不行。fresh：10 分鐘內要重新登入過。 */
export const actLeave = async <R,>(ok: string, form: FormData, fresh: boolean, f: (q: Query) => Promise<R>): Promise<ResultOf<R>> =>
  !isForm(form) ? NOT_FORM as ResultOf<R> : settle(ok, async () => (await forLeaveForm(form.get("tenant"), fresh)).run, f);
/** 應徵者的連結（/c/<token>）用：不看登入，查詢沒有任何身分，只能呼叫 iv.invite_* 函式。 */
export const actPublic = async <R,>(ok: string, f: (q: Query) => Promise<R>): Promise<ResultOf<R>> =>
  settle(ok, async () => (run) => as({ me: null, tenant: null }, run), f);
