// 綠界的付款結果通知。不用登入，真假由 core/pay.ts 核對檢查碼。
import { notify, site } from "../../../core/pay.ts";

const reply = (text: string) => new Response(text, { status: text === "1|OK" ? 200 : 400, headers: { "content-type": "text/plain" } });

export async function POST(req: Request) {
  // 真的通知不到 2 KB，太大的不用讀
  if (Number(req.headers.get("content-length")) > 20_000) return reply("0|Error");
  try {
    return reply(await notify(site(), await req.text()));
  } catch {
    return reply("0|Error");
  }
}
