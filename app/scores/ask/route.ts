// 請 AI 打參考分數。能不能請、存不存都在 core/scores.ts；結果不從這裡給，畫面重新整理時照權限讀。
import { ai, AiOff } from "../../../core/ai.ts";
import { askRoute } from "../../../core/ask.ts";
import { scoreByAi } from "../../../core/scores.ts";

export const POST = (request: Request) => askRoute(request, async ({ who, signal, input }) => {
  const on = ai();
  if (!on) throw new AiOff("failed");
  await scoreByAi({ who, ai: on, signal }, (input as { interview?: unknown } | null)?.interview);
});
