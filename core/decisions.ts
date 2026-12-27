// 多人比較與人工決定。約定在 CONTRACT.md「比較與決定」與 tests/decisions-kit.ts 開頭。能不能看、能不能寫由資料庫決定（db/0008_decisions.sql）；這裡檢查輸入，並整理成畫面要的樣子。
// 這個檔不能引用 AI；只有 app/compare/actions.ts 能呼叫 decide。
import type { Mode } from "./contract.ts";
import type { Query, Row } from "./db.ts";
import { UserError } from "./errors.ts";
import { id as uuid } from "./hiring.ts";
import type { AiScore, Item, Other, Staff } from "./scores.ts";

export type Choice = "hire" | "again" | "no";
/** by 是做決定的人的姓名。previous_id 是改之前的那一筆，第一筆是 null。 */
export type Decision = { id: string; decision: Choice; reason: string; at: Date; by: string | null; previous_id: string | null };
/** 一場開始過的面試。waiting：我對這位應徵者還有任何一場沒交分，這時 people 與 ai 一定是空的，不管別人打了沒。
 * people：被指派的人與交過分的人；還沒交的 submitted_at 是 null、scores 是空的。 */
export type Met = { id: string; standard_id: string; mode: Mode; started_at: Date; waiting: boolean; people: Other[]; ai: AiScore[] };
/** locked：我還有開始過的面試沒交分，這時 latest 一定是 null，不管有沒有決定。 */
export type Compared = { id: string; name: string; status: "active" | "closed" | "disabled"; interviews: Met[]; locked: boolean; latest: Decision | null };
/** 結案或停用的人：有決定紀錄才列；locked（我還欠分）的一律列，才看不出有沒有決定。 */
export type Stopped = { id: string; name: string; status: "closed" | "disabled"; locked: boolean };
/** standards 是這些面試用到的版本，照版本排；超過一個就是標準不同。all 是進行中、可以選的人。都照加入的先後，不是排名。 */
export type Comparison = {
  job: { id: string; title: string };
  standards: { id: string; version: number; skills: { id: string; name: string }[] }[];
  candidates: Compared[];
  all: { id: string; name: string }[];
  stopped: Stopped[];
};
/** 一位應徵者的決定紀錄，新的在前。 */
export type History = { id: string; name: string; status: Compared["status"]; job: { id: string; title: string }; locked: boolean; decisions: Decision[] };
/** seen：畫面上看到的最後一筆決定的 id，還沒有決定是 null。 */
export type Input = { candidate: unknown; decision: unknown; reason: unknown; seen: unknown };

export const MOST = 10;

// ---- 看 ----
/** 每位應徵者的決定，新的在前。照 previous_id 接起來，和資料庫認定的「最後一筆」一樣，不靠時間。我還欠分數的，資料庫一筆都不給。 */
async function decisionsOf(q: Query, candidates: string[]): Promise<Map<string, Decision[]>> {
  const rows = await q(`select d.id, d.candidate_id, d.decision, d.reason, d.at, m.name as by, d.previous_id from iv.decisions d
    left join iv.memberships m on m.tenant_id = d.tenant_id and m.account_id = d.decided_by where d.candidate_id = any($1::uuid[])`, [candidates]);
  return new Map(candidates.map((id) => {
    const next = new Map(rows.filter((r) => r.candidate_id === id).map((r) => [r.previous_id, r])), out: Decision[] = [];
    for (let r = next.get(null); r; r = next.get(r.id)) out.unshift({ id: r.id, decision: r.decision, reason: r.reason, at: r.at, by: r.by, previous_id: r.previous_id });
    return [id, out];
  }));
}

export async function history(q: Query, candidate: unknown): Promise<History> {
  const id = uuid(candidate).toLowerCase();
  const [r] = await q(`select c.id, c.name, case when c.status <> 'active' and iv.stopped(c.id) then 'disabled' else c.status end as status, c.job_id, j.title, iv.owes_scores(c.id) as locked from iv.candidates c join iv.jobs j on j.id = c.job_id
    where c.id = $1 and iv.leads(c.job_id)`, [id]);
  if (!r) throw new UserError("not_found");
  return { id: r.id, name: r.name, status: r.status, job: { id: r.job_id, title: r.title }, locked: r.locked, decisions: (await decisionsOf(q, [id])).get(id)! };
}

/** 選到的人開始過的面試。我還欠他分數的，每一場都只回 waiting，連有誰、有沒有 AI 分數都不查。 */
async function metBy(q: Query, candidates: string[]): Promise<(Met & { candidate_id: string })[]> {
  if (!candidates[0]) return [];
  const rows = await q(`select id, candidate_id, standard_id, mode, started_at, iv.owes_scores(candidate_id) as waiting from iv.interviews
    where candidate_id = any($1::uuid[]) and started_at is not null order by started_at, id`, [candidates]);
  const open = rows.filter((r) => !r.waiting).map((r) => r.id);
  // 負責人讀得到草稿，所以這裡只接交過的分數；沒交的人留下一列空的
  const scores = await q(`select i.id, p.account_id, m.name, x.skill_id, x.score, x.reason, x.submitted_at from iv.interviews i
    cross join lateral (select account_id from iv.assignments where candidate_id = i.candidate_id union select account_id from iv.scores where interview_id = i.id and submitted_at is not null) p
    left join iv.memberships m on m.tenant_id = i.tenant_id and m.account_id = p.account_id
    left join iv.scores x on x.interview_id = i.id and x.account_id = p.account_id and x.submitted_at is not null
    left join iv.skills k on k.id = x.skill_id where i.id = any($1::uuid[]) order by m.name, p.account_id, k.position, k.id`, [open]);
  // 引用的句子少了任何一句，或不再是應徵者說的，分數就不能再算數（和 core/scores.ts 一樣）
  const ai = await q(`select x.interview_id, x.skill_id, x.score, x.reason, x.line_ids, x.quotes, exists (select 1 from unnest(x.line_ids) as u(id)
      where not exists (select 1 from iv.lines l where l.id = u.id and l.interview_id = x.interview_id and l.speaker = 'candidate')) as moved
    from iv.ai_scores x join iv.skills k on k.id = x.skill_id where x.interview_id = any($1::uuid[]) order by k.position, k.id`, [open]);
  const peopleOf = (id: string): Other[] => {
    const all = new Map<string, Other>();
    for (const x of scores.filter((x) => x.id === id)) {
      if (!all.has(x.account_id)) all.set(x.account_id, { account_id: x.account_id, name: x.name, submitted_at: x.submitted_at, scores: [] });
      if (x.submitted_at) all.get(x.account_id)!.scores.push({ skill_id: x.skill_id, score: x.score, reason: x.reason } as Item);
    }
    return [...all.values()];
  };
  const aiOf = (x: Row): AiScore => (x.moved ? { skill_id: x.skill_id, score: null, reason: "", quotes: [], moved: true }
    : { skill_id: x.skill_id, score: x.score, reason: x.reason, quotes: x.quotes.map((text: string, i: number) => ({ line_id: x.line_ids[i], text })), moved: false });
  return rows.map((r) => ({ id: r.id, candidate_id: r.candidate_id, standard_id: r.standard_id, mode: r.mode, started_at: r.started_at, waiting: r.waiting,
    people: peopleOf(r.id), ai: ai.filter((x) => x.interview_id === r.id).map(aiOf) }));
}

export async function compare(q: Query, job: unknown, ids?: unknown): Promise<Comparison> {
  const [j] = await q("select id, title from iv.jobs where id = $1 and iv.leads(id)", [uuid(job)]);
  if (!j || (ids !== undefined && !Array.isArray(ids))) throw new UserError("not_found");
  const all = await q("select id, name, status from iv.candidates where job_id = $1 and status = 'active' order by created_at, id", [j.id]);
  const want = new Set(ids ? ids.map((x) => uuid(x).toLowerCase()) : all.slice(0, MOST).map((c) => c.id as string));
  if (want.size > MOST) throw new UserError("too_many_compared");
  const chosen = all.filter((c) => want.has(c.id));
  if (chosen.length !== want.size) throw new UserError("not_found");
  // 我還欠分的，資料庫不給看決定，所以要另外算進來
  const stopped = await q(`select * from (select c.id, c.name, case when c.status <> 'active' and iv.stopped(c.id) then 'disabled' else c.status end as status, c.created_at, iv.owes_scores(c.id) as locked
    from iv.candidates c where c.job_id = $1 and c.status <> 'active') c
    where locked or exists (select 1 from iv.decisions d where d.candidate_id = c.id) order by created_at, id`, [j.id]);
  const list = chosen.map((c) => c.id as string), met = await metBy(q, list), decided = await decisionsOf(q, list);
  const skills = await q(`select s.id, s.version, k.id as skill_id, k.name from iv.standards s join iv.skills k on k.standard_id = s.id
    where s.id = any($1::uuid[]) order by s.version, k.position, k.id`, [[...new Set(met.map((m) => m.standard_id))]]);
  const standards = new Map<string, Comparison["standards"][number]>();
  for (const k of skills) {
    if (!standards.has(k.id)) standards.set(k.id, { id: k.id, version: k.version, skills: [] });
    standards.get(k.id)!.skills.push({ id: k.skill_id, name: k.name });
  }
  return {
    job: { id: j.id, title: j.title }, standards: [...standards.values()],
    candidates: chosen.map((c) => {
      const interviews = met.filter((m) => m.candidate_id === c.id).map(({ candidate_id: _, ...m }) => m);
      return { id: c.id, name: c.name, status: c.status, interviews, locked: interviews.some((m) => m.waiting), latest: decided.get(c.id)![0] ?? null };
    }),
    all: all.map((c) => ({ id: c.id, name: c.name })),
    stopped: stopped.map((c) => ({ id: c.id, name: c.name, status: c.status, locked: c.locked }))
  };
}

// ---- 人做決定 ----
/** 資料庫存得進去的樣子；不去頭尾空白，存的就是使用者打的。 */
const clean = (s: string) => s.replace(/\r\n?/g, "\n").replaceAll("\0", "").replace(/\p{Surrogate}/gu, "\ufffd");
/** 有幾個字：空白、標點、看不見的字元都不算。 */
const words = (s: string) => [...s.replace(/[\s\p{P}\p{Z}\p{C}\p{M}\p{Sm}\p{Sk}]/gu, "")].length;

export async function decide(q: Query, who: Staff, x: Input): Promise<Decision> {
  const candidate = uuid(x.candidate);
  // 同一位應徵者一次只處理一個；鎖住之後才查權限、讀最後一筆。資料庫寫入時會再檢查一次
  await q("select 1 from iv.candidates where id = $1 for no key update", [candidate]);
  const { id, status, locked, decisions: [last] } = await history(q, candidate);
  if (locked) throw new UserError("own_scores_first");
  if (x.decision !== "hire" && x.decision !== "again" && x.decision !== "no") throw new UserError("bad_decision");
  const reason = typeof x.reason === "string" ? clean(x.reason) : "";
  if (words(reason) < 5 || [...reason].length > 4000) throw new UserError("bad_reason");
  // 沒收到回覆又重送：看到的是最後一筆的前一筆。看過最後一筆再送同樣的內容，是新的一筆
  if (last?.decision === x.decision && last.reason === reason && last.previous_id === x.seen && (await q("select 1 from iv.decisions where id = $1 and decided_by = iv.me()", [last.id]))[0]) return last;
  if (status !== "active") throw new UserError("candidate_closed");
  if (x.seen !== (last?.id ?? null)) throw new UserError("changed");
  await q("insert into iv.decisions (tenant_id, candidate_id, decided_by, decision, reason, previous_id) values ($1, $2, $3, $4, $5, $6)", [who.tenant, id, who.me, x.decision, reason, x.seen]);
  return (await history(q, id)).decisions[0]!;
}
