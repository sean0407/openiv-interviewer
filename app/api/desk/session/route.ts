// POST：裝置憑證換網頁登入。App 把這個 cookie 放進自己的視窗。內容和 core/session.ts 的 begin() 一樣，12 小時。
import { deviceOwner, key, revokeDevice } from "../../../../core/live.ts";
import { seal } from "../../../../core/token.ts";
import { reply, say } from "../desk.ts";

const SECONDS = 12 * 3600;
export const POST = (request: Request) => reply(async () => {
  const value = seal({ ...(await deviceOwner(request.headers.get("authorization"))), exp: Date.now() + SECONDS * 1000 }, key());
  return say({}, 200, { "set-cookie": `iv_session=${value}; Path=/; Max-Age=${SECONDS}; HttpOnly; SameSite=Lax${process.env.NODE_ENV === "production" ? "; Secure" : ""}` });
});
/** 登出這台電腦。已經換出去的網頁 cookie 不認裝置，作廢不了，要由 App 從自己的視窗清掉；最晚 12 小時到期。 */
export const DELETE = (request: Request) => reply(async () => {
  await revokeDevice(request.headers.get("authorization"));
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
});
