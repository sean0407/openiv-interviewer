// 履歷裡應徵者的私事，送 AI 之前就拿掉：不是送出去再叫 AI 不要用。以 AI 替身實際收到的內容為準。規則在 CONTRACT.md「履歷裡的私事」。
//
// 這裡約定的介面（core/candidates.ts）：
//   previewResume(q, id) 回傳 { text, parts, mark, seen, removed }；parts 與人逐句拿掉的部分在 resume-pick.test.ts
//     text     就是會送出的那一份，逐字相同
//     removed  拿掉幾處（一個欄位或一句算一處），沒有就是 0；只有數字，不說是什麼
//   拿掉之後沒有剩下能用的內容：previewResume 與 suggestFollowUps 都丟 UserError('resume_only_private')，不送出
// 用詞規則和逐字稿共用一份，不另寫。只認得常見的說法，可能會漏；所以只是輔助，由人看過才送。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AiOff, fakeAi, type Call } from "../core/ai.ts";
import * as c from "../core/candidates.ts";
import { as, localDb, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import { fixtures, sha, shop } from "./candidates-kit.ts";
import { GONE, KEPT } from "./resume-private.ts";

const LIMIT = { timeout: 20_000 };
const ONLY = "resume_only_private";
let on: Db;
const app: Db = { tx: (run) => on.tx(async (q) => { await q("set local role iv_app"); return run(q); }), end: async () => {} };
const sys: Query = (sql, params) => on.tx((q) => q(sql, params));
const f = fixtures(sys);
const run = <T>(who: Who, go: (q: Query) => Promise<T>) => as(who, go, app);
const refused = (...codes: string[]) => (e: unknown) => !(e instanceof AiOff) && codes.includes(codeOf(e));

const TOP = "2019-2023 星河超商（虛構）店長，帶領 8 人團隊，把盤點誤差從 3% 降到 0.5%。", END = "2023 年起在晨光賣場（虛構）擔任督導，負責 6 家店。";
const GOOD = { ask: "盤點誤差是用什麼做法降下來的？", quote: "把盤點誤差從 3% 降到 0.5%" };
const between = (body: string) => `${TOP}\n${body}\n${END}`;
/** 不計空白、零寬字元、全形半形與大小寫。 */
const flat = (s: string) => s.normalize("NFKC").replace(/[\s\u200b]/g, "").toLowerCase();

async function ready(body: string) {
  const s = await shop(on), id = await f.candidate(s.tenant, s.job);
  await f.resume(s.tenant, id, body);
  const notice = await f.notice(s.tenant);
  await f.consent(s.tenant, id, notice, "ai_score");
  return { ...s, id };
}
type Ready = Awaited<ReturnType<typeof ready>>;
const write = (s: Ready, body: string) => sys("update iv.resumes set body = $2 where candidate_id = $1", [s.id, body]);
const stored = async (s: Ready) => (await sys("select body from iv.resumes where candidate_id = $1", [s.id]))[0]!.body as string;
type Shown = Awaited<ReturnType<typeof c.previewResume>> & { removed: number };
const preview = async (s: Ready) => (await run(s.lead, (q) => c.previewResume(q, s.id))) as Shown;
function bot(reply: (n: number) => unknown = () => ({ follow_ups: [GOOD] })) {
  const calls: Call[] = [];
  return { calls, ai: fakeAi((call) => { calls.push(call); return reply(calls.length); }, { db: app, cost: 3 }) };
}
/** 照畫面的順序：先看、再確認送出。回傳看到的與 AI 替身收到的。 */
async function send(s: Ready, b = bot()) {
  const shown = await preview(s);
  const draft = await c.suggestFollowUps({ who: s.lead, ai: b.ai, on: app }, s.id, shown.mark, shown.seen);
  return { shown, draft, calls: b.calls };
}
const got = (calls: Call[]) => { assert.equal(calls[0]!.material.length, 1, "只送履歷這一段"); return calls[0]!.material[0]!.text; };

let one: Ready;
before(async () => { on = await localDb(); one = await ready(TOP); });
after(() => on?.end());

describe("要拿掉的：AI 收不到", () => {
  for (const { name, body, gone, stay = [] } of GONE) test(name, LIMIT, async () => {
    await write(one, between(body));
    const { shown, calls } = await send(one), text = got(calls), all = flat(JSON.stringify(calls[0]!.material));
    for (const x of gone) assert.ok(!all.includes(flat(x)), `送出去了：${x}\n${text}`);
    for (const x of [TOP, END, ...stay]) assert.ok(flat(text).includes(flat(x)), `不該拿掉：${x}\n${text}`);
    assert.equal(text, shown.text, "看到的就是送出的");
    assert.ok(Number.isInteger(shown.removed) && shown.removed > 0, `要說拿掉幾處：${shown.removed}`);
  });
});

describe("要保留的：工作內容一個字都不少", () => {
  for (const line of KEPT) test(line, LIMIT, async () => {
    await write(one, between(line));
    const { shown, calls } = await send(one);
    assert.equal(got(calls), between(line));
    assert.deepEqual([shown.text, shown.removed], [between(line), 0]);
  });
  test("全部放在一起也一樣", LIMIT, async () => {
    const body = [TOP, ...KEPT, END].join("\n");
    await write(one, body);
    const { shown, calls } = await send(one);
    assert.deepEqual([got(calls), shown.removed], [body, 0]);
  });
});

test("例子夠多：至少 40 個要拿掉、40 個要保留", () => {
  assert.ok(GONE.length >= 40 && KEPT.length >= 40);
  assert.equal(new Set(GONE.map((x) => x.name)).size, GONE.length);
});

describe("看到的、送出的、存著的", () => {
  const MIXED = ["姓名：林測試", "手機：0912-345-678", "婚姻：已婚", TOP, "已婚，育有兩個孩子。", END, "宗教：佛教"].join("\n");

  test("姓名電話照樣遮蔽，私事整處拿掉；看到的逐字就是送出的，沒有露出私事", LIMIT, async () => {
    await write(one, MIXED);
    const { shown, calls } = await send(one), text = got(calls);
    assert.equal(text, shown.text);
    for (const x of ["林測試", "0912", "婚", "孩子", "宗教", "佛教"]) assert.ok(!text.includes(x), x);
    assert.match(text, /\[姓名\]/);
  });

  test("拿掉欄名之後，原本遮得到的生日、電話不會反而露出來", LIMIT, async () => {
    for (const line of ["生日 1990/1/1 婚姻 已婚 手機 0912-345-678", "生日：1990/1/1 性別：女 電話：02-2345-6789", "DOB: 1990-01-01 Sex: F Phone: 0912-345-678", "出生 民國 79 年 1 月 1 日 兵役 役畢 手機 0912 345 678"]) {
      await write(one, between(line));
      const { calls } = await send(one), text = got(calls);
      for (const x of ["1990", "79年", "0912", "2345"]) assert.ok(!flat(text).includes(x), `${line}\n${text}`);
    }
  });

  test("說得出拿掉幾處；送給 AI 的內容、指示都看不出拿掉過", LIMIT, async () => {
    await write(one, MIXED);
    const some = await send(one);
    assert.equal(some.shown.removed, 3);
    await write(one, ["姓名：林測試", "手機：0912-345-678", TOP, END].join("\n"));
    const none = await send(one);
    assert.equal(none.shown.removed, 0);
    // 有沒有拿掉過，AI 都收到一樣的東西：不能從「這裡少了一塊」猜，也不會拿來評價人
    const lines = (t: string) => t.split("\n").map((x) => x.trim()).filter(Boolean);
    assert.deepEqual(lines(got(some.calls)), lines(got(none.calls)));
    assert.equal(some.calls[0]!.system, none.calls[0]!.system);
    assert.equal(some.calls[0]!.material[0]!.label, none.calls[0]!.material[0]!.label);
  });

  test("回傳的東西裡沒有拿掉的內容", LIMIT, async () => {
    await write(one, MIXED);
    const { shown, draft } = await send(one);
    assert.deepEqual(Object.keys(shown).sort(), ["mark", "parts", "removed", "seen", "text"]);
    for (const x of ["已婚", "孩子", "佛教"]) assert.ok(!JSON.stringify([shown, draft]).includes(x), x);
  });

  test("只拿掉一部分的也算一處；留下的軍職工作，AI 引用了照樣採用", LIMIT, async () => {
    const work = "負責後勤補給與 12 人班務", item = { ask: "12 人的班務怎麼分工？", quote: work };
    for (const line of [`兵役：役畢，志願役上士，${work}`, `佛學社社長，${work}`]) {
      await write(one, between(line));
      const { shown, draft } = await send(one, bot(() => ({ follow_ups: [item] })));
      assert.equal(shown.removed, 1, line);
      assert.deepEqual(draft, { follow_ups: [item], dropped: 0 });
    }
  });

  test("系統裡的履歷不改：負責人與面試官看到的還是原文", LIMIT, async () => {
    await write(one, MIXED);
    await send(one);
    assert.equal(await stored(one), MIXED);
    assert.equal((await run(one.lead, (q) => c.candidate(q, one.id))).resume.body, MIXED);
  });

  test("第一次回覆壞掉再送一次：第二次也沒有私事", LIMIT, async () => {
    await write(one, MIXED);
    const b = bot((n) => (n === 1 ? "壞掉" : { follow_ups: [GOOD] })), { shown } = await send(one, b);
    assert.equal(b.calls.length, 2);
    for (const call of b.calls) assert.deepEqual(call.material.map((m) => m.text), [shown.text]);
  });

  test("AI 引用了沒有送給它的私事：不採用，算進拿掉幾條", LIMIT, async () => {
    const own = "身高：170 cm", ask = "這件事你怎麼安排？";
    await write(one, `${TOP}\n${own}\n已婚，育有兩個孩子。\n${END}`);
    const { draft } = await send(one, bot(() => ({ follow_ups: [GOOD, { ask, quote: own }, { ask: "那時怎麼分配時間？", quote: "已婚，育有兩個孩子" }] })));
    assert.deepEqual(draft, { follow_ups: [GOOD], dropped: 2 });
  });
});

describe("看過之後變了：不送出", () => {
  const cases: [string, (s: Ready) => Promise<unknown>][] = [
    ["多了一句私事，送出的字沒變", (s) => write(s, `${between("婚姻：已婚")}\n2020 年因懷孕離職。`)],
    ["私事那一欄換了值", (s) => write(s, between("婚姻：未婚"))],
    ["多了一段工作", (s) => write(s, `${between("婚姻：已婚")}\n會開堆高機`)]
  ];
  for (const [name, change] of cases) test(name, LIMIT, async () => {
    const s = await ready(between("婚姻：已婚")), { mark, seen } = await preview(s), b = bot();
    await change(s);
    await assert.rejects(c.suggestFollowUps({ who: s.lead, ai: b.ai, on: app }, s.id, mark, seen), refused("changed"));
    assert.equal(b.calls.length, 0);
  });
  test("看過之後姓名改了，遮蔽的地方不同", LIMIT, async () => {
    const s = await ready(between("婚姻：已婚\n朋友叫我王小明")), { mark, seen } = await preview(s), b = bot();
    await sys("update iv.candidates set name = '王小明' where id = $1", [s.id]);
    await assert.rejects(c.suggestFollowUps({ who: s.lead, ai: b.ai, on: app }, s.id, mark, seen), refused("changed"));
    assert.equal(b.calls.length, 0);
  });
  test("拿來確認的是沒拿掉私事的那一份：不算看過", LIMIT, async () => {
    const s = await ready(between("婚姻：已婚")), { mark } = await preview(s), b = bot();
    await assert.rejects(c.suggestFollowUps({ who: s.lead, ai: b.ai, on: app }, s.id, mark, sha(between("婚姻：已婚"))), refused("changed"));
    assert.equal(b.calls.length, 0);
  });
});

describe("拿掉之後什麼都沒剩", () => {
  const EMPTY: [string, string][] = [
    ["只有私事", "婚姻：已婚\n已婚，育有兩個孩子。"],
    ["只剩姓名、電話與空的欄名", "姓名：林測試\n手機：0912-345-678\nEmail：lin.test@example.com\n性別：女 年齡：34\n兵役：免役"],
    ["只剩標點與分隔線", "｜ 性別：女 ｜ 婚姻：已婚 ｜\n-----"]
  ];
  for (const [name, body] of EMPTY) test(`${name}：說得出原因，不送空的，沒有費用`, LIMIT, async () => {
    const s = await ready(body), b = bot(), { mark } = (await run(s.lead, (q) => c.candidate(q, s.id))).resume;
    await assert.rejects(preview(s), refused(ONLY));
    await assert.rejects(c.suggestFollowUps({ who: s.lead, ai: b.ai, on: app }, s.id, mark), refused(ONLY));
    assert.equal(b.calls.length, 0);
    assert.equal((await sys("select 1 from iv.ai_usage where tenant_id = $1", [s.tenant])).length, 0);
    assert.equal(await stored(s), body);
  });
  test("給人看的句子說得出是因為個人事項，也說接下來怎麼辦；和「還沒有履歷」不同", () => {
    const says = (MESSAGES as Record<string, string>)[ONLY] ?? "";
    assert.match(says, /個人事項|私人事項|私事/);
    assert.match(says, /自己寫|補上|加上/);
    assert.notEqual(says, MESSAGES.no_resume);
  });
});

test("會讀履歷又會問 AI 的只有 core/candidates.ts 這一處，而且只問一次", () => {
  // 評分、評分標準不送履歷，另有檢查（scores-ai.test.ts）。之後有新的地方要送履歷，先讓它也經過同一套規則，再改這裡
  const core = join(import.meta.dirname, "../core"), all = readdirSync(core).filter((x) => x.endsWith(".ts")).map((x) => ({ x, code: readFileSync(join(core, x), "utf8") }));
  const asks = (code: string) => [...code.matchAll(/\bai\.ask\(/g)].length;
  assert.deepEqual(all.filter(({ code }) => asks(code) > 0 && /iv\.resumes/.test(code)).map(({ x, code }) => [x, asks(code)]), [["candidates.ts", 1]]);
});

test("很長的履歷不會慢到停住", LIMIT, async () => {
  for (const body of [`${TOP}\n`.repeat(800), "婚姻".repeat(15_000), "性別 ".repeat(12_000), `${"我".repeat(35_000)}\n${TOP}`, `${" ".repeat(35_000)}${TOP}`]) {
    await write(one, `${TOP}\n${body.slice(0, 39_000)}`);
    const from = performance.now();
    await preview(one).catch((e) => { if (!refused(ONLY)(e)) throw e; });
    assert.ok(performance.now() - from < 3000, `${Math.round(performance.now() - from)} 毫秒`);
  }
});
