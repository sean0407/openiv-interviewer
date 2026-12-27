// 匯出檔的內容（驗收 IV11）。約定在 CONTRACT.md「結案、匯出、刪除」與 tests/closing-kit.ts 開頭。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import * as closing from "../core/closing.ts";
import { localDb, type Db } from "../core/db.ts";
import { closingKit, COLUMNS, csv, FORMULA, KINDS, propose } from "./closing-kit.ts";
import { LIMIT, refused } from "./scores-kit.ts";

let on: Db;
before(async () => { on = await propose(await localDb()); });
after(() => on?.end());
const k = closingKit(() => on);
type Room = Awaited<ReturnType<typeof k.ready>>;
const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const S = { resume: "履歷第一行\n履歷第二行，有 \"引號\" 與,逗號", ask: "追問內部筆記", body: "請更正電話", result: "已經更正", line: "我先道歉再退費", asked: "請說經過", unsure: "這句不確定誰說的", score: "甲的評分理由", peer: "乙的評分理由", ai: "機器的評分理由", quote: "先道歉", why: "具體做法清楚，請他再來。", draft: "還沒交的草稿理由" };
/** 每一種資料都有；iv、peer 都交了。同一個職缺與別家公司另外有人。 */
async function full() {
  const c = await k.company(), t = { tenant_id: c.tenant };
  const r = await k.interview(c, { name: "王匯出", email: "export@example.com", talk: [["interviewer", S.asked], ["candidate", S.line], ["unknown", S.unsure]] });
  await k.f.add("resumes", { ...t, candidate_id: r.candidate, body: S.resume, follow_ups: JSON.stringify([{ ask: S.ask, quote: null }]) });
  await k.f.consent(c.tenant, r.candidate, c.notice, "keep", false);
  await k.f.add("requests", { ...t, candidate_id: r.candidate, kind: "correct", body: S.body, handled_by: c.lead.me, result: S.result });
  await k.put(r, r.iv, [5, 4, null, 2], true, S.score);
  await k.put(r, r.peer, [1, 1, 1, 1], true, S.peer);
  await k.f.add("ai_scores", { ...t, interview_id: r.id, skill_id: r.skills[0], standard_id: r.standard, score: 4, reason: S.ai, line_ids: [r.lines[1]], quotes: [S.quote], model: "fake-model" });
  await k.decide(r, r.lead, { decision: "again", reason: S.why });
  const other = await k.interview(c, { name: "李別人", email: "other-person@example.com", talk: [["candidate", "別人說的話"]] });
  await k.put(other, r.iv, [3, 3, 3, 3], true, "別人的評分理由");
  await k.shut(c.lead, [r]);
  return { r, c, other };
}
const clean = (f: closing.File, what: string) => {
  for (const no of ["李別人", "other-person@example.com", "別人說的話", "別人的評分理由", S.ask, "fake-model"]) assert.ok(!f.body.includes(no), `${what}不能有 ${no}`);
  assert.doesNotMatch(f.body, ID, `${what}不能有內部編號`);
  assert.doesNotMatch(f.body, /\b(?:null|undefined|NaN)\b|\[object|Invalid Date/, what);
  assert.doesNotMatch(f.name, /王匯出|export@/, "檔名不能有個資");
};
const texts = (rows: string[][], type: string) => rows.filter((x) => x[0] === type);

test("給應徵者的副本：本人的資料都在；評分、決定、追問、同事姓名、別人的資料都不在", LIMIT, async () => {
  const { r, c } = await full(), f = await k.save(c.lead, r, "copy");
  assert.deepEqual([f.name, f.type, f.body[0]], [`應徵者資料副本-${today()}.txt`, "text/plain; charset=utf-8", "\ufeff"]);
  for (const has of ["門市主管", "王匯出", "export@example.com", S.resume, S.body, S.result, S.line, S.asked, S.unsure, "hr@example.com", "逐字稿", "AI", "留用", "不同意", "第 1 版", "評分與決定沒有放在這份檔案"]) assert.ok(f.body.includes(has), has);
  assert.ok(f.body.includes((await k.sys("select name from iv.tenants where id = $1", [c.tenant]))[0]!.name));
  const at = (s: string) => f.body.indexOf(s);
  assert.ok(at(S.asked) < at(S.line) && at(S.line) < at(S.unsure), "照說話的順序");
  for (const [who, line] of [["面試官", S.asked], ["你", S.line], ["不確定", S.unsure]]) assert.match(f.body.split("\n").find((l) => l.includes(line!))!, new RegExp(`${who}[：:]`), line);
  for (const no of [S.score, S.peer, S.ai, S.why, "證據不足", "再面試", "負責人", "職缺成員", "lead@", "iv@", "on@"]) assert.ok(!f.body.includes(no), `不能有 ${no}`);
  clean(f, "副本");
  // 自己還欠分也能給本人副本：裡面沒有分數
  const own = await k.interview(c, { team: [c.lead] });
  await k.save(c.lead, own, "copy");
});

test("公司留存檔：每一種都在、欄位固定，分數和人對得上；別人的資料與追問不在", LIMIT, async () => {
  const { r, c } = await full(), f = await k.save(c.lead, r, "company"), [head, ...rows] = csv(f.body);
  assert.deepEqual([f.name, f.type], [`公司留存檔-${today()}.csv`, "text/csv; charset=utf-8"]);
  assert.deepEqual(head, COLUMNS);
  for (const x of rows) { assert.equal(x.length, COLUMNS.length); assert.ok(KINDS.includes(x[0]!), x[0]); assert.match(x[1]!, /^$|^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/); }
  assert.deepEqual([...new Set(rows.map((x) => x[0]))].sort(), [...KINDS].sort());
  assert.deepEqual(texts(rows, "基本資料").map((x) => x[6]).slice(1), ["門市主管", "王匯出", "export@example.com"]);
  assert.deepEqual(texts(rows, "履歷").map((x) => x[6]), [S.resume]);
  assert.equal(texts(rows, "同意").length, 3);
  assert.ok(texts(rows, "同意").some((x) => /留用/.test(x[3]!) && /^不同意/.test(x[6]!)));
  assert.deepEqual(texts(rows, "要求").map((x) => x[6]), [S.body, S.result]);
  assert.deepEqual(texts(rows, "逐字稿").map((x) => [x[4], x[6]]), [["面試官", S.asked], ["應徵者", S.line], ["不確定", S.unsure]]);
  const scores = texts(rows, "評分").map((x) => [x[4], x[5], x[6]]);
  assert.equal(scores.length, 8);
  assert.deepEqual(scores.filter((x) => x[0] === "面試官"), [["面試官", "5", `${S.score}1`], ["面試官", "4", `${S.score}2`], ["面試官", "證據不足", `${S.score}3`], ["面試官", "2", `${S.score}4`]]);
  assert.deepEqual(texts(rows, "評分").slice(0, 1).map((x) => x[3]!.length > 0), [true], "寫得出是哪一項能力");
  const [ai] = texts(rows, "AI 評分");
  assert.equal(ai![5], "4");
  for (const has of [S.ai, S.quote]) assert.ok(ai![6]!.includes(has));
  assert.deepEqual(texts(rows, "決定").map((x) => [x[3], x[4], x[6]]), [["再面試", "負責人", S.why]]);
  clean(f, "留存檔");
});

test("還沒交的分數一個字都不能出現，連有草稿都看不出來", LIMIT, async () => {
  const c = await k.company(), a = await k.interview(c), b = await k.interview(c);
  for (const r of [a, b]) { await k.put(r, r.iv, [3, 3, 3, 3], true, S.score); }
  await k.put(a, a.peer, [1, 1, 1, 1], false, S.draft);
  await k.shut(c.lead, [a, b]);
  const [x, y] = await Promise.all([a, b].map(async (r) => csv((await k.save(c.lead, r, "company")).body).filter((x) => x[0] === "評分").map((x) => [x[3], x[4], x[5], x[6]])));
  assert.deepEqual(x, y);
  for (const kind of ["copy", "company"]) assert.ok(!(await k.save(c.lead, a, kind)).body.includes(S.draft), kind);
});

test("負責人自己還欠分：不能下載留存檔，也不留下匯出紀錄；結案後沒辦法再交分，所以結案前要先說", LIMIT, async () => {
  const c = await k.company(), r = await k.interview(c, { team: [c.lead, c.iv] });
  await k.put(r, r.iv, [5, 5, 5, 5], true, S.score);
  const log = async () => (await k.audits(r.candidate)).filter((x) => /export/.test(x.action)).length;
  await refused(k.save(c.lead, r, "company"), ["own_scores_first"]);
  assert.equal(await log(), 0);
  await k.shut(c.lead, [r]);
  await refused(k.save(c.lead, r, "company"), ["own_scores_first"]);
  assert.deepEqual([await log(), (await k.closing(r))!.exported_at], [0, null]);
});

test("種類亂填不行；成功的留下誰、何時、哪一種，沒有內容；還沒結案也能給副本", LIMIT, async () => {
  const r = await k.ready();
  for (const kind of ["", "COPY", "all", null, undefined, ["copy"], "copy'"]) await refused(k.save(r.lead, r, kind), ["refused"], `${JSON.stringify(kind)}`);
  assert.equal((await k.audits(r.candidate)).filter((x) => /export/.test(x.action)).length, 0);
  await k.save(r.lead, r, "copy");
  await k.shut(r.lead, [r]);
  await k.save(r.lead, r, "company");
  assert.deepEqual((await k.audits(r.candidate)).filter((x) => /export/.test(x.action)).map((x) => [x.actor, x.action, x.detail]), [[r.lead.me, "candidates.export_copy", {}], [r.lead.me, "candidates.export_company", {}]]);
  assert.ok((await k.closing(r))!.exported_at);
});

describe("試算表", () => {
  const BAD = ["=1+1", "+886912345678", "-2+3", "@SUM(A1)", "\t=1", "\n=1", " =1", "　=1", "\u200b=1", "＝1+1", "＋1", "－1", "＠A", "=HYPERLINK(\"https://example.com\",\"點我\")", "\"=1"];
  test("每一種來源的字都不會變成公式，而且看得出原來的字", LIMIT, async () => {
    const c = await k.company();
    for (const bad of BAD) {
      // 姓名、履歷、逐字稿、理由、要求、面試官姓名、職缺名稱都可能是別人打的
      const r: Room = await k.interview(c, { name: bad.trim() ? bad : "x", talk: [["candidate", bad]], team: [c.iv] });
      await k.f.add("resumes", { tenant_id: c.tenant, candidate_id: r.candidate, body: bad });
      await k.f.add("requests", { tenant_id: c.tenant, candidate_id: r.candidate, kind: "correct", body: bad, handled_by: c.lead.me, result: bad });
      for (const skill_id of c.skills) await k.f.add("scores", { tenant_id: c.tenant, interview_id: r.id, account_id: c.iv.me, skill_id, score: 3, reason: bad, submitted_at: new Date() });
      await k.sys("update iv.memberships set name = $2 where account_id = $1", [c.iv.me, bad.trim()]);
      const rows = csv((await k.save(c.lead, r, "company")).body);
      for (const row of rows) for (const x of row) assert.doesNotMatch(x, FORMULA, JSON.stringify(x));
      const want = FORMULA.test(bad) ? `'${bad}` : bad;
      for (const type of ["履歷", "逐字稿", "評分", "要求"]) assert.ok(rows.some((x) => x[0] === type && x[6] === want), `${type} ${JSON.stringify(bad)}`);
    }
  });

  test("引號、逗號、換行都讀得回來；一般的字不多加東西", LIMIT, async () => {
    const c = await k.company(), odd = "他說 \"好\"，\r\n然後, 走了\n\"\"", r = await k.interview(c, { talk: [["candidate", odd], ["candidate", "一般的回答 -1 = 2"]] });
    const rows = csv((await k.save(c.lead, r, "company")).body);
    assert.deepEqual(rows.filter((x) => x[0] === "逐字稿").map((x) => x[6]), [odd, "一般的回答 -1 = 2"]);
  });

  test("很長的履歷分成幾列，每格最多 30,000 字，接起來一字不少；切開的地方也不會變公式", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { talk: [] }), body = `${"履".repeat(29_990)}${"=".repeat(20)}${"𠮷".repeat(9_000)}`;
    await k.f.add("resumes", { tenant_id: c.tenant, candidate_id: r.candidate, body });
    const parts = csv((await k.save(c.lead, r, "company")).body).filter((x) => x[0] === "履歷").map((x) => x[6]!);
    assert.ok(parts.length >= 2);
    for (const p of parts) { assert.ok([...p].length <= 30_000, `${[...p].length}`); assert.doesNotMatch(p, FORMULA); assert.doesNotMatch(p, /\p{Surrogate}/u, "不能把一個字切成兩半"); }
    assert.equal(parts.map((p) => p.replace(/^'(?=[=])/, "")).join(""), body);
  });
});
