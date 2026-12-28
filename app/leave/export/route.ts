// 下載整家公司的一份。產生時已經要求剛登入，下載只看是不是本人、有沒有過期。沒有 GET，網址不會留下任何東西。
import { failed, fields, no, sameSite, send } from "../../../core/download.ts";
import { exportPart } from "../../../core/leave.ts";
import { forLeaveForm } from "../../../core/session.ts";

export async function POST(request: Request): Promise<Response> {
  if (!sameSite(request)) return no("forbidden");
  try {
    const sent = await fields(request), { run } = await forLeaveForm(sent.get("tenant"));
    return send(await run((q) => exportPart(q, sent.get("export"), sent.get("part"))));
  } catch (e) {
    return failed(e);
  }
}
