// 排程：補查付款、做完退款、處理發票。只有知道 CRON_SECRET 的能叫。
import { createHash, timingSafeEqual } from "node:crypto";
import { site, sweep } from "../../../core/pay.ts";

export const dynamic = "force-dynamic";
export const maxDuration = 180;
const hash = (s: string) => createHash("sha256").update(s).digest();

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || !timingSafeEqual(hash(req.headers.get("authorization") ?? ""), hash(`Bearer ${secret}`))) return new Response("", { status: 401 });
  await sweep(site());
  return new Response("OK", { headers: { "content-type": "text/plain" } });
}
