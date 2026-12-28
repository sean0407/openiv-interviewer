// 獨立審查後補的檢查：等 AI 時結案、確認過的遮蔽結果、告知頁的舊分頁、修改姓名與 Email。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AiOff, fakeAi, type Call } from "../core/ai.ts";
import * as c from "../core/candidates.ts";
import { as, localDb, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf, messageOf } from "../core/errors.ts";
import { seal } from "../core/token.ts";
import { fixtures, shop } from "./candidates-kit.ts";

let on: Db;
const sys: Query = (sql, params) => on.tx((q) => q(sql, params));
const f = fixtures(sys);
before(async () => { on = await localDb(); });
after(() => on?.end());

const run = <T>(who: Who, go: (q: Query) => Promise<T>) => as(who, go, on);
const refused = (...codes: string[]) => (e: unknown) => codes.includes(codeOf(e));
const GOOD = { ask: "盤點誤差是用什麼做法降下來的？", quote: "把盤點誤差從 3% 降到 0.5%" };

async function ready(name = "林測試") {
  const s = await shop(on);
  const id = await f.candidate(s.tenant, s.job, name);
  await f.resume(s.tenant, id, "林測試，朋友都叫我王小明。把盤點誤差從 3% 降到 0.5%。");
  await f.add("assignments", { tenant_id: s.tenant, candidate_id: id, account_id: s.iv.me });
  const notice = await f.notice(s.tenant), { token } = await f.link(s.tenant, id, notice); // 沒發過連結，同意就不算數
  await f.consent(s.tenant, id, notice, "ai_score");
  return { ...s, id, notice, token };
}
type Ready = Awaited<ReturnType<typeof ready>>;
const preview = (s: Ready) => run(s.lead, (q) => c.previewResume(q, s.id));

describe("等 AI 的時候結案", () => {
  for (const status of ["closed", "disabled"]) {
    const close = (s: Ready) => sys("update iv.candidates set status = $2 where id = $1", [s.id, status]);
    test(`${status}：第一次沒成功，不再送第二次，說得出原因`, { timeout: 10_000 }, async () => {
      const s = await ready(), calls: Call[] = [];
      const ai = fakeAi(async (call) => { calls.push(call); await close(s); return "壞掉"; }, { db: on });
      const { mark, seen } = await preview(s);
      await assert.rejects(c.suggestFollowUps({ who: s.lead, ai, on }, s.id, mark, seen), refused("candidate_closed"));
      assert.equal(calls.length, 1);
    });
    test(`${status}：回來的結果也不給`, { timeout: 10_000 }, async () => {
      const s = await ready();
      const ai = fakeAi(async () => { await close(s); return { follow_ups: [GOOD] }; }, { db: on });
      const { mark, seen } = await preview(s);
      await assert.rejects(c.suggestFollowUps({ who: s.lead, ai, on }, s.id, mark, seen), refused("candidate_closed"));
    });
  }
});

describe("等 AI 的時候公司停權，或發了新版告知的連結", () => {
  const cases: [string, (s: Ready) => Promise<unknown>, (e: unknown) => boolean][] = [
    ["公司停權", (s) => sys("update iv.tenants set status = 'suspended' where id = $1", [s.tenant]), refused("forbidden", "not_found")],
    ["發了新版告知的連結", async (s) => f.link(s.tenant, s.id, await f.notice(s.tenant, "第二版")), (e) => e instanceof AiOff && e.why === "no_consent"]
  ];
  for (const [name, happen, why] of cases) {
    test(`${name}：第一次沒成功，不再送第二次`, { timeout: 10_000 }, async () => {
      const s = await ready(), calls: Call[] = [], { mark, seen } = await preview(s);
      const ai = fakeAi(async (call) => { calls.push(call); await happen(s); return "壞掉"; }, { db: on });
      await assert.rejects(c.suggestFollowUps({ who: s.lead, ai, on }, s.id, mark, seen), why);
      assert.equal(calls.length, 1);
    });
    test(`${name}：回來的結果也不給`, { timeout: 10_000 }, async () => {
      const s = await ready(), { mark, seen } = await preview(s);
      const ai = fakeAi(async () => { await happen(s); return { follow_ups: [GOOD] }; }, { db: on });
      await assert.rejects(c.suggestFollowUps({ who: s.lead, ai, on }, s.id, mark, seen), why);
    });
  }
});

describe("網站送來的資料少了 told 或 seen：擋下來，不會略過檢查", () => {
  // next 的部分換成假的，動作、登入與資料庫都是真的
  const fake = globalThis as unknown as { reviewCookie: string; ivDb?: Promise<Db> };
  const stubs: Record<string, string> = {
    "next/cache": "export const revalidatePath = () => {};",
    "next/headers": "export const cookies = async () => ({ get: () => ({ value: globalThis.reviewCookie }) }); export const headers = async () => new Headers();",
    "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); };"
  };
  const dir = mkdtempSync(join(tmpdir(), "iv-review-")), was = { ...process.env };
  let staff: typeof import("../app/candidates/actions.ts"), visitor: typeof import("../app/c/[token]/actions.ts"), route: typeof import("../app/candidates/suggest/route.ts");
  before(async () => {
    registerHooks({ resolve: (name, context, next) => (stubs[name] ? { url: `data:text/javascript,${encodeURIComponent(stubs[name])}`, shortCircuit: true } : next(name, context)) });
    const script = join(dir, "ai.json");
    writeFileSync(script, JSON.stringify({ resume: { follow_ups: [GOOD] } }));
    Object.assign(process.env, { AUTH_SECRET: "k".repeat(32), ANTHROPIC_API_KEY: "", IV_FAKE_AI: script }); // 不會打到真的 AI
    fake.ivDb = Promise.resolve(on);
    [staff, visitor, route] = await Promise.all([import("../app/candidates/actions.ts"), import("../app/c/[token]/actions.ts"), import("../app/candidates/suggest/route.ts")]);
  });
  after(() => { process.env = was; rmSync(dir, { recursive: true }); });
  const form = (who: { me: string; tenant: string }, fields: Record<string, string>) => {
    fake.reviewCookie = seal({ me: who.me, tenant: who.tenant, exp: Date.now() + 60_000 }, process.env.AUTH_SECRET!);
    const f = new FormData();
    for (const [k, v] of Object.entries({ tenant: who.tenant, ...fields })) f.set(k, v);
    return f;
  };
  const CHANGED = messageOf("changed");

  test("產生連結：少了 told，不會讓同意悄悄失效", async () => {
    const s = await ready(), links = async () => (await sys("select 1 from iv.invites where candidate_id = $1", [s.id])).length;
    await f.notice(s.tenant, "第二版");
    for (const more of [{}, { told: "" }, { told: "[]" }, { told: "壞掉" }] as Record<string, string>[]) assert.match((await staff.invite(form(s.lead, { candidate: s.id, ...more }))).error!, /還沒有產生連結/);
    assert.equal(await links(), 1);
    assert.ok((await staff.invite(form(s.lead, { candidate: s.id, told: '["ai_score"]' }))).data);
    assert.equal(await links(), 2);
  });
  test("請 AI 整理：少了 seen，不會送出沒看過的內容", async () => {
    const s = await ready(), { mark, seen } = await preview(s);
    const ask = async (more: object) => {
      form(s.lead, {});
      const r = await route.POST(new Request("https://site.test/candidates/suggest", {
        method: "POST", headers: { host: "site.test", origin: "https://site.test" }, body: JSON.stringify({ tenant: s.tenant, input: { candidate: s.id, mark, skip: [], ...more } })
      }));
      return (await r.json()) as { error?: string; data?: c.Draft };
    };
    for (const more of [{}, { seen: null }, { seen: "" }]) assert.deepEqual(await ask(more), { error: CHANGED });
    assert.deepEqual((await ask({ seen })).data?.follow_ups, [GOOD]);
  });
  test("發布告知、改姓名、回覆要求：少了 seen 都不寫入", async () => {
    const s = await ready();
    const notice = { body: "第二版", days: "7", contact: "hr@example.com" };
    assert.equal((await staff.publish(form(s.admin, notice))).error, CHANGED);
    assert.equal((await staff.publish(form(s.admin, { ...notice, seen: "1" }))).data, 2);

    const next = { candidate: s.id, name: "王小明", email: "wang@example.com" };
    assert.equal((await staff.rename(form(s.lead, next))).error, CHANGED);
    assert.deepEqual((await staff.rename(form(s.lead, { ...next, seen_name: "林測試", seen_email: "lin.test@example.com" }))).data, { name: "王小明", email: "wang@example.com" });

    const one = (await f.add("requests", { tenant_id: s.tenant, candidate_id: s.id, kind: "correct", body: "請更正" })).id as string;
    const result = async () => (await sys("select result from iv.requests where id = $1", [one]))[0]!.result;
    assert.ok((await staff.reply(form(s.lead, { request: one, result: "處理好了" }))).error);
    assert.equal(await result(), null);
    assert.equal((await staff.reply(form(s.lead, { request: one, result: " 處理好了 ", seen: "null" }))).data, "處理好了");
    assert.ok((await staff.reply(form(s.lead, { request: one, result: "蓋掉", seen: "null" }))).error);
    assert.equal(await result(), "處理好了");
  });
  test("應徵者選擇：少了 seen，不會蓋掉之後的撤回", async () => {
    const s = await ready();
    await f.consent(s.tenant, s.id, s.notice, "ai_score", false);
    const last = async () => (await sys("select id, granted from iv.consents where candidate_id = $1 and item = 'ai_score' order by seq desc limit 1", [s.id]))[0]!;
    const { id } = await last();
    assert.match((await visitor.choose(form(s.lead, { token: s.token, ai_score: "on" }))).error!, /你的選擇剛剛有更新/);
    assert.equal((await last()).granted, false);
    assert.ok((await visitor.choose(form(s.lead, { token: s.token, ai_score: "on", seen_ai_score: id }))).ok);
    assert.equal((await last()).granted, true);
  });
});

test("看過之後姓名改了，遮蔽結果不同：不送出，請人重看", { timeout: 10_000 }, async () => {
  const s = await ready(), calls: Call[] = [];
  const ai = fakeAi((call) => { calls.push(call); return { follow_ups: [GOOD] }; }, { db: on });
  const old = await preview(s);
  assert.ok(!old.text.includes("林測試"));
  await run(s.lead, (q) => c.renameCandidate(q, s.id, { name: "林測試", email: "lin.test@example.com" }, "王小明", "lin.test@example.com"));
  await assert.rejects(c.suggestFollowUps({ who: s.lead, ai, on }, s.id, old.mark, old.seen), refused("changed"));
  assert.equal(calls.length, 0);
  const now = await preview(s);
  assert.ok(!now.text.includes("王小明"));
  await c.suggestFollowUps({ who: s.lead, ai, on }, s.id, now.mark, now.seen);
  assert.equal(calls[0]!.material[0]!.text, now.text, "送出的就是看過的那一份");
});

test("私事和原句對不上的混在一起，一條都不剩：說的是私事被拿掉，不是 AI 失敗", { timeout: 10_000 }, async () => {
  const s = await ready(), { mark, seen } = await preview(s);
  const ask = (...follow_ups: { ask: string; quote: string }[]) => c.suggestFollowUps({ who: s.lead, ai: fakeAi(() => ({ follow_ups }), { db: on }), on }, s.id, mark, seen);
  const lost = { ask: "怎麼帶 20 人的？", quote: "帶領 20 人團隊" };
  await assert.rejects(ask({ ask: "你結婚了嗎？", quote: GOOD.quote }, lost), refused("follow_ups_unfair"));
  await assert.rejects(ask(lost, { ask: "你是什麼星座、血型？", quote: "帶領 20 人團隊" }), refused("follow_ups_unfair"));
  await assert.rejects(ask(lost), (e) => codeOf(e) !== "follow_ups_unfair"); // 沒有私事就不能怪到私事
});

describe("修改姓名與 Email", () => {
  const WAS = { name: "林測試", email: "lin.test@example.com" };
  const now = async (id: string) => { const [x] = await sys("select name, email from iv.candidates where id = $1", [id]); return [x!.name, x!.email]; };
  test("負責人改得了；重送同一份不算錯；別人先改過就不蓋掉", async () => {
    const s = await ready();
    const save = (seen: { name: unknown; email: unknown }, name: unknown, email: unknown) => run(s.lead, (q) => c.renameCandidate(q, s.id, seen, name, email));
    assert.deepEqual(await save(WAS, " 林 測試 ", " lin2@example.com "), { name: "林 測試", email: "lin2@example.com" });
    assert.deepEqual(await now(s.id), ["林 測試", "lin2@example.com"]);
    await save(WAS, " 林 測試 ", "lin2@example.com");
    await assert.rejects(save(WAS, "別的名字", "lin2@example.com"), refused("changed"));
    for (const seen of [{ name: null, email: null }, { name: undefined, email: undefined }]) await assert.rejects(save(seen, "別的名字", "a@example.com"), refused("changed"));
    assert.deepEqual(await now(s.id), ["林 測試", "lin2@example.com"]);
  });
  test("空白、太長、Email 不對：說得出原因，不變", async () => {
    const s = await ready();
    for (const [name, email, why] of [["", WAS.email, "bad_name"], ["字".repeat(121), WAS.email, "bad_name"], ["林測試", "不是信箱", "bad_email"], ["林測試", "", "bad_email"]])
      await assert.rejects(run(s.lead, (q) => c.renameCandidate(q, s.id, WAS, name, email)), refused(why!));
    assert.deepEqual(await now(s.id), [WAS.name, WAS.email]);
  });
  test("面試官、別的負責人、管理員、別家公司都不能改", async () => {
    const s = await ready(), far = await shop(on);
    for (const who of [s.iv, s.other, s.onJob, s.admin, far.lead]) await assert.rejects(run(who, (q) => c.renameCandidate(q, s.id, WAS, "改掉", "x@example.com")), refused("not_found", "forbidden"));
    assert.deepEqual(await now(s.id), [WAS.name, WAS.email]);
  });
});

test("告知頁：舊分頁不能用舊內文變成最新版；重送同一份不算錯", async () => {
  const s = await shop(on);
  const publish = (body: string, seen: unknown) => run(s.admin, (q) => c.publishNotice(q, s.admin, body, 7, "hr@example.com", seen));
  const bodies = async () => (await run(s.admin, (q) => c.notices(q))).map((n) => n.body);
  assert.equal(await publish("第一版", 0), 1);
  assert.equal(await publish("第一版", 0), 1, "回覆沒收到又重送");
  assert.equal(await publish("第二版", 1), 2);
  for (const seen of [1, 0, null, "", "2x", NaN]) await assert.rejects(publish("舊分頁的內文", seen), refused("changed"), String(seen));
  assert.deepEqual(await bodies(), ["第二版", "第一版"]);
  assert.equal(await publish("第三版", 2), 3);
});

describe("哪一筆同意算數", () => {
  const anon = <T>(go: (q: Query) => Promise<T>) => as({ me: null, tenant: null }, go, on);
  const now = async (token: string) => (await anon((q) => c.visit(q, token)))!.choices;
  const say = (token: string, item: c.Item, granted: boolean, seen: string | null) => anon((q) => c.answer(q, token, [{ item, granted, seen }]));
  const rows = async (id: string) => (await sys("select 1 from iv.consents where candidate_id = $1", [id])).length;
  const view = async (s: Ready) => (await run(s.lead, (q) => c.candidate(q, s.id))).consents;

  test("每一項都回最後一筆的 id；沒選過是 null", async () => {
    const s = await ready(), x = await now(s.token);
    assert.deepEqual(x.transcript, { granted: false, id: null, current: false });
    assert.deepEqual([x.ai_score.granted, x.ai_score.current, typeof x.ai_score.id], [true, true, "string"]);
  });
  test("產生新版告知的連結後，舊同意不算數；在新連結可以重新同意，重送不多記", async () => {
    const s = await ready();
    const token = (await f.link(s.tenant, s.id, await f.notice(s.tenant, "第二版"))).token;
    const x = (await now(token)).ai_score;
    assert.deepEqual([x.granted, x.current], [true, false]);
    assert.deepEqual([(await view(s)).ai_score.granted, (await view(s)).ai_score.current], [true, false]);
    await assert.rejects(say(s.token, "ai_score", true, x.id), refused("old_notice"));
    await say(token, "ai_score", true, x.id);
    assert.equal((await now(token)).ai_score.current, true);
    await say(token, "ai_score", true, x.id);
    assert.equal(await rows(s.id), 2);
    await say(s.token, "ai_score", false, null);
    assert.equal((await view(s)).ai_score.granted, false, "舊連結也能撤回");
  });
  test("別的分頁同意又撤回，值一樣也擋得下來", async () => {
    const s = await ready();
    await say(s.token, "keep", false, null);
    const old = (await now(s.token)).keep.id;
    await say(s.token, "keep", true, old);
    await say(s.token, "keep", false, null);
    await assert.rejects(say(s.token, "keep", true, old), refused("changed"));
    assert.equal((await now(s.token)).keep.granted, false);
  });
  test("看到的那一筆亂填：不寫入", async () => {
    const s = await ready();
    for (const seen of ["x", "", undefined, true]) await assert.rejects(say(s.token, "keep", true, seen as string), refused("bad_item"));
    assert.equal(await rows(s.id), 1);
  });
  test("產生連結會讓同意失效時，沒先告訴負責人就不產生", async () => {
    const s = await ready(), links = async () => (await sys("select 1 from iv.invites where candidate_id = $1", [s.id])).length;
    const make = (told: unknown) => run(s.lead, (q) => c.createInvite(q, s.lead, s.id, told));
    assert.deepEqual(await run(s.lead, (q) => c.losing(q, s.id)), []);
    await make([]);
    await f.notice(s.tenant, "第二版");
    assert.deepEqual(await run(s.lead, (q) => c.losing(q, s.id)), ["ai_score"]);
    for (const told of [[], null, ["keep"]]) await assert.rejects(make(told), refused("changed"));
    assert.equal(await links(), 2);
    await make(["ai_score"]);
    assert.deepEqual([await links(), (await view(s)).ai_score.current, await run(s.lead, (q) => c.losing(q, s.id))], [3, false, []]);
  });
  test("結案後存 AI 草稿：說的是結案，不是沒同意；自己寫的照樣能存", async () => {
    const s = await ready(), { mark } = await preview(s);
    await sys("update iv.candidates set status = 'closed' where id = $1", [s.id]);
    const save = (ai: boolean) => run(s.lead, (q) => c.saveFollowUps(q, s.lead, s.id, mark, [GOOD], ai));
    await assert.rejects(save(true), refused("candidate_closed"));
    await save(false);
  });
});
