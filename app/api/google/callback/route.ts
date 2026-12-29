import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { as } from "../../../../core/db.ts";
import { codeOf, UserError } from "../../../../core/errors.ts";
import { exchange } from "../../../../core/google.ts";
import { signInKey } from "../../../../core/leave.ts";
import { begin } from "../../../../core/session.ts";
import { COOKIE, LEAVE, next, unpack } from "../device.ts";

const to = (location: string) => new NextResponse(null, { status: 303, headers: { location } });

export async function GET(req: NextRequest) {
  const jar = await cookies();
  const state = jar.get("iv_state")?.value;
  // 開始登入時從 /interviews/device 來的，做完回到那一次請求；不管成不成功都只用一次
  const device = unpack(jar.get(COOKIE)?.value, state);
  const leave = !!state && jar.get(LEAVE)?.value === state;
  for (const name of ["iv_state", COOKIE, LEAVE]) jar.delete({ name, path: "/api/google" });
  const { PUBLIC_BASE_URL: base, AUTH_GOOGLE_CLIENT_ID: client, AUTH_GOOGLE_CLIENT_SECRET: key } = process.env;
  try {
    const code = req.nextUrl.searchParams.get("code");
    if (!base || !client || !key) throw new UserError("unavailable");
    if (!state || !code || req.nextUrl.searchParams.get("state") !== state) throw new UserError("state");
    const who = await exchange(code, client, key, `${base}/api/google/callback`);
    if (!who) throw new UserError("google");
    const me = await as({ me: null, tenant: null }, (q) => signInKey(q, who.email, who.sub, leave));
    if (!me) throw new UserError("not_allowed");
    await begin({ ...me, tenant: null, at: Date.now(), id: randomUUID() });
    return to(next(device, undefined, leave));
  } catch (e) {
    return to(next(device, codeOf(e), leave));
  }
}
