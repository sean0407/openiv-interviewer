// scores-*.test.ts 共用的假資料（全部虛構），與 core/scores.ts 的約定。假資料由資料庫擁有者直接寫，不靠被測的程式。
//
// CONTRACT.md 沒寫、這裡先定下來的（型別在 core/scores.ts）：
//  interviews(q)      我看得到的面試：被指派的，加上我負責的職缺的。
//  sheet(q, id)       一場的評分頁。看不到、不存在、亂打的 id 一律 not_found。lines 照 start_ms 排，skills 照 position 排。
//                     我被指派但還沒交分時 rest 是 null，而且整張 sheet、清單、錯誤，都不能因為別人或 AI 打了分而有任何不同。
//  saveDraft(…, items) 只存有給的那幾項，沒給的照舊（資料庫不能刪草稿）；回傳存好後的 mark。
//                     每一項都要明確給 score：1 到 5 的整數，或 null（證據不足）。沒選不能存成 null，整批拒絕。
//                     mark 是看到的那一份自己的草稿，對不上就丟 changed、什麼都不寫；內容和現在一模一樣的重送不算錯。mark 不能透露別人的事。
//  submit(…, items)   items 要包含每一項能力。缺了就回 { ok: false, message, problems }，指出是哪幾項，什麼都不寫（草稿也不動）。
//                     全部一起交出、一起成功。交出後再存或再交不同的內容一律 already_submitted；重送同一份回同樣的 submitted_at。
//  scoreByAi(c, id)   一次打完每一項並存起來，回傳和 sheet 的 rest.ai 一樣。不在交易裡等 AI，signal 要傳給 ai.ask。
//                     應徵者說到自己私事的句子（年齡、性別、婚育、健康、宗教、政治、籍貫等）整句不送，說話者不確定的也一樣；
//                     面試官問到私人事項時，那一句到下一個面試官句子之前都不送；短應和（不到 6 個字、不是問句）不算下一句。其他句子的行號不變，照 sheet 的 lines，label 裡唯一的數字就是行號。
//                     一句應徵者的話都沒得送就丟 no_candidate_words，不送出（core/errors.ts 要有句子）；說話者改正後可以再請。
//                     能觸發的：沒被指派的負責人、已交分的面試官。面試結束後才能用：AI 分數不能重打，逐字稿要先完整。
//                     已經有分數就直接回傳，不再送出。同時觸發只存一份，兩邊拿到同一份。
//                     等 AI 時撤回同意（AiOff no_consent）、結案（candidate_closed）、說話者被改（changed）：什麼都不存。
//                     引用要：那一行真的是 candidate 說的，而且 text 真的在「送出去的那一行」裡（不計空白，可以含 [姓名] 這類標記）。
//                     至少 6 個字，空白、標點、標記不算；那一行本身不到 6 個字就要整行相同。沒送出去的句子不能引用。
//                     quotes 的 text 是 AI 引用的片段（照送出去的樣子），不是整句。同一段重複只留一次，同一句的不同片段各自留。
//                     不合格的引用丟掉；一個都不剩，那一項就是證據不足（null、沒有引用），也不能留下 AI 替那個分數寫的理由。每一項都這樣就是 ai_failed，什麼都不存，可以再試。
//                     理由裡替人決定要不要錄用的句子整句刪掉，工作內容（淘汰滯銷品）不刪；刪完是空的，那一項不給分。
//                     回覆缺項、重複、多出能力，或分數不是 1 到 5 的整數或 null：格式不對，什麼都不存。
//  rest.others        還沒交分的人 submitted_at 是 null、scores 是空的，誰看都一樣；資料裡就沒有內容，不是只在畫面藏。
//  rest.withheld      應徵者與不確定的句子裡，有幾句因為私人事項不送給 AI（面試官的問題不算在內）。照現在的說話者算，還沒請 AI 也有。
//  存片段的地方       ai_scores.quotes，和 line_ids 依序一對一；putAi 直接寫入的沒有片段（空的），也要讀得出來。
//  AI 只給每項能力的分數，不給總分，也不建議要不要錄取。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fakeAi, type Call } from "../core/ai.ts";
import type { Item } from "../core/candidates.ts";
import { as, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf, messageOf } from "../core/errors.ts";
import * as s from "../core/scores.ts";
import { fixtures, rows, sha, shop, type Shop } from "./candidates-kit.ts";
import { batch, one } from "./wire.ts";

export const SKILLS = ["顧客應對", "排班管理", "庫存盤點", "團隊帶領"];
export type Talk = [speaker: s.Said["speaker"], text: string][];
/** 行號從 1 起算：第 2、4、6、8 行是應徵者，第 9 行說話者不確定。 */
export const TALK: Talk = [
  ["interviewer", "請說一次你處理客訴的經過。"],
  ["candidate", "有位客人買到過期的牛奶，我先道歉退費，再把同一批全部下架，隔天打電話跟他說明原因。"],
  ["interviewer", "你們怎麼排班？你的班表做得很好。"],
  ["candidate", "我把過去八週的來客數畫成圖，尖峰多排兩個人，加班時數少了三成。"],
  ["interviewer", "盤點呢？"],
  ["candidate", "每週抽盤二十個品項，誤差從百分之三降到百分之零點五。"],
  ["interviewer", "帶人遇過什麼困難？"],
  ["candidate", "有個新人一直遲到，我私下問原因，幫他換了班，之後就沒有再遲到。"],
  ["unknown", "這個人很會帶團隊。"]
];
export const QUOTES = ["同一批全部下架", "尖峰多排兩個人", "每週抽盤二十個品項", "私下問原因，幫他換了班"];
/** 每一項都有對得上的原話。 */
export const reply = (scores: (number | null)[] = [4, 5, 3, 4], tag = "理由"): s.ScoreReply => ({
  scores: scores.map((score, i) => ({ skill: i + 1, score, reason: `${tag}${i + 1}`, quotes: score === null ? [] : [{ line: (i + 1) * 2, text: QUOTES[i]! }] }))
});

export const LIMIT = { timeout: 15_000 }; // 在交易裡等 AI 會互相卡住：要變成失敗，不是停在那裡
/** 還沒寫的骨架丟的錯不算拒絕。 */
const code = (e: unknown) => {
  if ((e as Error)?.message === "todo") throw e;
  return (e as { why?: string }).why ? `ai_${(e as { why: string }).why}` : codeOf(e);
};
export const outcome = (p: Promise<unknown>) => p.then(() => "ok", code);
export async function refused(p: Promise<unknown>, codes: string[], what = "") {
  const got = await outcome(p);
  assert.ok(codes.includes(got), `${what} 應該是 ${codes.join("、")}，卻是 ${got}`);
}
/** 被拒絕，而且說得出原因；不限定是哪一個代碼。 */
export async function explained(p: Promise<unknown>, what = "") {
  const got = await outcome(p);
  assert.ok(got !== "ok" && got !== "unavailable" && /[一-鿿]/.test(messageOf(got) ?? ""), `${what} 要說得出原因，得到 ${got}`);
}
/** 有幾句因為私人事項不送給 AI。 */
export const withheld = (x: s.Sheet) => (x.rest as { withheld?: number } | null)?.withheld;
export function done(r: s.Submitted): Date {
  assert.ok(r.ok, `應該交得出去：${r.ok || r.message}`);
  assert.ok(r.submitted_at instanceof Date);
  return r.submitted_at;
}

/** on 是資料庫擁有者；app 是網站的連線，沒給就用同一個，並記下有沒有交易開著。 */
export function scoreKit(on: () => Db, app?: () => Db) {
  let busy = 0;
  const watched: Db = {
    tx: (run) => (app ?? on)().tx(async (q) => {
      busy += 1;
      try { await q("set local role iv_app"); return await run(q); } finally { busy -= 1; }
    }),
    end: async () => {}
  };
  const sys = one(on);
  const f = fixtures(sys);
  const run = <T>(who: Who, go: (q: Query) => Promise<T>) => as(who, go, watched);

  /** 一家公司、一個職缺與定案的標準。面試官：iv、peer。given 與 pad（加長文字）給頁面測試用。 */
  async function company(given?: Shop, pad = "") {
    const x = given ?? (await shop(on())), t = { tenant_id: x.tenant };
    const standard = randomUUID() as string, skills = SKILLS.map(() => randomUUID() as string);
    await batch(on, [
      rows("standards", [{ id: standard, ...t, job_id: x.job, version: 1 }]),
      rows("skills", SKILLS.map((name, i) => ({ id: skills[i], ...t, standard_id: standard, name: name + pad.slice(0, 60), description: `能做好${name}${pad}`, questions: [`請說一次${name}的經過${pad}`], levels: [1, 2, 3, 4, 5].map((n) => `${name}第${n}級的表現${pad}`), position: i + 1 }))),
      ["update iv.standards set status = 'final' where id = $1", [standard]]
    ]);
    return { ...x, peer: x.onJob, standard, skills, notice: await f.notice(x.tenant) };
  }
  type Company = Awaited<ReturnType<typeof company>>;
  type Consent = Item | "call";
  type Options = { talk?: Talk; team?: s.Staff[]; consent?: Consent[]; mode?: "room" | "manual"; status?: "planned" | "live" | "ended"; name?: string; email?: string };
  /** 一位應徵者與一場面試，預設已經結束、兩項都同意、指派給 iv 與 peer。 */
  async function interview(c: Company, { talk = TALK, team = [c.iv, c.peer], consent = ["transcript", "ai_score"], mode = "room", status = "ended", name = "林測試", email = "lin.test@example.com" }: Options = {}) {
    const t = { tenant_id: c.tenant };
    const candidate = randomUUID() as string, id = randomUUID() as string, started = status === "planned" ? null : new Date(Date.now() - 3600_000);
    const said = mode === "room" && status !== "planned" ? talk : [], lines = said.map(() => randomUUID() as string);
    await batch(on, [
      rows("candidates", [{ id: candidate, ...t, job_id: c.job, name, email }]),
      rows("invites", [{ ...t, candidate_id: candidate, notice_id: c.notice, token_hash: sha(randomUUID()) }]),
      ...consent.map((item) => rows("consents", [{ ...t, candidate_id: candidate, item, granted: true, notice_id: c.notice, ...(item === "call" && { wording: 1 }) }])),
      ...(team.length ? [rows("assignments", team.map((p) => ({ ...t, candidate_id: candidate, account_id: p.me })))] : []),
      rows("interviews", [{ id, ...t, candidate_id: candidate, standard_id: c.standard, mode, status, started_at: started, ended_at: status === "ended" ? new Date() : null }]),
      ...(said.length ? [rows("lines", said.map(([speaker, text], i) => ({ id: lines[i], ...t, interview_id: id, client_id: randomUUID(), speaker, text, start_ms: i * 1000, end_ms: i * 1000 + 900 })))] : [])
    ]);
    return { ...c, id, candidate, lines };
  }
  type Room = Awaited<ReturnType<typeof interview>>;
  const ready = async (o?: Options) => interview(await company(), o);

  const items = (r: Room | Company, scores: (number | null)[] = [3, 4, 2, 5], tag = "我的理由"): s.Item[] => scores.map((score, i) => ({ skill_id: r.skills[i]!, score, reason: `${tag}${i + 1}` }));
  const sheet = (r: Room, who: Who) => run(who, (q) => s.sheet(q, r.id));
  const list = (who: Who) => run(who, (q) => s.interviews(q));
  const save = async (r: Room, who: s.Staff, list: s.Item[], mark?: unknown) => {
    const at = mark === undefined ? (await sheet(r, who)).mine.mark : mark;
    return run(who, (q) => s.saveDraft(q, who, r.id, at, list));
  };
  const submit = async (r: Room, who: s.Staff, list: s.Item[] = items(r), mark?: unknown) => {
    const at = mark === undefined ? (await sheet(r, who)).mine.mark : mark;
    return run(who, (q) => s.submit(q, who, r.id, at, list));
  };
  /** 替身：記下收到的內容，也記下這時有沒有交易開著。 */
  function bot(answer: (call: Call) => unknown = () => reply()) {
    const calls: Call[] = [], open: number[] = [];
    return { calls, open, ai: fakeAi((call) => { calls.push(call); open.push(busy); return answer(call); }, { db: watched, cost: 3 }) };
  }
  const ask = (r: Room, who: s.Staff, b = bot(), signal?: AbortSignal) => s.scoreByAi({ who, ai: b.ai, on: watched, signal }, r.id);

  // 不經過被測的程式：直接放別人的分數與 AI 分數（AI 的沒有引用片段，要看片段就用 ask）
  const put = async (r: Room, who: s.Staff, scores: (number | null)[], submitted = true, tag = "別人的理由") => {
    for (const x of items(r, scores, tag)) await f.add("scores", { tenant_id: r.tenant, interview_id: r.id, account_id: who.me, ...x, submitted_at: submitted ? new Date() : null });
  };
  const putAi = async (r: Room, scores: (number | null)[] = [5, 4, 3, null], tag = "機器的理由") => {
    for (const [i, score] of scores.entries())
      await f.add("ai_scores", { tenant_id: r.tenant, interview_id: r.id, skill_id: r.skills[i], standard_id: r.standard, score, reason: `${tag}${i + 1}`, line_ids: score === null ? [] : [r.lines[i * 2 + 1]], model: "fake" });
  };
  const mine = async (r: Room, who: s.Staff) => (await sys(`select x.skill_id, x.score, x.reason, x.submitted_at from iv.scores x join iv.skills k on k.id = x.skill_id
    where x.interview_id = $1 and x.account_id = $2 order by k.position`, [r.id, who.me])) as (s.Item & { submitted_at: Date | null })[];
  const plain = async (r: Room, who: s.Staff): Promise<s.Item[]> => (await mine(r, who)).map(({ skill_id, score, reason }) => ({ skill_id, score, reason }));
  const machine = async (r: Room) => (await sys(`select x.skill_id, x.score, x.reason, x.line_ids from iv.ai_scores x join iv.skills k on k.id = x.skill_id where x.interview_id = $1 order by k.position`, [r.id])) as { skill_id: string; score: number | null; reason: string; line_ids: string[] }[];
  const spent = async (r: Room) => (await sys("select 1 from iv.ai_usage where tenant_id = $1", [r.tenant])).length;
  const withdraw = (r: Room, item: Consent = "ai_score") => f.consent(r.tenant, r.candidate, r.notice, item, false);
  const close = (r: Room) => sys("update iv.candidates set status = 'closed' where id = $1", [r.candidate]);
  const leave = (r: Room, who: s.Staff) => sys("delete from iv.assignments where candidate_id = $1 and account_id = $2", [r.candidate, who.me]);
  const speaker = (r: Room, line: number, to: s.Said["speaker"]) => sys("update iv.lines set speaker = $2 where id = $1", [r.lines[line - 1], to]);
  return { sys, f, run, company, interview, ready, items, sheet, list, save, submit, bot, ask, put, putAi, mine, plain, machine, spent, withdraw, close, leave, speaker };
}
export type Kit = ReturnType<typeof scoreKit>;
