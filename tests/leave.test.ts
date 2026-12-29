// 公司停止使用：匯出整家公司、要求刪除、取消、到期真的刪（高風險：個資、刪除、多公司隔離）。約定見 CONTRACT.md「公司停止使用」與 tests/leave-kit.ts。真的同時在 tests/leave-parallel.test.ts。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { exportFile } from "../core/closing.ts";
import { as, localDb, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import * as l from "../core/leave.ts";
import { FRESH, isFresh, open, seal, type Session } from "../core/token.ts";
import { csv, FORMULA, KINDS } from "./closing-kit.ts";
import { COMPANY, DOWN, KEY, leaveKit, LEFT, NOBODY, script, UP } from "./leave-kit.ts";
import { LIMIT, refused } from "./scores-kit.ts";
import { taxId } from "./signup-kit.ts";

let on: Db;
const fake = globalThis as unknown as { leaveCookie?: string; ivDb?: Promise<Db>; ivJob?: Promise<Db> };
before(async () => { on = await localDb(); fake.ivDb = Promise.resolve(on); });
after(() => on?.end());
const k = leaveKit(() => on);
const outcome = (p: Promise<unknown>) => p.then(() => "ok", codeOf);
const ask = (x: Parameters<typeof k.asks>[0], who?: Who, name?: unknown) => k.asks(x, who, ...(name === undefined ? [] : [name] as const));
const view = (who: Who) => k.run(who, l.view), cancel = (who: Who) => k.run(who, l.cancel);
const make = (x: { name: string }, who: Who, name: unknown = x.name) => k.run(who, (q) => l.makeExport(q, name));
const part = (who: Who, id: unknown, n: unknown) => k.run(who, (q) => l.exportPart(q, id, n));
const waiting = (x: { tenant: string }) => k.sys("select * from iv.leavings where tenant_id = $1 and canceled_at is null and done_at is null", [x.tenant]);
const begin = (who: Who, id: string, mode = "room") => k.run(who, (q) => q("select iv.start_interview($1, $2)", [id, mode]));

describe("誰能做", () => {
  test("只有啟用中的公司管理員：負責人、面試官、已離職的管理員、別家公司的管理員、沒有身分的都不行，也看不到", LIMIT, async () => {
    const x = await k.small(), other = await k.small(), gone = await k.addAdmin(x, "離職的管理員", false);
    const mine = await make(x, x.admin);
    const no: [string, Who][] = [["負責人", x.lead], ["面試官", x.iv], ["離職管理員", gone], ["別家的管理員", { me: other.admin.me, tenant: x.tenant }], ["沒有身分", NOBODY], ["只有公司", { me: null, tenant: x.tenant }], ["只有人", { me: x.admin.me, tenant: null }]];
    for (const [what, who] of no) {
      assert.equal(await view(who), null, what);
      await refused(ask(x, who), ["forbidden"], what);
      await refused(make(x, who), ["forbidden"], what);
      await refused(part(who, mine.id, 1), ["forbidden"], what);
    }
    assert.deepEqual(await waiting(x), []);
    await ask(x);
    for (const [what, who] of no) { await refused(cancel(who), ["forbidden"], what); assert.equal(await view(who), null, what); }
    assert.equal((await waiting(x)).length, 1);
    // 要求之後才被停用或拿掉管理員的，也不能再動
    await k.sys("update iv.memberships set is_admin = false where tenant_id = $1 and account_id = $2", [x.tenant, x.admin.me]);
    await refused(cancel(x.admin), ["forbidden"]); await refused(part(x.admin, mine.id, 1), ["forbidden"]);
    await cancel(x.second);
  });

  test("兩家都是管理員：在哪一家做，就只動那一家", LIMIT, async () => {
    const a = await k.small(), b = await k.small();
    await k.f.add("memberships", { tenant_id: b.tenant, account_id: a.admin.me, email: "both@leave.test", name: "兩家的管理員", is_admin: true });
    const was = await k.all(b.tenant);
    await ask(a);
    assert.equal((await view({ me: a.admin.me, tenant: b.tenant }))!.due_at, null);
    await refused(cancel({ me: a.admin.me, tenant: b.tenant }), ["leave_none"]);
    await refused(ask({ ...a, name: a.name }, { me: a.admin.me, tenant: b.tenant }), ["bad_company_name"], "輸入另一家的名稱");
    const e = await make(a, a.admin);
    await refused(part({ me: a.admin.me, tenant: b.tenant }, e.id, 1), ["not_found"], "拿別家的編號");
    assert.deepEqual(await k.all(b.tenant), was);
  });

  test("網站身分碰不到兩張內部表，也不能自己改公司狀態、叫刪除；排程身分只能叫兩個函式", LIMIT, async () => {
    const x = await k.small();
    await ask(x);
    for (const sql of ["select 1 from iv.leavings", "select 1 from iv.leave_exports", "delete from iv.leavings", "update iv.leavings set due_at = now()", "insert into iv.leavings (tenant_id, due_at) values (iv.tenant(), now())", "update iv.leave_exports set expires_at = 'infinity'",
      "update iv.tenants set status = 'deleting'", "update iv.tenants set status = 'active'", "select * from iv.leave_run()", `select iv.leave_purge('${x.tenant}', 1)`, `select iv.leave_company('${x.tenant}')`, `select iv.leave_person('${x.tenant}', '${x.meet.candidate}', '${x.admin.me}')`, `select iv.tax_mark('1', '${KEY}')`, `select iv.leave_stuck('${x.tenant}')`])
      assert.equal(await outcome(k.run(x.admin, (q) => q(sql))), "forbidden", sql);
    const can = await k.sys("select p.proname from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.prorettype <> 'trigger'::regtype and has_function_privilege('iv_job', p.oid, 'execute') order by 1");
    assert.deepEqual(can.map((r) => r.proname), ["closing_run", "leave_run", "role_mail_all", "role_mail_sent"]);
    for (const t of ["leavings", "leave_exports", "tenants", "audit"]) assert.equal(await outcome(k.job().tx((q) => q(`select 1 from iv.${t}`))), "forbidden", t);
  });
});

describe("要求刪除與取消", () => {
  test("公司名稱要一字不差；同時只有一個；7 天後到期；每一位管理員都看得到誰提出、哪天刪", LIMIT, async () => {
    const x = await k.small(), other = await k.small();
    for (const wrong of ["", " ", x.name.slice(1), `${x.name}。`, x.name.replace("測試", "測 試"), other.name, null, undefined, 5, {}]) await refused(k.asks(x, x.admin, wrong ?? null), ["bad_company_name"], String(wrong));
    assert.deepEqual(await waiting(x), []);
    await refused(k.asks(x, x.admin, x.name, null), ["unavailable"], "沒有密鑰");
    for (const key of ["", "k".repeat(31)]) await refused(k.run(x.admin, (q) => q("select iv.leave_ask($1, $2)", [x.name, key])), ["refused"], "密鑰太短");
    const due = await k.asks(x, x.admin, `  ${x.name} `);
    const [row] = await waiting(x);
    assert.equal(due.getTime(), row!.due_at.getTime());
    assert.equal(due.getTime() - row!.asked_at.getTime(), 7 * 86400_000);
    assert.ok(Math.abs(row!.asked_at.getTime() - Date.now()) < 600_000);
    await refused(ask(x), ["leave_asked"]); await refused(ask(x, x.second), ["leave_asked"]);
    for (const who of [x.admin, x.second]) {
      const v = (await view(who))!;
      assert.deepEqual([v.asked_name, v.due_at!.getTime(), v.status, v.stuck], ["管理員", due.getTime(), "active", []]);
    }
    assert.deepEqual([(await view(x.admin))!.credits, (await view(x.admin))!.people, (await view(x.admin))!.backup_days], [10, 1, 23]);
    assert.equal((await view(other.admin))!.due_at, null);
  });

  test("任何一位管理員都能取消，取消後恢復正常，也能再要求；沒有要求時說沒有；取消的那一次不留比對值", LIMIT, async () => {
    const x = await k.small();
    await refused(cancel(x.admin), ["leave_none"]);
    await ask(x);
    await cancel(x.second);
    const [row] = await k.sys("select * from iv.leavings where tenant_id = $1", [x.tenant]);
    assert.deepEqual([row!.canceled_by, row!.mark, row!.done_at], [x.second.me, null, null]);
    await refused(cancel(x.admin), ["leave_none"]);
    await begin(x.iv, x.meet.id);
    await ask(x);
    assert.equal((await waiting(x)).length, 1);
    await k.sys("update iv.leavings set asked_at = asked_at - interval '8 days', due_at = due_at - interval '8 days' where canceled_at is not null");
    assert.equal((await k.once()).deleted, 0, "取消過的那一次到期了也不算");
    assert.equal(await k.status(x), "active");
  });

  test("等待時：不能開始新的面試（連手動），不能買場次；已經開始的照常，看資料與匯出照常；別家不受影響", LIMIT, async () => {
    const x = await k.small(), other = await k.small(), live = await k.interview(x, { status: "planned" }), more = await k.interview(x, { status: "planned" });
    await begin(x.iv, live.id);
    await ask(x);
    for (const mode of ["room", "call", "manual"]) await refused(begin(x.iv, more.id, mode), ["company_leaving"], mode);
    assert.equal((await k.sys("select status from iv.interviews where id = $1", [more.id]))[0]!.status, "planned");
    await begin(x.iv, live.id); // 沒收到回覆再按一次，不能變成錯誤
    await k.run(x.iv, (q) => q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, gen_random_uuid(), 'candidate', '一句', 0, 1)", [x.tenant, live.id]));
    await refused(k.buy(x, { status: "pending", bill: null }), ["company_leaving"], "下單");
    assert.equal((await k.run(x.lead, (q) => q("select 1 from iv.candidates"))).length, 3);
    assert.equal((await make(x, x.admin)).parts, 2);
    await begin(other.iv, other.meet.id); await k.buy(other, { status: "pending", bill: null });
    await cancel(x.admin);
    await begin(x.iv, more.id); await k.buy(x, { status: "pending", bill: null });
  });

  test("到期後只要還沒真的開始刪，還是可以取消；開始刪了就不行，也進不來了", LIMIT, async () => {
    const x = await k.small(), y = await k.small();
    for (const c of [x, y]) { await ask(c); await k.due(c); }
    await cancel(x.second);
    await k.interview(y); await k.interview(y);
    const got = await k.once(1);
    assert.deepEqual([got.deleted, got.more, await k.status(x), await k.status(y)], [0, true, "active", "deleting"]);
    await refused(cancel(y.admin), ["leave_started"]);
    assert.equal(await view(y.admin), null);
    for (const go of [ask(y), make(y, y.admin)]) await refused(go, ["forbidden"]);
    assert.deepEqual(await k.run(y.admin, (q) => q("select * from iv.my_tenants()")), []);
    assert.deepEqual((await k.run(y.lead, (q) => q("select 1 from iv.candidates"))), [], "刪到一半，誰都看不到剩下的");
    for (const to of ["active", "suspended"]) await refused(k.sys("update iv.tenants set status = $2 where id = $1", [y.tenant, to]), ["company_deleted"], "營運也不能恢復");
    await l.sweep(k.job(), null);
    assert.equal(await k.status(y), "deleted");
    for (const sql of ["update iv.tenants set status = 'active' where id = $1", "update iv.tenants set name = 'x' where id = $1", "delete from iv.tenants where id = $1"]) await refused(k.sys(sql, [y.tenant]), ["company_deleted"], sql);
    await refused(cancel(y.admin), ["forbidden"]);
  });

  test("公司被停權：一般登入照舊不行；從停止使用登入只有管理員可以，看得到、能匯出、能要求刪除，其他都看不到", LIMIT, async () => {
    const x = await k.small(), other = await k.small();
    const mail = async (who: { me: string }) => (await k.sys("select email from iv.accounts where id = $1", [who.me]))[0]!.email as string;
    const inn = async (who: { me: string }, leave: boolean, sub = `sub-${who.me}`) => { const email = await mail(who); return as(NOBODY, (q) => l.signIn(q, email, sub, leave), on); };
    assert.equal(await inn(x.lead, true), x.lead.me, "沒停權的照一般登入");
    await k.sys("update iv.tenants set status = 'suspended' where id = $1", [x.tenant]);
    assert.equal(await inn(x.admin, false), null);
    assert.equal(await inn(x.admin, true), x.admin.me);
    for (const who of [x.lead, x.iv]) assert.equal(await inn(who, true), null, "不是管理員");
    await refused(inn(x.admin, true, "sub-別人"), ["rebind"], "換了一個 Google 帳號");
    await k.sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [x.tenant, x.second.me]);
    assert.equal(await inn(x.second, true), null, "離職的管理員");
    assert.deepEqual(await k.run(x.admin, (q) => q("select tenant_id, status from iv.leave_companies()")), [{ tenant_id: x.tenant, status: "suspended" }]);
    for (const t of ["tenants", "memberships", "jobs", "candidates", "lines", "audit"]) assert.deepEqual(await k.run(x.admin, (q) => q(`select 1 from iv.${t}`)), [], t);
    assert.equal((await view(x.admin))!.status, "suspended");
    const e = await make(x, x.admin);
    assert.ok((await part(x.admin, e.id, 2)).body.includes("林測試"));
    await ask(x); await cancel(x.admin); await ask(x); await k.due(x);
    await l.sweep(k.job(), null);
    assert.deepEqual([await k.status(x), await k.status(other)], ["deleted", "active"]);
  });
});

describe("匯出", () => {
  test("第 1 份是公司，後面是應徵者；內容齊全、欄位一致，沒有別家公司、沒有密鑰、連結與內部編號", LIMIT, async () => {
    const x = await k.full(), y = await k.full(), e = await make(x, x.admin), day = (await k.sys("select to_char(now() at time zone 'Asia/Taipei', 'YYYY-MM-DD') as d"))[0]!.d;
    assert.equal(e.parts, 2);
    const files = [await part(x.admin, e.id, 1), await part(x.admin, e.id, "2")], [co, people] = files.map((f) => csv(f.body));
    for (const [i, f] of files.entries()) { assert.equal(f.name, `公司資料-${day}-第${i + 1}份-共2份.csv`); assert.equal(f.type, "text/csv; charset=utf-8"); }
    for (const rows of [co!, people!]) { assert.deepEqual(rows[0], l.COLUMNS); for (const r of rows) assert.equal(r.length, 10); }
    assert.deepEqual(l.COLUMNS, ["職缺", "應徵者編號", "應徵者", "類別", "時間", "面試", "項目", "人", "分數", "內容"]);
    assert.deepEqual([...new Set(co!.slice(1).map((r) => r[3]))].sort(), [...COMPANY].sort());
    assert.deepEqual([...new Set(people!.slice(1).map((r) => r[3]))].sort(), [...KINDS].sort());
    const all = files.map((f) => f.body).join("\n"), t = x.tag;
    for (const has of [x.name, x.tax, `${t}管理員`, `${t}離職管理員`, `admin-${t.slice(1)}@leave.test`, `${t}門市主管`, `${t}會計`, `${t}職缺內容`, `能做好顧客應對${t}`, "我們會用你的資料安排面試。", `${t}抬頭`, `${t}應徵者`, `person-${t.slice(1)}@`, `${t}履歷`, `${t}第1句`, `${t}要求`, `${t}理由4`, `${t}機器1`, `${t}決定的理由`, `${t}結案的人`]) assert.ok(all.includes(has), `少了 ${has}`);
    assert.ok(!all.includes(y.tag) && !all.includes(y.tag.slice(1)) && !all.includes("隔壁"), "有別家公司的資料");
    const secrets = await k.sys(`select x::text as v from (select token_hash from iv.invites union all select token_hash from iv.devices union all select google_sub from iv.accounts union all select ecpay_no from iv.pay_orders union all select barcode from iv.pay_orders
      union all select relate_no from iv.pay_invoices union all select id::text from iv.candidates union all select id::text from iv.accounts union all select id::text from iv.interviews union all select id::text from iv.tenants union all select id::text from iv.jobs) u(x) where x is not null`);
    for (const { v } of secrets) assert.ok(!all.includes(v), `不該有 ${v}`);
    assert.doesNotMatch(all, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i);
    for (const f of files) assert.ok(!f.name.includes(t), "檔名不能有公司名稱");
  });

  test("公式、換行、雙引號與太長的字：每一格都和公司留存檔一樣處理，切開的接回來一字不少", LIMIT, async () => {
    const x = await k.small(), bad = ["=1+1", "＋cmd", "\t=1", "\u200b@x", "a\"b,c\r\nd"];
    for (const [i, name] of bad.entries()) await k.sys("insert into iv.candidates (tenant_id, job_id, name, email) values ($1, $2, $3, $4)", [x.tenant, x.job, name, `bad${i}@example.com`]);
    await k.sys("update iv.memberships set name = '=HYPERLINK(1)' where tenant_id = $1 and account_id = $2", [x.tenant, x.iv.me]);
    const long = "履".repeat(39_000);
    await k.f.add("resumes", { tenant_id: x.tenant, candidate_id: x.meet.candidate, body: long });
    await k.sys("update iv.jobs set title = '-職缺' where id = $1", [x.job]);
    const e = await make(x, x.admin), one = csv((await part(x.admin, e.id, 1)).body), two = csv((await part(x.admin, e.id, 2)).body);
    for (const r of [...one, ...two]) for (const c of r) { assert.ok(!FORMULA.test(c), JSON.stringify(c.slice(0, 20))); assert.ok(c.length <= 30_000); }
    assert.ok(one.some((r) => r[7] === "'=HYPERLINK(1)") && two.some((r) => r[0] === "'-職缺"));
    for (const name of bad) assert.ok(two.some((r) => r[2] === (FORMULA.test(name) ? `'${name}` : name)), name);
    const pieces = two.filter((r) => r[3] === "履歷");
    assert.equal(pieces.length, 2); assert.equal(pieces.map((r) => r[9]).join(""), long);
  });

  test("一份最多 50 位、內容太多就提早換一份；每個人剛好出現一次；之後新增或刪掉的不會讓後面幾份錯開", LIMIT, async () => {
    const x = await k.small();
    await k.sys("insert into iv.candidates (tenant_id, job_id, name, email, created_at) select $1, $2, '人' || n, 'p@example.com', now() + make_interval(secs => n) from generate_series(1, 104) n", [x.tenant, x.job]);
    const e = await make(x, x.admin);
    assert.equal(e.parts, 4, "1 份公司＋105 位分 3 份");
    const [gone] = await k.sys("select id from iv.candidates where tenant_id = $1 and name = '人60'", [x.tenant]);
    await k.sys("delete from iv.candidates where id = $1", [gone!.id]);
    await k.f.candidate(x.tenant, x.job, "後來的人");
    const who: string[][] = [];
    for (let n = 2; n <= e.parts; n++) who.push(csv((await part(x.admin, e.id, n)).body).slice(1).filter((r) => r[6] === "姓名").map((r) => r[2]!));
    assert.deepEqual(who.map((w) => w.length), [50, 49, 5]);
    assert.deepEqual(who.flat().sort(), ["林測試", ...Array.from({ length: 104 }, (_, i) => `人${i + 1}`).filter((n) => n !== "人60")].sort());
    assert.match((await part(x.admin, e.id, 4)).name, /第4份-共4份/);
    // 一個字 3 bytes，每人約 120 KB：放不進同一份
    await k.sys("insert into iv.resumes (tenant_id, candidate_id, body) select $1, id, repeat('字', 40000) from iv.candidates where tenant_id = $1 and name like '人%'", [x.tenant]);
    const big = await make(x, x.admin);
    let seen = 0;
    for (let n = 2; n <= big.parts; n++) { const f = await part(x.admin, big.id, n); assert.ok(Buffer.byteLength(f.body) < 3_100_000, `第 ${n} 份太大`); seen += csv(f.body).filter((r) => r[6] === "姓名").length; }
    assert.ok(big.parts > 4); assert.equal(seen, 105);
    // 雙引號在檔案裡會變兩個
    await k.sys("update iv.resumes set body = repeat('\"', 40000) where tenant_id = $1", [x.tenant]);
    const quoted = await make(x, x.admin);
    for (let n = 2; n <= quoted.parts; n++) assert.ok(Buffer.byteLength((await part(x.admin, quoted.id, n)).body) < 3_100_000, `雙引號的第 ${n} 份太大`);
  });

  test("同名的人用編號分得開；已停用的只說停用；自己還欠分的不給分數、AI 分數與決定", LIMIT, async () => {
    const x = await k.small(), a = await k.interview(x, { name: "同名", team: [x.iv, x.admin] }), b = await k.interview(x, { name: "同名" }), off = await k.interview(x, { name: "停用的人" });
    for (const r of [a, b]) { await k.put(r, x.iv, [3, 4, 2, 5], true, "別人的理由"); await k.putAi(r); }
    await k.shut(x.lead, [off]); await k.aged(off, 40); await k.daily();
    const read = async () => csv((await part(x.admin, (await make(x, x.admin)).id, 2)).body);
    const rows = await read(), of = (name: string) => rows.filter((r) => r[2] === name);
    assert.equal(new Set(of("同名").map((r) => r[1])).size, 2);
    assert.ok(!rows.some((r) => r.join().includes("停用的人")), "停用的人不能出現姓名");
    assert.equal(rows.filter((r) => /已停用/.test(r[9]!)).length, 1);
    const [first, second] = [...new Set(of("同名").map((r) => r[1]))].map((n) => of("同名").filter((r) => r[1] === n));
    assert.ok(!first!.some((r) => ["評分", "AI 評分", "決定"].includes(r[3]!)), "欠分的人看到了別人的分數");
    assert.ok(first!.some((r) => r[3] === "說明" && /還沒交出/.test(r[9]!)));
    assert.equal(second!.filter((r) => r[3] === "評分").length, 4);
    await k.put(a, x.admin, [1, 1, 1, 1]);
    assert.equal((await read()).filter((r) => r[3] === "評分").length, 12);
  });

  test("只有申請的那一位能下載、24 小時失效、份數亂填沒有；名稱要對；每次產生與下載都記稽核，稽核沒有個資", LIMIT, async () => {
    const x = await k.small();
    for (const wrong of ["", "別的公司", null]) await refused(make(x, x.admin, wrong), ["bad_company_name"]);
    const from = (await k.log(x.tenant)).length, e = await make(x, x.admin);
    await part(x.admin, e.id, 1); await part(x.admin, e.id, 2);
    for (const n of [0, 3, -1, 1.5, "x", null, 1e9]) await refused(part(x.admin, e.id, n), ["not_found"], String(n));
    for (const id of [randomUUID(), "亂打", null]) await refused(part(x.admin, id, 1), ["not_found"]);
    await refused(part(x.second, e.id, 1), ["not_found"], "另一位管理員要自己產生");
    assert.equal((await view(x.second))!.export_id, null);
    const v = (await view(x.admin))!;
    assert.deepEqual([v.export_id, v.export_parts, v.export_until!.getTime() - v.export_at!.getTime() <= 86400_000], [e.id, 2, true]);
    const added = (await k.log(x.tenant)).slice(from);
    assert.deepEqual(added.map((r) => [r.actor, r.action, r.detail]), [[x.admin.me, "leave_exports.insert", { changed: [] }], [x.admin.me, "leave_exports.download", { part: 1 }], [x.admin.me, "leave_exports.download", { part: 2 }]], "被拒絕的不記");
    await k.sys("update iv.leave_exports set made_at = made_at - interval '25 hours', expires_at = expires_at - interval '25 hours' where id = $1", [e.id]);
    await refused(part(x.admin, e.id, 1), ["export_expired"]);
    assert.equal((await view(x.admin))!.export_id, null);
    const fresh = await make(x, x.admin);
    await k.once();
    assert.deepEqual((await k.sys("select id from iv.leave_exports where tenant_id = $1", [x.tenant])).map((r) => r.id), [fresh.id], "過期的由排程清掉");
  });
});

describe("匯出的大小與重新產生", () => {
  const TOP = 3_100_000, size = (f: { body: string }) => Buffer.byteLength(f.body);
  const all = async (who: Who, e: { id: string; parts: number }, from = 1) => { const out = []; for (let n = from; n <= e.parts; n++) out.push(await part(who, e.id, n)); return out; };
  const slow = { timeout: 240_000 };

  test("評分、AI 理由、決定、要求都算進大小：每一份都在 3 MB 左右以下，一個人都沒少", slow, async () => {
    const x = await k.small(), much = "字".repeat(3900);
    for (let i = 0; i < 24; i++) {
      const r = await k.interview(x, { name: `多${i}` });
      await k.put(r, x.iv, [3, 4, 2, 5], true, much); await k.putAi(r, [5, 4, 3, 2], much);
      for (let n = 0; n < 6; n++) await k.f.add("requests", { tenant_id: x.tenant, candidate_id: r.candidate, kind: "correct", body: "問".repeat(4000), result: "回".repeat(4000), handled_by: x.lead.me });
    }
    const e = await make(x, x.admin), files = await all(x.admin, e, 2);
    assert.ok(files.length >= 2, "沒有分開");
    for (const [i, f] of files.entries()) assert.ok(size(f) < TOP, `第 ${i + 2} 份 ${size(f)}`);
    const rows = files.flatMap((f) => csv(f.body).slice(1));
    assert.equal(rows.filter((r) => r[6] === "姓名").length, 25); assert.equal(rows.filter((r) => r[3] === "評分").length, 96);
  });

  test("一位應徵者自己就超過：分成好幾份，順序不變、一列都不少不重複，每份都看得出是誰；內容變了要重新產生，不會默默少一段", slow, async () => {
    const x = await k.small(), says = Array.from({ length: 180 }, (_, i) => ["candidate", `${i}#`.padEnd(9900, "話")] as never);
    const big = await k.interview(x, { name: "話很多的人", talk: says }), after = await k.interview(x, { name: "後面的人" });
    await k.putAi(after); await k.sys("update iv.candidates set created_at = now() + interval '1 hour' where id = $1", [after.candidate]);
    const e = await make(x, x.admin), files = await all(x.admin, e, 2), rows = files.map((f) => csv(f.body).slice(1));
    for (const [i, f] of files.entries()) assert.ok(size(f) < TOP, `第 ${i + 2} 份 ${size(f)}`);
    const mine = rows.map((r) => r.filter((c) => c[2] === "話很多的人")).filter((r) => r.length);
    assert.ok(mine.length >= 2, "沒有分開");
    assert.deepEqual(mine.flat().filter((r) => r[3] === "逐字稿").map((r) => r[9]), says.map((s) => s[1]));
    for (const r of mine) assert.ok(r.some((c) => c[6] === "姓名") && r.some((c) => c[6] === "Email"));
    const numbers = [...new Map(rows.flat().map((r) => [r[2], r[1]])).values()];
    assert.deepEqual(numbers.map(Number).sort(), [1, 2, 3], "分成好幾份不能多佔編號");
    await k.f.add("requests", { tenant_id: x.tenant, candidate_id: big.candidate, kind: "correct", body: "後來的要求" });
    const from = (await k.log(x.tenant)).length;
    const got = await Promise.all(Array.from({ length: e.parts }, (_, i) => outcome(part(x.admin, e.id, i + 1))));
    assert.equal(got.filter((c) => c === "export_changed").length, mine.length, got.join()); assert.equal(got.filter((c) => c === "ok").length, e.parts - mine.length);
    assert.equal((await k.log(x.tenant)).length - from, e.parts - mine.length, "被拒絕的不記");
    assert.match(MESSAGES.export_changed!, /重新產生/);
    const again = await make(x, x.admin);
    assert.ok((await all(x.admin, again, 2)).some((f) => f.body.includes("後來的要求")));
    // 刪掉的人不會再出現，也不擋其他份
    await k.sys("delete from iv.candidates where id = $1", [big.candidate]);
    assert.ok(!(await all(x.admin, again)).some((f) => f.body.includes("話很多的人")));
  });

  test("公司的部分太大也分份：每個職缺、每項能力剛好一次；後面接著是應徵者", slow, async () => {
    const x = await k.small(), t = { tenant_id: x.tenant };
    await k.run(x.lead, (q) => q("insert into iv.jobs (id, tenant_id, title, description, created_by) select gen_random_uuid(), $1, '職缺' || n, repeat('說', 19000), $2 from generate_series(1, 70) n", [x.tenant, x.lead.me]));
    const [job] = await k.sys("select id from iv.jobs where tenant_id = $1 and title = '職缺3'", [x.tenant]), std = (await k.f.add("standards", { ...t, job_id: job!.id, version: 1 })).id;
    for (let i = 1; i <= 12; i++) await k.f.add("skills", { ...t, standard_id: std, name: `能力之${i}。`, description: "明".repeat(4000), questions: ["問".repeat(4900)], levels: ["1", "2", "3", "4", "級".repeat(4900)], position: i });
    const e = await make(x, x.admin), files = await all(x.admin, e), rows = files.map((f) => csv(f.body).slice(1));
    for (const [i, f] of files.entries()) assert.ok(size(f) < TOP, `第 ${i + 1} 份 ${size(f)}`);
    const v = (await k.run(x.admin, (q) => q("select export_parts, export_company from iv.leave_view()")))[0]!;
    assert.ok(v.export_company >= 2, "公司沒有分開"); assert.equal(v.export_parts, e.parts); assert.equal(e.parts, v.export_company + 1);
    const co = rows.slice(0, v.export_company).flat();
    assert.deepEqual(co.filter((r) => r[3] === "職缺" && /^說+$/.test(r[9]!)).map((r) => r[0]).sort(), Array.from({ length: 70 }, (_, i) => `職缺${i + 1}`).sort());
    const titles = co.filter((r) => r[3] === "職缺").map((r) => r[0]);
    assert.deepEqual([titles.length, new Set(titles).size], [72, 72], "能力超過 5 項的職缺也只能有一列");
    for (let i = 1; i <= 12; i++) assert.equal(co.filter((r) => r[3] === "評分標準" && r[6]!.endsWith(`能力之${i}。`)).length, 1, `能力 ${i}`);
    assert.deepEqual([...new Set(co.map((r) => r[3]))].filter((c) => !COMPANY.includes(c!)), []);
    assert.equal(co.filter((r) => r[3] === "公司").length, 2 * v.export_company, "每一份都看得出是哪一家");
    assert.ok(rows.at(-1)!.some((r) => r[2] === "林測試"));
  });

  test("產生之後才變得很大：說要重新產生，不送出平台收不了的檔", slow, async () => {
    const x = await k.small(), e = await make(x, x.admin);
    await k.interview(x, { name: "別人" });
    await k.sys("insert into iv.requests (tenant_id, candidate_id, kind, body, result, handled_by) select $1, $2, 'correct', repeat('字', 4000), repeat('字', 4000), $3 from generate_series(1, 190)", [x.tenant, x.meet.candidate, x.lead.me]);
    await refused(part(x.admin, e.id, 2), ["export_changed"]);
    for (const f of await all(x.admin, await make(x, x.admin))) assert.ok(size(f) < TOP);
  });

  test("大小看真的寫出來的：已停用、自己還欠分的人原始資料再大也下載得到，不會每次都說要重新產生", slow, async () => {
    const x = await k.small(), says = (n: number) => Array.from({ length: n }, () => ["candidate", "話".repeat(9900)] as never), much = "字".repeat(3900);
    const off = await k.interview(x, { name: "停用而且話很多", talk: says(160) });
    await k.shut(x.lead, [off]); await k.aged(off, 40); await k.daily();
    if (!(await k.counts(x.tenant)).lines) assert.fail("停用的人逐字稿應該還在");
    const owed = await k.interview(x, { name: "欠分的人", team: [x.iv, x.admin], talk: says(70) });
    await k.put(owed, x.iv, [3, 4, 2, 5], true, much); await k.putAi(owed, [5, 4, 3, 2], much);
    // 決定平常只有負責人能寫；這裡只要原始資料夠大
    await k.sys("alter table iv.decisions disable trigger check_decision");
    try { await k.sys("with g as materialized (select n, gen_random_uuid() as id from generate_series(1, 260) n) insert into iv.decisions (id, tenant_id, candidate_id, decided_by, decision, reason, previous_id) select id, $1, $2, $3, 'again', $4, lag(id) over (order by n) from g", [x.tenant, owed.candidate, x.lead.me, much]); }
    finally { await k.sys("alter table iv.decisions enable trigger check_decision"); }
    for (const again of [1, 2]) {
      const files = await all(x.admin, await make(x, x.admin), 2);
      assert.ok(files.every((f) => size(f) < TOP), `第 ${again} 次`);
      const rows = files.flatMap((f) => csv(f.body).slice(1));
      assert.equal(rows.filter((r) => /已停用/.test(r[9]!)).length, 1);
      assert.equal(rows.filter((r) => r[2] === "欠分的人" && r[3] === "逐字稿").length, 70);
      assert.equal(rows.filter((r) => r[3] === "決定").length, 0);
      assert.equal(new Set(rows.map((r) => r[1])).size, 3, "一個人都不能少");
    }
  });

  test("同一位應徵者有好幾場：評分與 AI 評分的順序固定，重新產生的內容一樣", LIMIT, async () => {
    const x = await k.small(), r = await k.interview(x, { name: "面試兩場" }), t = { tenant_id: x.tenant }, skill = r.skills[0]!;
    const [std] = await k.sys("select standard_id as id from iv.interviews where id = $1", [r.id]);
    const ids: string[] = Array.from({ length: 12 }, () => randomUUID()).sort();
    for (const id of [...ids].reverse()) {
      await k.f.add("interviews", { ...t, id, candidate_id: r.candidate, standard_id: std!.id, mode: "room", status: "ended", started_at: new Date(Date.now() - 60_000), ended_at: new Date() });
      await k.f.add("scores", { ...t, interview_id: id, account_id: x.iv.me, skill_id: skill, score: 3, reason: id, submitted_at: new Date() });
      await k.f.add("ai_scores", { ...t, interview_id: id, skill_id: skill, standard_id: std!.id, reason: id, model: "test" });
    }
    const [{ x: v } = {} as never] = await k.sys("select iv.leave_person($1, $2, $3) as x", [x.tenant, r.candidate, x.admin.me]) as { x: Record<string, { of: string }[]> }[];
    for (const what of ["scores", "ai"]) assert.deepEqual(v![what]!.map((s) => s.of).filter((id) => ids.includes(id)), ids, what);
  });

  test("重新產生之後，前一次的每一份都不能再下載，也不記成下載過；新的可以；另一位管理員的不受影響", LIMIT, async () => {
    const x = await k.small(), theirs = await make(x, x.second), first = await make(x, x.admin);
    await part(x.admin, first.id, 1);
    const again = await make(x, x.admin), from = (await k.log(x.tenant)).length;
    for (const n of [1, 2]) await refused(part(x.admin, first.id, n), ["not_found"], `前一次的第 ${n} 份`);
    assert.equal((await k.log(x.tenant)).length, from);
    assert.equal((await view(x.admin))!.export_id, again.id);
    for (const n of [1, 2]) assert.ok((await part(x.admin, again.id, n)).body.length > 0);
    assert.ok((await part(x.second, theirs.id, 2)).body.length > 0);
  });

  test("線上會議：匯出和公司留存檔逐列相同，有第幾版線上說明；刪除後同意、方式、換方式的時間都不剩", LIMIT, async () => {
    const x = await k.small(), r = await k.interview(x, { status: "planned", consent: ["transcript", "ai_score", "call"], name: "線上的人", email: `call-${randomUUID()}@leave.test` });
    const say = (text: string, way: string) => k.run(x.iv, (q) => q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms, way) values ($1, $2, gen_random_uuid(), 'candidate', $3, 0, 1, $4)", [x.tenant, r.id, text, way]));
    await begin(x.iv, r.id, "call"); await say("線上說的", "call");
    await begin(x.iv, r.id, "room"); await say("當面說的", "room");
    await k.f.consent(r.tenant, r.candidate, r.notice, "call", false);
    assert.ok((await k.sys("select call_until from iv.interviews where id = $1", [r.id]))[0]!.call_until, "換方式的時間有記");
    const e = await make(x, x.admin), mine = csv((await part(x.admin, e.id, 2)).body).filter((c) => c[2] === "線上的人").map((c) => c.slice(3));
    const one = csv((await k.run(x.lead, (q) => exportFile(q, r.candidate, "company"))).body).slice(1);
    assert.deepEqual(mine, one);
    assert.deepEqual(mine.filter((c) => c[3] === "線上面試轉成文字").map((c) => c[6]), ["同意（第 1 版告知、第 1 版線上面試說明）", "不同意（第 1 版告知）"]);
    await ask(x); await k.due(x);
    assert.deepEqual(await l.sweep(k.job(), null), { deleted: 1, waiting: 0, failed: 0, done: true });
    const left = await k.counts(x.tenant);
    assert.deepEqual(Object.keys(left).filter((t) => left[t]! > 0 && !LEFT.includes(t)), []);
    assert.deepEqual(await k.where([r.id, r.candidate, "線上說的", "當面說的"]), []);
    assert.deepEqual((await k.log(x.tenant)).map((a) => a.action), ["tenants.purge"], "線上同意的稽核也不留");
  });

  test("自己還欠分：每一項能力都交了才算，和評分頁同一個條件；只交幾項的看不到別人的", LIMIT, async () => {
    const x = await k.small(), r = await k.interview(x, { name: "欠一項", team: [x.iv, x.admin] }), t = { tenant_id: x.tenant, interview_id: r.id, account_id: x.admin.me };
    await k.put(r, x.iv, [3, 4, 2, 5], true, "別人的理由"); await k.putAi(r);
    const read = async () => csv((await part(x.admin, (await make(x, x.admin)).id, 2)).body).filter((c) => c[2] === "欠一項" && ["評分", "AI 評分"].includes(c[3]!)).length;
    const blind = async () => (await k.run(x.admin, (q) => q("select iv.owes_scores($1) as yes", [r.candidate])))[0]!.yes;
    for (const [i, skill] of r.skills.entries()) {
      assert.deepEqual([await blind(), await read()], [true, 0], `交了 ${i} 項`);
      await k.f.add("scores", { ...t, skill_id: skill, score: 3, reason: "", submitted_at: new Date() });
    }
    assert.equal(await blind(), false); assert.equal(await read(), 12);
  });
});

describe("真的刪", () => {
  test("還沒到期不動；到期後每一張表都沒有殘留，全資料庫找不到人；付款與發票留下但沒有人；別家公司一個字都沒變", { timeout: 120_000 }, async () => {
    const x = await k.full(), y = await k.full();
    const before = await k.counts(x.tenant);
    assert.deepEqual(Object.keys(before).filter((t) => before[t] === 0), [], "有表沒有假資料：新加的表要在 tests/leave-kit.ts 的 full() 補一列，並在 iv.leave_purge 決定刪不刪");
    const was = { y: await k.all(y.tenant), next: await k.all(x.elsewhere.tenant), order: (await k.sys("select * from iv.pay_orders where id = $1", [x.order]))[0]!, bill: (await k.sys("select * from iv.pay_invoices where order_id = $1", [x.order]))[0]! };
    await ask(x);
    assert.deepEqual(await l.sweep(k.job(), null), { deleted: 0, waiting: 0, failed: 0, done: true });
    assert.ok((await k.counts(x.tenant)).lines! > 0);
    await k.due(x);
    assert.deepEqual(await l.sweep(k.job(), null), { deleted: 1, waiting: 0, failed: 0, done: true });
    await k.wiped(x);
    assert.deepEqual(await k.log(x.tenant), [{ actor: null, action: "tenants.purge", target: x.tenant, detail: {} }]);
    const [t] = await k.sys("select * from iv.tenants where id = $1", [x.tenant]);
    assert.deepEqual([t!.name, t!.tax_id, t!.status, t!.pay_checks], ["已刪除的公司", null, "deleted", []]);
    const left = await k.sys("select * from iv.leavings where tenant_id = $1", [x.tenant]);
    assert.equal(left.length, 1); assert.deepEqual([left[0]!.asked_by, left[0]!.canceled_by, left[0]!.done_at instanceof Date], [null, null, true]);
    // 作帳要用的一個都沒少；和人有關的都拿掉
    const now = (await k.sys("select * from iv.pay_orders where id = $1", [x.order]))[0]!;
    assert.deepEqual({ ...now, created_by: 0, barcode: 0, closings: 0 }, { ...was.order, created_by: 0, barcode: 0, closings: 0 });
    assert.deepEqual([now.created_by, now.barcode, now.closings], [null, null, [{ at: "2026-01-01", result: "issued" }]]);
    assert.deepEqual((await k.sys("select * from iv.pay_invoices where order_id = $1", [x.order]))[0], was.bill);
    // 帳號：還在別家的留著，其他的刪掉
    assert.deepEqual((await k.sys("select id from iv.accounts where id = any($1)", [x.accounts])).map((r) => r.id), [x.iv.me]);
    assert.deepEqual({ y: await k.all(y.tenant), next: await k.all(x.elsewhere.tenant) }, { y: was.y, next: was.next });
    assert.deepEqual(await l.sweep(k.job(), null), { deleted: 0, waiting: 0, failed: 0, done: true }, "再跑一次什麼都不做");
    assert.equal((await k.log(x.tenant)).length, 1);
  });

  test("分批：每次一批，中間停下來再叫會接著做；多家一家一家來", { timeout: 120_000 }, async () => {
    const x = await k.full(), y = await k.small();
    for (let i = 0; i < 3; i++) await k.interview(x.c, { name: `${x.tag}多的${i}` });
    await ask(x); await ask(y); await k.due(x); await k.due(y);
    const seen: number[] = [];
    let total = 0, last = { more: true, deleted: 0 };
    for (let i = 0; last.more; i++) { assert.ok(i < 20, "停不下來"); last = await k.once(2); total += last.deleted; seen.push((await k.counts(x.tenant)).candidates!); }
    assert.equal(total, 2);
    assert.deepEqual([...new Set(seen)], [...new Set(seen)].sort((a, b) => b - a));
    assert.ok([...new Set(seen)].length >= 3, `不是分批：${seen}`);
    await k.wiped(x); assert.equal(await k.status(y), "deleted");
    for (const bad of [0, -1, 1001, null]) await refused(k.job().tx((q) => q("select * from iv.leave_run($1)", [bad])), ["refused"], String(bad));
  });

  test("稽核、逐字稿很多：分批刪，每一批都有上限；稽核最後才刪，全部刪完才算完成，只留一筆", { timeout: 180_000 }, async () => {
    const x = await k.small(), r = await k.interview(x, { name: "話很多的人", talk: [["candidate", "第一句"]] as never });
    await k.sys("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) select $1, $2, gen_random_uuid(), 'candidate', '一句', n, n from generate_series(1, 2500) n", [x.tenant, r.id]);
    await k.sys("insert into iv.audit (tenant_id, actor, action, target, detail) select $1, $2, 'jobs.update', $3, '{\"changed\": []}' from generate_series(1, 5000)", [x.tenant, x.admin.me, x.job]);
    await ask(x); await k.due(x);
    const left = async () => { const n = await k.counts(x.tenant); return { lines: n.lines!, audit: n.audit!, others: Object.keys(n).filter((t) => n[t]! > 0 && !["audit", "leavings"].includes(t)).length }; };
    const done = async () => (await k.sys("select done_at from iv.leavings where tenant_id = $1", [x.tenant]))[0]!.done_at;
    let was = await left(), batches = 0, log = 0;
    for (;;) {
      const got = await k.once(1), now = await left();
      assert.equal(got.failed, 0); assert.ok(++batches < 40, "停不下來");
      assert.ok(was.lines - now.lines <= 2000, `一批刪了 ${was.lines - now.lines} 句`);
      if (now.audit < was.audit) { log++; assert.equal(now.others, 0, "稽核要最後刪"); assert.ok(was.audit - now.audit <= 2000, `一批刪了 ${was.audit - now.audit} 筆稽核`); }
      was = now;
      if (got.deleted) break;
      assert.deepEqual([got.more, await k.status(x), await done()], [true, "deleting", null], "還有剩就不能說刪完");
    }
    assert.ok(log >= 4, `稽核只分 ${log} 批`);
    assert.ok(await done()); assert.equal(await k.status(x), "deleted");
    assert.deepEqual((await k.log(x.tenant)).map((a) => [a.actor, a.action]), [[null, "tenants.purge"]]);
    assert.deepEqual((await k.once(1)).more, false);
  });

  test("付款待查、退款處理中、發票沒開好或還沒作廢：說得出原因、先不刪、不擋別家；處理完就刪", { timeout: 120_000 }, async () => {
    const cases: [string, Record<string, unknown>, l.Stuck, string][] = [
      ["付款待查", { status: "pending", bill: null }, "pending", "update iv.pay_orders set status = 'expired' where id = $1"],
      ["退款處理中", { status: "refunding", refund_at: new Date() }, "refund", "update iv.pay_orders set status = 'paid', refund_at = null where id = $1"],
      ["發票沒開好", { bill: "todo" }, "invoice", "update iv.pay_invoices set status = 'issued', number = 'ZZ00000001', issued_at = now() where order_id = $1"],
      ["退款後發票沒作廢", { status: "refunded", refunded_at: new Date() }, "invoice", "update iv.pay_invoices set status = 'void' where order_id = $1"]
    ];
    const free = await k.small(), stuck = [];
    for (const [what, more, why, fix] of cases) {
      const x = await k.small(), order = await k.buy(x, more);
      await ask(x); await k.due(x);
      assert.deepEqual((await view(x.admin))!.stuck, [why], what);
      stuck.push({ what, x, order, fix, was: await k.all(x.tenant) });
    }
    await ask(free); await k.due(free);
    assert.deepEqual(await l.sweep(k.job(), null), { deleted: 1, waiting: 4, failed: 0, done: true });
    assert.equal(await k.status(free), "deleted");
    for (const s of stuck) assert.deepEqual(await k.all(s.x.tenant), s.was, `${s.what}：一個字都不能先刪`);
    await cancel(stuck[0]!.x.second); // 卡住時過了 7 天也還能取消
    for (const s of stuck.slice(1)) {
      await k.sys(s.fix, [s.order]);
      assert.deepEqual((await view(s.x.admin))!.stuck, [], s.what);
    }
    assert.deepEqual(await l.sweep(k.job(), null), { deleted: 3, waiting: 0, failed: 0, done: true });
    assert.equal(await k.status(stuck[0]!.x), "active");
  });

  test("還有場次沒用完：等待時一場都不少；刪完後留下剩幾場，不會不見", LIMIT, async () => {
    const x = await k.small();
    await ask(x);
    assert.equal((await view(x.admin))!.credits, 10);
    assert.deepEqual((await k.sys("select kind, amount from iv.quota_ledger where tenant_id = $1", [x.tenant])), [{ kind: "trial", amount: 10 }]);
    await k.due(x); await k.interview(x, { status: "planned" });
    assert.equal((await k.once(1)).deleted, 0);
    await l.sweep(k.job(), null);
    assert.equal(await k.status(x), "deleted");
    assert.equal(Number((await k.sys("select credits_left as n from iv.leavings where tenant_id = $1", [x.tenant]))[0]!.n), 10, "場次帳刪了，剩幾場要留下來給客服");
  });

  test("一家刪不動：那一批整個退回、不擋別家、說得出有幾家；修好後再叫就刪完", { timeout: 120_000 }, async () => {
    const x = await k.small(), y = await k.small();
    for (const c of [x, y]) { await ask(c); await k.due(c); }
    await k.sys(`create function iv.test_break() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$ begin if old.tenant_id = '${x.tenant}' then raise exception 'refused'; end if; return old; end $$`);
    await k.sys("create trigger test_break before delete on iv.jobs for each row execute function iv.test_break()");
    try {
      const { leavings: _, ...was } = await k.all(x.tenant);
      assert.deepEqual(await l.sweep(k.job(), null), { deleted: 1, waiting: 0, failed: 1, done: true });
      const { leavings: [left], ...now } = await k.all(x.tenant);
      assert.deepEqual([now, await k.status(y)], [was, "deleted"], "整批退回，也不寫稽核");
      // 只留代碼：不留訊息、不留人
      assert.deepEqual([(await waiting(x))[0]!.failed_code, (await k.once()).codes], ["P0001", ["P0001"]]);
      assert.ok(!left!.includes("refused") && !left!.includes("test_break"));
    } finally {
      await k.sys("drop trigger test_break on iv.jobs"); await k.sys("drop function iv.test_break()");
    }
    assert.deepEqual(await l.sweep(k.job(), null), { deleted: 1, waiting: 0, failed: 0, done: true });
    assert.deepEqual(await k.sys("select failed_at, failed_code from iv.leavings where tenant_id = $1", [x.tenant]), [{ failed_at: null, failed_code: null }]);
    assert.deepEqual((await k.once()).codes, []);
  });

  test("排程的時間上限和收款排程一樣", async () => {
    const [mine, pay] = ["leave", "pay"].map((d) => /export const maxDuration = (\d+)/.exec(readFileSync(join(root, `app/${d}/sweep/route.ts`), "utf8"))?.[1]);
    assert.ok(pay); assert.equal(mine, pay);
  });

  test("保護沒有變鬆：沒在刪的公司，稽核、場次、定案標準、發布的告知、付款連擁有者都刪不掉，自己說的設定打不開", LIMIT, async () => {
    const x = await k.full();
    await ask(x);
    for (const t of ["audit", "quota_ledger", "standards", "skills", "notices", "pay_orders", "pay_invoices"]) {
      assert.notEqual(await outcome(on.tx(async (q) => { await q("select set_config('app.purge', 'on', true), set_config('iv.purge', 'on', true)"); await q(`delete from iv.${t} where tenant_id = $1`, [x.tenant]); })), "ok", t);
      if (!["standards", "skills", "notices"].includes(t)) assert.notEqual(await outcome(k.sys(`truncate iv.${t} cascade`)), "ok", `清空 ${t}`);
    }
    await refused(k.sys("update iv.pay_orders set created_by = null, barcode = null where id = $1", [x.order]), ["append_only"], "沒在刪就不能拿掉下單的人");
    await refused(k.sys("update iv.quota_ledger set amount = 1 where tenant_id = $1", [x.tenant]), ["audit_is_append_only"]);
    await k.sys("update iv.tenants set status = 'deleting' where id = $1", [x.tenant]);
    for (const set of ["created_by = null, barcode = null, amount = 1", "created_by = null, barcode = null, buyer_name = 'x'", "created_by = null, barcode = null, trade_no = 'X1'", "closings = '[]'"]) await refused(k.sys(`update iv.pay_orders set ${set} where id = $1`, [x.order]), ["append_only"], set);
    for (const t of ["pay_invoices", "pay_orders"]) await refused(k.sys(`delete from iv.${t} where tenant_id = $1`, [x.tenant]), ["append_only"], `刪除途中也不能刪 ${t}`);
    await refused(k.sys("update iv.audit set actor = null where tenant_id = $1", [x.tenant]), ["audit_is_append_only"]);
    await l.sweep(k.job(), null); await k.wiped(x);
  });

  test("付款保留年限：沒設定就不刪；設定了只刪已刪除公司、超過年限的；亂填就拒絕", { timeout: 120_000 }, async () => {
    const x = await k.small(), y = await k.small(), year = 365.25;
    const old = await k.buy(x, { days: 6 * year }), young = await k.buy(x, { days: 4 * year }), kept = await k.buy(y, { days: 6 * year });
    await ask(x); await k.due(x); await l.sweep(k.job(), null);
    const there = async () => (await k.sys("select id from iv.pay_orders where id = any($1)", [[old, young, kept]])).map((r) => r.id).sort();
    assert.deepEqual(await there(), [old, young, kept].sort(), "年限還沒定，一筆都不能刪");
    await l.sweep(k.job(), 5);
    assert.deepEqual(await there(), [young, kept].sort());
    assert.deepEqual((await k.sys("select 1 from iv.pay_invoices where order_id = $1", [old])), []);
    for (const bad of [0, -1, 51]) await refused(k.once(200, bad), ["refused"], String(bad));
  });
});

describe("刪了才收到的錢", () => {
  const YEAR = 365.25, FAR = new Date(Date.now() + 400 * 86400_000);
  const no = async (id: string) => (await k.sys("select trade_no from iv.pay_orders where id = $1", [id]))[0]!.trade_no as string;
  const row = async (id: string) => (await k.sys("select * from iv.pay_orders where id = $1", [id]))[0];
  let serial = 0;
  const paid = async (id: string, ecpay = `E9${++serial}`, at = new Date(), auth: string | null = "77") => (await k.sys("select iv.pay_paid($1, 2490, $2, $3, $4) as first", [await no(id), ecpay, auth, at]))[0]!.first as boolean;
  const listed = async (id: string) => (await k.sys("select kind from iv.pay_stuck(now()) where trade_no = $1", [await no(id)])).map((r) => r.kind);
  const close = async (id: string, refunded: unknown, number: string | null = null, at: Date | null = null, reason = "ecpay_checked") =>
    k.sys("select iv.pay_close_deleted($1, $2, $3, $4, $5, now())", [await no(id), refunded, number, at, reason]);
  /** 錢照實記，其他什麼都沒有；排程一件都領不到。 */
  async function bare(tenant: string, id: string) {
    const o = (await row(id))!;
    assert.deepEqual([o.status, o.gone_open], ["paid", true]); assert.ok(o.ecpay_no && o.paid_at);
    assert.deepEqual(await k.sys("select 1 from iv.quota_ledger where order_id = $1", [id]), [], "不能給場次");
    assert.deepEqual(await k.sys("select 1 from iv.pay_invoices where order_id = $1", [id]), [], "不能排發票");
    await on.tx(async (q) => {
      for (const sql of ["select order_id as id from iv.pay_invoice_next($1)", ...["refund", "pending", "late"].map((kind) => `select id from iv.pay_next($1, '${kind}')`)])
        for (let i = 0; i < 50; i++) { const [work] = await q(sql, [FAR]); if (!work?.id) break; assert.notEqual(work.id, id, sql); }
      throw new Error("不留下");
    }).catch((e: Error) => { if (e.message !== "不留下") throw e; });
    assert.deepEqual(await listed(id), ["deleted"], "要馬上列給營運，只列一次");
    assert.deepEqual((await k.log(tenant)).filter((r) => r.action !== "tenants.purge").map((r) => ({ ...r, detail: r.detail.changed.includes("gone_open") })), [{ actor: null, action: "pay_orders.update", target: id, detail: true }], "稽核只留一筆，沒有人");
  }

  for (const stage of ["刪完", "刪到一半"]) test(`${stage}才通知付款成功：錢照實記，不給場次、不開發票、不退款，馬上列給營運；重複通知只記一次；刪掉的資料不回來`, { timeout: 180_000 }, async () => {
    const x = await k.full(), other = await k.full(), id = await k.buy(x, { status: "expired", bill: null, name: `${x.tag}抬頭`, days: 6 * YEAR });
    await ask(x); await k.due(x);
    if (stage === "刪完") await l.sweep(k.job(), null);
    else { await k.once(1); assert.equal(await k.status(x), "deleting"); }
    const was = await k.all(other.tenant), same = `E9SAME${++serial}`, long = new Date(Date.now() - 6 * YEAR * 86400_000);
    assert.equal(await paid(id, same, long), true);
    for (let i = 0; i < 3; i++) assert.equal(await paid(id, same, long), false);
    await refused(paid(id, "E9OTHER"), ["pay_mismatch"]);
    assert.deepEqual(await listed(id), ["deleted"]);
    // 後面的批次、保留年限都不能把還沒處理的刪掉，連擁有者也不行
    assert.equal((await l.sweep(k.job(), 1)).failed, 0);
    assert.equal(await k.status(x), "deleted");
    await bare(x.tenant, id);
    await refused(k.sys("delete from iv.pay_orders where id = $1", [id]), ["append_only"]);
    const o = (await row(id))!; assert.deepEqual([o.created_by, o.barcode], [null, null]);
    const [t] = await k.sys("select name, tax_id, status from iv.tenants where id = $1", [x.tenant]);
    assert.deepEqual(t, { name: "已刪除的公司", tax_id: null, status: "deleted" });
    assert.deepEqual(await k.where([x.tag]), [`iv.pay_orders: ${x.tag}`], "只有發票抬頭留著");
    assert.equal((await k.counts(x.tenant)).quota_ledger, 0);
    assert.deepEqual(await k.all(other.tenant), was);
  });

  test("營運處理完就不再列：退了，或決定收下並自己開好發票；說不清楚的不收；之後照保留年限刪", { timeout: 180_000 }, async () => {
    const x = await k.small(), old = { status: "expired", bill: null, days: 6 * YEAR }, back = await k.buy(x, old), kept = await k.buy(x, old), at = new Date(Date.now() - 6 * YEAR * 86400_000), plain = await k.buy(await k.small(), {});
    await ask(x); await k.due(x); await l.sweep(k.job(), null);
    await refused(close(back, true), ["refund_state"], "還沒收到錢");
    await paid(back, "E9BACK", at, null); await paid(kept, "E9KEPT", at);
    assert.equal(await paid(back, "E9BACK", at, "78"), false); assert.equal((await row(back))!.auth_no, "78", "晚到的授權單號照樣補上");
    for (const [refunded, number, when] of [[null, null, null], [true, "AB12345678", at], [true, null, at], [false, null, null], [false, "AB12345678", null]] as const) await refused(close(back, refunded, number, when), ["pay_mismatch"]);
    for (const why of ["", " \u200b", "王小明說要退"]) await refused(close(back, true, null, null, why), ["reason_code"]);
    await refused(close(plain, true), ["refund_state"], "一般訂單不能走這條");
    await refused(k.sys("select iv.pay_close_deleted('沒有這張', true, null, null, 'other', now())"), ["not_found"]);
    assert.deepEqual([await listed(back), await listed(kept)], [["deleted"], ["deleted"]], "被拒絕的什麼都不能動");
    await close(back, true); await close(kept, false, "AB12345678", at);
    assert.deepEqual([await listed(back), await listed(kept)], [[], []]);
    const a = (await row(back))!, b = (await row(kept))!;
    assert.deepEqual([a.status, a.gone_open, a.closings.at(-1).result, a.closings.at(-1).reason], ["refunded", false, "deleted_refunded", "已經在綠界後台核對過"]);
    assert.deepEqual([b.status, b.gone_open, b.closings.at(-1).result], ["paid", false, "deleted_kept"]);
    assert.deepEqual(await k.sys("select order_id, status, number from iv.pay_invoices where order_id = any($1)", [[back, kept]]), [{ order_id: kept, status: "issued", number: "AB12345678" }]);
    await refused(close(back, true), ["refund_state"], "處理過了"); await refused(close(kept, false, "AB87654321", at), ["refund_state"], "收下過了");
    for (const id of [back, kept]) { assert.equal(await paid(id, id === back ? "E9BACK" : "E9KEPT", at), false); assert.deepEqual(await listed(id), []); }
    assert.equal((await k.counts(x.tenant)).quota_ledger, 0);
    await l.sweep(k.job(), 5);
    assert.deepEqual([await row(back), await row(kept)], [undefined, undefined]);
  });

  test("先決定收下、之後才退款：結成退款與發票作廢，兩筆紀錄都留著，不能再退一次；一般訂單不能走這條；刪到一半、刪完都一樣", { timeout: 180_000 }, async () => {
    const x = await k.small(), id = await k.buy(x, { status: "expired", bill: null, days: 6 * YEAR }), at = new Date(Date.now() - 6 * YEAR * 86400_000), plain = await k.buy(await k.small(), {});
    await k.interview(x); await ask(x); await k.due(x); await k.once(1);
    assert.equal(await k.status(x), "deleting");
    await paid(id, "E9BOTH", at); await close(id, false, "AB12345678", at, "customer_request");
    await refused(close(id, false, "AB87654321", at), ["refund_state"], "不能再收一次");
    await refused(close(plain, true), ["refund_state"], "一般訂單不能走這條");
    await refused(close(id, true, null, null, ""), ["reason_code"]);
    const bill = async () => (await k.sys("select status, number, issued_at from iv.pay_invoices where order_id = $1", [id]))[0]!;
    const kept = await bill(); assert.equal(kept.status, "issued"); assert.equal((await row(id))!.status, "paid", "被拒絕的什麼都不能動");
    await l.sweep(k.job(), null); assert.equal(await k.status(x), "deleted");
    await close(id, true, null, null, "ecpay_checked");
    const o = (await row(id))!;
    assert.deepEqual([o.status, o.gone_open, o.refunded_at instanceof Date], ["refunded", false, true]);
    assert.deepEqual(o.closings.map((c: { result: string; reason: string }) => [c.result, c.reason]).slice(-2), [["deleted_kept", "客戶要求"], ["deleted_refunded", "已經在綠界後台核對過"]]);
    assert.deepEqual(await bill(), { ...kept, status: "void" }, "號碼與開立時間留著");
    await refused(close(id, true), ["refund_state"], "不能再退一次"); await refused(close(id, false, "AB87654321", at), ["refund_state"], "退了不能再收");
    assert.equal(await paid(id, "E9BOTH", at), false);
    await on.tx(async (q) => assert.deepEqual(await q("select kind from iv.pay_stuck($1) where trade_no = $2", [FAR, o.trade_no]), [], "不用再有人處理"));
    assert.equal((await k.counts(x.tenant)).quota_ledger, 0);
    await l.sweep(k.job(), 5); assert.equal(await row(id), undefined, "保留年限照原本付款的時間算");
  });

  test("刪到一半就處理完的：處理紀錄留著，之後的批次不洗掉", LIMIT, async () => {
    const x = await k.small(), id = await k.buy(x, { status: "expired", bill: null });
    await k.interview(x); await ask(x); await k.due(x); await k.once(1);
    assert.equal(await k.status(x), "deleting");
    await paid(id); await close(id, true);
    await l.sweep(k.job(), null);
    const note = (await row(id))!.closings.at(-1);
    assert.equal(await k.status(x), "deleted"); assert.deepEqual([note.result, note.reason], ["deleted_refunded", "已經在綠界後台核對過"]); assert.ok(note.by);
  });

  test("還沒開始刪（等待中、已到期）：照平常入帳，發票開好才會刪；停權的公司也照平常", LIMIT, async () => {
    const x = await k.small(), id = await k.buy(x, { status: "expired", bill: null });
    await ask(x); await k.due(x);
    await k.sys("update iv.tenants set status = 'suspended' where id = $1", [x.tenant]);
    assert.equal(await paid(id), true);
    assert.deepEqual([(await row(id))!.gone_open, await k.sys("select amount from iv.quota_ledger where order_id = $1", [id]), await k.sys("select status from iv.pay_invoices where order_id = $1", [id])], [false, [{ amount: 20 }], [{ status: "todo" }]]);
    assert.deepEqual(await listed(id), []);
    assert.deepEqual([(await k.once()).waiting, await k.status(x)], [1, "suspended"]);
    await cancel(x.admin);
  });
});

describe("同一個統編再註冊", () => {
  const open = async (tax: string, key: string | null = KEY) => {
    const email = `boss@c${randomUUID().slice(0, 8)}.example.com`;
    const step = (sql: string, params: unknown[]) => as(NOBODY, (q) => q(sql, params), on); // 驗證與開通要分成兩個交易
    const [s] = await step("select * from iv.signup_start('回來的公司', $1, $2, '王測試')", [tax, email]);
    await step("select iv.signup_check($1, $2)", [s!.token, s!.code]);
    return (await step("select iv.signup_open($1, $2) as trial", [s!.token, key]))[0]!.trial as boolean;
  };
  const credits = async (tax: string) => (await k.sys("select coalesce(sum(q.amount), 0)::int as n from iv.tenants t left join iv.quota_ledger q on q.tenant_id = t.id where t.tax_id = $1", [tax]))[0]!.n;
  test("刪除過的可以再註冊，是新公司，但不再送 3 場；沒刪除過的照送；取消過刪除的不算；比對值沒有密鑰就對不出來", { timeout: 120_000 }, async () => {
    const x = await k.small(), tax = taxId(), z = await k.small(), other = taxId();
    await k.sys("update iv.tenants set tax_id = $2 where id = $1", [x.tenant, tax]); await k.sys("update iv.tenants set tax_id = $2 where id = $1", [z.tenant, other]);
    await ask(z); await cancel(z.admin); await k.sys("update iv.tenants set tax_id = null where id = $1", [z.tenant]);
    await ask(x);
    await refused(open(tax), ["tax_id_taken"], "還沒刪完");
    await k.due(x); await l.sweep(k.job(), null);
    const mark = (await k.sys("select mark from iv.leavings where tenant_id = $1", [x.tenant]))[0]!.mark as string;
    assert.match(mark, /^[0-9a-f]{64}$/); assert.deepEqual((await k.where([tax])).filter((w) => !/^iv\.signup/.test(w)), [], "只有還沒開通的註冊申請可以有，那邊每小時會清");
    for (const guess of [tax, `:${tax}`]) assert.notEqual((await k.sys("select encode(sha256(convert_to($1, 'UTF8')), 'hex') as h", [guess]))[0]!.h, mark, "單獨雜湊統編就對得出來");
    assert.equal(await open(tax), false); assert.equal(await credits(tax), 0);
    const [again] = await k.sys("select id, status from iv.tenants where tax_id = $1", [tax]);
    assert.notEqual(again!.id, x.tenant); assert.equal(again!.status, "active"); assert.equal(await k.status(x), "deleted");
    assert.equal(await open(other), true); assert.equal(await credits(other), 3);
    const plain = taxId();
    assert.equal(await open(plain, null), true, "主機沒設密鑰，註冊照常"); assert.equal(await credits(plain), 3);
    // 舊程式只給一個參數也能開通
    assert.equal((await k.sys("select count(*)::int as n from pg_proc where proname = 'signup_open'"))[0]!.n, 1);
  });
});

describe("稽核與紀錄", () => {
  test("要求、取消、匯出、下載都有稽核；沒有姓名、公司名稱、Email、統編、比對值", LIMIT, async () => {
    const x = await k.small(), tax = taxId();
    await k.sys("update iv.tenants set tax_id = $2 where id = $1", [x.tenant, tax]);
    const from = (await k.log(x.tenant)).length;
    await ask(x); await cancel(x.second); await ask(x); const e = await make(x, x.admin); await part(x.admin, e.id, 2);
    const mark = (await waiting(x))[0]!.mark, rows = (await k.log(x.tenant)).slice(from);
    assert.deepEqual(rows.map((r) => [r.action, r.actor]), [["leavings.insert", x.admin.me], ["leavings.update", x.second.me], ["leavings.insert", x.admin.me], ["leave_exports.insert", x.admin.me], ["leave_exports.download", x.admin.me]]);
    const text = JSON.stringify(rows);
    for (const no of [x.name, tax, mark, "管理員", "林測試", "@"]) assert.ok(!text.includes(no), no);
  });
});

describe("資料庫檔", () => {
  const rules = async (q: Query) => (await q(`select 'c' as kind, conrelid::regclass || '.' || conname as name, pg_get_constraintdef(oid) as what from pg_constraint where connamespace = 'iv'::regnamespace
    union all select 'f', oid::regprocedure::text, pg_get_functiondef(oid) || coalesce(proacl::text, '') from pg_proc where pronamespace = 'iv'::regnamespace
    union all select 't', tgrelid::regclass || '.' || tgname, tgenabled::text || pg_get_triggerdef(oid) from pg_trigger where tgrelid::regclass::text like 'iv.%' and not tgisinternal
    union all select 'p', polrelid::regclass || '.' || polname, coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), '') from pg_policy
    union all select 'i', indexname, indexdef from pg_indexes where schemaname = 'iv'
    union all select 'r', relname, relrowsecurity || coalesce(relacl::text, '') from pg_class where relnamespace = 'iv'::regnamespace and relkind = 'r'
    union all select 'a', attrelid::regclass || '.' || attname, concat_ws(' ', atttypid::regtype, attnotnull, attacl) from pg_attribute where attrelid::regclass::text like 'iv.%' and attnum > 0 and not attisdropped order by 1, 2, 3`)).map((r) => `${r.kind} ${r.name} ${r.what}`);
  test("套用、回復、再套用都和原來一樣；等待中的可以回復；有公司刪過就不能回復；約定的檔和 db/ 的一字不差", { timeout: 120_000 }, async () => {
    const root = join(import.meta.dirname, ".."), here = [join(root, "db/0015_leave.sql"), join(root, "db/rollback/0015_leave.sql")];
    for (const [i, path] of here.entries()) { assert.ok(existsSync(path), `還沒有 ${path.slice(root.length + 1)}`); assert.equal(readFileSync(path, "utf8"), readFileSync([UP, DOWN][i]!, "utf8")); }
    const up = readFileSync(UP, "utf8"), down = readFileSync(DOWN, "utf8"), fresh = await localDb(), o = leaveKit(() => fresh);
    // 編號更大的檔先回復、最後才套用
    const later = readdirSync(join(root, "db")).filter((f) => /^\d+_.*\.sql$/.test(f) && f > "0015_leave.sql").sort(), file = (f: string) => readFileSync(join(root, "db", f), "utf8");
    const back = async () => { for (const f of [...later].reverse()) await fresh.tx((q) => script(q, file(`rollback/${f}`))); }, again = async () => { for (const f of later) await fresh.tx((q) => script(q, file(f))); };
    try {
      const x = await o.small(), first = await fresh.tx(rules);
      await o.asks(x);
      // 順序錯了要擋下來，不能默默蓋掉後面那個檔加的規則
      for (const early of [down, file("rollback/0014_call.sql")]) { await assert.rejects(fresh.tx((q) => script(q, early)), /later_first/); assert.deepEqual(await fresh.tx(rules), first, "拒絕時什麼都沒動"); }
      await back();
      const both = await fresh.tx(rules);
      await assert.rejects(fresh.tx((q) => script(q, file("rollback/0014_call.sql"))), /later_first/, "0015 還在，0014 不能先回復");
      await refused(o.run(x.iv, (q) => q("select iv.start_interview($1, 'room')", [x.meet.id])), ["company_leaving"], "回復 0016 後，等待刪除的還是不能開始");
      await fresh.tx((q) => script(q, down));
      const plain = await fresh.tx(rules);
      // iv.ops_gone 是 0011 的，本來就要讀刪除的時間；沒有 0015 時什麼都不回
      const others = plain.filter((r) => !r.startsWith("f iv.ops_gone(uuid) "));
      assert.equal(others.length, plain.length - 1); assert.ok(!others.some((r) => /leav|purging|tax_mark|keep_log|deleting/.test(r)), "回復後還有留下來的東西");
      assert.equal(await o.status(x), "active");
      for (const m of ["room", "call"]) await o.run(x.iv, (q) => q("select iv.start_interview($1, $2)", [x.meet.id, m])); // 0014 的換方式還在
      await fresh.tx((q) => script(q, up));
      assert.deepEqual(await fresh.tx(rules), both);
      await fresh.tx((q) => script(q, down)); assert.deepEqual(await fresh.tx(rules), plain); await fresh.tx((q) => script(q, up));
      await again();
      assert.deepEqual(await fresh.tx(rules), first);
      await o.asks(x); // 回復時不見了，再要求一次
      await o.due(x); await l.sweep(o.job(), null); await back();
      await refused(fresh.tx((q) => script(q, down)), ["company_deleted"]);
      assert.deepEqual(await fresh.tx(rules), both, "拒絕時什麼都沒動");
    } finally { await fresh.end(); }
  });

  test("新的函式都固定 search_path、沒有開放給所有人；用到的代碼都有句子", LIMIT, async () => {
    const rows = await k.sys("select proname, proconfig::text as set, exists (select 1 from aclexplode(coalesce(proacl, acldefault('f', proowner))) where grantee = 0) as open from pg_proc where pronamespace = 'iv'::regnamespace and (proname like 'leav%' or proname in ('purging', 'tax_mark', 'keep_log', 'keep_deleted', 'check_leaving', 'signup_open'))");
    assert.ok(rows.length >= 20);
    for (const r of rows) { assert.match(r.set ?? "", /search_path=pg_catalog, pg_temp/, r.proname); assert.equal(r.open, false, r.proname); }
    for (const code of ["company_leaving", "leave_asked", "leave_none", "leave_started", "export_expired", "bad_company_name", "company_deleted", "login_again"]) assert.ok(MESSAGES[code], code);
    assert.deepEqual(LEFT, ["audit", "leavings", "pay_invoices", "pay_orders"]);
  });
});

// ---- 網站 ----
const STUBS: Record<string, string> = {
  "next/cache": "export const revalidatePath = () => {};",
  "next/headers": "export const cookies = async () => ({ get: (n) => n === 'iv_session' && globalThis.leaveCookie ? { value: globalThis.leaveCookie } : undefined }); export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); };"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)) });
process.env.AUTH_SECRET = "k".repeat(32);
const root = join(import.meta.dirname, "..");
const load = async (file: string): Promise<Record<string, any>> => { assert.ok(existsSync(join(root, file)), `還沒有 ${file}`); return import(`../${file}`); };
const login = (who?: { me: string }, more: Partial<Session> = {}) => { fake.leaveCookie = who && seal({ me: who.me, tenant: null, exp: Date.now() + 3600_000, at: Date.now(), ...more }, process.env.AUTH_SECRET!); };

describe("網站", () => {
  test("剛登入：10 分鐘內真的登入過才算；舊的 cookie、App、未來的時間都不算；亂填的時間整張不認", () => {
    const now = Date.now(), s = { me: "m", tenant: null, exp: now + 1e6 }, secret = "s".repeat(32);
    assert.equal(FRESH, 600_000);
    for (const [at, want] of [[now, true], [now - FRESH, true], [now - FRESH - 1, false], [now + 1, false], [undefined, false]] as const) assert.equal(isFresh({ ...s, at }, now), want, String(at));
    assert.equal(isFresh({ ...s, at: now, device: "d", tenant: "t" }, now), false);
    assert.equal(open(seal({ ...s, at: now }, secret), secret)!.at, now);
    assert.equal(open(seal({ ...s, at: "9" as never }, secret), secret), null);
    // 每一個發登入 cookie 的地方：真的登入的記時間，其他的照抄
    const calls = ["app/actions.ts", "app/interviews/actions.ts", "app/api/google/callback/route.ts"].flatMap((f) => [...readFileSync(join(root, f), "utf8").matchAll(/begin\(\{([^}]*)\}([^;]*)\)/g)].map((m) => [/at: Date\.now\(\)/.test(m[1]!), /at: s\.at/.test(m[1]!), /s\.exp/.test(m[2]!)]));
    assert.equal(calls.length, 4);
    for (const [real, copied, kept] of calls) assert.ok(real !== copied && copied === kept, "切換公司不能算重新登入");
  });

  test("三個動作：沒登入、App、不是管理員、沒有剛登入都不行，也什麼都沒動；取消不用重新登入", LIMIT, async () => {
    const all = await load("app/leave/actions.ts"), x = await k.small(), other = await k.small(), old = { at: Date.now() - FRESH - 60_000 };
    process.env.LEAVE_MARK_KEY = KEY;
    assert.deepEqual(Object.keys(all).sort(), ["ask", "cancel", "prepare"], "每個匯出的函式都是公開的網址");
    const go = async (what: string, tenant = x.tenant, name = x.name) => { const f = new FormData(); f.set("tenant", tenant); f.set("name", name); return (await all[what]!(f)) as { ok?: string; error?: string }; };
    const no = async (what: string, code: string, ...more: string[]) => assert.equal((await go(what, ...more)).error, MESSAGES[code], `${what} ${code}`);
    login(); for (const a of ["ask", "cancel", "prepare"]) await no(a, "signed_out");
    login(x.admin, { device: "d", tenant: x.tenant }); for (const a of ["ask", "cancel", "prepare"]) await no(a, "browser_only");
    for (const who of [x.lead, other.admin]) { login(who); for (const a of ["ask", "cancel", "prepare"]) await no(a, "forbidden"); }
    login(x.admin); await no("ask", "forbidden", other.tenant); await no("ask", "bad_company_name", x.tenant, "x");
    for (const more of [old, { at: undefined }]) { login(x.admin, more); await no("ask", "login_again"); await no("prepare", "login_again"); }
    assert.deepEqual([await waiting(x), await k.sys("select 1 from iv.leave_exports where tenant_id = $1", [x.tenant])], [[], []]);
    login(x.admin); assert.ok((await go("prepare")).ok); assert.ok((await go("ask")).ok);
    login(x.second, old); assert.ok((await go("cancel")).ok);
    assert.deepEqual(await waiting(x), []);
    // 停權的公司一樣能做
    await k.sys("update iv.tenants set status = 'suspended' where id = $1", [x.tenant]);
    login(x.admin); assert.ok((await go("prepare")).ok); assert.ok((await go("ask")).ok);
  });

  test("下載：只收自己網站的 POST；不快取、檔名沒有公司名；別人、過期、換公司、停用的管理員都沒有內容", LIMIT, async () => {
    const route = await load("app/leave/export/route.ts"), x = await k.small(), other = await k.small(), e = await make(x, x.admin), HERE = "http://127.0.0.1:3210";
    assert.deepEqual(Object.keys(route).filter((n) => /^[A-Z]+$/.test(n)), ["POST"]);
    const get = (body: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> => route.POST(new Request(`${HERE}/leave/export`, { method: "POST", headers: { origin: HERE, host: "127.0.0.1:3210", "sec-fetch-site": "same-origin", ...headers }, body: new URLSearchParams(body) }));
    const good = { tenant: x.tenant, export: e.id, part: "2" };
    login(x.admin, { at: Date.now() - 3 * 3600_000 });
    const r = await get(good);
    assert.equal(r.status, 200); assert.match(r.headers.get("cache-control")!, /no-store/); assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.match(decodeURIComponent(r.headers.get("content-disposition")!), /^attachment; filename\*=UTF-8''公司資料-[\d-]+-第2份-共2份\.csv$/);
    assert.ok(csv(Buffer.from(await r.arrayBuffer()).toString("utf8")).some((c) => c[2] === "林測試"));
    const no = async (what: string, p: Promise<Response>, status: number, code?: string) => { const a = await p, t = await a.text(); assert.equal(a.status, status, what); assert.match(a.headers.get("cache-control")!, /no-store/); assert.ok(!t.includes("林測試")); if (code) assert.equal(JSON.parse(t).error, MESSAGES[code], what); };
    await no("別的網站", get(good, { origin: "https://evil.example.com", "sec-fetch-site": "cross-site" }), 403);
    await no("太長", get({ ...good, x: "x".repeat(5000) }), 400);
    await no("別家公司", get({ ...good, tenant: other.tenant }), 403, "forbidden");
    login(x.second); await no("另一位管理員", get(good), 404, "not_found");
    login(x.admin, { device: "d", tenant: x.tenant }); await no("App", get(good), 403, "browser_only");
    login(); await no("沒登入", get(good), 401, "signed_out");
    login(x.admin); await k.sys("update iv.leave_exports set expires_at = now() where id = $1", [e.id]); await no("過期", get(good), 409, "export_expired");
    await k.sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [x.tenant, x.admin.me]); await no("剛離職", get(good), 403, "forbidden");
  });

  test("排程：只認自己的密鑰，和任何一把一樣都不行；做完 200、有刪不動的 500；年限亂填不刪；紀錄沒有個資", { timeout: 120_000 }, async () => {
    const { GET } = await load("app/leave/sweep/route.ts"), x = await k.small(), names = ["CRON_SECRET", "JOB_CRON_SECRET", "SIGNUP_CRON_SECRET", "LEAVE_CRON_SECRET", "LEAVE_KEEP_YEARS", "LEAVE_MARK_KEY", "AUTH_SECRET"], was = names.map((n) => process.env[n]);
    const log = console.error, said: string[] = [], mine = "l".repeat(40);
    console.error = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
    fake.ivJob = undefined;
    const get = async (auth?: string) => { const r: Response = await GET(new Request("https://opensaid.example.com/leave/sweep", { headers: auth === undefined ? {} : { authorization: auth } })); return { status: r.status, body: await r.json(), cache: r.headers.get("cache-control") }; };
    try {
      Object.assign(process.env, { CRON_SECRET: "a".repeat(40), JOB_CRON_SECRET: "b".repeat(40), SIGNUP_CRON_SECRET: "c".repeat(40), LEAVE_CRON_SECRET: mine, LEAVE_MARK_KEY: KEY, LEAVE_KEEP_YEARS: "" });
      await ask(x); await k.due(x);
      for (const auth of [undefined, "", "Bearer ", mine, `Bearer ${mine}x`, `Bearer ${"b".repeat(40)}`]) assert.equal((await get(auth)).status, 401, String(auth));
      for (const n of ["CRON_SECRET", "JOB_CRON_SECRET", "SIGNUP_CRON_SECRET", "LEAVE_MARK_KEY", "AUTH_SECRET"]) { const old = process.env[n]; process.env[n] = mine; assert.equal((await get(`Bearer ${mine}`)).status, 401, n); process.env[n] = old; }
      delete process.env.LEAVE_CRON_SECRET; assert.equal((await get("Bearer undefined")).status, 401); assert.equal((await get("Bearer ")).status, 401); process.env.LEAVE_CRON_SECRET = mine;
      for (const years of ["0", "五", "5.5", "51", "-1", "1e1"]) { process.env.LEAVE_KEEP_YEARS = years; assert.equal((await get(`Bearer ${mine}`)).status, 500, years); }
      assert.equal(await k.status(x), "active", "設定錯的時候什麼都不能刪");
      process.env.LEAVE_KEEP_YEARS = "7";
      const done = await get(`Bearer ${mine}`);
      assert.deepEqual(done, { status: 200, body: { deleted: 1, waiting: 0, failed: 0, done: true }, cache: "no-store" });
      fake.ivJob = Promise.resolve({ tx: async () => [{ deleted: 0, waiting: 0, failed: 1, more: false }] as never, end: async () => {} });
      assert.equal((await get(`Bearer ${mine}`)).status, 500, "有一家刪不動要讓排程看得到");
      fake.ivJob = Promise.reject(new Error("連不上 admin@example.com")); fake.ivJob.catch(() => {});
      assert.equal((await get(`Bearer ${mine}`)).status, 500);
      assert.ok(said.length > 0); assert.doesNotMatch(said.join("\n"), /@|llll|bbbb|林測試|公司/);
    } finally { console.error = log; fake.ivJob = undefined; for (const [i, n] of names.entries()) if (was[i] === undefined) delete process.env[n]; else process.env[n] = was[i]; }
  });

  test("設定範例有這三個：有說明、沒有值；約定的排程表有這一個", () => {
    const env = readFileSync(join(root, ".env.example"), "utf8").split("\n");
    for (const n of ["LEAVE_CRON_SECRET", "LEAVE_MARK_KEY", "LEAVE_KEEP_YEARS"]) { const at = env.indexOf(`${n}=`); assert.ok(at > 0, `.env.example 沒有 ${n}`); assert.match(env[at - 1]!, /^# .{8,}/); }
    assert.match(readFileSync(join(root, "CONTRACT.md"), "utf8"), /\| `GET \/leave\/sweep` \| 每天[^|]*\| `LEAVE_CRON_SECRET` \|/);
  });

  test("環境變數：比對密鑰正式環境一定要設、夠長、和登入的不同；年限沒設是還沒定", () => {
    const log = console.error; console.error = () => {};
    try {
      const prod = { NODE_ENV: "production", AUTH_SECRET: "a".repeat(40) };
      for (const bad of [undefined, "", "k".repeat(31), "a".repeat(40)]) assert.equal(l.markKey({ ...prod, LEAVE_MARK_KEY: bad }), null, String(bad));
      assert.equal(l.markKey({ ...prod, LEAVE_MARK_KEY: ` ${KEY} ` }), KEY);
      assert.ok(l.markKey({ NODE_ENV: "development" })!.length >= 32, "本機不用設定");
      assert.deepEqual([l.keepYears({}), l.keepYears({ LEAVE_KEEP_YEARS: " " }), l.keepYears({ LEAVE_KEEP_YEARS: "7" })], [null, null, 7]);
      for (const bad of ["0", "51", "7年", "07"]) assert.throws(() => l.keepYears({ LEAVE_KEEP_YEARS: bad }), bad);
    } finally { console.error = log; }
  });

  test("這一塊不碰 AI、不寫檔案；只有 core/leave.ts 叫得到這些函式", () => {
    const code = (f: string) => readFileSync(join(root, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
    const files = ["app", "core", "components", "scripts"].flatMap((d) => readdirSync(join(root, d), { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)).map((f) => join(d, f)));
    assert.deepEqual(files.filter((f) => /iv\.leave_(?!companies)/.test(code(f))), ["core/leave.ts"]);
    for (const f of ["core/leave.ts", "core/download.ts", ...files.filter((f) => f.startsWith("app/leave/"))]) {
      assert.doesNotMatch(code(f), /\/(?:ai|ask|claude)\.tsx?["']|["'](?:node:)?(?:fs|os|child_process)|localStorage|sessionStorage|indexedDB/, f);
      assert.doesNotMatch(code(f), /console\.\w+\([^)]*(?:name|email|body|file|form|tenant)/i, f);
    }
  });
});
