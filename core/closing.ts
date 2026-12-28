// 結案、匯出、刪除、每天的停用。約定在 CONTRACT.md「結案、匯出、刪除」與 tests/closing-kit.ts 開頭。能不能做由資料庫決定（db/0009_closing.sql）；這裡檢查輸入，並整理成畫面與檔案要的樣子。
// 這個檔不能引用 AI；檔案內容只在記憶體，不寫進磁碟，也不寫進紀錄。
import type { Db, Query, Row } from "./db.ts";
import { UserError } from "./errors.ts";
import { id as uuid } from "./hiring.ts";

/** 一個職缺各有幾位要處理。管理員看得到全公司的數量（沒有姓名）；led 是還有沒有負責人，mine 是我是不是負責人。 */
export type Count = { id: string; title: string; led: boolean; mine: boolean; still_open: number; waiting: number; disabled: number; asked: number };
/** last_day 是可以處理的最後一天（台灣日期 YYYY-MM-DD），隔天停用；還沒結案是 null。kept：本人的留用同意現在算數。asked：有還沒回覆的刪除要求。 */
export type Listed = { id: string; name: string; job_id: string; job_title: string; status: "active" | "closed" | "disabled"; closed_at: Date | null; last_day: string | null; kept: boolean; asked: boolean };
/** people 帶著進行中的面試與誰還沒交分，一次結案多位時才說得清楚後果。 */
export type Overview = { jobs: Count[]; people: Person[] };
/** live：進行中、會一起結束的面試；planned：排好還沒開始的有幾場。owing：開始過的面試裡還沒交分的人，結案後就不能交了。
 * locked：我自己還欠分，不能下載公司留存檔；這時資料庫不讓我知道別人交了沒，owing 會連已經交的人也列進來。backup_days 取自公司最新發布的告知頁，沒發布過是 null。 */
export type Person = Listed & {
  disabled_at: Date | null; exported_at: Date | null; live: { id: string; started_at: Date }[]; planned: number;
  owing: { account_id: string; name: string | null }[]; locked: boolean; backup_days: number | null;
};
export type Kind = "copy" | "company";
/** name 是檔名，不含姓名；type 是 Content-Type。 */
export type File = { name: string; type: string; body: string };
export type Swept = { disabled: number; reminded: number; done: boolean };

// ---- 看 ----
/** 同意看現在算不算數；最後一天由資料庫算。過了就算停用，不等排程補記（iv.stopped）。最後的條件由呼叫的人接上。 */
const SEEN = `select c.id, c.name, c.job_id, j.title as job_title, case when c.status <> 'active' and iv.stopped(c.id) then 'disabled' else c.status end as status, k.closed_at, iv.closing_last_day(k.closed_at)::text as last_day, iv.consented(c.id, 'keep') as kept,
  exists (select 1 from iv.requests r where r.candidate_id = c.id and r.kind = 'delete' and r.handled_by is null) as asked, k.disabled_at, k.exported_at,
  coalesce((select json_agg(json_build_object('id', i.id, 'started_at', i.started_at) order by i.started_at, i.id) from iv.interviews i where i.candidate_id = c.id and i.status = 'live'), '[]') as live,
  (select count(*)::int from iv.interviews i where i.candidate_id = c.id and i.status = 'planned') as planned,
  coalesce((select json_agg(json_build_object('account_id', a.account_id, 'name', m.name) order by m.name, a.account_id) from iv.assignments a
    left join iv.memberships m on m.tenant_id = a.tenant_id and m.account_id = a.account_id where a.candidate_id = c.id and exists (select 1 from iv.interviews i
      where i.candidate_id = c.id and i.started_at is not null and not exists (select 1 from iv.scores x where x.interview_id = i.id and x.account_id = a.account_id and x.submitted_at is not null))), '[]') as owing,
  iv.owes_scores(c.id) as locked, (select n.backup_days from iv.notices n where n.published_at is not null order by n.version desc limit 1) as backup_days
  from iv.candidates c join iv.jobs j on j.id = c.job_id left join iv.closings k on k.candidate_id = c.id where iv.leads(c.job_id)`;
const shown = (r: Row) => ({ ...r, live: r.live.map((m: Row) => ({ id: m.id, started_at: new Date(m.started_at) })) }) as Person;
/** 要求刪除、已停用、等待處理、還沒結案、同意留用。 */
const rank = (p: Listed) => (p.asked ? 0 : p.status === "disabled" ? 1 : p.status === "active" ? 3 : p.kept ? 4 : 2);

export async function overview(q: Query): Promise<Overview> {
  const jobs = (await q(`select job_id as id, title, led, mine, still_open::int, waiting::int, disabled::int, asked::int from iv.closing_counts() order by title, job_id`)) as Count[];
  if (!jobs.some((j) => j.mine)) return { jobs, people: [] };
  const people = (await q(`select * from (${SEEN} and (c.status <> 'active' or j.status = 'closed'
    or exists (select 1 from iv.requests r where r.candidate_id = c.id and r.kind = 'delete' and r.handled_by is null)) order by c.created_at, c.id) x`)).map(shown);
  // 正常一定有最後一天；萬一缺了結案紀錄，那一位排最前面，不能讓整頁打不開
  // sort 不會打亂同分的先後，所以同一組還是照加入的先後
  return { jobs, people: people.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? (a.last_day ?? "").localeCompare(b.last_day ?? "") : 0)) };
}
export async function person(q: Query, id: unknown): Promise<Person> {
  const [r] = await q(`${SEEN} and c.id = $1`, [uuid(id)]);
  if (!r) throw new UserError("not_found");
  return shown(r);
}

// ---- 結案與刪除 ----
/** live 是畫面上看到、會一起結束的面試 id。回傳這次結了幾位。 */
export async function closeCandidates(q: Query, ids: unknown, live: unknown): Promise<number> {
  if (!Array.isArray(ids) || ids.length === 0 || !Array.isArray(live)) throw new UserError("refused");
  const [r] = await q("select iv.close_candidates($1::uuid[], $2::uuid[]) as n", [[...new Set(ids.map((x) => uuid(x).toLowerCase()))], live.map(uuid)]);
  return r!.n;
}
export async function deleteCandidate(q: Query, id: unknown, name: unknown): Promise<void> {
  await q("select iv.delete_candidate($1, $2)", [uuid(id), typeof name === "string" ? name.trim() : null]);
}

// ---- 匯出 ----
const ITEM: Record<string, string> = { transcript: "逐字稿", ai_score: "AI 輔助", keep: "結束後留用資料", call: "線上面試轉成文字" };
const ASKED: Record<string, string> = { correct: "要求更正資料", review: "要求由人重新評估", delete: "要求刪除資料" };
const CHOICE: Record<string, string> = { hire: "錄取", again: "再面試", no: "不錄取" };
const MODE: Record<string, string> = { room: "面對面", call: "線上會議", manual: "手動" };
const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
const time = (at: string) => `to_char(${at} at time zone 'Asia/Taipei', 'YYYY-MM-DD HH24:MI:SS')`;
const list = (columns: Record<string, string>, from: string, order: string) =>
  `coalesce((select json_agg(json_build_object(${Object.entries(columns).map(([k, v]) => `'${k}', ${v}`).join(", ")}) order by ${order}) from ${from}), '[]')`;
/** 一次查詢讀完：交出草稿、回覆要求不會等匯出，分幾次讀就不是同一刻的內容。只讀交過的分數。 */
const ALL = `select t.name as company, j.title as job, c.name, c.email, iv.owes_scores(c.id) as locked, (select body from iv.resumes where candidate_id = c.id) as resume,
  (select contact_email from iv.notices where published_at is not null order by version desc limit 1) as contact,
  ${list({ item: "x.item", granted: "x.granted", at: time("x.at"), version: "n.version", wording: "x.wording" }, "iv.consents x join iv.notices n on n.id = x.notice_id where x.candidate_id = c.id", "x.seq")} as consents,
  ${list({ kind: "x.kind", body: "x.body", at: time("x.created_at"), result: "x.result", by: "m.name" }, "iv.requests x left join iv.memberships m on m.tenant_id = x.tenant_id and m.account_id = x.handled_by where x.candidate_id = c.id", "x.created_at, x.id")} as requests,
  ${list({ id: "i.id", mode: "i.mode", version: "s.version", start: time("i.started_at"), end: time("i.ended_at") }, "iv.interviews i join iv.standards s on s.id = i.standard_id where i.candidate_id = c.id and i.started_at is not null", "i.started_at, i.id")} as interviews,
  ${list({ of: "x.interview_id", speaker: "x.speaker", text: "x.text", ms: "x.start_ms" }, "iv.lines x join iv.interviews i on i.id = x.interview_id where i.candidate_id = c.id", "x.start_ms, x.end_ms, x.created_at, x.id")} as lines,
  ${list({ of: "x.interview_id", skill: "k.name", score: "x.score", reason: "x.reason", by: "m.name", at: time("x.submitted_at") }, `iv.scores x join iv.interviews i on i.id = x.interview_id join iv.skills k on k.id = x.skill_id
    left join iv.memberships m on m.tenant_id = x.tenant_id and m.account_id = x.account_id where i.candidate_id = c.id and x.submitted_at is not null`, "m.name, x.account_id, k.position, k.id")} as scores,
  ${list({ of: "x.interview_id", skill: "k.name", score: "x.score", reason: "x.reason", quotes: "x.quotes", at: time("x.created_at"),
    moved: "exists (select 1 from unnest(x.line_ids) u(id) where not exists (select 1 from iv.lines l where l.id = u.id and l.interview_id = x.interview_id and l.speaker = 'candidate'))" },
    "iv.ai_scores x join iv.interviews i on i.id = x.interview_id join iv.skills k on k.id = x.skill_id where i.candidate_id = c.id", "k.position, k.id")} as ai,
  ${list({ decision: "x.decision", reason: "x.reason", at: time("x.at"), by: "m.name" }, "iv.decisions x left join iv.memberships m on m.tenant_id = x.tenant_id and m.account_id = x.decided_by where x.candidate_id = c.id", "x.at, x.id")} as decisions
  from iv.candidates c join iv.jobs j on j.id = c.job_id join iv.tenants t on t.id = c.tenant_id where c.id = $1`;

/** 第幾場、什麼時候、用哪一版標準；沒有內部編號。 */
const label = (i: Row, n: number) => `第 ${n + 1} 場（${i.start}${i.end ? ` 到 ${i.end}` : "，還沒結束"}，${MODE[i.mode]}`;
const consent = (x: Row) => `${x.granted ? "同意" : "不同意"}（第 ${x.version} 版告知${x.wording ? `、第 ${x.wording} 版線上面試說明` : ""}）`;

function copy(x: Row): string {
  const who: Record<string, string> = { candidate: "你", interviewer: "面試官", unknown: "不確定" };
  const part = (title: string, rows: string[]) => `【${title}】\n${rows.join("\n") || "沒有資料"}`;
  const contact = x.contact && !/\.invalid$/i.test(x.contact) ? `請寫信到 ${x.contact}` : "請聯絡這家公司";
  return `\ufeff${[
    part("基本資料", [`公司：${x.company}`, `職缺：${x.job}`, `姓名：${x.name}`, `Email：${x.email}`]),
    part("履歷", x.resume ? [x.resume] : []),
    part("你的同意紀錄", x.consents.map((c: Row) => `${c.at} ${ITEM[c.item]}：${consent(c)}`)),
    part("你提出的要求", x.requests.map((r: Row) => `${r.at} ${ASKED[r.kind]}${r.body ? `：${r.body}` : ""}\n公司回覆：${r.result ?? "還沒有回覆"}`)),
    ...x.interviews.map((i: Row, n: number) => part(`面試與逐字稿 ${label(i, n)}）`, x.lines.filter((l: Row) => l.of === i.id).map((l: Row) => `[${clock(l.ms)}] ${who[l.speaker]}：${l.text}`))),
    ...(x.interviews[0] ? [] : [part("面試與逐字稿", [])]),
    part("說明", ["評分與決定沒有放在這份檔案。", `對這份資料有問題，或想知道沒有放進來的部分，${contact}。`])
  ].join("\n\n")}\n`;
}

export const COLUMNS = ["類別", "時間", "面試", "項目", "人", "分數", "內容"];
/** 試算表會當成公式的開頭；看不見的字也算空白。 */
const FORMULA = /^(?:[\t\r\n]|[\s\p{C}\p{Z}\p{DI}]*[=+\-@＝＋－＠])/u;
/** 一格最多 30,000 字，留一個字給前面的單引號。照字切，不會把一個字切成兩半。 */
const MOST = 29_999;
const cell = (s: string) => `"${(FORMULA.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
/** 一位應徵者的每一列；整家公司的匯出（core/leave.ts）也用這一份。 */
export function rowsOf(x: Row): string[][] {
  const met = new Map<string, string>(x.interviews.map((i: Row, n: number) => [i.id, `${label(i, n)}，第 ${i.version} 版評分標準）`]));
  const who: Record<string, string> = { candidate: "應徵者", interviewer: "面試官", unknown: "不確定" }, gone = "已離開的成員";
  const score = (n: number | null) => (n === null ? "證據不足" : String(n));
  const byMeeting = (rows: Row[], f: (r: Row) => string[]) => x.interviews.flatMap((i: Row) => rows.filter((r) => r.of === i.id).map(f));
  return [
    ...[["公司", x.company], ["職缺", x.job], ["姓名", x.name], ["Email", x.email]].map(([k, v]) => ["基本資料", "", "", k!, "", "", v!]),
    ...(x.resume ? [["履歷", "", "", "", "應徵者", "", x.resume]] : []),
    ...x.consents.map((c: Row) => ["同意", c.at, "", ITEM[c.item]!, "應徵者", "", consent(c)]),
    ...x.requests.flatMap((r: Row) => [["要求", r.at, "", ASKED[r.kind]!, "應徵者", "", r.body], ...(r.result === null ? [] : [["要求", "", "", `回覆：${ASKED[r.kind]}`, r.by ?? gone, "", r.result]])]),
    ...byMeeting(x.lines, (l) => ["逐字稿", "", met.get(l.of)!, clock(l.ms), who[l.speaker]!, "", l.text]),
    ...byMeeting(x.scores, (s) => ["評分", s.at, met.get(s.of)!, s.skill, s.by ?? gone, score(s.score), s.reason]),
    // 引用的句子後來不再是應徵者說的，分數就不能再算數（和評分頁一樣）
    ...byMeeting(x.ai, (s) => ["AI 評分", s.at, met.get(s.of)!, s.skill, "AI", s.moved ? "引用已變動" : score(s.score), s.moved ? "" : [s.reason, ...s.quotes.map((t: string) => `引用：「${t}」`)].join("\n")]),
    ...x.decisions.map((d: Row) => ["決定", d.at, "", CHOICE[d.decision]!, d.by ?? gone, "", d.reason])
  ];
}
/** 變成 CSV。最後一欄是內容，太長就切成好幾列。 */
export function sheet(columns: string[], rows: string[][]): string {
  const cut = rows.flatMap((r) => {
    const all = [...r.at(-1)!], out: string[][] = [];
    for (let at = 0; at === 0 || at < all.length; at += MOST) out.push([...r.slice(0, -1), all.slice(at, at + MOST).join("")]);
    return out;
  });
  return `\ufeff${[columns, ...cut].map((r) => `${r.map(cell).join(",")}\r\n`).join("")}`;
}

/** 要在一個交易裡叫：丟錯時交易取消，匯出紀錄也不會留下。 */
export async function exportFile(q: Query, id: unknown, kind: unknown): Promise<File> {
  const at = uuid(id);
  if (kind !== "copy" && kind !== "company") throw new UserError("refused");
  const [note] = await q("select to_char(iv.note_export($1, $2) at time zone 'Asia/Taipei', 'YYYY-MM-DD') as day", [at, kind]);
  const [x] = await q(ALL, [at]);
  if (!x) throw new UserError("not_found");
  if (kind === "copy") return { name: `應徵者資料副本-${note!.day}.txt`, type: "text/plain; charset=utf-8", body: copy(x) };
  if (x.locked) throw new UserError("own_scores_first");
  return { name: `公司留存檔-${note!.day}.csv`, type: "text/csv; charset=utf-8", body: sheet(COLUMNS, rowsOf(x)) };
}

// ---- 每天的停用 ----
/** on 的每個交易都已經是 iv_job 身分（core/db.ts 的 jobDb）。一批一個交易，斷掉時做好的都還在。 */
export async function sweep(on: Db): Promise<Swept> {
  const sum: Swept = { disabled: 0, reminded: 0, done: false };
  for (let i = 0; i < 50 && !sum.done; i++) {
    const [r] = await on.tx((q) => q("select disabled, reminded, more from iv.closing_run()"));
    sum.disabled += r!.disabled; sum.reminded += r!.reminded; sum.done = !r!.more;
  }
  return sum;
}
