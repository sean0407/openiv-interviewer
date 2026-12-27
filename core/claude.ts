// 真的模型：把一次 Send 變成一次 Claude Messages API 呼叫。同意、遮蔽、上限、重試與記帳都在 core/ai.ts。
//
// 取消之後，請求會在背景跑完才知道費用。無伺服器平台可能在回應送出後就把背景工作停掉，那一筆就記不到；
// 部署到那種平台時，要用平台的「回應後繼續執行」（例如 Next 的 after）撐到跑完。
import { subscribe } from "node:diagnostics_channel";
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { aiWith, type Ai, type Send } from "./ai.ts";
import type { Db } from "./db.ts";

/** core/scores.ts 存 AI 分數時記的也是這個。 */
export const MODEL = "claude-sonnet-5-6";
/** 這個模型一定會先思考，思考也算在上限裡，所以比回覆需要的長很多。 */
export const MAX_TOKENS = 16_000;
const TIMEOUT = 180_000;

type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
/**
 * 百萬分之一美元。每百萬 token：輸入 2、快取寫 2.5、快取讀 0.1、輸出 10；只在美國運算時全部乘 1.1
 * （platform.claude.com/docs/en/about-claude/pricing，2026-12-27 查）。沒有用一小時快取（4 美元），用了要另外算。
 * 先用整數算再除，免得小數誤差讓進位多記 1。
 */
const cost = (u: Usage, us: boolean) =>
  ((u.input_tokens * 20 + (u.cache_creation_input_tokens ?? 0) * 25 + (u.cache_read_input_tokens ?? 0) + u.output_tokens * 100) * (us ? 11 : 10)) / 100;

/** 一個 token 至少是一個位元組，所以位元組數不會低估。 */
const atMost = (text: string) => Buffer.byteLength(text);

/**
 * 還沒連上就失敗的錯誤（找不到主機、拒絕連線、網路不通、TLS 交握或憑證失敗）：請求一定沒送出。
 * 由 Node 的 fetch 自己回報是哪個階段，不猜錯誤代碼：同一個代碼在送出之後也可能出現，那時要照高估記。
 */
const unconnected = new WeakSet<object>();
subscribe("undici:client:connectError", (m) => void unconnected.add((m as { error: object }).error));
function unsent(e: unknown) {
  for (let x = e, i = 0; x instanceof Error && i < 5; x = x.cause, i += 1) if (unconnected.has(x)) return true;
  return false;
}

export function claudeAi({ key = process.env.ANTHROPIC_API_KEY?.trim(), baseURL = "https://api.anthropic.com", timeout = TIMEOUT, db }: { key?: string; baseURL?: string; timeout?: number; db?: Db } = {}): Ai {
  if (!key) throw new Error("ANTHROPIC_API_KEY is missing");
  // SDK 會把 ANTHROPIC_CUSTOM_HEADERS 併進標頭，蓋得掉金鑰，也會把別的閘道的憑證送出去：標頭全部換成這幾個
  const headers = { "content-type": "application/json", accept: "text/event-stream", "anthropic-version": "2023-06-01", authorization: `Bearer ${key}` };
  // 其他設定都明寫，才不會用到電腦上別的 ANTHROPIC_ 變數；紀錄與追蹤關掉，因為會帶出內容
  const client = new Anthropic({
    apiKey: key, baseURL, maxRetries: 0, timeout, logLevel: "off", openTelemetry: false, webhookKey: null,
    fetch: (url, init) => globalThis.fetch(url, { ...init, headers })
  });

  const send: Send = async ({ system, material, json }, spend) => {
    const messages = [{
      role: "user" as const,
      content: [
        // 每段各自是一個 JSON，材料裡的字不可能跑到外面變成指示
        ...material.map(({ label, text }) => ({ type: "text" as const, text: JSON.stringify({ label, text }) })),
        { type: "text" as const, text: "以上每個 JSON 是一段材料。請依系統指示完成。" }
      ]
    }];
    let usage: Usage | undefined, us = false, stop: string | null = null;
    let sent = false, thought = false, text = "";
    let why = "連線中斷或逾時";
    try {
      const format = jsonSchemaOutputFormat(json as { type: "object" });
      sent = true;
      // call.signal 故意不用：斷線就拿不到費用。用串流，逾時或斷線時至少知道輸入花了多少
      const stream = await client.messages.create(
        { model: MODEL, max_tokens: MAX_TOKENS, system, messages, output_config: { format }, stream: true },
        { signal: AbortSignal.timeout(timeout) }
      );
      for await (const e of stream) {
        if (e.type === "message_start") {
          usage = e.message.usage;
          us = e.message.usage.inference_geo === "us";
        } else if (e.type === "content_block_start") {
          if (e.content_block.type === "text") text = e.content_block.text;
          else thought = true;
        } else if (e.type === "content_block_delta" && e.delta.type === "text_delta") text += e.delta.text;
        else if (e.type === "message_delta") {
          stop = e.delta.stop_reason;
          // 這裡的數字是到目前為止的總數，沒給的沿用開頭的
          usage = { ...usage!, ...Object.fromEntries(Object.entries(e.usage).filter(([, v]) => typeof v === "number")) };
        }
      }
      if (stop) why = `沒有正常說完（${/^[a-z_]{1,40}$/.test(stop) ? stop : "其他"}）`;
      if (stop !== "end_turn") throw new Error();
      why = "回覆不是 JSON";
      return JSON.parse(text) as unknown;
    } catch (e) {
      if (e instanceof Anthropic.APIError && e.status) {
        why = `HTTP ${e.status}`;
        sent = false; // 被退回的不收費
      } else if (unsent(e)) sent = false;
      // 原本的錯誤可能帶著材料或回覆，不往外丟也不印
      console.error(`[ai] Claude 沒有給出能用的回覆：${why}`);
      throw new Error("claude failed");
    } finally {
      if (sent) {
        usage ??= { input_tokens: atMost(system + JSON.stringify(messages) + JSON.stringify(json)), output_tokens: 0 };
        // 沒等到最後的用量：思考的內容 API 不給看，不知道已經用了多少，只能當作用到上限，寧可多記也不讓公司超過額度。
        // 確定沒有思考（一開始就是回覆）時，用收到的字估
        if (!stop) usage = { ...usage, output_tokens: Math.max(usage.output_tokens, thought || !text ? MAX_TOKENS : Math.min(atMost(text), MAX_TOKENS)) };
        spend(cost(usage, us));
      }
    }
  };
  return aiWith(send, db);
}
