import { assigned, hold, look, renew, terms } from "../../../../../core/live.ts";
import { desk } from "../../desk.ts";

// 收音中的查詢只延長這台自己的佔位，斷線太久、過期了也一樣；別台正在收是 other_device，接手過、已經停了是 taken_over，都不搶回來。
// 還沒開始、結束、撤回的只看不佔：App 要看得到狀態才會停
export const GET = desk(async ({ q, id, auth, listening }) => {
  const found = await look(q, id);
  // 結束了（包括結案）就沒有人佔著：另一台要馬上知道結束，才會刪掉沒存的字
  if (found.status === "live") {
    if (listening && found.transcript) await renew(q, id, auth);
    else await hold(q, id, auth, false);
    // 等鎖的時候負責人可能剛好刪完：再看一次，不能拿剛才讀到的「進行中」回答
    await assigned(q, id);
  }
  return found;
}, ({ from, ...rest }) => ({ ...rest, terms: terms(from) }), async ({ q, id }) => {
  // 還沒同意的人：只說已經不能記錄了，不給術語（來自應徵者與公司的資料），也不佔著
  const { status, transcript, call, last_ms } = await look(q, id);
  return transcript ? null : { status, transcript, call, last_ms, terms: [] };
});
