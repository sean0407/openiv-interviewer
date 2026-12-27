// 下載：按下才產生，只在記憶體。桌面 App 的視窗存不了檔，所以那邊不能下載，才不會留下「已匯出」卻沒有檔案。沒有 GET，才不會被預先載入或留在網址紀錄。
import { exportFile } from "../../../../core/closing.ts";
import { codeOf, messageOf, UserError } from "../../../../core/errors.ts";
import { forForm } from "../../../../core/session.ts";

const SAFE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const STATUS: Record<string, number> = { signed_out: 401, forbidden: 403, browser_only: 403, not_found: 404, refused: 400, unavailable: 500 };
const no = (code: string) => Response.json({ error: messageOf(code) }, { status: STATUS[code] ?? 409, headers: SAFE });

/** 只收自己網站的頁面送來的（和 core/ask.ts 一樣）。 */
function sameSite({ headers }: Request) {
  const site = headers.get("sec-fetch-site"), host = headers.get("x-forwarded-host")?.split(",")[0]!.trim() || headers.get("host");
  try {
    return (!site || site === "same-origin") && new URL(headers.get("origin") ?? "").host === host;
  } catch {
    return false;
  }
}
/** 只有兩個短欄位。邊讀邊數，太長就不讀了。 */
async function fields(request: Request) {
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

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  if (!sameSite(request)) return no("forbidden");
  try {
    const sent = await fields(request), { id } = await params, { run } = await forForm(sent.get("tenant"), true);
    const file = await run((q) => exportFile(q, id, sent.get("kind")));
    return new Response(file.body, { headers: { ...SAFE, "content-type": file.type, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` } });
  } catch (e) {
    return no(codeOf(e));
  }
}
