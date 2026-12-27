// 問 AI 的網址（route.ts 的 POST）共用的外層。不能用伺服器動作：Next 讓同一個瀏覽器的動作排隊，
// 等 AI 的時候手動儲存會卡住（next/dist/docs/app/guides/server-actions.md「Sequential dispatch on the client」）。
import { resultOf } from "./act.ts";
import { AiOff } from "./ai.ts";
import type { Query } from "./db.ts";
import { codeOf, messageOf, UserError } from "./errors.ts";
import { forForm } from "./session.ts";

/** 伺服器動作由 Next 檢查來源，這裡要自己檢查：只收自己網站的頁面送來的。 */
function sameSite({ headers, method }: Request) {
  const site = headers.get("sec-fetch-site");
  const host = headers.get("x-forwarded-host")?.split(",")[0]!.trim() || headers.get("host");
  try {
    return method === "POST" && (!site || site === "same-origin") && new URL(headers.get("origin") ?? "").host === host;
  } catch {
    return false;
  }
}

const MOST = 256 * 1024;
/** 公司寫在內容裡，要先讀才能核對，所以限制大小。邊讀邊數：content-length 是對方說的，不能信。 */
async function read(request: Request): Promise<{ tenant?: unknown; input?: unknown } | null> {
  const parts: Uint8Array[] = [], body = request.body?.getReader();
  for (let size = 0; body; ) {
    const { value, done } = await body.read();
    if (done) break;
    if ((size += value.length) > MOST) {
      body.cancel().catch(() => {});
      throw new UserError("ask_too_long");
    }
    parts.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString());
  } catch {
    return null;
  }
}

type Asked = {
  who: { me: string; tenant: string };
  run: <T>(f: (q: Query) => Promise<T>) => Promise<T>;
  /** 使用者取消或離開時中止；要傳給 ai().ask */
  signal: AbortSignal;
  /** 瀏覽器送來的，還沒檢查 */
  input: unknown;
};
/**
 * f 不在交易裡，要查或寫資料時各自呼叫 run。回傳值和 act 一樣：{ ok: true, data } 才會給畫面。
 * 和 act 不同的是，每次 run 做完就存了，之後回 { ok: false } 也不會取消。
 */
export async function askRoute<R>(request: Request, f: (c: Asked) => Promise<R>): Promise<Response> {
  const say = (body: object, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  if (!sameSite(request)) return say({ error: messageOf("forbidden") }, 403);
  try {
    const sent = await read(request);
    const { who, run } = await forForm(sent?.tenant);
    return say(resultOf("", await f({ who, run, signal: request.signal, input: sent?.input })));
  } catch (e) {
    if (request.signal.aborted) return new Response(null, { status: 499 }); // 對方已經走了，沒有人看
    return say({ error: messageOf(e instanceof AiOff ? `ai_${e.why}` : codeOf(e)) });
  }
}
