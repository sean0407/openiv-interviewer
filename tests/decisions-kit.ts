// decisions*.test.ts 與 compare.test.ts 共用的假資料（全部虛構），與 core/decisions.ts 的約定。寫功能的人不能改這個檔。
//
// CONTRACT.md「比較與決定」以外、這裡先定下來的（型別在 core/decisions.ts）：
//  compare(q, job, ids?)  只給這個職缺的負責人；看不到、不存在、亂打的職缺一律 not_found。
//                         ids 沒給：照加入先後的前 10 位。有給：最多 10 位（重複的算一位），超過丟 too_many_compared；
//                         有任何一位不屬於這個職缺、已結案、已停用或看不到，整批 not_found。順序永遠是加入的先後，不照 ids，也不看分數。
//                         all 是這個職缺所有進行中（active）的人。只列開始過的面試，照開始時間。
//                         我對這位應徵者還欠任何一場分數：他的每一場都是 waiting，people 與 ai 都是空的，latest 是 null。
//                         stopped 是結案或停用的人 { id, name, status, locked }，照加入先後，和 ids 無關：locked（我還欠分）的一律列，其他的有決定紀錄才列。
//                         ids 是空陣列：candidates 與 standards 是空的，只給 all 與 stopped。空陣列與超過 10 位都不能去查 iv.scores、iv.ai_scores。
//  history(q, candidate)  決定頁用。看不到的一律 not_found。結案、停用的還看得到。
//  decide(q, who, x)      寫一筆並回傳。檢查的順序：看不到 not_found → 沒交分 own_scores_first → bad_decision → bad_reason → 重送 → 結案停用 candidate_closed → changed。
//                         理由去掉空白與標點後至少 5 個字，最多 4,000 字（一個表情符號算一個字）。
//                         重送：seen 就是最後一筆的 previous_id，而且最後一筆是我寫的、內容也一樣。回那一筆，不多寫。
//                         seen 是最後一筆時，內容一樣也是新的一筆。seen 沒給或格式不對：changed。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Db, Query, Row, Who } from "../core/db.ts";
import * as d from "../core/decisions.ts";
import * as h from "../core/hiring.ts";
import type { Item, Staff } from "../core/scores.ts";
import { QUOTES, scoreKit, SKILLS } from "./scores-kit.ts";

export const WHY = "排班與盤點都有具體做法。";
export const CODES = ["own_scores_first", "bad_decision", "bad_reason", "too_many_compared", "changed", "candidate_closed", "not_found", "forbidden"];
/** 畫面與資料都不能出現的字：替人決定、排名、總分。 */
export const DECIDES = /(?:建議|推薦|應該|適合)(?:不要|不予|不|直接)?(?:錄取|錄用|聘用|淘汰)|總分|平均|排名|名次|最高分|第 ?[\d一二三四五六七八九十]+ ?名/;

export function decisionKit(on: () => Db, app?: () => Db) {
  const s = scoreKit(on, app), { sys, f, run } = s;
  type Company = Awaited<ReturnType<typeof s.company>>;
  type Room = Awaited<ReturnType<typeof s.interview>>;

  /** 另一位公司成員，能招募；lead 就是同一個職缺的負責人。 */
  async function person(c: Company, name: string, lead = false): Promise<Staff> {
    const email = `p-${randomUUID()}@example.com`, me = (await f.add("accounts", { email })).id as string;
    await f.add("memberships", { tenant_id: c.tenant, account_id: me, email, name, can_hire: lead });
    if (lead) await run(c.lead, (q) => h.assign(q, c.tenant, c.job, me, true));
    return { me, tenant: c.tenant };
  }
  /** 同一個職缺的下一版標準；拿回傳的當 company 用。 */
  async function version<C extends Company>(c: C, n: number, names = SKILLS): Promise<C> {
    const t = { tenant_id: c.tenant }, standard = (await f.add("standards", { ...t, job_id: c.job, version: n })).id as string, skills: string[] = [];
    for (const [i, name] of names.entries())
      skills.push((await f.add("skills", { ...t, standard_id: standard, name, description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position: i + 1 })).id);
    await sys("update iv.standards set status = 'final' where id = $1", [standard]);
    return { ...c, standard, skills };
  }
  /** 同一位應徵者再面試一次。c 決定用哪一版標準。 */
  async function another(r: Room, c: Company = r, status: "planned" | "ended" = "ended"): Promise<Room> {
    const started = status === "planned" ? null : new Date();
    const id = (await f.add("interviews", { tenant_id: r.tenant, candidate_id: r.candidate, standard_id: c.standard, mode: "manual", status, started_at: started, ended_at: started })).id as string;
    return { ...r, id, standard: c.standard, skills: c.skills, lines: [] };
  }
  /** 照這個順序加入。本機資料庫的時間只到毫秒，連續加入的會分不出先後。 */
  const joined = async (ids: string[]) => { for (const [i, id] of ids.entries()) await sys("update iv.candidates set created_at = '2026-01-01'::timestamptz + make_interval(mins => $2::int) where id = $1", [id, i]); };
  /** AI 分數連同引用的片段。 */
  async function machine(r: Room, scores: (number | null)[] = [5, 4, 3, null]) {
    for (const [i, score] of scores.entries())
      await f.add("ai_scores", { tenant_id: r.tenant, interview_id: r.id, skill_id: r.skills[i], standard_id: r.standard, score, reason: score === null ? "" : `機器的理由${i + 1}`,
        line_ids: score === null ? [] : [r.lines[i * 2 + 1]], quotes: score === null ? [] : [QUOTES[i]], model: "fake" });
  }

  /** 直接看資料表，不經過被測的程式。舊的在前。 */
  const rows = (candidate: string) => sys("select id, decided_by, decision, reason, at from iv.decisions where candidate_id = $1 order by at, id", [candidate]);
  const compare = (who: Who, job: unknown, ids?: unknown) => run(who, (q) => d.compare(q, job, ids));
  const history = (who: Who, r: Pick<Room, "candidate">) => run(who, (q) => d.history(q, r.candidate));
  const last = async (r: Pick<Room, "candidate">) => ((await rows(r.candidate)).at(-1)?.id as string | undefined) ?? null;
  /** 沒給 seen 就當作看過最新的那一筆。 */
  const decide = async (r: Pick<Room, "candidate">, who: Staff, x: Partial<d.Input> = {}) => {
    const all: d.Input = { candidate: r.candidate, decision: "again", reason: WHY, seen: "seen" in x ? x.seen : await last(r), ...x };
    return run(who, (q) => d.decide(q, who, all));
  };
  /** 直接用 SQL 寫，看資料庫自己擋不擋。 */
  const INSERT = "insert into iv.decisions (tenant_id, candidate_id, decided_by, decision, reason, previous_id) values ($1, $2, $3, $4, $5, $6) returning *";
  const insert = (q: Query, r: Pick<Room, "candidate">, who: Staff, x: { decision?: string; reason?: string; previous?: string | null } = {}): Promise<Row[]> =>
    q(INSERT, [who.tenant, r.candidate, who.me, x.decision ?? "again", x.reason ?? WHY, x.previous ?? null]);
  return { ...s, person, version, another, joined, quoted: machine, rows, compare, history, decide, insert, last };
}
export type DecisionKit = ReturnType<typeof decisionKit>;

/** 每一層只能有這些欄位：多出總分、排名、建議、個人資料都會失敗。 */
export function onlyKnown(x: d.Comparison) {
  const keys = (what: string, v: object, want: string[]) => assert.deepEqual(Object.keys(v).sort(), [...want].sort(), what);
  const decision = (v: d.Decision) => keys("決定", v, ["id", "decision", "reason", "at", "by", "previous_id"]);
  const score = (v: Item) => { keys("分數", v, ["skill_id", "score", "reason"]); assert.ok(v.score === null || (Number.isInteger(v.score) && v.score >= 1 && v.score <= 5), `不是人打的分數：${v.score}`); };
  keys("比較", x, ["job", "standards", "candidates", "all", "stopped"]);
  keys("職缺", x.job, ["id", "title"]);
  for (const v of x.all) keys("可選的人", v, ["id", "name"]);
  for (const v of x.stopped) { keys("不再進行的人", v, ["id", "name", "status", "locked"]); assert.ok(["closed", "disabled"].includes(v.status)); }
  for (const v of x.standards) { keys("標準", v, ["id", "version", "skills"]); for (const k of v.skills) keys("能力", k, ["id", "name"]); }
  for (const c of x.candidates) {
    keys("應徵者", c, ["id", "name", "status", "interviews", "locked", "latest"]);
    if (c.latest) decision(c.latest);
    for (const m of c.interviews) {
      keys("面試", m, ["id", "standard_id", "mode", "started_at", "waiting", "people", "ai"]);
      for (const p of m.people) { keys("面試官", p, ["account_id", "name", "submitted_at", "scores"]); p.scores.forEach(score); }
      for (const a of m.ai) keys("AI", a, ["skill_id", "score", "reason", "quotes", "moved"]);
    }
  }
}
