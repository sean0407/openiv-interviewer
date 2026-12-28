// 下載：按下才產生，只在記憶體。桌面 App 的視窗存不了檔，所以那邊不能下載，才不會留下「已匯出」卻沒有檔案。沒有 GET，才不會被預先載入或留在網址紀錄。
import { exportFile } from "../../../../core/closing.ts";
import { failed, fields, no, sameSite, send } from "../../../../core/download.ts";
import { forForm } from "../../../../core/session.ts";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  if (!sameSite(request)) return no("forbidden");
  try {
    const sent = await fields(request), { id } = await params, { run } = await forForm(sent.get("tenant"), true, true);
    return send(await run((q) => exportFile(q, id, sent.get("kind"))));
  } catch (e) {
    return failed(e);
  }
}
