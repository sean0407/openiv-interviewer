import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { authUrl } from "../../../../core/google.ts";
import { request } from "../../../../core/live.ts";
import { COOKIE, fromUs, LEAVE, next, OPTIONS, pack } from "../device.ts";

export async function GET(req: NextRequest) {
  const { PUBLIC_BASE_URL: base, AUTH_GOOGLE_CLIENT_ID: client } = process.env;
  const at = req.nextUrl.searchParams, leave = at.get("for") === "leave" && !at.has("challenge"), device = fromUs(req.headers) ? request(at.get("challenge"), at.get("state")) : null;
  if (!base || !client) return new NextResponse(null, { status: 303, headers: { location: next(device, "unavailable", leave) } });
  const state = randomBytes(24).toString("base64url");
  const res = NextResponse.redirect(authUrl(client, `${base}/api/google/callback`, state));
  res.cookies.set("iv_state", state, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/google", maxAge: 600 });
  // 一般登入要清掉上次沒做完的，才不會忽然跑到允許電腦的那一頁
  res.cookies.set(COOKIE, device ? pack(state, device) : "", device ? OPTIONS : { ...OPTIONS, maxAge: 0 });
  // 從停止使用那一頁來的：記住這一次登入做完要回哪裡，停權公司的管理員才登得進來
  res.cookies.set(LEAVE, leave ? state : "", leave ? OPTIONS : { ...OPTIONS, maxAge: 0 });
  return res;
}
