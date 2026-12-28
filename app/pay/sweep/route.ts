// 排程：補查付款、做完退款、處理發票。只有知道 CRON_SECRET 的能叫。
import { createHash, timingSafeEqual } from "node:crypto";
import { flush } from "../../../core/alert.ts";
import { site, sweep } from "../../../core/pay.ts";

export const dynamic = "force-dynamic";
export const maxDuration = 200; // 排程最多 170 秒，通知最多 15 秒，再留一點
const hash = (s: string) => createHash("sha256").update(s).digest();

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || !timingSafeEqual(hash(req.headers.get("authorization") ?? ""), hash(`Bearer ${secret}`))) return new Response("", { status: 401 });
  const { done, stuck } = await sweep(site());
  await flush();
  const text = [done ? "OK" : "Not finished", ...(stuck.length ? [`stuck: ${stuck.length}`, ...stuck.map((s) => `${s.kind} ${s.trade_no}`)] : [])].join("\n");
  return new Response(text, { status: done ? 200 : 500, headers: { "content-type": "text/plain" } });
}
