// 請 AI 從履歷整理追問點。只回草稿，不存；要不要送出、能不能送出都在 core/candidates.ts。
import { ai, AiOff } from "../../../core/ai.ts";
import { askRoute } from "../../../core/ask.ts";
import { suggestFollowUps } from "../../../core/candidates.ts";

export const POST = (request: Request) => askRoute(request, async ({ who, signal, input }) => {
  const on = ai();
  if (!on) throw new AiOff("failed");
  const { candidate, mark, seen, skip } = (input ?? {}) as { candidate?: unknown; mark?: unknown; seen?: unknown; skip?: unknown };
  return { ok: true, data: await suggestFollowUps({ who, ai: on, signal }, candidate, mark, seen ?? null, skip ?? null) };
});
