// /api/desk 共用的外層：只認裝置憑證（不看 cookie，別的網站借不到瀏覽器的登入）、不快取、把代碼換成 HTTP 狀態。
// 紀錄只由 codeOf 寫代碼，不寫內容與憑證。
import { tell } from "../../../core/alert.ts";
import { as, type Query } from "../../../core/db.ts";
import { codeOf, messageOf, MESSAGES, UserError } from "../../../core/errors.ts";
import { blocked } from "../../../core/legal.ts";
import { assigned, deviceOwner, deviceRevoked, type Staff } from "../../../core/live.ts";

const STATUS: Record<string, number> = { signed_out: 401, not_found: 404, state: 400, refused: 400, bad_mode: 400, bad_speaker: 400, "40P01": 503, unavailable: 503 };
/** 一批最多 50 句、每句 10,000 字，一個字最多 4 個位元組，再加上跳脫字元 */
const MOST = 4 * 1024 * 1024;

export const say = (body: object, status = 200, more: Record<string, string> = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...more } });
/** auth：帶來的裝置憑證。被登出的要說 revoked，App 才會停止收音；過期的照舊只有 signed_out。 */
export async function reply(f: () => Promise<Response>, auth: string | null = null): Promise<Response> {
  try {
    return await f();
  } catch (e) {
    // 沒有權限和不存在說的一樣，才問不出有沒有這一場。App 收到 not_found 會刪掉字，所以只有明確丟出這兩個字才算；
    // 資料庫自己的權限錯誤（42501，例如少了 grant）codeOf 也說是 forbidden，那是我們的錯，不是這一場不在了
    const was = codeOf(e), denied = was === "forbidden" && (e as Error).message !== "forbidden", said = denied ? "unavailable" : was === "forbidden" ? "not_found" : was;
    // codeOf 當成一般的沒有權限，不會通知；這裡知道是我們的錯，要有人看到
    if (denied) { console.error("[desk]", (e as { code?: unknown }).code); void tell("db_error"); }
    // 做到一半才被登出、停用、停權，也會變成找不到。要說是被登出：App 收到 not_found 會把字刪掉，收到 signed_out 會留著。
    // 問不出來就說暫時不行，App 會再試；猜成過期的話，它不會停止收音
    const out = auth !== null && (said === "signed_out" || said === "not_found") ? await deviceRevoked(auth).catch((x) => { codeOf(x); return null; }) : false;
    const code = out === null ? "unavailable" : out ? "signed_out" : said;
    return say({ error: { code, message: messageOf(code), ...(out && { revoked: true }) } }, STATUS[code] ?? 409);
  }
}
/** 看不懂或太大的內容是空物件，由各個動作說哪裡不對。邊讀邊數：content-length 是對方說的，不能信。 */
export async function read(request: Request): Promise<Record<string, unknown>> {
  const parts: Uint8Array[] = [], body = request.body?.getReader();
  for (let size = 0; body; ) {
    const { value, done } = await body.read();
    if (done) break;
    if ((size += value.length) > MOST) {
      body.cancel().catch(() => {});
      return {};
    }
    parts.push(value);
  }
  try {
    const v = JSON.parse(Buffer.concat(parts).toString()) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 已經不能再記錄：還沒同意說明與條款也要先說，App 才會馬上刪掉留在電腦上的字 */
const OVER = ["candidate_closed", "no_consent", "no_call_consent", "not_live"];
/** 其他規則擋下來的（內容不對、沒有這一句）同意之後再說；不是規則擋的，例如連不上資料庫，照原樣丟 */
const later = (e: unknown) => { const code = e instanceof UserError ? e.code : (e as Error)?.message; return Object.hasOwn(MESSAGES, code) && !OVER.includes(code); };

/** 試著做一次時用的內容：每一句的字換成一個記號。取消了，資料庫的底層紀錄還是會留，所以原來的字不能送進去 */
const masked = (body: Record<string, unknown>) => ({ ...body, ...(Array.isArray(body.lines) && { lines: body.lines.map((l) => (l && typeof l.text === "string" && l.text.trim() ? { ...l, text: "…" } : l)) }) });

/** 每個路徑的變數不同；沒有變數時 Next 給的 params 是 undefined */
type At<P> = { params: Promise<P> };
/** auth：這次帶來的裝置憑證，只用來問是哪一台。listening：App 說麥克風正開著（?listening=1），其他值都不算 */
type Asked = { q: Query; who: Staff; auth: string | null; listening: boolean; id: string; line: string; body: Record<string, unknown> };
/** 先核對憑證再讀內容，再看同意了說明與條款沒有（進行中的那一場例外，見 core/legal.ts 的 blocked）；f 在一個交易裡執行，回傳要給 App 的內容。after 在交易外整理回覆。
 * over：只差同意時，先問這一場是不是已經不能再記錄（CONTRACT.md「不能再記錄的先說」）：是就丟 OVER 裡的代碼，或直接回要說的內容；不是就回 null。true 是照做一次 f 再取消，規則才和平常同一套，字先換掉。 */
export const desk = <R extends object, P extends { id?: string; line?: string } = object>(f: (a: Asked) => Promise<R>, after: (r: R) => object = (r) => r, over?: true | ((a: Asked) => Promise<object | null>)) => (request: Request, at: At<P>) =>
  reply(async () => {
    const auth = request.headers.get("authorization"), who = await deviceOwner(auth), listening = new URL(request.url).searchParams.get("listening") === "1";
    const { id = "", line = "" }: { id?: string; line?: string } = (await at.params) ?? {}, body = request.method === "GET" ? {} : await read(request);
    const done = await as(who, async (q): Promise<{ did: R } | { said: object }> => {
      const a = { q, who, auth, listening, id, line, body }, why = await blocked(q, id);
      if (!why) return { did: await f(a) };
      // 不是我的那一場照樣說找不到；名單沒有 id
      if (id) await assigned(q, id);
      const said = id && over ? await (over === true ? f({ ...a, body: masked(body) }).then(() => null) : over(a)).catch((e) => { if (later(e)) return null; throw e; }) : null;
      // 丟錯，試著寫的也一起取消
      if (!said) throw new UserError(why);
      return { said };
    });
    return say("did" in done ? after(done.did) : done.said);
  }, request.headers.get("authorization"));
