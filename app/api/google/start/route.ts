import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { authUrl } from "../../../../core/google.ts";

export async function GET() {
  const { PUBLIC_BASE_URL: base, AUTH_GOOGLE_CLIENT_ID: client } = process.env;
  if (!base || !client) return new NextResponse(null, { status: 303, headers: { location: "/login?error=unavailable" } });
  const state = randomBytes(24).toString("base64url");
  const res = NextResponse.redirect(authUrl(client, `${base}/api/google/callback`, state));
  res.cookies.set("iv_state", state, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/google", maxAge: 600 });
  return res;
}
