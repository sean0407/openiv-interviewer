import { hold, look, terms } from "../../../../../core/live.ts";
import { desk } from "../../desk.ts";

// 正在收音的那台每 5 秒查一次，順便延長；別台正在收就是 other_device
export const GET = desk(async ({ q, id, auth }) => {
  const found = await look(q, id);
  await hold(q, id, auth, false);
  return found;
}, ({ from, ...rest }) => ({ ...rest, terms: terms(from) }));
