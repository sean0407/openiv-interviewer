// 驗收 IV9：決定只能由負責人本人送出、一定有理由；可以改，舊的都留著。約定在 tests/decisions-kit.ts。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { localDb, type Db, type Query, type Row } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import type { Staff } from "../core/scores.ts";
import { CODES, decisionKit, WHY } from "./decisions-kit.ts";
import { done, LIMIT, refused } from "./scores-kit.ts";

let on: Db;
before(async () => { on = await localDb(); });
after(() => on?.end());
const k = decisionKit(() => on);
const strip = (r: Row) => [r.decided_by, r.decision, r.reason];
/** 被資料庫的規則擋下，不是欄位打錯。 */
const blocked = async (p: Promise<unknown>, what: string, codes = ["42501", "P0001", "23503", "23505", "23514", "23502"]) => {
  const e = await p.then(() => null, (e) => e as { code?: string; message: string });
  assert.ok(e, `${what}：寫進去了`);
  assert.ok(codes.includes(e.code!), `${what}：${e.code} ${e.message}`);
};

describe("做決定", () => {
  test("負責人選了、寫了理由：存下是誰、何時、什麼、為什麼；稽核有紀錄但沒有理由的內容", LIMIT, async () => {
    const r = await k.ready(), start = Date.now();
    assert.deepEqual((await k.history(r.lead, r)).decisions, []);
    const x = await k.decide(r, r.lead, { decision: "hire" });
    assert.deepEqual([x.decision, x.reason, x.by, x.previous_id], ["hire", WHY, "負責人", null]);
    assert.ok(x.at instanceof Date && Math.abs(x.at.getTime() - start) < 60_000);
    assert.deepEqual((await k.rows(r.candidate)).map(strip), [[r.lead.me, "hire", WHY]]);
    const h = await k.history(r.lead, r);
    assert.deepEqual(h, { id: r.candidate, name: "林測試", status: "active", job: { id: r.job, title: "門市主管" }, locked: false, decisions: [x] });
    const log = await k.sys("select actor, detail from iv.audit where action = 'decisions.insert' and target = $1", [x.id]);
    assert.deepEqual(log.map((l) => l.actor), [r.lead.me]);
    assert.ok(!JSON.stringify(log).includes(WHY));
  });

  test("改決定：另一位負責人也能改；舊的原樣留著，看得出改前改後", LIMIT, async () => {
    const r = await k.ready(), second = await k.person(r, "第二位負責人", true);
    const a = await k.decide(r, r.lead, { decision: "again" });
    const b = await k.decide(r, second, { decision: "no", reason: "再談之後，盤點說不出做法。" });
    const c = await k.decide(r, r.lead, { decision: "hire", reason: "補充的實例很完整。" });
    assert.deepEqual((await k.history(second, r)).decisions, [c, b, a]);
    assert.deepEqual([a, b, c].map((x) => [x.by, x.previous_id]), [["負責人", null], ["第二位負責人", a.id], ["負責人", b.id]]);
    // 只改理由也是一筆
    const again = await k.decide(r, r.lead, { decision: "hire", reason: "補充的實例很完整，薪資也談好了。" });
    assert.equal(again.previous_id, c.id);
    assert.equal((await k.rows(r.candidate)).length, 4);
  });

  test("沒選、亂填、沒有像樣的理由：拒絕，什麼都不寫", LIMIT, async () => {
    const r = await k.ready();
    for (const decision of [undefined, null, "", "maybe", "HIRE", " hire", ["hire"], { hire: 1 }, 1, true]) await refused(k.decide(r, r.lead, { decision }), ["bad_decision"], JSON.stringify(decision));
    for (const reason of [undefined, null, "", "四個字喔", "　　 \n\t  ", "好 　 \u200b 的", "。。。。。。", "?!?!?!", "\u200b\u200d\u2060\ufeff\u200b\u200b", "好".repeat(4001), ["理由理由理由"], 12345]) await refused(k.decide(r, r.lead, { reason }), ["bad_reason"], JSON.stringify(reason)?.slice(0, 40));
    assert.equal((await k.rows(r.candidate)).length, 0);
    await k.decide(r, r.lead, { reason: "五個字剛好" });
    const long = "好".repeat(3999) + "😀";
    assert.equal((await k.decide(r, r.lead, { reason: long })).reason, long);
  });

  test("看到的不是最後一筆：拒絕，不會蓋掉別人剛做的決定", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c), other = await k.interview(c), theirs = await k.decide(other, r.lead);
    for (const seen of [undefined, "", "x", randomUUID(), theirs.id]) await refused(k.decide(r, r.lead, { seen }), ["changed"], `還沒有決定：${seen}`);
    const a = await k.decide(r, r.lead), b = await k.decide(r, r.lead, { decision: "no" });
    for (const seen of [undefined, null, "x", a.id, theirs.id, [b.id]]) await refused(k.decide(r, r.lead, { decision: "hire", seen }), ["changed"], `已有決定：${seen}`);
    assert.equal((await k.rows(r.candidate)).length, 2);
  });

  test("沒收到回覆又重送同一份：回同一筆，不多寫；別人送同樣內容算另一筆", LIMIT, async () => {
    const r = await k.ready(), second = await k.person(r, "第二位負責人", true);
    const a = await k.decide(r, r.lead, { seen: null });
    assert.deepEqual(await k.decide(r, r.lead, { seen: null }), a);
    assert.equal((await k.rows(r.candidate)).length, 1);
    for (const x of [{ decision: "no" }, { reason: `${WHY}補充` }]) await refused(k.decide(r, r.lead, { ...x, seen: null }), ["changed"], "內容不同不是重送");
    await refused(k.decide(r, second, { seen: null }), ["changed"]);
    const b = await k.decide(r, second);
    assert.equal(b.previous_id, a.id);
    await refused(k.decide(r, r.lead, { seen: null }), ["changed"], "後面已經有別人的決定");
    await refused(k.decide(r, r.lead, { seen: a.id }), ["changed"], "最後一筆是別人寫的");
    // 回覆還沒到就結案了：那一筆早就寫進去
    await k.sys("update iv.candidates set status = 'closed' where id = $1", [r.candidate]);
    assert.deepEqual(await k.decide(r, second, { seen: a.id }), b);
    assert.equal((await k.rows(r.candidate)).length, 2);
  });

  test("看過最後一筆再送同樣的內容：是新的一筆；這一筆也可以重送", LIMIT, async () => {
    const r = await k.ready(), a = await k.decide(r, r.lead, { seen: null }), b = await k.decide(r, r.lead, { seen: a.id });
    assert.deepEqual([b.id === a.id, b.previous_id, b.decision, b.reason], [false, a.id, a.decision, a.reason]);
    assert.deepEqual(await k.decide(r, r.lead, { seen: a.id }), b);
    await refused(k.decide(r, r.lead, { seen: null }), ["changed"], "隔了一筆不是重送");
    assert.deepEqual((await k.history(r.lead, r)).decisions, [b, a]);
  });
});

describe("誰能決定", () => {
  test("不是這個職缺的負責人：看不到也不能決定，和不存在的分不出來", LIMIT, async () => {
    const r = await k.ready(), far = await k.ready(), off = await k.person(r, "沒有招募權限的負責人", true);
    await k.sys("update iv.memberships set can_hire = false where account_id = $1", [off.me]);
    done(await k.submit(r, r.iv));
    await k.decide(r, r.lead);
    const strangers: [string, Staff][] = [["交完分的面試官", r.iv], ["面試官", r.peer], ["別的職缺的負責人", r.other], ["管理員", r.admin], ["收回招募權限的", off], ["別家負責人", far.lead],
      ["別家的人換成這家", { me: far.lead.me, tenant: r.tenant }], ["這家的人換成別家", { me: r.lead.me, tenant: far.tenant }]];
    for (const [name, who] of strangers) {
      await refused(k.history(who, r), ["not_found"], name);
      for (const seen of [null, await k.last(r)]) await refused(k.decide(r, who, { decision: "hire", seen }), ["not_found"], name);
    }
    for (const candidate of [randomUUID(), far.candidate, "", "x' or 1=1", null, undefined, [r.candidate], { id: r.candidate }]) {
      await refused(k.decide(r, r.lead, { candidate, seen: null }), ["not_found"], String(candidate));
      await refused(k.history(r.lead, { candidate: candidate as string }), ["not_found"], String(candidate));
    }
    assert.equal((await k.rows(r.candidate)).length, 1);
    assert.equal((await k.rows(far.candidate)).length, 0);
  });

  test("公司停用後不能決定", LIMIT, async () => {
    const r = await k.ready();
    await k.decide(r, r.lead);
    await k.sys("update iv.tenants set status = 'suspended' where id = $1", [r.tenant]);
    await refused(k.decide(r, r.lead, { decision: "no" }), ["not_found"]);
    assert.equal((await k.rows(r.candidate)).length, 1);
  });

  test("已結案或停用的應徵者：不能再決定，紀錄還看得到", LIMIT, async () => {
    const c = await k.company();
    for (const status of ["closed", "disabled"]) {
      const r = await k.interview(c), a = await k.decide(r, r.lead);
      await k.sys("update iv.candidates set status = $2 where id = $1", [r.candidate, status]);
      await refused(k.decide(r, r.lead, { decision: "no" }), ["candidate_closed"], status);
      assert.deepEqual((await k.history(r.lead, r)).decisions, [a]);
    }
  });

  test("負責人自己還沒交分：看不到決定，也看不出有沒有；不能決定。交完才行", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.lead, c.iv] }), second = await k.person(c, "第二位負責人", true);
    const before = await k.history(r.lead, r);
    assert.deepEqual([before.locked, before.decisions], [true, []]);
    const a = await k.decide(r, second, { decision: "no", reason: "三位面試官都說經驗不足。" });
    assert.deepEqual(await k.history(r.lead, r), before);
    for (const seen of [null, a.id, randomUUID()]) await refused(k.decide(r, r.lead, { seen }), ["own_scores_first"]);
    done(await k.submit(r, r.lead));
    assert.deepEqual((await k.history(r.lead, r)).decisions, [a]);
    assert.equal((await k.decide(r, r.lead)).previous_id, a.id);
    // 還沒開始的下一場沒有分數可看，不算欠
    await k.another(r, r, "planned");
    assert.equal((await k.history(r.lead, r)).locked, false);
  });

  test("每個拒絕的原因都有給人看的句子", () => {
    for (const code of CODES) assert.match(MESSAGES[code] ?? "", /[一-鿿]/, code);
    assert.match(MESSAGES.bad_reason!, /5 個字/);
    assert.match(MESSAGES.candidate_closed!, /決定/);
  });
});

describe("資料庫自己擋", () => {
  const asOwner = (who: Staff | null, f: (q: Query) => Promise<unknown>) => on.tx(async (q) => {
    if (who) await q("select set_config('app.me', $1, true), set_config('app.tenant', $2, true)", [who.me, who.tenant]);
    return f(q);
  });

  test("只有負責人本人從網站寫得進去：排程、匯入、腳本的身分都不行，填了負責人的帳號也不行", LIMIT, async () => {
    const r = await k.ready(), far = await k.ready();
    done(await k.submit(r, r.iv));
    await blocked(asOwner(null, (q) => k.insert(q, r, r.lead)), "擁有者，沒有身分");
    await blocked(asOwner(r.lead, (q) => k.insert(q, r, r.lead)), "擁有者，填了負責人的帳號");
    await blocked(k.run({ me: null, tenant: null }, (q) => k.insert(q, r, r.lead)), "網站，沒有登入");
    await blocked(k.run({ me: null, tenant: r.tenant }, (q) => k.insert(q, r, r.lead)), "網站，只有公司");
    for (const who of [r.iv, r.peer, r.admin, r.other, far.lead]) {
      await blocked(k.run(who, (q) => k.insert(q, r, who)), "不是負責人");
      await blocked(k.run(who, (q) => k.insert(q, r, r.lead)), "冒負責人的名");
    }
    await blocked(k.run(r.lead, (q) => k.insert(q, r, r.iv)), "負責人冒別人的名");
    assert.equal((await k.run(r.lead, (q) => k.insert(q, r, r.lead))).length, 1);
  });

  test("一定接在最後一筆後面；時間由資料庫給；存了就不能改、不能刪", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c), other = await k.interview(c);
    const put = (previous: string | null, at = r) => k.run(r.lead, (q) => k.insert(q, at, r.lead, { previous }));
    const [a] = await put(null), [theirs] = await put(null, other), [b] = await put(a!.id);
    assert.ok(b!.at > a!.at);
    for (const previous of [null, a!.id, theirs!.id, randomUUID()]) await blocked(put(previous), `接在 ${previous}`);
    await blocked(k.run(r.lead, (q) => q("insert into iv.decisions (tenant_id, candidate_id, decided_by, decision, reason, previous_id, at) values ($1, $2, $3, 'no', $4, $5, '2020-01-01')", [r.tenant, r.candidate, r.lead.me, WHY, b!.id])), "自己填時間", ["42501"]);
    for (const [what, sql] of [["改決定", "update iv.decisions set decision = 'hire' where candidate_id = $1"], ["改理由", "update iv.decisions set reason = '事後改寫的理由' where candidate_id = $1"], ["拆開", "update iv.decisions set previous_id = null where candidate_id = $1"], ["刪", "delete from iv.decisions where candidate_id = $1"]] as const) {
      await blocked(k.run(r.lead, (q) => q(sql, [r.candidate])), `網站${what}`);
      await blocked(k.sys(sql, [r.candidate]), `擁有者${what}`);
    }
    assert.deepEqual((await k.rows(r.candidate)).map((x) => x.id), [a!.id, b!.id]);
  });

  test("還沒交分的負責人：直接查表也看不到決定、寫不進去", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.lead] }), second = await k.person(c, "第二位負責人", true);
    const [a] = await k.run(second, (q) => k.insert(q, r, second));
    const look = () => k.run(r.lead, (q) => q("select id from iv.decisions where candidate_id = $1", [r.candidate]));
    assert.deepEqual(await look(), []);
    assert.equal(await k.run(r.lead, (q) => k.insert(q, r, r.lead, { previous: a!.id })).then(() => "ok", codeOf), "own_scores_first");
    done(await k.submit(r, r.lead));
    assert.deepEqual(await look(), [{ id: a!.id }]);
  });

  test("刪除應徵者時，改過好幾次的決定也一起刪掉", LIMIT, async () => {
    const r = await k.ready();
    for (const decision of ["again", "no", "hire"]) await k.decide(r, r.lead, { decision });
    await k.run(r.lead, (q) => q("delete from iv.candidates where id = $1", [r.candidate]));
    assert.deepEqual(await k.rows(r.candidate), []);
  });

  /** 只裝到 0008 之前的資料庫。結束要 close。 */
  async function older() {
    const folder = join(import.meta.dirname, "../db"), files = readdirSync(folder).filter((f) => /^\d+_.*\.sql$/.test(f)).sort(), at = files.findIndex((f) => f.startsWith("0008_"));
    assert.ok(at > 0, "還沒有 db/0008_*.sql");
    const { PGlite } = await import("@electric-sql/pglite");
    const lite = await PGlite.create();
    const old: Db = { tx: (run) => lite.transaction((t) => run(async (sql, params) => (await t.query<Row>(sql, params as any[])).rows)) as Promise<any>, end: async () => {} };
    const apply = (name: string) => lite.transaction(async (t) => { await t.exec(readFileSync(join(folder, name), "utf8")); });
    for (const name of files.slice(0, at)) await apply(name);
    return { o: decisionKit(() => old), apply, name: files[at]!, rest: files.slice(at), close: () => lite.close() };
  }

  test("既有的決定照先後接起來，之後還能再改；升級不多寫稽核", LIMIT, async () => {
    const { o, apply, rest, close } = await older();
    try {
      const r = await o.ready(), alone = await o.interview(r);
      const put = (x: typeof r, decision: string) => o.run(r.lead, (q) => q("insert into iv.decisions (tenant_id, candidate_id, decided_by, decision, reason) values ($1, $2, $3, $4, $5)", [r.tenant, x.candidate, r.lead.me, decision, WHY]));
      for (const x of ["again", "no", "hire"]) await put(r, x);
      await put(alone, "no");
      const audit = () => o.sys("select count(*)::int as n from iv.audit"), before = await audit(), kept = await o.rows(r.candidate);
      for (const name of rest) await apply(name);
      assert.deepEqual(await audit(), before);
      assert.deepEqual(await o.rows(r.candidate), kept);
      const chain = await o.sys("select id, previous_id from iv.decisions where candidate_id = $1 order by at, id", [r.candidate]);
      assert.deepEqual(chain.map((x) => x.previous_id), [null, chain[0]!.id, chain[1]!.id]);
      await blocked(o.run(r.lead, (q) => o.insert(q, r, r.lead, { previous: null })), "分岔");
      await o.run(r.lead, (q) => o.insert(q, r, r.lead, { previous: chain[2]!.id }));
      await blocked(o.sys("update iv.decisions set decision = 'no'"), "升級後還是不能改");
    } finally {
      await close();
    }
  });

  test("0008 套用、回復、再套用：決定都在，中間做的也接得上，規則和第一次套用一樣", LIMIT, async () => {
    const { o, apply, name, close } = await older();
    try {
      // 規則的全部樣子：函式、誰看得到、限制、觸發器、欄位、權限
      const rules = () => o.sys(`select 'f' as kind, proname::text as name, pg_get_functiondef(oid) || coalesce(proacl::text, '') as what from pg_proc where pronamespace = 'iv'::regnamespace
        union all select 'p', policyname::text, concat_ws(' ', cmd, roles, permissive, qual, with_check) from pg_policies where schemaname = 'iv' and tablename = 'decisions'
        union all select 'c', conname::text, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'iv.decisions'::regclass
        union all select 't', tgname::text, tgenabled::text || pg_get_triggerdef(oid) from pg_trigger where tgrelid = 'iv.decisions'::regclass and not tgisinternal
        union all select 'a', attname::text, concat_ws(' ', atttypid::regtype, attnotnull, attacl) from pg_attribute where attrelid = 'iv.decisions'::regclass and attnum > 0 and not attisdropped order by 1, 2, 3`);
      const audit = () => o.sys("select count(*)::int as n from iv.audit"), r = await o.ready(), other = await o.interview(r);
      const pause = () => new Promise((ok) => setTimeout(ok, 5)); // 本機資料庫的時間只到毫秒，太近會分不出先後
      const old = (x: typeof r, decision: string) => o.run(r.lead, (q) => q("insert into iv.decisions (tenant_id, candidate_id, decided_by, decision, reason) values ($1, $2, $3, $4, $5) returning id", [r.tenant, x.candidate, r.lead.me, decision, WHY]));
      const chain = async () => (await o.sys("select id, previous_id from iv.decisions where candidate_id = $1 order by at, id", [r.candidate])).map((x) => [x.id, x.previous_id]);

      const before = await rules();
      await apply(name);
      const first = await rules(), ids: string[] = [];
      for (const decision of ["again", "no", "hire"]) { ids.push((await o.run(r.lead, (q) => o.insert(q, r, r.lead, { decision, previous: ids.at(-1) ?? null })))[0]!.id); await pause(); }
      const kept = await o.rows(r.candidate), logged = await audit();

      await apply(`rollback/${name}`);
      assert.deepEqual(await rules(), before, "回復後和套用前一樣");
      assert.deepEqual(await o.rows(r.candidate), kept);
      assert.deepEqual(await audit(), logged);
      ids.push((await old(r, "no"))[0]!.id);
      await old(other, "again");
      const all = await o.rows(r.candidate), then = await audit();

      await apply(name);
      assert.deepEqual(await rules(), first, "再套用後和第一次一樣");
      assert.deepEqual(await o.rows(r.candidate), all);
      assert.deepEqual(await audit(), then);
      assert.deepEqual(await chain(), ids.map((id, i) => [id, ids[i - 1] ?? null]));
      await blocked(o.run(r.lead, (q) => o.insert(q, r, r.lead, { previous: ids[0]! })), "分岔");
      assert.equal((await o.run(r.lead, (q) => o.insert(q, r, r.lead, { previous: ids.at(-1)! }))).length, 1);
    } finally {
      await close();
    }
  });
});
