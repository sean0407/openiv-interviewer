// 應徵者、履歷、告知、連結、同意與要求（core/candidates.ts）。AI 追問點在 candidates-ai.test.ts。
// 資料表本身的權限已在 contract-db.test.ts 測過，這裡測函式：擋得住、說得清楚、重送不出錯、不蓋掉別人的。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import * as c from "../core/candidates.ts";
import { as, localDb, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf, messageOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { fixtures, sha, shop, type Shop } from "./candidates-kit.ts";

let on: Db;
const sys: Query = (sql, params) => on.tx((q) => q(sql, params));
const f = fixtures(sys);
before(async () => { on = await localDb(); });
after(() => on?.end());

const run = <T>(who: Who, go: (q: Query) => Promise<T>) => as(who, go, on);
const anon = <T>(go: (q: Query) => Promise<T>) => run({ me: null, tenant: null }, go);
/** 被擋下，而且是指定的原因。空骨架的 todo 不算。 */
const refused = (...codes: string[]) => (e: unknown) => codes.includes(codeOf(e));
const hidden = refused("forbidden", "not_found");
/** 輸入不對：要有看得懂的句子，不能是「暫時無法使用」。 */
const explained = (e: unknown) => {
  const code = codeOf(e);
  return !["unavailable", "forbidden", "not_found"].includes(code) && /[一-鿿]/.test(messageOf(code) ?? "");
};
const count = async (table: string, id: string) => (await sys(`select count(*)::int as n from iv.${table} where candidate_id = $1`, [id]))[0]!.n as number;
const see = (who: Who, id: string) => run(who, (q) => c.candidate(q, id));

/** 一家公司、一位有履歷的應徵者、面試官已指派、告知已發布、連結可用。 */
async function ready() {
  const s = await shop(on);
  const id = await f.candidate(s.tenant, s.job);
  await f.resume(s.tenant, id, "2019-2023 星河超商（虛構）店長，帶領 8 人團隊。");
  await f.add("assignments", { tenant_id: s.tenant, candidate_id: id, account_id: s.iv.me });
  const notice = await f.notice(s.tenant);
  return { ...s, id, notice, ...(await f.link(s.tenant, id, notice)) };
}
type Ready = Awaited<ReturnType<typeof ready>>;
const outsiders = async (s: Shop): Promise<[string, c.Staff][]> => {
  const far = await shop(on);
  return [["別的職缺負責人", s.other], ["沒被指派的職缺成員", s.onJob], ["公司管理員", s.admin], ["別家公司", far.lead], ["別家的人換成這家公司", { me: far.lead.me, tenant: s.tenant }]];
};

describe("新增應徵者", () => {
  test("負責人在自己的職缺新增：看得到姓名、Email，還沒有履歷，三項都還沒回答", async () => {
    const s = await shop(on);
    const id = await run(s.lead, (q) => c.addCandidate(q, s.lead, s.job, " 林測試 ", "lin.test@example.com"));
    const x = await see(s.lead, id);
    assert.deepEqual([x.name, x.email, x.status, x.job_id, x.job_title, x.lead], ["林測試", "lin.test@example.com", "active", s.job, "門市主管", true]);
    assert.equal(x.resume.body, "");
    assert.deepEqual(x.resume.follow_ups, []);
    assert.deepEqual(c.ITEMS.map((i) => x.consents[i].granted), [null, null, null]);
  });

  test("姓名或 Email 不對：說得出原因，不留下半筆", async () => {
    const s = await shop(on);
    for (const [name, email] of [["", "a@example.com"], ["　 ", "a@example.com"], ["字".repeat(121), "a@example.com"], ["林測試", ""], ["林測試", "不是信箱"], ["林測試", "a b@example.com"], ["林測試", "a@example"], ["林測試", `${"a".repeat(250)}@example.com`], [null, "a@example.com"]])
      await assert.rejects(run(s.lead, (q) => c.addCandidate(q, s.lead, s.job, name, email)), explained, `${name}|${email}`);
    assert.equal((await sys("select 1 from iv.candidates where tenant_id = $1", [s.tenant])).length, 0);
  });

  test("不是這個職缺的負責人都不能新增；亂打的職缺也一樣", async () => {
    const s = await shop(on);
    for (const [name, who] of [...await outsiders(s), ["面試官", s.iv] as const]) await assert.rejects(run(who, (q) => c.addCandidate(q, who, s.job, "林測試", "a@example.com")), hidden, name);
    await assert.rejects(run(s.lead, (q) => c.addCandidate(q, s.lead, "not-a-uuid", "林測試", "a@example.com")), hidden);
    assert.equal((await sys("select 1 from iv.candidates where job_id = $1", [s.job])).length, 0);
  });
});

describe("誰看得到", () => {
  test("名單與內容：只有這個職缺的負責人和被指派的面試官", async () => {
    const s = await ready();
    const second = await f.candidate(s.tenant, s.job, "陳範例", "chen@example.com");
    const list = async (who: Who, job?: string) => (await run(who, (q) => c.candidates(q, job))).map((x) => x.id).sort();
    assert.deepEqual(await list(s.lead), [s.id, second].sort());
    assert.deepEqual(await list(s.lead, s.job2), []);
    assert.deepEqual(await list(s.iv), [s.id], "面試官看不到沒指派給他的");
    await assert.rejects(see(s.iv, second), hidden);
    for (const [name, who] of await outsiders(s)) {
      assert.deepEqual(await list(who), [], name);
      await assert.rejects(see(who, s.id), hidden, name);
      await assert.rejects(run(who, (q) => c.previewResume(q, s.id)), hidden, name);
    }
    await assert.rejects(see(s.lead, "../x"), hidden);
  });

  test("面試官沒加入職缺也打得開；看得到履歷與同意狀態，看不到連結與應徵者的要求", async () => {
    const s = await ready();
    await f.consent(s.tenant, s.id, s.notice, "transcript");
    await f.add("requests", { tenant_id: s.tenant, candidate_id: s.id, kind: "correct", body: "日期有誤" });
    const x = await see(s.iv, s.id);
    assert.match(x.resume.body, /星河超商/);
    assert.equal(x.consents.transcript.granted, true);
    assert.deepEqual([x.lead, x.job_title, x.invites, x.requests], [false, null, [], []]);
    const y = await see(s.lead, s.id);
    assert.deepEqual([y.lead, y.invites.length, y.requests.length], [true, 1, 1]);
    assert.equal(y.interviewers.find((p) => p.account_id === s.iv.me)?.name, "面試官");
  });

  test("看得到的面試官也不能改：每一個動作都擋下，資料不變", async () => {
    const s = await ready();
    const asked = (await f.add("requests", { tenant_id: s.tenant, candidate_id: s.id, kind: "review", body: "請人工覆核" })).id as string;
    await f.consent(s.tenant, s.id, s.notice, "transcript");
    const { mark } = (await see(s.lead, s.id)).resume;
    const acts: [string, (q: Query, who: c.Staff) => Promise<unknown>][] = [
      ["改履歷", (q, w) => c.saveResume(q, w, s.id, mark, "改掉")],
      ["存追問", (q, w) => c.saveFollowUps(q, w, s.id, mark, [{ ask: "問什麼", quote: null }], false)],
      ["指派", (q, w) => c.assignInterviewer(q, w, s.id, s.onJob.me)],
      ["取消指派", (q) => c.unassignInterviewer(q, s.id, s.iv.me)],
      ["產生連結", (q, w) => c.createInvite(q, w, s.id)],
      ["作廢連結", (q) => c.revokeInvite(q, s.invite)],
      ["代為撤回", (q) => c.withdrawFor(q, s.id, "transcript")],
      ["處理要求", (q, w) => c.handleRequest(q, w, asked, null, "已處理")]
    ];
    for (const [name, who] of [["被指派的面試官", s.iv] as const, ...await outsiders(s)])
      for (const [what, act] of acts) await assert.rejects(run(who, (q) => act(q, who)), hidden, `${name}：${what}`);
    const x = await see(s.lead, s.id);
    assert.equal(x.resume.mark, mark);
    assert.deepEqual([x.invites.map((i) => i.state), x.consents.transcript.granted, x.requests[0]!.result, x.interviewers.map((p) => p.account_id)], [["active"], true, null, [s.iv.me]]);
  });
});

describe("指派面試官", () => {
  test("指派後看得到，重複指派不出錯，取消後立刻看不到", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    await assert.rejects(see(s.iv, id), hidden);
    for (let i = 0; i < 2; i++) await run(s.lead, (q) => c.assignInterviewer(q, s.lead, id, s.iv.me));
    assert.equal((await see(s.iv, id)).id, id);
    assert.equal((await see(s.lead, id)).interviewers.length, 1);
    await run(s.lead, (q) => c.unassignInterviewer(q, id, s.iv.me));
    await assert.rejects(see(s.iv, id), hidden);
  });

  test("別家公司的人、停用的人不能指派，說得出原因", async () => {
    const s = await shop(on), far = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [s.tenant, s.iv.me]);
    for (const who of [far.iv.me, s.iv.me]) await assert.rejects(run(s.lead, (q) => c.assignInterviewer(q, s.lead, id, who)), refused("bad_member"));
    assert.equal(await count("assignments", id), 0);
  });
});

describe("履歷", () => {
  const save = (s: Shop, id: string, mark: string, body: unknown) => run(s.lead, (q) => c.saveResume(q, s.lead, id, mark, body));

  test("貼上、修改、清空都存得起來；追問點不會因為改履歷不見", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    await save(s, id, (await see(s.lead, id)).resume.mark, "第一版\r\n第二行");
    let x = (await see(s.lead, id)).resume;
    assert.equal(x.body, "第一版\n第二行");
    const { mark } = x;
    await run(s.lead, (q) => c.saveFollowUps(q, s.lead, id, mark, [{ ask: "第一版做了多久？", quote: null }], false));
    x = (await see(s.lead, id)).resume;
    await save(s, id, x.mark, "第二版");
    x = (await see(s.lead, id)).resume;
    assert.deepEqual([x.body, x.follow_ups.map((p) => p.ask)], ["第二版", ["第一版做了多久？"]]);
    await save(s, id, x.mark, "");
    assert.equal((await see(s.lead, id)).resume.body, "");
  });

  test("剛好 40,000 字可以（罕用字也算一個字），多一個字說得出原因，不截斷", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    const { mark } = (await see(s.lead, id)).resume;
    await assert.rejects(save(s, id, mark, "字".repeat(40001)), explained);
    assert.equal((await see(s.lead, id)).resume.body, "");
    await save(s, id, mark, "𠮷".repeat(40000));
    assert.equal([...(await see(s.lead, id)).resume.body].length, 40000);
  });

  test("貼上的文字帶有資料庫存不了的空字元：照樣存得起來", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    await save(s, id, (await see(s.lead, id)).resume.mark, "帶領\u0000 8 人團隊");
    assert.match((await see(s.lead, id)).resume.body, /帶領 8 人團隊/);
  });

  test("兩個人同時改：後存的看到「剛被改過」，不蓋掉先存的（第一次貼上也一樣）", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    const empty = (await see(s.lead, id)).resume.mark;
    await save(s, id, empty, "先存的");
    await assert.rejects(save(s, id, empty, "後存的"), refused("changed"));
    const { mark } = (await see(s.lead, id)).resume;
    await run(s.lead, (q) => c.saveFollowUps(q, s.lead, id, mark, [{ ask: "先存的追問", quote: null }], false));
    await assert.rejects(run(s.lead, (q) => c.saveFollowUps(q, s.lead, id, mark, [{ ask: "後存的追問", quote: null }], false)), refused("changed"));
    const x = (await see(s.lead, id)).resume;
    assert.deepEqual([x.body, x.follow_ups.map((p) => p.ask)], ["先存的", ["先存的追問"]]);
  });
});

describe("告知頁", () => {
  const publish = (who: c.Staff, body: unknown, days: unknown, contact: unknown = "hr@example.com") => run(who, (q) => c.publishNotice(q, who, body, days, contact));

  test("管理員發布，之後再發布是新的版本，舊版內容不變；負責人看得到", async () => {
    const s = await shop(on);
    const one = await publish(s.admin, "第一版內容", "7");
    const two = await publish(s.admin, "第二版內容", 30, "people@example.com");
    assert.ok(two > one);
    for (const who of [s.admin, s.lead]) assert.deepEqual((await run(who, (q) => c.notices(q))).map((n) => [n.version, n.body, n.backup_days, n.contact_email]), [[two, "第二版內容", 30, "people@example.com"], [one, "第一版內容", 7, "hr@example.com"]]);
  });

  test("連點或重送同一份內容，不會多出版本", async () => {
    const s = await shop(on);
    const made = await Promise.all([publish(s.admin, "同一份", 7), publish(s.admin, "同一份", 7)]);
    assert.equal(made[0], made[1]);
    assert.equal((await run(s.admin, (q) => c.notices(q))).length, 1);
    await publish(s.admin, "同一份", 8);
    assert.equal((await run(s.admin, (q) => c.notices(q))).length, 2, "只改保留天數也是新的版本");
    await publish(s.admin, "同一份", 8, "people@example.com");
    assert.equal((await run(s.admin, (q) => c.notices(q))).length, 3, "只改聯絡 Email 也是");
  });

  test("內容空白、太長、天數不對（包括沒填）：說得出原因，不會變成 0 天", async () => {
    const s = await shop(on);
    for (const [body, days] of [["", 7], [" \n　", 7], ["字".repeat(40001), 7], ["內容", ""], ["內容", null], ["內容", "七"], ["內容", -1], ["內容", 1.5], ["內容", 3651]])
      await assert.rejects(publish(s.admin, body, days), explained, `${String(body).slice(0, 5)}|${days}`);
    // 沒寫的不能默默用管理員自己的信箱頂替
    for (const contact of ["", null, "  ", "不是信箱", "hr@example", "a b@example.com", "no-contact@example.invalid", "HR@EXAMPLE.INVALID", `${"a".repeat(250)}@example.com`]) await assert.rejects(publish(s.admin, "內容", 7, contact), explained, `聯絡 Email：${contact}`);
    assert.deepEqual(await run(s.admin, (q) => c.notices(q)), []);
  });

  test("只有管理員能發布", async () => {
    const s = await shop(on), far = await shop(on);
    for (const who of [s.lead, s.iv, { me: far.admin.me, tenant: s.tenant }]) await assert.rejects(publish(who, "內容", 7), hidden);
    assert.deepEqual(await run(s.admin, (q) => c.notices(q)), []);
  });
});

describe("應徵者連結", () => {
  const invite = (s: Shop, id: string) => run(s.lead, (q) => c.createInvite(q, s.lead, id));

  test("沒有發布過告知（完全沒有，或只有草稿）：不能產生，原因是告知還沒發布", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    await assert.rejects(invite(s, id), refused("notice_not_published"));
    await f.add("notices", { tenant_id: s.tenant, version: 1, body: "草稿", backup_days: 7, contact_email: "hr@example.com" });
    await assert.rejects(invite(s, id), refused("notice_not_published"));
    assert.equal(await count("invites", id), 0);
  });

  test("最新一版沒有真的聯絡 Email（升級前留下的）：不能產生，請管理員發新版；發了就可以", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    // 只有升級前的資料會這樣，現在的規則寫不進去，所以暫時拿掉那條規則再放回來
    await on.tx(async (q) => {
      const [rule] = await q("select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'notices_real_contact'");
      await q("alter table iv.notices drop constraint notices_real_contact");
      await q("insert into iv.notices (tenant_id, version, body, backup_days, contact_email, published_at) values ($1, 1, '舊的告知', 7, 'no-contact@example.invalid', now())", [s.tenant]);
      await q(`alter table iv.notices add constraint notices_real_contact ${rule!.def}`);
    });
    await assert.rejects(invite(s, id), refused("old_notice"));
    assert.equal(await count("invites", id), 0);
    await run(s.admin, (q) => c.publishNotice(q, s.admin, "新的告知", 7, "hr@example.com"));
    const { token } = await invite(s, id);
    assert.equal((await anon((q) => c.visit(q, token)))!.notice.contact_email, "hr@example.com");
  });

  test("應徵者看得到是哪家公司、哪個職缺、找誰、連結到什麼時候；看不到內部的東西", async () => {
    const s = await ready();
    await sys("update iv.resumes set follow_ups = '[{\"ask\": \"內部的追問\", \"quote\": null}]' where candidate_id = $1", [s.id]);
    const v = (await anon((q) => c.visit(q, s.token)))!;
    const [company] = await sys("select name from iv.tenants where id = $1", [s.tenant]);
    assert.deepEqual([v.name, v.company, v.job_title, v.notice.contact_email, v.notice.backup_days], ["林測試", company!.name, "門市主管", "hr@example.com", 23]);
    assert.ok(Math.abs(new Date(v.expires_at).getTime() - Date.now() - 30 * 86400_000) < 5 * 60_000);
    assert.ok(!/內部的追問|負責人|面試官/.test(JSON.stringify(v)));
  });

  test("連結 30 天有效、猜不到；token 只在產生時出現，資料庫與之後的畫面都沒有", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    await f.notice(s.tenant);
    const a = await invite(s, id), b = await invite(s, id);
    assert.notEqual(a.token, b.token);
    assert.match(a.token, /^[\w-]{22,}$/, "放進網址不用編碼，而且夠長");
    assert.equal((await anon((q) => c.visit(q, a.token)))?.name, "林測試");
    const x = await see(s.lead, id);
    const mine = x.invites.find((i) => i.id === a.id)!;
    assert.equal(mine.state, "active");
    assert.ok(Math.abs(mine.expires_at.getTime() - Date.now() - 30 * 86400_000) < 5 * 60_000);
    const stored = JSON.stringify([x, await sys("select * from iv.invites where candidate_id = $1", [id]), await sys("select * from iv.audit where tenant_id = $1", [s.tenant])]);
    assert.ok(!stored.includes(a.token));
    assert.ok(!JSON.stringify(x).includes(sha(a.token)), "雜湊也不用給畫面");
  });

  test("用最新的已發布版本；舊連結看到的還是當時那一版；草稿不算", async () => {
    const s = await shop(on);
    const id = await f.candidate(s.tenant, s.job);
    await f.notice(s.tenant, "第一版", 7);
    const old = await invite(s, id);
    await f.notice(s.tenant, "第二版", 30);
    await f.add("notices", { tenant_id: s.tenant, version: 3, body: "草稿", backup_days: 7, contact_email: "hr@example.com" });
    const now = await invite(s, id);
    const seen = async (t: string) => { const v = await anon((q) => c.visit(q, t)); return [v!.notice.body, v!.notice.backup_days]; };
    assert.deepEqual([await seen(old.token), await seen(now.token)], [["第一版", 7], ["第二版", 30]]);
  });

  test("作廢後立刻不能用，再作廢一次不出錯，別的連結照常；畫面分得出有效、過期、作廢", async () => {
    const s = await ready();
    const keep = await f.link(s.tenant, s.id, s.notice), late = await f.link(s.tenant, s.id, s.notice);
    await f.expire(late.invite);
    for (let i = 0; i < 2; i++) await run(s.lead, (q) => c.revokeInvite(q, s.invite));
    assert.equal(await anon((q) => c.visit(q, s.token)), null);
    assert.ok(await anon((q) => c.visit(q, keep.token)));
    const state = Object.fromEntries((await see(s.lead, s.id)).invites.map((i) => [i.id, i.state]));
    assert.deepEqual([state[s.invite], state[keep.invite], state[late.invite]], ["revoked", "active", "expired"]);
  });

  test("過期、作廢、亂打、拿雜湊來試：看的結果一樣，寫也都是同一個原因，什麼都沒留下", async () => {
    const s = await ready();
    const late = await f.link(s.tenant, s.id, s.notice), gone = await f.link(s.tenant, s.id, s.notice);
    await f.expire(late.invite);
    await f.revoke(gone.invite);
    const bad: unknown[] = [late.token, gone.token, sha(s.token), `${s.token}x`, "", " ", "亂打", "\u0000", "a\u0000b", "\ud800", "x".repeat(100_000), null, undefined, 1, [s.token], { token: s.token }];
    for (const [i, token] of bad.entries()) {
      assert.equal(await anon((q) => c.visit(q, token)), null, `第 ${i} 種`);
      await assert.rejects(anon((q) => c.answer(q, token, [{ item: "transcript", granted: true, seen: null }])), refused("bad_invite"), `第 ${i} 種`);
      await assert.rejects(anon((q) => c.submitRequest(q, token, "review", "請覆核")), refused("bad_invite"), `第 ${i} 種`);
    }
    assert.deepEqual([await count("consents", s.id), await count("requests", s.id)], [0, 0]);
  });
});

describe("應徵者的同意", () => {
  type Seen = c.Visit["choices"];
  const look = async (s: { token: string }): Promise<Seen> => (await anon((q) => c.visit(q, s.token)))!.choices;
  /** 照打開頁面時看到的那一筆送出；seen 不給就是剛剛才打開的。 */
  const say = async (s: { token: string }, want: Partial<Record<c.Item, boolean>>, seen?: Seen) => {
    const saw = seen ?? await look(s);
    await anon((q) => c.answer(q, s.token, Object.entries(want).map(([item, granted]) => ({ item: item as c.Item, granted, seen: saw[item as c.Item].id }))));
  };
  /** 是、否，或還沒回答（null）。舊版告知的同意不算是。 */
  const choices = async (s: { token: string }) => Object.fromEntries(Object.entries(await look(s)).map(([k, x]) => [k, x.id === null ? null : x.granted && x.current]));
  const counts = async (id: string, item: c.Item) => (await sys("select iv.consented($1, $2) as yes", [id, item]))[0]!.yes as boolean;

  test("一開始三項都還沒回答；逐項回答，不會牽動別項；負責人看得到「不同意」和「還沒回答」的差別", async () => {
    const s = await ready();
    assert.deepEqual(Object.values(await look(s)).map((x) => [x.id, x.current, x.granted === true]), c.ITEMS.map(() => [null, false, false]));
    await say(s, { transcript: true, ai_score: false });
    assert.deepEqual(await choices(s), { transcript: true, ai_score: false, keep: null });
    const x = (await see(s.lead, s.id)).consents;
    assert.deepEqual([x.transcript.granted, x.ai_score.granted, x.keep.granted, x.keep.at], [true, false, null, null]);
    assert.deepEqual([x.transcript.notice_version, x.transcript.current], [1, true]);
    assert.ok(Math.abs(x.transcript.at!.getTime() - Date.now()) < 60_000);
  });

  test("連點與網路重送：不出錯，結果一樣，也不多留紀錄", async () => {
    const s = await ready();
    const first = await look(s), send = () => say(s, { transcript: true, ai_score: false, keep: false }, first);
    await Promise.all([send(), send()]);
    await send();
    assert.deepEqual(await choices(s), { transcript: true, ai_score: false, keep: false });
    assert.equal(await count("consents", s.id), 3);
  });

  test("同一個連結之後可以撤回、再同意，歷史都留著", async () => {
    const s = await ready();
    await say(s, { keep: true });
    await say(s, { keep: false });
    assert.equal((await see(s.lead, s.id)).consents.keep.granted, false);
    await say(s, { keep: true });
    assert.equal((await choices(s)).keep, true);
    assert.equal(await count("consents", s.id), 3);
  });

  test("晚到的重送，不會把已撤回的又變回同意", async () => {
    const s = await ready(), first = await look(s);
    await say(s, { ai_score: true }, first);
    await say(s, { ai_score: false });
    await assert.rejects(say(s, { ai_score: true }, first), refused("changed"));
    assert.equal((await choices(s)).ai_score, false);
  });

  test("舊分頁：別的分頁同意、又被負責人撤回，看到的值一樣是「不同意」，送出仍被擋下；本來沒同意的登記撤回後也一樣", async () => {
    const s = await ready();
    await say(s, { transcript: false });
    const old = await look(s);
    await say(s, { transcript: true });
    for (const item of ["transcript", "keep"]) await run(s.lead, (q) => c.withdrawFor(q, s.id, item));
    assert.equal((await look(s)).transcript.granted, old.transcript.granted, "只比是或否看不出來");
    for (const item of ["transcript", "keep"] as const) await assert.rejects(say(s, { [item]: true }, old), refused("changed"), item);
    assert.deepEqual(await choices(s), { transcript: false, ai_score: null, keep: false });
    await say(s, { transcript: true, keep: true }); // 重新整理、看過之後可以再同意
    assert.deepEqual(await choices(s), { transcript: true, ai_score: null, keep: true });
  });

  test("撤回不管畫面多舊都照做", async () => {
    const s = await ready(), first = await look(s);
    await say(s, { transcript: true }, first);
    await say(s, { transcript: false }, first);
    assert.equal((await choices(s)).transcript, false);
  });

  test("只是發布新版，原本的同意照舊；產生新版的連結後舊同意失效，要在新連結重新選；舊連結能撤回、不能新增", async () => {
    const s = await ready();
    await say(s, { transcript: true, ai_score: true });
    const two = await f.notice(s.tenant, "第二版告知");
    assert.deepEqual([(await choices(s)).transcript, await counts(s.id, "transcript")], [true, true], "只發布，還沒給他新的連結");
    const fresh = await f.link(s.tenant, s.id, two);
    assert.deepEqual([await counts(s.id, "transcript"), await counts(s.id, "ai_score")], [false, false]);
    for (const link of [fresh, s]) assert.equal((await look(link)).transcript.current, false, "兩個連結都不能當成已經同意");
    assert.equal((await see(s.lead, s.id)).consents.transcript.current, false, "負責人也看得出不算數");

    // 舊連結：還看得到、撤得掉、提得了要求，不能新增同意
    for (const item of ["transcript", "keep"] as const) await assert.rejects(say(s, { [item]: true }), refused("old_notice"), item);
    const before = await look(fresh);
    await say(s, { ai_score: false });
    assert.equal((await see(s.lead, s.id)).consents.ai_score.granted, false);
    await anon((q) => c.submitRequest(q, s.token, "review", "請人工覆核"));
    assert.equal(await count("requests", s.id), 1);

    // 新連結：同一個「是」也要真的記一筆；在舊連結撤回之後，還沒重新整理的新頁不能把它變回同意
    await assert.rejects(say(fresh, { ai_score: true }, before), refused("changed"));
    await say(fresh, { transcript: true }, before);
    assert.deepEqual([await counts(s.id, "transcript"), await counts(s.id, "ai_score")], [true, false]);
    const x = (await see(s.lead, s.id)).consents.transcript;
    assert.deepEqual([x.granted, x.current, x.notice_version], [true, true, 2]);
  });

  test("項目或答案不對：擋下，整批都不算", async () => {
    const s = await ready();
    for (const bad of [{ item: "video", granted: true, seen: null }, { item: "keep", granted: "on", seen: null }, { item: "keep", seen: null }, { item: "keep", granted: true }, { item: "keep", granted: true, seen: "亂打" }])
      await assert.rejects(anon((q) => c.answer(q, s.token, [{ item: "transcript", granted: true, seen: null }, bad as unknown as c.Answer])), explained, JSON.stringify(bad));
    assert.equal(await count("consents", s.id), 0);
  });

  test("公司停權：同一張表單裡沒變的項目不擋撤回；要新增同意時說得出原因；仍可提要求", async () => {
    const s = await ready();
    await say(s, { transcript: true, ai_score: true });
    await sys("update iv.tenants set status = 'suspended' where id = $1", [s.tenant]);
    await say(s, { transcript: true, ai_score: false });
    assert.deepEqual(await choices(s), { transcript: true, ai_score: false, keep: null });
    await assert.rejects(say(s, { keep: true }), refused("company_suspended"));
    await anon((q) => c.submitRequest(q, s.token, "review", "請人工覆核"));
    assert.equal(await count("requests", s.id), 1);
  });

  test("結案或停用：不能產生連結、不能新增同意，說得出原因；連結照常打得開，能撤回、能提要求；留用的同意還算數", async () => {
    const s = await ready();
    for (const status of ["closed", "disabled"]) {
      await sys("update iv.candidates set status = 'active' where id = $1", [s.id]);
      await say(s, { transcript: true, ai_score: false, keep: true });
      await sys("update iv.candidates set status = $2 where id = $1", [s.id, status]);
      const links = await count("invites", s.id);
      await assert.rejects(run(s.lead, (q) => c.createInvite(q, s.lead, s.id)), refused("candidate_closed"), status);
      await assert.rejects(say(s, { ai_score: true }), refused("candidate_closed"), status);
      assert.deepEqual([await count("invites", s.id), (await choices(s)).ai_score, await counts(s.id, "keep")], [links, false, true], status);
      await say(s, { transcript: false });
      await run(s.lead, (q) => c.withdrawFor(q, s.id, "keep"));
      await anon((q) => c.submitRequest(q, s.token, "correct", `${status} 之後的要求`));
      assert.deepEqual(await choices(s), { transcript: false, ai_score: false, keep: false }, status);
    }
    assert.equal(await count("requests", s.id), 2);
  });

  test("一個連結只碰得到自己那一位", async () => {
    const s = await ready();
    const other = await f.candidate(s.tenant, s.job, "陳範例", "chen@example.com");
    await say(s, { transcript: true });
    await anon((q) => c.submitRequest(q, s.token, "correct", "日期有誤"));
    assert.deepEqual([await count("consents", other), await count("requests", other)], [0, 0]);
    const { token } = await f.link(s.tenant, other, s.notice);
    const v = (await anon((q) => c.visit(q, token)))!;
    assert.deepEqual([v.name, v.choices.transcript.id, v.requests], ["陳範例", null, []]);
  });
});

test("負責人代為登記撤回：撤得掉、重複登記不出錯；沒同意過的不會變成同意；沒有代為同意的路", async () => {
  const s = await ready();
  await f.consent(s.tenant, s.id, s.notice, "ai_score");
  await f.revoke(s.invite);
  for (let i = 0; i < 2; i++) await run(s.lead, (q) => c.withdrawFor(q, s.id, "ai_score"));
  await run(s.lead, (q) => c.withdrawFor(q, s.id, "keep"));
  await assert.rejects(run(s.lead, (q) => c.withdrawFor(q, s.id, "video")), refused("bad_item"));
  // 用負責人的登入去答應徵者的同意，也不行
  await assert.rejects(run(s.lead, (q) => c.answer(q, s.id, [{ item: "keep", granted: true, seen: null }])), refused("bad_invite"));
  const x = (await see(s.lead, s.id)).consents;
  assert.equal(x.ai_score.granted, false);
  assert.notEqual(x.keep.granted, true);
  const none = await f.candidate(s.tenant, s.job, "陳範例", "chen@example.com");
  await assert.rejects(run(s.lead, (q) => c.withdrawFor(q, none, "keep")), hidden, "從來沒有連結，就沒有同意可撤");
});

describe("更正與人工覆核", () => {
  const ask = (s: Ready, kind: unknown, body: unknown) => anon((q) => c.submitRequest(q, s.token, kind, body));
  const mine = async (s: Ready) => (await anon((q) => c.visit(q, s.token)))!.requests;
  const reply = (who: c.Staff, id: string, seen: string | null, result: unknown) => run(who, (q) => c.handleRequest(q, who, id, seen, result));

  test("應徵者提出，負責人處理並寫結果，應徵者用同一連結看得到", async () => {
    const s = await ready();
    await ask(s, "correct", " 任職到 2023 年 6 月 ");
    await ask(s, "review", "請人工覆核");
    // 兩筆可能在同一毫秒，先後不固定
    assert.deepEqual((await mine(s)).sort((a, b) => a.kind.localeCompare(b.kind)), [{ kind: "correct", body: "任職到 2023 年 6 月", result: null }, { kind: "review", body: "請人工覆核", result: null }]);
    const first = (await see(s.lead, s.id)).requests.find((r) => r.kind === "correct")!;
    assert.deepEqual([first.result, first.handled_by], [null, null]);
    await reply(s.lead, first.id, null, "已更正");
    assert.equal((await mine(s)).find((r) => r.kind === "correct")!.result, "已更正");
    assert.equal((await mine(s)).find((r) => r.kind === "review")!.result, null);
    assert.ok((await see(s.lead, s.id)).requests.find((r) => r.id === first.id)!.handled_by);
  });

  test("連點與重送同一份要求只算一筆；處理完後可以再提", async () => {
    const s = await ready();
    const ids = [...await Promise.all([ask(s, "review", "請人工覆核"), ask(s, "review", "請人工覆核")]), await ask(s, "review", " 請人工覆核\n")];
    assert.equal(new Set(ids).size, 1);
    assert.equal((await see(s.lead, s.id)).requests[0]!.id, ids[0]);
    assert.equal((await mine(s)).length, 1);
    await ask(s, "correct", "請人工覆核");
    assert.equal((await mine(s)).length, 2, "種類不同是另一件事");
    await reply(s.lead, (await see(s.lead, s.id)).requests.find((r) => r.kind === "review")!.id, null, "已由人覆核");
    await ask(s, "review", "請人工覆核");
    assert.equal((await mine(s)).length, 3);
  });

  test("空白、太長、種類不對：說得出原因；20 筆未處理時也是", async () => {
    const s = await ready();
    for (const [kind, body] of [["review", ""], ["review", "　\n "], ["review", "字".repeat(4001)], ["erase", "刪掉"], ["delete", "字".repeat(4001)], [null, "內容"]]) await assert.rejects(ask(s, kind, body), explained, `${kind}`);
    assert.equal(await count("requests", s.id), 0);
    for (let i = 0; i < 20; i++) await f.add("requests", { tenant_id: s.tenant, candidate_id: s.id, kind: "correct", body: `第 ${i} 項` });
    await assert.rejects(ask(s, "correct", "第 20 項"), refused("too_many_requests"));
    await ask(s, "correct", "第 3 項"); // 重送已經收到的，不算錯
    assert.equal(await count("requests", s.id), 20);
  });

  test("要求刪除：可以不寫內容，重送只有一筆，20 筆滿了也送得出去；只是要求，資料還在，負責人處理後看得到結果", async () => {
    const s = await ready();
    for (let i = 0; i < 20; i++) await f.add("requests", { tenant_id: s.tenant, candidate_id: s.id, kind: "correct", body: `第 ${i} 項` });
    const id = await ask(s, "delete", "");
    for (const body of ["", undefined, null, " \n", "請刪除我的資料"]) assert.equal(await ask(s, "delete", body), id);
    const seen = (await see(s.lead, s.id)).requests.filter((r) => r.kind === "delete");
    assert.deepEqual(seen.map((r) => [r.id, r.result]), [[id, null]]);
    assert.match((await see(s.lead, s.id)).resume.body, /星河超商/, "不會自動刪");
    await assert.rejects(reply(s.lead, id, null, ""), explained);
    await reply(s.lead, id, null, "將在 7 天內刪除");
    assert.deepEqual((await mine(s)).filter((r) => r.kind === "delete").map((r) => r.result), ["將在 7 天內刪除"]);
    assert.notEqual(await ask(s, "delete", ""), id, "處理過之後可以再提");
  });

  test("處理結果不能空白；兩位負責人同時處理，後寫的不蓋掉先寫的；看過之後可以修正", async () => {
    const s = await ready();
    await sys("update iv.memberships set can_hire = true where tenant_id = $1 and account_id = $2", [s.tenant, s.onJob.me]);
    await run(s.lead, (q) => h.assign(q, s.tenant, s.job, s.onJob.me, true));
    await ask(s, "review", "請人工覆核");
    const { id } = (await see(s.lead, s.id)).requests[0]!;
    for (const bad of ["", " 　", "字".repeat(4001), null]) await assert.rejects(reply(s.lead, id, null, bad), explained);
    await reply(s.lead, id, null, "已由人覆核");
    await assert.rejects(reply(s.onJob, id, null, "另一種說法"), refused("changed"));
    assert.equal((await mine(s))[0]!.result, "已由人覆核");
    await reply(s.onJob, id, "已由人覆核", "已由人覆核，評分不變");
    assert.equal((await mine(s))[0]!.result, "已由人覆核，評分不變");
  });
});

test("三項都不同意：連結照常可用，能提要求，也能開始手動面試（IV3）", async () => {
  const s = await ready();
  await anon((q) => c.answer(q, s.token, c.ITEMS.map((item) => ({ item, granted: false, seen: null }))));
  assert.ok(await anon((q) => c.visit(q, s.token)));
  await anon((q) => c.submitRequest(q, s.token, "correct", "日期有誤"));
  assert.equal((await see(s.lead, s.id)).status, "active");
  const standard = (await f.add("standards", { tenant_id: s.tenant, job_id: s.job, version: 1 })).id as string;
  for (let i = 1; i <= 4; i++) await f.add("skills", { tenant_id: s.tenant, standard_id: standard, name: `能力${i}`, questions: ["請舉一個實例"], levels: ["一", "二", "三", "四", "五"], position: i });
  await sys("update iv.standards set status = 'final' where id = $1", [standard]);
  const interview = (await f.add("interviews", { tenant_id: s.tenant, candidate_id: s.id, standard_id: standard, mode: "manual" })).id as string;
  assert.ok((await run(s.iv, (q) => q("select iv.start_interview($1, 'manual') as at", [interview])))[0]!.at);
});
