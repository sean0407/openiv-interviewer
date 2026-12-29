// PB3 的停止開關：停止 AI、停止新公司登記。約定見 CONTRACT.md「營運工具」。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { AiOff, aiWith, type Ai, type Call } from "../core/ai.ts";
import { previewResume, suggestFollowUps } from "../core/candidates.ts";
import { closeCandidates, deleteCandidate } from "../core/closing.ts";
import { as, type Db, type Who } from "../core/db.ts";
import { messageOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { endInterview, saveLines, startInterview } from "../core/quota.ts";
import { scoreByAi } from "../core/scores.ts";
import * as s from "../core/signup.ts";
import { generate } from "../core/standards.ts";
import { openCompany } from "../core/tenants.ts";
import { reply as standard } from "./jobs-pages-kit.ts";
import { ENTRIES } from "./ops-ai-kit.ts";
import { failing, firm, openOps, part, stop, type World } from "./ops-kit.ts";
import { line } from "./quota-kit.ts";
import { reply as score, scoreKit } from "./scores-kit.ts";
import { codeIn, mailTo, taxId, wrong } from "./signup-kit.ts";

let w: World;
before(async () => { w = await openOps(); }, { timeout: 60_000 });
after(() => w?.close());
beforeEach(async () => { await w.sys("do $$ begin if to_regclass('iv.ops_switches') is not null then insert into iv.ops_switches (name, stopped) values ('ai', false), ('signup', false) on conflict (name) do update set stopped = false; end if; end $$"); });
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { w.need(); await f(); });
const nobody: Who = { me: null, tenant: null };
const state = async (who: Who) => (await as(who, (q) => q("select iv.ai_state() as state, iv.ai_on() as on"), w.app))[0]!;
const off = (why: string) => (e: unknown) => e instanceof AiOff && e.why === why;

/** 記下送出幾次的模型。 */
function model(reply: (n: number) => unknown = () => ({ ok: 1 }), on: Db = w.app) {
  const calls: Call[] = [];
  const ai = aiWith(async (c, spend) => { calls.push(c); try { return await reply(calls.length); } finally { spend(500); } }, on);
  const schema = { json: { type: "object", properties: { ok: { type: "integer" } }, required: ["ok"] }, parse: (v: unknown) => { if ((v as { ok?: number }).ok !== 1) throw new Error("bad"); return 1; } };
  return { calls, ask: (who: { me: string; tenant: string }) => ai.ask({ who, purpose: "standard", system: "s", material: [], schema }) };
}

describe("停止 AI", () => {
  check("一個指令停止、一個指令恢復，馬上生效；兩個開關互不影響", async () => {
    const f = await firm(w), m = model(), on = async () => (await as(nobody, (q) => q("select iv.switch_on('ai') as ai, iv.switch_on('signup') as signup"), w.app))[0]!;
    assert.deepEqual([await state(f.lead), await on()], [{ state: "on", on: true }, { ai: true, signup: true }]);
    assert.equal(await m.ask(f.lead), 1);
    await stop(w, "ai");
    assert.deepEqual([await state(f.lead), await on()], [{ state: "stopped", on: false }, { ai: false, signup: true }], "舊版程式看 ai_on() 也要擋住");
    await assert.rejects(m.ask(f.lead), off("stopped"));
    assert.equal(m.calls.length, 1, "停止後還送出去");
    await stop(w, "ai"); // 再按一次也不算錯
    await stop(w, "signup");
    await stop(w, "ai", false);
    assert.deepEqual([await state(f.lead), await on()], [{ state: "on", on: true }, { ai: true, signup: false }]);
    assert.equal(await m.ask(f.lead), 1);
  });
  check("讀不到就當作停止：少一列、沒有權限、連不上、名稱不對；一次都不送", async () => {
    const f = await firm(w);
    for (const broken of [failing(w.app, /iv\.ai_(state|start)/), failing(w.app, /set_config/)]) {
      const m = model(undefined, broken);
      await assert.rejects(m.ask(f.lead), off("stopped"));
      assert.equal(m.calls.length, 0);
    }
    assert.equal((await as(nobody, (q) => q("select iv.switch_on('AI') is not true and iv.switch_on(null) is not true as ok"), w.app))[0]!.ok, true);
    await w.sys("delete from iv.ops_switches");
    const m = model();
    await assert.rejects(m.ask(f.lead), off("stopped"));
    assert.equal(m.calls.length, 0);
    assert.equal((await as(nobody, (q) => q("select iv.switch_on('signup') as x"), w.app))[0]!.x, false);
    await w.sys("insert into iv.ops_switches (name, stopped) values ('signup', false)");
    await stop(w, "ai", false);
    assert.equal(await m.ask(f.lead), 1, "少一列時，恢復的指令要補得回來");
  });
  check("到上限、不是成員的，原因照舊，不會寫成停止；停止時先說停止", async () => {
    const f = await firm(w), m = model();
    await w.sys("insert into iv.ai_usage (tenant_id, purpose, micro_usd) values ($1, 'score', 1000000000000)", [f.tenant]);
    await assert.rejects(m.ask(f.lead), off("limit"));
    await assert.rejects(m.ask({ me: f.lead.me, tenant: (await firm(w)).tenant }), /forbidden/);
    await stop(w, "ai");
    await assert.rejects(m.ask(f.lead), off("stopped"));
    assert.equal(m.calls.length, 0);
  });
  check("等第一次回覆時停止：不重試；已經花的費用照記", async () => {
    const f = await firm(w), m = model(async () => { await stop(w, "ai"); return { ok: 0 }; });
    await assert.rejects(m.ask(f.lead), off("stopped"));
    assert.equal(m.calls.length, 1);
    assert.equal(Number((await w.sys("select sum(micro_usd) as n from iv.ai_usage where tenant_id = $1", [f.tenant]))[0]!.n), 500);
  });
  check("給人看的句子：說暫停、說可以手動，不會寫成用量到上限", async () => {
    const f = await firm(w), text = messageOf("ai_stopped") ?? "";
    assert.match(text, /暫停/);
    assert.match(text, /手動/);
    assert.doesNotMatch(text, /上限|下個月/);
    await stop(w, "ai");
    const ai = aiWith(async () => assert.fail("不能送"), w.app);
    const job = await as(f.lead, (q) => h.addJob(q, f.lead, "門市主管", "帶領門市團隊。"), w.app), r = await generate({ who: f.lead, jobId: job, ai, on: w.app });
    assert.ok(!r.ok);
    assert.deepEqual([r.why, r.message], ["stopped", text]);
  });
  check("給頁面用的 aiStopped()：停止是 true，問不到也是 true，不丟錯", async () => {
    const { aiStopped } = await part<{ aiStopped: (who: Who, on?: Db) => Promise<boolean> }>("core/ai.ts", "aiStopped"), f = await firm(w);
    assert.equal(await aiStopped(f.lead, w.app), false);
    assert.equal(await aiStopped(f.lead, failing(w.app, /./)), true);
    await stop(w, "ai");
    assert.equal(await aiStopped(f.lead, w.app), true);
  });
  check("停止時，手動的都照常：開職缺、開場、逐字稿、結束、評分、撤回同意、結案、刪除", async () => {
    const f = await firm(w, 3), { id, candidate } = await f.planned();
    await stop(w, "ai");
    await as(f.lead, (q) => h.addJob(q, f.lead, "手動職缺", ""), w.app);
    await as(f.iv, (q) => startInterview(q, id, "room"), w.app);
    await as(f.iv, (q) => saveLines(q, f.iv, id, [line()]), w.app);
    await as(f.iv, (q) => endInterview(q, id), w.app);
    await as(f.iv, (q) => q("insert into iv.scores (tenant_id, interview_id, skill_id, account_id, score, reason) values ($1, $2, $3, $4, 4, '有說出實際經過')", [f.tenant, id, f.skills[0], f.iv.me]), w.app);
    await as(f.lead, (q) => q("select iv.withdraw_for($1, 'transcript')", [candidate]), w.app);
    const row = async () => (await w.sys(`select (select count(*)::int from iv.candidates where id = $2) as people, (select count(*)::int from iv.interviews where candidate_id = $2) as interviews,
      (select count(*)::int from iv.lines where interview_id = $1) as lines, (select count(*)::int from iv.scores where interview_id = $1) as scores, (select least(count(*), 1)::int from iv.consents where candidate_id = $2) as consents`, [id, candidate]))[0]!;
    const all = { people: 1, interviews: 1, lines: 1, scores: 1, consents: 1 };
    assert.deepEqual(await row(), all);
    // 網站身分不能直接刪：要先結案，再打姓名
    await assert.rejects(as(f.lead, (q) => q("delete from iv.candidates where id = $1", [candidate]), w.app), /permission denied/);
    assert.equal(await as(f.lead, (q) => closeCandidates(q, [candidate], []), w.app), 1);
    assert.deepEqual(await row(), all, "結案還不刪資料");
    await as(f.lead, (q) => deleteCandidate(q, candidate, "林測試"), w.app);
    assert.deepEqual(await row(), { people: 0, interviews: 0, lines: 0, scores: 0, consents: 0 });
  });
});

describe("所有會問 AI 的入口", () => {
  const root = join(import.meta.dirname, ".."), names = Object.keys(ENTRIES).sort(), all = Object.values(ENTRIES);
  const code = (f: string) => readFileSync(join(root, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
  // 上線的每一個檔。.dev.ts 與 app/dev/ 只在本機，上線的版本沒有
  const site = ["app", "core", "components"].flatMap((d) => readdirSync(join(root, d), { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && /\.[cm]?[jt]sx?$/.test(f.name)).map((f) => relative(root, join(f.parentPath, f.name))))
    .concat(readdirSync(root).filter((f) => /\.[cm]?[jt]sx?$/.test(f))).filter((f) => !/\.dev\.tsx?$|^app\/dev\//.test(f)).sort();
  const having = (what: RegExp) => site.filter((f) => what.test(code(f)));
  const times = (f: string, what: RegExp) => [...code(f).matchAll(what)].length;
  const sorted = (list: string[]) => [...new Set(list)].sort();
  const route = (url: string) => `app${url}/route.ts`;

  test("清單是完整的：碰得到 AI 的檔案，一個都不能多，也不能少", () => {
    for (const f of [...names.map(route), ...all.flatMap((e) => [e.core, e.page, e.button])]) assert.ok(existsSync(join(root, f)), `沒有 ${f}`);
    // 引用 core/ai.ts 或 core/claude.ts 的（連只引用型別的也算）；core/ask.ts 只用 AiOff 把原因變成句子
    assert.deepEqual(having(/["'`][^"'`\n]*\/(?:ai|claude)(?:\.[jt]s)?["'`]/), sorted([...names.map(route), ...all.flatMap((e) => [e.core, e.page]), "core/ai.ts", "core/ask.ts", "core/claude.ts"]), "有新的檔案用到 AI：寫進 tests/ops-ai-kit.ts，並補上兩種檢查");
    // 不經過 core/ai.ts 就連到模型的
    assert.deepEqual(having(/@anthropic-ai|anthropic\.com|ANTHROPIC_|openai|generativelanguage|@google\/gen|@ai-sdk|bedrock/i), ["core/ai.ts", "core/claude.ts"]);
    assert.deepEqual(having(/\b(?:aiWith|fakeAi|claudeAi)\b/), ["core/ai.ts", "core/claude.ts"]);
    const packages = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: object };
    assert.deepEqual(Object.keys(packages.dependencies).filter((x) => /(?:^|[@/-])(?:ai|openai|anthropic|genai|llm|langchain|mistral|cohere)/i.test(x)), ["@anthropic-ai/sdk"]);
  });
  test("每個入口只有一個送出的地方、一個網址、一個按鈕", () => {
    const asks = /\.\s*ask\s*[(<]|\[\s*["'`]ask["'`]\s*\]/g, leave = "app/leave/actions.ts";
    // 同名而已：公司要求刪除的 ask，不是問 AI。只認這個檔的這一次，而且 l 一定是 core/leave.ts；多一次就要重新看
    assert.match(code(leave), /^import \* as l from "[./]+\/core\/leave\.ts";$/m); assert.deepEqual([times(leave, asks), times(leave, /\bl\.ask\(q, /g)], [1, 1], leave);
    assert.deepEqual(site.filter((f) => times(f, asks)), sorted([...all.map((e) => e.core), leave]));
    for (const e of all) assert.equal(times(e.core, /\bai\.ask\s*[(<]/g), 1, `${e.core} 多了一個送出的地方：另外寫一個入口`);
    assert.deepEqual(having(/\baskRoute\b/), sorted([...names.map(route), "core/ask.ts"]));
    for (const [url, e] of Object.entries(ENTRIES)) {
      assert.deepEqual([times(route(url), /\bai\(/g), times(route(url), new RegExp(`\\b${e.call}\\(`, "g")), times(route(url), /\baskRoute\(/g)], [1, 1, 1], route(url));
      assert.match(code(e.page), /\baiStopped\(/, `${e.page} 沒有先看是不是暫停`);
    }
    // 畫面上問 AI 的：只有這幾個元件，網址直接寫在那裡
    assert.deepEqual(having(/\buseAsk\b/), sorted([...all.map((e) => e.button), "components/ask.tsx"]));
    assert.deepEqual(all.flatMap((e) => [...code(e.button).matchAll(/\buseAsk(?:<[^(]*>)?\(\s*("[^"]*")?/g)].map((m) => m[1])).sort(), names.map((x) => JSON.stringify(x)));
  });

  type Go = { on: () => Promise<unknown>; kept: () => Promise<number>; saves: number };
  /** 每個入口怎麼叫、存在哪裡。ai 換成替身，其他都是真的。 */
  const calls: Record<string, (ai: Ai) => Promise<Go>> = {
    "/jobs/ask": async (ai) => {
      const f = await firm(w), job = await as(f.lead, (q) => h.addJob(q, f.lead, "門市主管", "帶領門市團隊。"), w.app);
      return {
        on: async () => { const r = await generate({ who: f.lead, jobId: job, ai, on: w.app }); if (!r.ok) throw new AiOff(r.why as "stopped"); },
        kept: async () => (await w.sys("select 1 from iv.standards where job_id = $1", [job])).length, saves: 0
      };
    },
    "/candidates/suggest": async (ai) => {
      const k = scoreKit(() => w.owner), r = await k.ready();
      await k.f.resume(r.tenant, r.candidate, "虛構履歷：帶領 8 人團隊。");
      const seen = await as(r.lead, (q) => previewResume(q, r.candidate), w.app);
      return {
        on: () => suggestFollowUps({ who: r.lead, ai, on: w.app }, r.candidate, seen.mark, seen.seen),
        kept: async () => (await w.sys("select 1 from iv.resumes where candidate_id = $1 and follow_ups::text like '%怎麼帶%'", [r.candidate])).length, saves: 0
      };
    },
    "/scores/ask": async (ai) => {
      const k = scoreKit(() => w.owner), r = await k.ready();
      return { on: () => scoreByAi({ who: r.lead, ai, on: w.app }, r.id), kept: async () => (await k.machine(r)).length, saves: 4 };
    }
  };
  const ANSWERS: Record<string, unknown> = { standard: standard(), score: score(), resume: { follow_ups: [{ ask: "怎麼帶這 8 人的團隊？", quote: "帶領 8 人團隊" }] } };
  test("每個入口都有這裡的檢查", () => assert.deepEqual(Object.keys(calls).sort(), names));
  for (const url of names) check(`${url}：停止時一次都不送、什麼都不存；恢復後同一個呼叫就送出`, async () => {
    const sent: string[] = [], ai = aiWith(async (c) => { sent.push(c.purpose); return ANSWERS[c.purpose]; }, w.app), go = await calls[url]!(ai);
    await stop(w, "ai");
    await assert.rejects(go.on(), off("stopped"));
    assert.deepEqual([sent, await go.kept()], [[], 0]);
    await stop(w, "ai", false);
    await go.on();
    assert.deepEqual([sent.length, await go.kept()], [1, go.saves]);
  });
});

describe("停止新公司登記", () => {
  const form = () => ({ company: "虛構門市股份有限公司", tax: taxId(), email: mailTo(), name: "王測試" });
  const box = () => { const mails: s.Mail[] = []; return { mails, send: async (m: s.Mail) => { mails.push(m); } }; };
  const deps = (mailer: s.Mailer, on: Db = w.app): s.Deps => ({ mailer, limits: { hit: () => true }, ip: "203.0.113.9", on });
  const companies = async (tax: string) => (await w.sys("select 1 from iv.tenants where tax_id = $1", [tax])).length;
  const no = (r: { ok: boolean }, code: string) => assert.deepEqual(r, { ok: false, code });

  check("停止後不能申請、不寄信、不留資料；填錯的先說哪裡錯；恢復後照常", async () => {
    const f = form(), b = box();
    await stop(w, "signup");
    no(await s.start(deps(b), f), "signup_stopped");
    no(await s.start(deps(b), { ...f, tax: "12345678" }), "bad_tax_id");
    assert.deepEqual([b.mails.length, (await w.sys("select 1 from iv.signups where email = $1", [f.email])).length], [0, 0]);
    assert.match(s.say("signup_stopped"), /暫停/);
    await stop(w, "signup", false);
    assert.ok((await s.start(deps(b), f)).ok);
    assert.equal(b.mails.length, 1);
  });
  check("停止前寄出的驗證碼，停止後也不能開通；申請還在，恢復後接著開通", async () => {
    const f = form(), b = box(), a = await s.start(deps(b), f);
    assert.ok(a.ok);
    const code = codeIn(b.mails[0]!.text);
    await stop(w, "signup");
    no(await s.enter(deps(b), a.token, wrong(code)), "bad_code");
    no(await s.enter(deps(b), a.token, code), "signup_stopped");
    assert.equal(await companies(f.tax), 0);
    await stop(w, "signup", false);
    assert.deepEqual(await s.enter(deps(b), a.token, code), { ok: true });
    assert.equal(await companies(f.tax), 1);
  });
  check("讀不到開關就當作停止；網站身分直接寫資料庫也開不了公司；自己人的腳本不受影響", async () => {
    await w.sys("delete from iv.ops_switches where name = 'signup'");
    no(await s.start(deps(box()), form()), "signup_stopped");
    await stop(w, "signup", false);
    assert.ok((await s.start(deps(box()), form())).ok, "少一列時，恢復的指令要補得回來");
    await stop(w, "signup");
    await openCompany(w.owner, "虛構腳本公司", [{ email: mailTo(), name: "管理員", admin: true }]);
  });
  check("給頁面用的 signupStopped()：停止是 true，問不到也是 true，不丟錯", async () => {
    const { signupStopped } = await part<{ signupStopped: (on?: Db) => Promise<boolean> }>("core/signup.ts", "signupStopped");
    assert.equal(await signupStopped(w.app), false);
    assert.equal(await signupStopped(failing(w.app, /./)), true);
    await stop(w, "signup");
    assert.equal(await signupStopped(w.app), true);
  });
  check("停止登記時，已經有的公司照常登入、看資料", async () => {
    const f = await firm(w);
    await stop(w, "signup");
    assert.equal((await as(f.admin, (q) => q("select * from iv.my_tenants()"), w.app)).length, 1);
    assert.ok((await as(f.lead, (q) => q("select id from iv.jobs"), w.app)).length > 0);
  });
});

test("網站的程式碰不到營運工具：不引用 scripts/ops.ts 與 opsDb，也不讀 OPS_DATABASE_URL", async () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : []; });
  const all = [...files("app"), ...files("components"), ...files("core"), "instrumentation.ts"];
  assert.ok(all.length > 40);
  const bad = all.filter((p) => { const t = readFileSync(p, "utf8"); return /(from|import\()\s*["'][^"']*scripts\/|OPS_DATABASE_URL/.test(t) || (/opsDb/.test(t) && p !== join("core", "db.ts")); });
  assert.deepEqual(bad, []);
  await part("scripts/ops.ts", "ops");
  await part("core/db.ts", "opsDb");
});
