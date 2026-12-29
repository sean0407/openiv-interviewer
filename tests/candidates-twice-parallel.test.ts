// 同一個職缺不能加兩位 Email 一樣、還在進行中的應徵者（core/candidates.ts 的 addCandidate 與 renameCandidate），包括同時送兩次。真的 Postgres、多條連線。約定見 CONTRACT.md「開放前檢查補的」。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addCandidate, renameCandidate } from "../core/candidates.ts";
import { as, type Query } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import type { Staff } from "../core/quota.ts";
import { fixtures, shop, type Shop } from "./candidates-kit.ts";
import { addJob } from "../core/hiring.ts";
import { openPostgres, refused, type Step } from "./quota-kit.ts";
import { one } from "./wire.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>;
const sys = one(() => pg.owner), f = fixtures(sys);
before(async () => { pg = await openPostgres(); }, { timeout: 60_000 });
after(() => pg?.close());
const T = { timeout: 60_000 }, MAIL = "same.person@example.com";
const adds = (who: Staff, job: string, email = MAIL, name = "林測試"): Step<string> => (q) => addCandidate(q, who, job, name, email);
const add = (who: Staff, job: string, email?: string, name?: string) => as(who, adds(who, job, email, name), pg.app);
/** 改 Email，姓名不變。from 是畫面上看到的。 */
const moves = (id: string, from: string, to: string, name = "林測試"): Step => (q) => renameCandidate(q, id, { name: "林測試", email: from }, name, to);
const move = (who: Staff, id: string, from: string, to: string, name?: string) => as(who, moves(id, from, to, name), pg.app);
const emailOf = async (id: string) => (await sys("select email from iv.candidates where id = $1", [id]))[0]!.email as string;
const count = async (job: string) => (await sys("select 1 from iv.candidates where job_id = $1", [job])).length;
/** 同一個職缺的第二位負責人。 */
async function pair(): Promise<Shop & { second: Staff }> {
  const s = await shop(pg.owner);
  await as(s.lead, (q) => q("insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, true)", [s.tenant, s.job, s.other.me]), pg.app);
  return { ...s, second: s.other };
}

test("同一個職缺、Email 一樣：第二位擋下並說得出原因；大小寫、前後空白、名字不同都算同一個人", T, async () => {
  const s = await pair();
  await add(s.lead, s.job);
  for (const [who, email, name] of [[s.lead, MAIL, "林測試"], [s.second, MAIL, "陳範例"], [s.lead, "Same.Person@Example.COM", "林測試"], [s.lead, `  ${MAIL} `, "林測試"]] as const) await refused(add(who, s.job, email, name), "candidate_exists");
  assert.equal(await count(s.job), 1);
  assert.match(MESSAGES.candidate_exists!, /職缺/); assert.match(MESSAGES.candidate_exists!, /Email/);
  // 原本存的就有大寫
  await f.candidate(s.tenant, s.job, "王範例", "Upper.Case@Example.com");
  await refused(add(s.lead, s.job, "upper.case@example.com"), "candidate_exists");
  await add(s.lead, s.job, "someone.else@example.com");
});
test("結案、停用的可以再加；加了之後又算進行中；別的職缺、別家公司不受影響", T, async () => {
  const s = await pair(), far = await shop(pg.owner);
  for (const status of ["closed", "disabled"]) {
    const id = await add(s.lead, s.job);
    await refused(add(s.lead, s.job), "candidate_exists");
    await sys("update iv.candidates set status = $2 where id = $1", [id, status]);
  }
  await add(s.lead, s.job);
  await refused(add(s.second, s.job), "candidate_exists");
  await add(s.second, s.job2); await add(far.lead, far.job);
  assert.deepEqual([await count(s.job), await count(s.job2), await count(far.job)], [3, 1, 1]);
});
test("不能加人的人，問不出這個 Email 在不在", T, async () => {
  const s = await shop(pg.owner), far = await shop(pg.owner);
  await add(s.lead, s.job);
  for (const who of [s.other, s.onJob, s.iv, s.admin, far.lead]) {
    const [there, not] = await Promise.all([MAIL, "nobody@example.com"].map((email) => add(who, s.job, email).then(() => "ok", codeOf)));
    assert.equal(there, not); assert.ok(["forbidden", "not_found"].includes(there!), there);
  }
});
test("兩位負責人同時加：第二個等第一個，然後說已經有了；第一個沒存成，第二個就存得進去", T, async () => {
  for (const fail of [false, true]) {
    const s = await pair(), r = await pg.inTurn([s.lead, adds(s.lead, s.job)], [s.second, adds(s.second, s.job, MAIL.toUpperCase())], fail);
    if (fail) assert.ok(r.second.value, r.second.error?.message); else assert.equal(codeOf(r.second.error), "candidate_exists");
    assert.equal(await count(s.job), 1);
  }
});
test("連按很多下同時到：只有一位；同時加不同的人都存得進去", T, async () => {
  const s = await pair();
  // 12 條連線先在各自的職缺做過一次：第一次用的句子要多一趟，12 個人排隊時會加起來，超過等鎖的上限
  const jobs = await Promise.all(Array.from({ length: 12 }, (_, i) => as(s.lead, (q) => addJob(q, s.lead, `暖身 ${i}`, ""), pg.app)));
  for (const r of await pg.together(jobs.map((job) => [s.lead, adds(s.lead, job)] as [Staff, Step<string>]))) assert.equal(r.error, undefined);
  const same = await pg.together(Array.from({ length: 12 }, (_, i) => { const who = i % 2 ? s.lead : s.second; return [who, adds(who, s.job)] as [Staff, Step<string>]; }));
  assert.equal(same.filter((r) => r.value).length, 1);
  for (const r of same) if (r.error) assert.equal(codeOf(r.error), "candidate_exists", r.error.message);
  const others = await pg.together(Array.from({ length: 12 }, (_, i) => [s.lead, adds(s.lead, s.job, `p${i}@example.com`)] as [Staff, Step<string>]));
  assert.deepEqual(others.filter((r) => r.error).map((r) => r.error!.message), []);
  assert.equal(await count(s.job), 13);
});

test("改 Email 也一樣：不能改成同一個職缺另一位進行中的；結案的、別的職缺的可以；沒改 Email、只改自己的大小寫、重送都可以", T, async () => {
  const s = await pair(), other = "other.person@example.com", there = await add(s.lead, s.job), id = await add(s.lead, s.job, other);
  for (const to of [MAIL, MAIL.toUpperCase()]) await refused(move(s.second, id, other, to), "candidate_exists");
  assert.equal(await emailOf(id), other);
  await move(s.lead, id, other, "Other.Person@example.com"); await move(s.lead, id, other, "Other.Person@example.com");
  await move(s.lead, id, "Other.Person@example.com", other);
  await add(s.second, s.job2, "elsewhere@example.com");
  await move(s.lead, id, other, "elsewhere@example.com");
  await sys("update iv.candidates set status = 'closed' where id = $1", [there]);
  await move(s.lead, id, "elsewhere@example.com", MAIL);
  await refused(add(s.lead, s.job), "candidate_exists");
});
test("以前就重複的照舊能用：改姓名可以，換成沒人用的 Email 也可以", T, async () => {
  const s = await pair(), a = await f.candidate(s.tenant, s.job, "林測試", MAIL), b = await f.candidate(s.tenant, s.job, "林測試", MAIL);
  await move(s.lead, a, MAIL, MAIL, "林範例");
  await move(s.lead, b, MAIL, "free@example.com");
  assert.deepEqual([await emailOf(a), await emailOf(b)], [MAIL, "free@example.com"]);
});
test("不能改的人，問不出別的 Email 在不在", T, async () => {
  const s = await shop(pg.owner), id = await add(s.lead, s.job, "other@example.com");
  await add(s.lead, s.job);
  for (const who of [s.other, s.onJob, s.iv, s.admin]) for (const to of [MAIL, "nobody@example.com"]) await refused(move(who, id, "other@example.com", to), "not_found");
});
test("同時加、同時改成同一個 Email：第二個等第一個，再說已經有了；第一個沒存成，第二個就存得進去", T, async () => {
  for (const kinds of [["add", "move"], ["move", "add"], ["move", "move"]] as const) for (const fail of [false, true]) {
    const s = await pair(), ids = [await add(s.lead, s.job, "p0@example.com"), await add(s.lead, s.job, "p1@example.com")];
    const [x, y] = kinds.map((kind, i): [Staff, Step] => { const who = i ? s.second : s.lead; return [who, kind === "add" ? adds(who, s.job) : moves(ids[i]!, `p${i}@example.com`, MAIL)]; }) as [[Staff, Step], [Staff, Step]];
    const r = await pg.inTurn(x, y, fail), what = `${kinds.join("、")}${fail ? "，第一個沒存成" : ""}`;
    if (fail) assert.equal(r.second.error, undefined, what); else assert.equal(codeOf(r.second.error), "candidate_exists", what);
    assert.equal((await sys("select 1 from iv.candidates where job_id = $1 and lower(email) = $2", [s.job, MAIL])).length, 1, what);
  }
});

test("職缺編號大小寫混著寫也是同一個職缺：先後加、同時加都只有一位", T, async () => {
  const s = await pair(), up = s.job.toUpperCase();
  assert.notEqual(up, s.job);
  const r = await pg.inTurn([s.lead, adds(s.lead, s.job)], [s.second, adds(s.second, up)]);
  assert.equal(codeOf(r.second.error), "candidate_exists");
  await refused(add(s.lead, up), "candidate_exists");
  const z = await pair(), all = await pg.together(Array.from({ length: 12 }, (_, i) => [z.lead, adds(z.lead, i % 2 ? z.job : z.job.toUpperCase())] as [Staff, Step<string>]));
  assert.equal(all.filter((x) => x.value).length, 1);
  assert.deepEqual([await count(s.job), await count(z.job)], [1, 1]);
});
