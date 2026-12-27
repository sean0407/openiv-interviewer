// POST：裝置憑證換網頁登入，12 小時。App 把這個 cookie 放進自己的視窗。記著是哪一張憑證，權限比瀏覽器登入小，見 core/session.ts。
import { deviceMark, deviceOwner, key, revokeDevice } from "../../../../core/live.ts";
import { seal } from "../../../../core/token.ts";
import { reply, say } from "../desk.ts";

const SECONDS = 12 * 3600;
export const POST = (request: Request) => reply(async () => {
  const auth = request.headers.get("authorization"), { me, tenant } = await deviceOwner(auth);
  const value = seal({ me, tenant, device: deviceMark(auth), exp: Date.now() + SECONDS * 1000 }, key());
  return say({}, 200, { "set-cookie": `iv_session=${value}; Path=/; Max-Age=${SECONDS}; HttpOnly; SameSite=Lax${process.env.NODE_ENV === "production" ? "; Secure" : ""}` });
});
/** 登出這台電腦。用這張憑證換出去的網頁登入跟著失效。 */
export const DELETE = (request: Request) => reply(async () => {
  await revokeDevice(request.headers.get("authorization"));
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
});
