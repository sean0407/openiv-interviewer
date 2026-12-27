// 登入代碼換裝置憑證。還沒有憑證，所以不經過 desk()。
import { deskToken } from "../../../../core/live.ts";
import { read, reply, say } from "../desk.ts";

export const POST = (request: Request) => reply(async () => {
  const { code, verifier, system } = await read(request);
  return say(await deskToken(code, verifier, system));
});
