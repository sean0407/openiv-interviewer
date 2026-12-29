// jobs-*.test.ts 共用的假資料。全部虛構。
import assert from "node:assert/strict";
import { as, type Db, type Row } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import type { Board, Made, Reply, Skill, Staff } from "../core/standards.ts";
import * as s from "../core/standards.ts";
import { openCompany } from "../core/tenants.ts";

const NAMES = ["顧客應對", "排班管理", "庫存盤點", "團隊帶領", "數字判讀", "新人訓練", "陳列規劃"];
/** 合格的能力項目。tag 用來分辨是哪一份。 */
export const skills = (count = 4, tag = "", questions = 2): Skill[] =>
  NAMES.slice(0, count).map((n, i) => ({
    name: `${tag}${n}`,
    description: `${tag}能在忙碌時段把${n}做好`,
    questions: Array.from({ length: questions }, (_, k) => `${tag}請說一次你處理${n}的經過，第 ${k + 1} 個難題是什麼？`),
    levels: ["說不出實例", "有實例但沒有做法", "有做法但沒有結果", "有做法也有結果", `能說明取捨並改善${n}的流程`].map((l) => `${tag}${l}${i}`)
  }));
export const reply = (...a: Parameters<typeof skills>): Reply => ({ skills: skills(...a) });
/** 複製後改一個地方 */
export const tweak = (list: Skill[], change: (l: Skill[]) => void) => {
  const copy = structuredClone(list);
  change(copy);
  return copy;
};
/** 骨架還沒寫時丟的錯；測試裡吞掉錯誤的地方要先放它出來，才不會假裝通過 */
export const notTodo = (e: unknown) => { if ((e as Error)?.message === "todo") throw e; };

export const DESCRIPTION = "負責門市營運、排班與庫存，帶領 8 人團隊。";
/** on 是資料庫擁有者，用來準備與核對；app 是網站的連線，沒給就用同一個。 */
export function kit(on: () => Db, app = on) {
  let n = 0;
  const sys = (sql: string, params?: unknown[]): Promise<Row[]> => on().tx((q) => q(sql, params));
  const run = <T>(who: Staff, f: (q: Parameters<Parameters<typeof as>[1]>[0]) => Promise<T>) => as(who, f, app());
  async function company() {
    const c = `j${++n}`;
    const { tenant, ids } = await openCompany(on(), `${c} 測試公司`, [
      { email: `admin@${c}.test`, name: "管理員", admin: true }, { email: `lead@${c}.test`, name: "負責人", hire: true },
      { email: `lead2@${c}.test`, name: "另一位負責人", hire: true }, { email: `iv@${c}.test`, name: "面試官" }
    ]);
    const who = (i: number): Staff => ({ me: ids[i]!, tenant });
    return { tenant, admin: who(0), lead: who(1), lead2: who(2), iv: who(3) };
  }
  const job = (who: Staff, description = DESCRIPTION, title = "門市主管") => run(who, (q) => h.addJob(q, who, title, description));
  const board = (who: Staff, jobId: string) => run(who, (q) => s.board(q, jobId));
  const save = (who: Staff, jobId: string, rev: unknown, list: unknown) => run(who, (q) => s.save(q, who, jobId, rev, list));
  const finalize = (who: Staff, jobId: string, rev: unknown) => run(who, (q) => s.finalize(q, who, jobId, rev));
  const openVersion = (who: Staff, jobId: string, rev: unknown) => run(who, (q) => s.openVersion(q, who, jobId, rev));
  /** 一定要存得進去的那種存法，回傳新的 board */
  const put = async (who: Staff, jobId: string, list: Skill[]) => good(await save(who, jobId, (await board(who, jobId)).rev, list));
  const settle = async (who: Staff, jobId: string) => good(await finalize(who, jobId, (await board(who, jobId)).rev));
  /** 不經過 core/standards.ts，直接看資料庫：有哪些版本與能力 */
  const stored = async (jobId: string) =>
    (await sys(
      `select s.version, s.status, coalesce(jsonb_agg(jsonb_build_object('name', k.name, 'description', k.description, 'questions', k.questions, 'levels', k.levels)
         order by k.position, k.id) filter (where k.id is not null), '[]') as skills
         from iv.standards s left join iv.skills k on k.standard_id = s.id where s.job_id = $1 group by s.id order by s.version`, [jobId]
    )) as { version: number; status: string; skills: Skill[] }[];
  /** 標準、能力、職缺與稽核現在的樣子；用來確認什麼都沒寫。AI 用量與正在跑的由 core/ai.ts 記，不算在內 */
  const snapshot = async () => (await sys(`select md5(concat_ws('#',
    (select string_agg(t::text, '|' order by t.id) from iv.standards t), (select string_agg(t::text, '|' order by t.id) from iv.skills t),
    (select string_agg(t::text, '|' order by t.id) from iv.jobs t), (select string_agg(t::text, '|' order by t.id) from iv.audit t where t.action not like 'ai_usage%' and t.action not like 'ai_running%'))) as d`))[0]!.d as string;
  return { snapshot, sys, run, company, job, board, save, finalize, openVersion, put, settle, stored };
}

export function good(r: { ok: boolean; board?: Board; message?: string }): Board {
  assert.ok(r.ok && r.board, `應該成功：${r.message}`);
  return r.board;
}
export function drafted(r: Made): Skill[] {
  assert.ok(r.ok, `應該有草稿：${r.ok || `${r.why} ${r.message}`}`);
  return r.skills;
}
/** 要用這幾種代碼之一拒絕；unavailable（沒預料到的錯誤）與「還沒寫」都不算。 */
export async function refuses(p: Promise<unknown>, codes: string[], what = "") {
  let e: unknown;
  try {
    await p;
  } catch (x) {
    notTodo(x);
    e = x;
  }
  assert.ok(e, `${what} 應該被拒絕，卻成功了`);
  const code = codeOf(e);
  assert.ok(codes.includes(code), `${what} 應該是 ${codes.join("、")}，卻是 ${code}`);
}
