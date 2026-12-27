// 只給本機：看假信箱、切換寄信的狀態。檔名是 .dev.ts，正式版沒有這個網址。
import { devLogin } from "../../../core/session.ts";
import { forget, site } from "../../../core/signup.ts";

const no = () => new Response(null, { status: 404 });
export async function GET() {
  const { box } = site();
  return box && (await devLogin()) ? Response.json({ mails: box.mails }) : no();
}
/** { reset: true } 清空信箱與次數；{ mode: "ok" | "fail" | "off" } 切換寄信。 */
export async function POST(request: Request) {
  if (!site().box || !(await devLogin())) return no();
  const { reset, mode } = (await request.json()) as { reset?: boolean; mode?: "ok" | "fail" | "off" };
  if (reset) forget();
  if (mode) site().box!.mode = mode;
  return new Response(null, { status: 204 });
}
