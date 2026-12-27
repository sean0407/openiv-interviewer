// 請 AI 寫評分標準的草稿。只回傳草稿，不寫資料庫；存檔由 app/jobs/actions.ts 的 saveStandard。
import { ai, AiOff } from "../../../core/ai.ts";
import { askRoute } from "../../../core/ask.ts";
import { generate } from "../../../core/standards.ts";

export const POST = (request: Request) => askRoute(request, async ({ who, signal, input }) => {
  const on = ai();
  if (!on) throw new AiOff("failed");
  const made = await generate({ who, jobId: (input as { job?: unknown } | null)?.job, ai: on, signal });
  return made.ok ? { ok: true as const, data: { skills: made.skills, outdated: made.outdated } } : made;
});
