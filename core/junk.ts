// 別人亂送的動作內容，Next 讀的時候自己就丟錯，不是網站壞掉。只給 instrumentation.ts 用；約定見 CONTRACT.md「錯誤通知」。
type Sent = { path: string; method: string; headers: Record<string, string | string[] | undefined> };
/** 都是 Next 和它內附的 busboy 丟的，逐字照抄；Next 升級後對不上時會變回照樣通知，不會漏掉真的錯誤。 */
const SAID = ["Unexpected end of form", "Multipart: Boundary not found", "Malformed part header", "Malformed content type", "Malformed urlencoded form", "Missing Content-Type"];
/** React 讀動作內容時丟的：參照不存在、沒送完。 */
const REACT = ["Connection closed.", "Invalid Map initializer.", "Invalid reference.", "Referenced Blob is not a Blob."];
/** 不確定的一律 false：寧可多通知。不丟錯。 */
export function junk(error: unknown, request: Sent, _context?: { routeType?: string }): boolean {
  try {
    const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown }, header = (n: string) => String(request.headers[n] ?? "").toLowerCase();
    if (request.method !== "POST" || typeof message !== "string") return false;
    // 自己網站的頁面送來也被擋：是網址設定錯了、大家的表單都送不出去，或真的有人貼太長，都要通知
    if (message === "Invalid Server Actions request." || /^Body exceeded .{1,20} limit\./.test(message)) return header("sec-fetch-site") !== "same-origin";
    if (SAID.includes(message)) return true;
    if (!header("next-action")) return false;
    if (REACT.includes(message)) return true;
    // 我們的表單都用 multipart 送；不是的就是別人自己組的
    return name === "SyntaxError" && !header("content-type").startsWith("multipart/form-data");
  } catch {
    return false;
  }
}
