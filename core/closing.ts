// 結案、匯出、刪除、每天的停用。約定在 CONTRACT.md「結案、匯出、刪除」與 tests/closing-kit.ts 開頭。能不能做由資料庫決定（db/0009_closing.sql）；這裡檢查輸入，並整理成畫面與檔案要的樣子。
// 骨架：函式都還沒寫。這個檔不能引用 AI；檔案內容只在記憶體，不寫進磁碟，也不寫進紀錄。
import type { Db, Query } from "./db.ts";

/** 一個職缺各有幾位要處理。管理員看得到全公司的數量（沒有姓名）；led 是還有沒有負責人，mine 是我是不是負責人。 */
export type Count = { id: string; title: string; led: boolean; mine: boolean; still_open: number; waiting: number; disabled: number; asked: number };
/** last_day 是可以處理的最後一天（台灣日期 YYYY-MM-DD），隔天停用；還沒結案是 null。kept：本人的留用同意現在算數。asked：有還沒回覆的刪除要求。 */
export type Listed = { id: string; name: string; job_id: string; job_title: string; status: "active" | "closed" | "disabled"; closed_at: Date | null; last_day: string | null; kept: boolean; asked: boolean };
export type Overview = { jobs: Count[]; people: Listed[] };
/** live：進行中、會一起結束的面試；planned：排好還沒開始的有幾場。owing：開始過的面試裡還沒交分的人，結案後就不能交了。
 * locked：我自己還欠分，不能下載公司留存檔。backup_days 取自公司最新發布的告知頁，沒發布過是 null。 */
export type Person = Listed & {
  disabled_at: Date | null; exported_at: Date | null; live: { id: string; started_at: Date }[]; planned: number;
  owing: { account_id: string; name: string | null }[]; locked: boolean; backup_days: number | null;
};
export type Kind = "copy" | "company";
/** name 是檔名，不含姓名；type 是 Content-Type。 */
export type File = { name: string; type: string; body: string };
export type Swept = { disabled: number; reminded: number; done: boolean };

const todo = (..._: unknown[]): never => { throw new Error("todo"); };
export const overview = async (q: Query): Promise<Overview> => todo(q);
export const person = async (q: Query, id: unknown): Promise<Person> => todo(q, id);
/** live 是畫面上看到、會一起結束的面試 id。回傳這次結了幾位。 */
export const closeCandidates = async (q: Query, ids: unknown, live: unknown): Promise<number> => todo(q, ids, live);
export const deleteCandidate = async (q: Query, id: unknown, name: unknown): Promise<void> => todo(q, id, name);
export const exportFile = async (q: Query, id: unknown, kind: unknown): Promise<File> => todo(q, id, kind);
/** on 的每個交易都已經是 iv_job 身分（core/db.ts 的 jobDb）。 */
export const sweep = async (on: Db): Promise<Swept> => todo(on);
