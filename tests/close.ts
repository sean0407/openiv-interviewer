// 準備資料用：以負責人的身分結案、刪除應徵者。0009 之後網站身分只有這條路，不能直接改狀態或刪。
import type { Query, Row } from "../core/db.ts";

/** 結案這一位（$1），並照實說出看得到的進行中面試；已經結案的不變。 */
export const SHUT = "select iv.close_candidates(array[$1::uuid], array(select id from iv.interviews where candidate_id = $1::uuid and status = 'live'))";
/** 刪除這一位（$1），姓名照資料庫裡的打。要先結案。 */
const GONE = "select iv.delete_candidate($1::uuid, (select name from iv.candidates where id = $1::uuid))";

export const shut = (candidate: string) => (q: Query): Promise<Row[]> => q(SHUT, [candidate]);
/** 結案再刪除，在同一個交易裡。 */
export const erase = (candidate: string) => async (q: Query): Promise<Row[]> => {
  await q(SHUT, [candidate]);
  return q(GONE, [candidate]);
};
