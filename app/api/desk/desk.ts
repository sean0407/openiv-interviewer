// /api/desk 共用的外層：只認裝置憑證（不看 cookie，別的網站借不到瀏覽器的登入）、不快取、把代碼換成 HTTP 狀態。
// 紀錄只由 codeOf 寫代碼，不寫內容與憑證。
import { tell } from "../../../core/alert.ts";
import { as, type Query } from "../../../core/db.ts";
import { codeOf, messageOf, UserError } from "../../../core/errors.ts";
import { blocked } from "../../../core/legal.ts";
import { deviceOwner, deviceRevoked, type Staff } from "../../../core/live.ts";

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

/** 每個路徑的變數不同；沒有變數時 Next 給的 params 是 undefined */
type At<P> = { params: Promise<P> };
/** auth：這次帶來的裝置憑證，只用來問是哪一台。listening：App 說麥克風正開著（?listening=1），其他值都不算 */
type Asked = { q: Query; who: Staff; auth: string | null; listening: boolean; id: string; line: string; body: Record<string, unknown> };
/** 先核對憑證再讀內容，再看同意了說明與條款沒有（進行中的那一場例外，見 core/legal.ts 的 blocked）；f 在一個交易裡執行，回傳要給 App 的內容。after 在交易外整理回覆。 */
export const desk = <R extends object, P extends { id?: string; line?: string } = object>(f: (a: Asked) => Promise<R>, after: (r: R) => object = (r) => r) => (request: Request, at: At<P>) =>
  reply(async () => {
    const auth = request.headers.get("authorization"), who = await deviceOwner(auth), listening = new URL(request.url).searchParams.get("listening") === "1";
    const { id = "", line = "" }: { id?: string; line?: string } = (await at.params) ?? {}, body = request.method === "GET" ? {} : await read(request);
    return say(after(await as(who, async (q) => {
      const why = await blocked(q, id);
      if (why) throw new UserError(why);
      return f({ q, who, auth, listening, id, line, body });
    })));
  }, request.headers.get("authorization"));
