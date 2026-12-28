// 下載檔案的路由共用：只收自己網站送來的短表單、不快取、錯誤是一句話。
import { codeOf, messageOf, UserError } from "./errors.ts";
import type { File } from "./closing.ts";

export const SAFE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const STATUS: Record<string, number> = { signed_out: 401, login_again: 403, forbidden: 403, browser_only: 403, not_found: 404, refused: 400, unavailable: 500 };
export const no = (code: string) => Response.json({ error: messageOf(code), code }, { status: STATUS[code] ?? 409, headers: SAFE });

/** 只收自己網站的頁面送來的（和 core/ask.ts 一樣）。 */
export function sameSite({ headers }: Request) {
  const site = headers.get("sec-fetch-site"), host = headers.get("x-forwarded-host")?.split(",")[0]!.trim() || headers.get("host");
  try {
    return (!site || site === "same-origin") && new URL(headers.get("origin") ?? "").host === host;
  } catch {
    return false;
  }
}
/** 只有幾個短欄位。邊讀邊數，太長就不讀了。 */
export async function fields(request: Request) {
  const parts: Uint8Array[] = [], body = request.body?.getReader();
  for (let size = 0; body; ) {
    const { value, done } = await body.read();
    if (done) break;
    if ((size += value.length) > 4096) {
      body.cancel().catch(() => {});
      throw new UserError("refused");
    }
    parts.push(value);
  }
  return new URLSearchParams(Buffer.concat(parts).toString());
}

export const send = (file: File) => new Response(file.body, { headers: { ...SAFE, "content-type": file.type, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` } });
export const failed = (e: unknown) => no(codeOf(e));
