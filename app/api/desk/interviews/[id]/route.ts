import { hold, look, terms } from "../../../../../core/live.ts";
import { desk } from "../../desk.ts";

// 收音中的查詢會續佔，斷線太久、佔位過期了也一樣，別台才不會同時開始；別台已經佔走就是 other_device，搶不回來。
// 還沒開始、結束、撤回的只看不佔：App 要看得到狀態才會停
export const GET = desk(async ({ q, id, auth, listening }) => {
  const found = await look(q, id);
  await hold(q, id, auth, listening && found.status === "live" && found.transcript);
  return found;
}, ({ from, ...rest }) => ({ ...rest, terms: terms(from) }));
