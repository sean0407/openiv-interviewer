// 本機的假 Claude API，只給測試用：收 SDK 送來的請求，照官方的串流格式回。
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Material } from "../core/ai.ts";

export type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; inference_geo?: string };
export type Got = { body: any; headers: IncomingHttpHeaders; url: string };

export async function fakeClaude(answer: (got: Got, res: ServerResponse) => unknown) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    try {
      await answer({ body: JSON.parse(raw), headers: req.headers, url: req.url! }, res);
    } catch {
      if (!res.headersSent) fail(res, 500, "api_error");
    }
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); })
  };
}

export const event = (res: ServerResponse, type: string, more: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);

/** 開頭：這時已經知道輸入多少，輸出還沒有。 */
export function start(res: ServerResponse, usage: Usage = {}) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  event(res, "message_start", { message: { id: "msg_test", type: "message", role: "assistant", model: "claude-sonnet-5-6", content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0, ...usage } } });
}
export function finish(res: ServerResponse, text: string, usage: Usage = {}, stop_reason = "end_turn") {
  event(res, "content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
  event(res, "content_block_stop", { index: 0 });
  event(res, "content_block_start", { index: 1, content_block: { type: "text", text: "" } });
  // 切成幾段送，和真的一樣
  for (let i = 0; i < text.length; i += 7) event(res, "content_block_delta", { index: 1, delta: { type: "text_delta", text: text.slice(i, i + 7) } });
  event(res, "content_block_stop", { index: 1 });
  event(res, "message_delta", { delta: { stop_reason }, usage: { output_tokens: 0, ...usage } });
  event(res, "message_stop", {});
  res.end();
}
export function reply(res: ServerResponse, text: string, usage: Usage = {}, stop_reason = "end_turn") {
  start(res, usage);
  finish(res, text, usage, stop_reason);
}
export function fail(res: ServerResponse, status: number, type: string, message = "test") {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/** 從請求裡把材料拿回來：每段材料各自是一個 JSON，最後一段是我們自己的話。 */
export const materialOf = (body: any): Material[] => body.messages[0].content.slice(0, -1).map((b: { text: string }) => JSON.parse(b.text));
