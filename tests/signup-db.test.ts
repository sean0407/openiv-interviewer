// 公司註冊的資料庫規則（db/0005_signup.sql）。每一項在本機資料庫（PGlite）與真的 Postgres 各跑一次，並行的只在真的 Postgres 跑。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { domainToASCII } from "node:url";
import { as, localDb, type Db, type Query, type Row, type Who } from "../core/db.ts";
import { openCompany } from "../core/tenants.ts";
import { openPostgres, refused, settle, type Outcome, type Step } from "./quota-kit.ts";

const T = { timeout: 20000 };
const NOBODY: Who = { me: null, tenant: null };
let pg: Awaited<ReturnType<typeof openPostgres>>, lite: Db;
before(async () => { [pg, lite] = await Promise.all([openPostgres(), localDb()]); }, { timeout: 25000 });
after(async () => { await Promise.all([pg?.close(), lite?.end()]); });

/** 財政部附件的算法，另外寫一次（第 7 碼是 7 時真的試 1 與 0），用來和資料庫的比對。 */
function official(id: string): boolean {
  const digits = [...id].map((d, i) => { const x = Number(d) * [1, 2, 1, 2, 1, 2, 4, 1][i]!; return Math.floor(x / 10) + (x % 10); });
  const rest = digits.reduce((a, b) => a + b, 0) - digits[6]!;
  return (id[6] === "7" ? [1, 0] : [digits[6]!]).some((x) => (rest + x) % 5 === 0);
}
let serial = 1000;
/** 沒用過、檢查碼正確的虛構統編。 */
function taxId(): string {
  for (;;) { const id = `9${String(++serial).padStart(7, "0")}`; if (official(id)) return id; }
}
const mail = () => `boss@c${randomUUID().slice(0, 8)}.example.com`;
type Form = { company: string; tax: string; email: string; name: string };
const form = (more: Partial<Form> = {}): Form => ({ company: "虛構公司", tax: taxId(), email: mail(), name: "王測試", ...more });
type Sent = { token: string; code: string; email: string };
const start = (f: Form): Step<Sent> => async (q) => (await q("select * from iv.signup_start($1, $2, $3, $4)", [f.company, f.tax, f.email, f.name]))[0] as Sent;
const check = (token: string, code: string): Step => (q) => q("select iv.signup_check($1, $2)", [token, code]);
const open = (token: string): Step => (q) => q("select iv.signup_open($1)", [token]);
const wrong = (code: string, n = 1) => String((Number(code) + n) % 1000000).padStart(6, "0");
const good = <X,>(r: Outcome<X>[]) => r.filter((x) => !x.error).length;

for (const kind of ["PGlite", "Postgres"] as const) describe(kind, () => {
  let owner: Db, app: Db;
  before(() => { [owner, app] = kind === "PGlite" ? [lite, lite] : [pg.owner, pg.app]; });
  const sys: Query = (sql, params) => owner.tx((q) => q(sql, params));
  const run = <X,>(step: Step<X>, who = NOBODY) => as(who, step, app);
  const forget = () => sys("delete from iv.signup_sends");
  const older = (token: string, minutes: number) => sys("update iv.signups set created_at = created_at - make_interval(mins => $2) where token_hash = iv.hash($1)", [token, minutes]);
  const tries = async (token: string) => (await sys("select tries from iv.signups where token_hash = iv.hash($1)", [token]))[0]?.tries;
  /** 走完整個流程 */
  const signUp = async (f: Form) => {
    const s = await run(start(f));
    await run(check(s.token, s.code));
    await run(open(s.token));
    return s;
  };
  const companies = (tax: string) => sys("select t.id, t.name, t.status, (select coalesce(sum(amount), 0)::int from iv.quota_ledger l where l.tenant_id = t.id) as credits from iv.tenants t where tax_id = $1", [tax]);

  test("統編檢查碼：財政部的例子，加上 2 萬個號碼和另外寫的算法一致", T, async () => {
    const ok = async (id: string | null) => (await sys("select iv.tax_id_ok($1) as ok", [id]))[0]!.ok;
    for (const id of ["04595257", "04595252", "10458575", "10458574", "10458570"]) assert.equal(await ok(id), true, id);
    for (const id of ["04595253", "04595256", "10458572", "10458573", "00000000", "1234567", "045952570", "0459525a", "０４５９５２５７", "", null]) assert.equal(await ok(id), false, String(id));
    const all = await sys("select id, iv.tax_id_ok(id) as ok from (select lpad(((n::bigint * 7919 + 13) % 100000000)::text, 8, '0') as id from generate_series(1, 20000) n) x");
    assert.deepEqual(all.filter((r) => r.ok !== official(r.id)), []);
    assert.ok(all.some((r) => r.ok && r.id[6] === "7") && all.some((r) => !r.ok && r.id[6] === "7"));
  });

  test("驗證完才有公司：管理員、3 場、稽核一起成立；之後用同一個 Email 登入，申請的個資已刪", T, async () => {
    await forget();
    const tax = taxId(), email = mail();
    const s = await run(start(form({ company: "　虛構　門市 ", tax: ` ${tax.slice(0, 4)}-${tax.slice(4)} `.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d))), email: ` ${email.toUpperCase()}. ` })));
    assert.match(s.code, /^\d{6}$/);
    assert.equal(s.email, email, "信只能寄到正規化後的這一個");
    assert.deepEqual(await companies(tax), [], "還沒驗證，什麼都沒有");
    const raw = JSON.stringify(await sys("select * from iv.signups where email = $1", [email]));
    assert.ok(!raw.includes(s.token) && !raw.includes(s.code), "只存雜湊");
    await run(check(s.token, s.code));
    assert.deepEqual(await companies(tax), []);
    await run(open(s.token));
    const [c] = await companies(tax);
    assert.deepEqual([c!.name, c!.status, c!.credits], ["虛構 門市", "active", 3]);
    const [m] = await sys("select account_id, email, name, is_admin, can_hire, active from iv.memberships where tenant_id = $1", [c!.id]);
    assert.deepEqual({ ...m, account_id: 0 }, { account_id: 0, email, name: "王測試", is_admin: true, can_hire: true, active: true });
    const log = await sys("select actor, action, detail::text as d from iv.audit where tenant_id = $1", [c!.id]);
    assert.deepEqual(log.map((l) => l.action).sort(), ["memberships.insert", "quota_ledger.insert", "tenants.signup"]);
    assert.equal(log.find((l) => l.action === "tenants.signup")!.actor, m!.account_id);
    assert.ok(!JSON.stringify(log).includes(email) && !JSON.stringify(log).includes("王測試"));
    assert.deepEqual(await sys("select 1 from iv.signups where email = $1", [email]), []);
    assert.equal((await run((q) => q("select iv.sign_in($1, $2) as id", [email, `sub-${email}`])))[0]!.id, m!.account_id);
    await refused(run(check(s.token, s.code)), "signup_expired");
    await refused(run(open(s.token)), "signup_expired");
    assert.equal((await companies(tax)).length, 1);
  });

  test("只送一次：換 Email、停權之後都不行；驗證 Email 之前看不出來，驗證後才說", T, async () => {
    await forget();
    const f = form();
    await signUp(f);
    for (const suspended of [false, true]) {
      if (suspended) await sys("update iv.tenants set status = 'suspended' where tax_id = $1", [f.tax]);
      const s = await run(start({ ...f, email: mail() }));
      await run(check(s.token, wrong(s.code)));
      await refused(run(open(s.token)), "bad_code");
      await run(check(s.token, s.code));
      await refused(run(open(s.token)), "tax_id_taken");
    }
    const [c, ...more] = await companies(f.tax);
    assert.deepEqual([c!.credits, more], [3, []]);
    await assert.rejects(sys("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', 3)", [c!.id]), /quota_ledger_one_trial/);
    await assert.rejects(sys("insert into iv.tenants (name, tax_id) values ('直接寫', $1)", [f.tax]), /tenants_tax_id_key/);
    await assert.rejects(sys("insert into iv.tenants (name, tax_id) values ('直接寫', '12345678')"), /tenants_tax_id_check/);
  });

  test("用過的統編、已經是成員的 Email：申請時和全新的完全一樣", T, async () => {
    await forget();
    const f = form();
    await signUp(f);
    for (const x of [f, form({ tax: f.tax }), form({ email: f.email }), form()]) {
      const s = await run(start(x));
      assert.deepEqual(Object.keys(s).sort(), ["code", "email", "token"]);
      assert.deepEqual(await run(check(s.token, wrong(s.code))), await run(check(s.token, s.code)));
    }
  });

  test("別家公司的成員可以再開一家：同一個帳號、兩家都在，別家不受影響", T, async () => {
    await forget();
    const email = mail(), old = await openCompany(owner, "沒有統編的舊公司", [{ email: `a-${email}`, name: "管理員", admin: true }, { email, name: "成員" }]);
    await openCompany(owner, "另一家沒有統編的", [{ email: `b-${email}`, name: "管理員", admin: true }]);
    const f = form({ email });
    await signUp(f);
    const mine = await run((q) => q("select tenant_name, is_admin from iv.my_tenants() order by is_admin"), { me: old.ids[1]!, tenant: null });
    assert.deepEqual(mine.map((r) => ({ ...r })), [{ tenant_name: "沒有統編的舊公司", is_admin: false }, { tenant_name: "虛構公司", is_admin: true }]);
  });

  test("公司 Email：免費信箱與看不懂的網域不收，寫法不同也一樣", T, async () => {
    await forget();
    const free = ["a@gmail.com", "A@GMAIL.COM", "a@gmail.com.", "ａ@ｇｍａｉｌ．ｃｏｍ", "a＠gmail。com", "a@googlemail.com", "a@yahoo.com.tw", "a@yahoo.co.jp", "a@ms1.hinet.net", "a@msa.hinet.net",
      "a@pchome.com.tw", "a@hotmail.com", "a@outlook.com", "a@outlook.com.tw", "a@icloud.com", "a@me.com", "a@live.com", "a@qq.com", "a@proton.me", "a@mailinator.com", "a@mail2000.com.tw", "a@livemail.tw", "a@live.cn", "a@live.jp", "a@msn.cn", "a@vip.163.com", "\u3000a@gmail.com\u00a0"];
    for (const email of free) await refused(run(start(form({ email }))), "free_email");
    const bad = ["a+b@corp.example.com", "a+b@gmail.com", "a@公司.台灣", "a@gmаil.com", "a@corp", "a@@corp.example.com", "a@corp.example.com@gmail.com", "a b@corp.example.com", "a@corp..example.com", "a@-corp.example.com",
      ".a@corp.example.com", "a..b@corp.example.com", "a@127.0.0.1", "a@[127.0.0.1]", "a\n@corp.example.com", "a@corp.example.com\nbcc:b@corp.example.com", "a\u200b@corp.example.com", "<a@corp.example.com>", `${"a".repeat(65)}@corp.example.com`, "", null as unknown as string];
    for (const email of bad) await refused(run(start(form({ email }))), "bad_signup_email");
    for (const email of ["a@notgmail.com", "a@gmail.com.example.com", "a@xn--55qx5d.xn--kpry57d", "first.last@corp.com.tw"]) await run(start(form({ email })));
    assert.equal((await sys("select count(*)::int as n from iv.signup_sends"))[0]!.n, 4, "沒過檢查的不算寄過");
  });

  test("像英文字母的字不能變成別人的網域：boss@vİctim.com 不收", T, async () => {
    for (const email of ["boss@vİctim.com", "bİss@victim.com", "boss@victim.com\u0307", "boss@\u212Aeep.com", "boss@ﬁrm.com", "boss@①.com", "boss@x㏂com"]) await refused(run(start(form({ email }))), "bad_signup_email");
  });

  test("掃過全部 Unicode 字元：除了英數符號與它的全形，放在帳號或網域都不收；網域和 Node 解出來的一致", { timeout: 120000 }, async () => {
    // 分段查，單一句不會碰到連線的時間上限
    const got: Row[] = [];
    for (let from = 1; from <= 0x10ffff; from += 100000) got.push(...await sys(`select cp, iv.signup_email('bo' || chr(cp) || 'ss@victim.com') as l, iv.signup_email('boss@vi' || chr(cp) || 'ctim.com') as d
      from generate_series($1::int, least($1::int + 99999, 1114111)) cp where cp not between 55296 and 57343 and coalesce(iv.signup_email('bo' || chr(cp) || 'ss@victim.com'), iv.signup_email('boss@vi' || chr(cp) || 'ctim.com')) is not null`, [from]));
    // 全形的 ！到 ～ 和半形差 0xfee0；中文句號、半形句號當作點
    const half = (cp: number) => (cp === 0x3002 || cp === 0xff61 ? "." : String.fromCodePoint(cp >= 0xff01 && cp <= 0xff5e ? cp - 0xfee0 : cp)).toLowerCase();
    assert.deepEqual(got.filter((r) => half(r.cp) > "~"), []);
    for (const r of got) {
      if (r.l) assert.equal(r.l, `bo${half(r.cp)}ss@victim.com`);
      if (r.d) assert.deepEqual([r.d, r.d], [`boss@vi${half(r.cp)}ctim.com`, `boss@${domainToASCII(`vi${String.fromCodePoint(r.cp)}ctim.com`)}`]);
    }
    assert.ok(got.length > 100);
  });

  test("名稱、姓名、統編亂填", T, async () => {
    for (const company of ["", " \u3000", "\u200b", "字".repeat(81), "公司\n假的下一行", null as unknown as string]) await refused(run(start(form({ company }))), "bad_company");
    for (const name of ["", "\u00a0", "字".repeat(61), "王\r\n測"]) await refused(run(start(form({ name }))), "bad_name");
    for (const tax of ["", "12345678", "00000000", "0459525", "04595257x", null as unknown as string]) await refused(run(start(form({ tax }))), "bad_tax_id");
  });

  test("猜錯最多 5 次，第 5 次猜對還算；用完之後對的也不行", T, async () => {
    await forget();
    const a = await run(start(form())), b = await run(start(form()));
    for (let i = 1; i <= 4; i++) await run(check(a.token, wrong(a.code, i)));
    await refused(run(open(a.token)), "bad_code");
    await run(check(a.token, a.code));
    await run(open(a.token));
    for (let i = 1; i <= 5; i++) await run(check(b.token, wrong(b.code, i)));
    await refused(run(check(b.token, b.code)), "signup_tries");
    await refused(run(open(b.token)), "signup_tries");
    const c = await run(start(form()));
    for (const code of ["", "12345", "1234567", "abcdef", null as unknown as string]) await refused(run(check(c.token, code)), "bad_code");
    assert.equal(await tries(c.token), 0, "不是 6 位數的不算一次");
  });

  test("在同一個交易裡問不到對錯：取消交易不能換到免費的一次", T, async () => {
    await forget();
    const s = await run(start(form()));
    for (const code of [wrong(s.code), s.code]) {
      const said = await settle(run(async (q) => { await check(s.token, code)(q); await open(s.token)(q); }));
      assert.equal(said.error?.message, "signup_same_step", "對與錯的回答要一樣");
      // 存檔點也繞不過
      const saved = await settle(run(async (q) => { await q("savepoint x"); await check(s.token, code)(q); await q("savepoint y"); await open(s.token)(q); }));
      assert.equal(saved.error?.message, "signup_same_step");
    }
    assert.equal(await tries(s.token), 0);
    await run(check(s.token, wrong(s.code)));
    await refused(run(open(s.token)), "bad_code");
    assert.equal(await tries(s.token), 1, "說出不對之後，次數已經記下");
  });

  test("10 分鐘到期；重寄讓舊的失效；開通失敗不留半套", T, async () => {
    await forget();
    const f = form(), s = await run(start(f));
    await older(s.token, 9);
    await run(check(s.token, wrong(s.code)));
    await older(s.token, 1);
    await refused(run(check(s.token, s.code)), "signup_expired");
    const again = await run(start(f)), last = await run(start({ ...f, email: f.email.toUpperCase() }));
    await refused(run(check(again.token, again.code)), "signup_expired");
    await run(check(last.token, last.code));
    await settle(run(async (q) => { await open(last.token)(q); throw new Error("程式中途失敗"); }));
    assert.deepEqual(await companies(f.tax), []);
    await run(open(last.token));
    assert.equal((await companies(f.tax))[0]!.credits, 3);
    await refused(run(check(randomUUID(), "123456")), "signup_expired");
    await refused(run(check(null as unknown as string, "123456")), "signup_expired");
  });

  test("猜對之後要在申請後 1 小時內開通", T, async () => {
    await forget();
    const f = form(), s = await run(start(f)), late = form(), l = await run(start(late));
    await run(check(s.token, s.code));
    await run(check(l.token, l.code));
    await older(s.token, 59);
    await older(l.token, 60);
    await run(open(s.token));
    await refused(run(open(l.token)), "signup_expired");
    assert.deepEqual([(await companies(f.tax)).length, (await companies(late.tax)).length], [1, 0]);
  });

  test("寄送上限：同一 Email 每小時 5 次、24 小時 10 次、同一統編 10 次、全站 24 小時 500 次；過了時間就恢復", T, async () => {
    await forget();
    const f = form();
    for (let i = 0; i < 5; i++) await run(start({ ...f, tax: taxId() }));
    await refused(run(start({ ...f, tax: taxId(), email: f.email.toUpperCase() })), "signup_wait");
    // 猜碼的上限跟著寄送次數走，所以一天也要有上限
    await sys("update iv.signup_sends set at = at - interval '61 minutes'");
    for (let i = 0; i < 5; i++) await run(start({ ...f, tax: taxId() }));
    await sys("update iv.signup_sends set at = at - interval '61 minutes'");
    await refused(run(start({ ...f, tax: taxId() })), "signup_wait_day");
    await forget();
    const tax = taxId();
    for (let i = 0; i < 10; i++) await run(start(form({ tax })));
    await refused(run(start(form({ tax }))), "signup_wait");
    await sys("update iv.signup_sends set at = at - interval '61 minutes'");
    await run(start(f));
    await run(start(form({ tax })));
    await sys("insert into iv.signup_sends (email_hash, tax_id, at) select 'x' || n, '04595257', now() - interval '23 hours' from generate_series(1, 500 - (select count(*)::int from iv.signup_sends)) n");
    await refused(run(start(form())), "signup_busy");
    await sys("update iv.signup_sends set at = at - interval '61 minutes'");
    await run(start(form()));
    assert.ok(!JSON.stringify(await sys("select * from iv.signup_sends")).includes("@"), "寄送紀錄沒有 Email");
  });

  test("清除：1 小時的申請、24 小時的寄送紀錄；還在期限內的留著", T, async () => {
    await forget();
    const a = await run(start(form())), b = await run(start(form()));
    await older(a.token, 61);
    await older(b.token, 50);
    await sys("insert into iv.signup_sends (email_hash, tax_id, at) values ('old', '04595257', now() - interval '25 hours')");
    await run((q) => q("select iv.signup_purge()"));
    assert.deepEqual([await tries(a.token), await tries(b.token)], [undefined, 0]);
    assert.deepEqual(await sys("select 1 from iv.signup_sends where email_hash = 'old'"), []);
    assert.equal((await sys("select count(*)::int as n from iv.signup_sends"))[0]!.n, 2);
  });

  test("網站身分只有這幾個函式：兩張內部表、公司、成員、帳本都不能直接寫，檢查用的函式也不能叫", T, async () => {
    for (const sql of ["select * from iv.signups", "delete from iv.signups", "update iv.signups set tries = 0", "select * from iv.signup_sends", "delete from iv.signup_sends", "insert into iv.tenants (name) values ('x')",
      "update iv.tenants set tax_id = '04595257'", "insert into iv.memberships (tenant_id, account_id, email, name) values (gen_random_uuid(), gen_random_uuid(), 'a@b.c', 'x')",
      "insert into iv.quota_ledger (tenant_id, kind, amount) values (gen_random_uuid(), 'trial', 3)", "select iv.free_email('a@gmail.com')", "select iv.tax_id_ok('04595257')"])
      assert.equal(((await settle(run((q) => q(sql)))).error as { code?: string } | undefined)?.code, "42501", sql);
    const mine = await sys("select proname from pg_proc where pronamespace = 'iv'::regnamespace and proname like 'signup%' and has_function_privilege('iv_app', oid, 'execute') order by 1");
    assert.deepEqual(mine.map((r: Row) => r.proname), ["signup_check", "signup_hit", "signup_open", "signup_purge", "signup_start"]);
  });
});

describe("同時（真的 Postgres、多條連線）", () => {
  const sys: Query = (sql, params) => pg.owner.tx((q) => q(sql, params));
  const run = <X,>(step: Step<X>) => as(NOBODY, step, pg.app);
  const together = <X,>(steps: Step<X>[]) => pg.together(steps.map((s): [Who, Step<X>] => [NOBODY, s]));
  const codes = (r: Outcome[]) => [...new Set(r.flatMap((x) => (x.error ? [x.error.message] : [])))].sort();
  const none = () => sys("delete from iv.signup_sends");
  const count = async (tax: string) => (await sys("select count(distinct t.id)::int as companies, coalesce(sum(l.amount), 0)::int as credits from iv.tenants t left join iv.quota_ledger l on l.tenant_id = t.id where t.tax_id = $1", [tax]))[0]!;

  test("同一個統編、20 個不同 Email 同時開通：只有 1 家、只有 3 場", T, async () => {
    const tax = taxId(), all: Sent[] = [];
    for (let i = 0; i < 20; i++) {
      if (i % 10 === 0) await none();
      const s = await run(start(form({ tax })));
      await run(check(s.token, s.code));
      all.push(s);
    }
    const got = await together(all.map((s) => open(s.token)));
    assert.equal(good(got), 1);
    assert.deepEqual(codes(got), ["tax_id_taken"]);
    assert.deepEqual({ ...await count(tax) }, { companies: 1, credits: 3 });
  });

  test("同一份申請同時開通 20 次：只有 1 家、只有 3 場", T, async () => {
    await none();
    const f = form(), s = await run(start(f));
    await run(check(s.token, s.code));
    const got = await together(Array.from({ length: 20 }, () => open(s.token)));
    assert.equal(good(got), 1);
    assert.deepEqual(codes(got), ["signup_expired"]);
    assert.deepEqual({ ...await count(f.tax) }, { companies: 1, credits: 3 });
  });

  test("同時猜 20 個不同的碼：只有 5 個算數", T, async () => {
    await none();
    const s = await run(start(form()));
    const got = await together(Array.from({ length: 20 }, (_, i) => check(s.token, wrong(s.code, i + 1))));
    assert.equal(good(got), 5);
    assert.deepEqual(codes(got), ["signup_tries"]);
    await refused(run(check(s.token, s.code)), "signup_tries");
    await refused(run(open(s.token)), "signup_tries");
  });

  test("猜的那一筆還沒提交，開通要等它；取消的話就和沒猜過一樣", T, async () => {
    await none();
    const s = await run(start(form()));
    const a = await pg.inTurn([NOBODY, check(s.token, s.code)], [NOBODY, open(s.token)], true);
    assert.equal(a.second.error?.message, "bad_code");
    const b = await pg.inTurn([NOBODY, check(s.token, s.code)], [NOBODY, open(s.token)]);
    assert.equal(b.second.error, undefined);
  });

  test("同一個 Email 同時申請 20 次：只寄 5 次，只有最後一份有效", T, async () => {
    await none();
    const f = form();
    const got = await together(Array.from({ length: 20 }, () => start(f)));
    assert.equal(good(got), 5);
    assert.deepEqual(codes(got), ["signup_wait"]);
    const live = await Promise.all(got.flatMap((x) => (x.value ? [settle(run(check(x.value.token, x.value.code)))] : [])));
    assert.equal(good(live), 1);
  });

  test("重寄、清除、猜碼、開通混在一起：不會互相卡死", T, async () => {
    await none();
    const forms = Array.from({ length: 5 }, () => form()), sent = await Promise.all(forms.map((f) => run(start(f))));
    await Promise.all(sent.map((s) => run(check(s.token, s.code))));
    const got = await together(sent.flatMap((s, i): Step[] => [open(s.token), check(s.token, s.code), start(forms[i]!), (q) => q("select iv.signup_purge()")]));
    for (const c of codes(got)) assert.ok(["signup_expired", "tax_id_taken"].includes(c), c);
    for (const f of forms) assert.ok((await count(f.tax)).companies <= 1);
  });
});
