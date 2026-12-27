// 只給頁面測試：問替身，可以叫它晚一點回。GET 看走到 AI 幾次、被取消幾次。
import { setTimeout as sleep } from "node:timers/promises";
import { ai, AiOff } from "../../../../core/ai.ts";
import { askRoute } from "../../../../core/ask.ts";

const seen = { asked: 0, stopped: 0 };
const schema = {
  json: { type: "object", properties: { text: { type: "string" }, title: { type: "string" }, wait: { type: "integer" } }, required: ["text"] },
  parse: (v: unknown) => v as { text: string; title?: string; wait?: number }
};
export const GET = () => Response.json(seen);
export const POST = (request: Request) => askRoute(request, async ({ who, run, signal, input }) => {
  seen.asked += 1;
  signal.addEventListener("abort", () => { seen.stopped += 1; });
  const on = ai();
  if (!on) throw new AiOff("failed");
  const { text, title, wait = 0 } = await on.ask({ who, purpose: "standard", system: "測試", material: [{ label: "職缺", text: (input as { text: string }).text }], schema, signal });
  await sleep(wait, undefined, { signal });
  if (title) await run((q) => q("update iv.jobs set title = $2 where id = $1", [(input as { job: string }).job, title]));
  return { ok: true, data: text };
});
