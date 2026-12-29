// 公司註冊的程式（core/signup.ts）：寄信、IP 次數、兩個交易、cookie。資料庫自己的規則在 signup-db.test.ts。
// 用真的 Postgres 與網站身分，才看得出「提交之後才寄」與「兩個人同時按」。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import type { Db, Query, Row } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import * as s from "../core/signup.ts";
import { openPostgres } from "./quota-kit.ts";
import { codeIn, mailTo, taxId, wrong } from "./signup-kit.ts";

const T = { timeout: 15000 }, HOUR = 3600_000;
let pg: Awaited<ReturnType<typeof openPostgres>>;
const sys: Query = (sql, params) => pg.owner.tx((q) => q(sql, params));
before(async () => { pg = await openPostgres(); }, { timeout: 25000 });
after(async () => { await pg?.close(); });
beforeEach(async () => { await sys("delete from iv.signup_sends"); });

const form = (more: Partial<s.Fields> = {}) => ({ company: "虛構門市股份有限公司", tax: taxId(), email: mailTo(), name: "王測試", ...more }) as { company: string; tax: string; email: string; name: string };
const free: s.Limiter = { hit: () => true };
/** 收得到信的信箱。 */
function post() {
  const mails: s.Mail[] = [];
  return { mails, send: async (m: s.Mail) => { mails.push(m); } };
}
const deps = (mailer: s.Mailer | null, more: Partial<s.Deps> = {}): s.Deps => ({ mailer, limits: free, ip: "203.0.113.9", on: pg.app, ...more });
/** 記下每個交易跑了什麼、現在有幾個交易開著；可以改查到的資料，或讓某一步失敗。 */
function spy(on: Db, o: { rows?: (sql: string, rows: Row[]) => Row[]; before?: (sql: string) => void; after?: () => void } = {}) {
  const log: string[][] = [];
  const it = {
    log, open: 0,
    with: (name: string) => log.filter((t) => t.some((x) => x.includes(name))),
    db: {
      end: async () => {},
      tx: async (run) => {
        const mine: string[] = [];
        log.push(mine);
        it.open += 1;
        try {
          const r = await on.tx((q) => run(async (sql, params) => { mine.push(sql); o.before?.(sql); const rows = await q(sql, params); return o.rows ? o.rows(sql, rows) : rows; }));
          o.after?.();
          return r;
        } finally { it.open -= 1; }
      }
    } as Db
  };
  return it;
}
const no = (r: { ok: boolean }, code: string) => assert.deepEqual(r, { ok: false, code });
async function started(f: s.Fields, more: Partial<s.Deps> = {}) {
  const box = post(), r = await s.start(deps(box, more), f);
  assert.ok(r.ok && r.sent, JSON.stringify(r));
  assert.equal(box.mails.length, 1);
  return { ...r, mail: box.mails[0]!, code: codeIn(box.mails[0]!.text) };
}
const companies = async (tax: string) => (await sys("select t.name, (select count(*)::int from iv.memberships m where m.tenant_id = t.id) as people, (select array_agg(l.kind || l.amount) from iv.quota_ledger l where l.tenant_id = t.id) as credits from iv.tenants t where tax_id = $1", [tax])).map((r) => ({ ...r }));
const ONE = (name: string) => [{ name, people: 1, credits: ["trial3"] }];
const tries = async (email: string) => (await sys("select tries from iv.signups where email = $1", [email]))[0]?.tries as number | undefined;

// ---------- 申請與寄信 ----------
test("填表 → 信 → 輸入驗證碼 → 開通：一家公司、一位管理員、3 場；驗證前什麼都沒有", T, async () => {
  const f = form(), a = await started(f);
  assert.deepEqual(await companies(f.tax), []);
  no(await s.enter(deps(post()), a.token, wrong(a.code)), "bad_code");
  assert.deepEqual(await companies(f.tax), [], "猜錯不能開通");
  assert.deepEqual(await s.enter(deps(post()), a.token, a.code), { ok: true });
  assert.deepEqual(await companies(f.tax), ONE(f.company));
});

test("沒有輸入過驗證碼、只輸入空白或不是 6 位數，都不能開通，也不算一次", T, async () => {
  const f = form(), a = await started(f);
  for (const code of ["", "12345", "abcdef", null, undefined, ["1"], {}]) no(await s.enter(deps(post()), a.token, code), "bad_code");
  assert.deepEqual([await companies(f.tax), await tries(a.email)], [[], 0]);
});

test("驗證碼貼上時多了空白、是全形，也收", T, async () => {
  const f = form(), a = await started(f);
  const typed = ` ${a.code.slice(0, 3)} ${a.code.slice(3)} `.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));
  assert.deepEqual(await s.enter(deps(post()), a.token, typed), { ok: true });
});

test("申請的交易提交之後才寄信", T, async () => {
  const f = form(), on = spy(pg.app);
  let seen: unknown;
  const r = await s.start(deps({ send: async () => { seen = [on.open, (await sys("select 1 from iv.signups where email = $1", [f.email])).length]; } }, { on: on.db }), f);
  assert.ok(r.ok);
  assert.deepEqual(seen, [0, 1], "寄信時沒有交易開著，別的連線也已經看得到申請");
});

test("提交失敗就不寄，也不說成功", T, async () => {
  const box = post(), on = spy(pg.app, { after: () => { throw Object.assign(new Error("connection lost"), { code: "CONNECTION_CLOSED" }); } });
  no(await s.start(deps(box, { on: on.db }), form()), "unavailable");
  assert.equal(box.mails.length, 0);
});

test("只寄到資料庫回傳的 Email，不是使用者填的原文", T, async () => {
  const email = mailTo(), a = await started(form({ email: `  ${email.toUpperCase()}. ` }));
  assert.deepEqual([a.mail.to, a.email], [email, email]);
  // 就算兩邊解出來不同，也以資料庫的為準
  const on = spy(pg.app, { rows: (sql, rows) => (sql.includes("signup_start") ? rows.map((r) => ({ ...r, email: "from-the-database@example.com" })) : rows) });
  const b = await started(form(), { on: on.db });
  assert.deepEqual([b.mail.to, b.email], ["from-the-database@example.com", "from-the-database@example.com"]);
});

test("信裡有驗證碼、期限、不是本人怎麼辦；沒有使用者填的公司與姓名", T, async () => {
  const a = await started(form({ company: "免費領獎請點公司", name: "點我領獎" }));
  const all = `${a.mail.subject}\n${a.mail.text}`;
  for (const bad of ["免費領獎", "點我領獎", a.token]) assert.ok(!all.includes(bad), bad);
  assert.match(a.mail.text, /10 ?分鐘/);
  assert.match(a.mail.text, /不是你|沒有申請/);
  assert.match(a.mail.subject, /^OpenSaid：\S/);
  assert.ok(!/[\r\n]/.test(a.mail.subject + a.mail.to));
});

test("寄信失敗：說得出沒寄出，不當作成功；申請還在，重寄就能繼續", T, async () => {
  const f = form();
  const r = await s.start(deps({ send: async () => { throw new Error("smtp 550"); } }), f);
  assert.ok(r.ok);
  assert.equal(r.sent, false);
  assert.equal(r.email, f.email);
  const again = await started(f);
  no(await s.enter(deps(post()), r.token, again.code), "signup_expired");
  assert.deepEqual(await s.enter(deps(post()), again.token, again.code), { ok: true });
  assert.deepEqual(await companies(f.tax), ONE(f.company));
});

test("寄信服務一直沒回應：不會等到天荒地老，當作沒寄出", T, async () => {
  const began = Date.now(), r = await s.start(deps({ send: () => new Promise(() => {}) }, { wait: 60 }), form());
  assert.ok(r.ok && !r.sent && Date.now() - began < 3000);
});

test("驗證碼、token、Email 不進記錄；驗證碼不在回傳值裡", T, async () => {
  const said: string[] = [], was = { ...console };
  const names = ["log", "info", "warn", "error", "debug"] as const;
  const out = process.stdout.write, err = process.stderr.write;
  for (const n of names) console[n] = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 9 }))).join(" ")); };
  process.stderr.write = ((x: unknown) => { said.push(String(x)); return true; }) as typeof process.stderr.write;
  const f = form();
  let mail: s.Mail | undefined, results: unknown[] = [], token = "";
  try {
    // 寄信服務的錯誤常常把整封信帶出來
    const a = await s.start(deps({ send: async (m) => { mail = m; throw Object.assign(new Error(`rejected: ${JSON.stringify(m)}`), { mail: m }); } }), f);
    assert.ok(a.ok);
    token = a.token;
    results = [{ ...a, token: "" }, await s.enter(deps(post()), token, wrong(codeIn(mail!.text)))];
    const broken = spy(pg.app, { before: (sql) => { if (sql.includes("signup_open")) throw new Error(`boom ${token} ${f.email}`); } });
    results.push(await s.enter(deps(post(), { on: broken.db }), token, codeIn(mail!.text)));
  } finally {
    Object.assign(console, was);
    process.stdout.write = out;
    process.stderr.write = err;
  }
  const code = codeIn(mail!.text), logged = said.join("\n");
  for (const secret of [code, token, f.email, f.name, f.company]) assert.ok(!logged.includes(secret), `記錄裡有不該有的內容：${logged.slice(0, 200)}`);
  assert.ok(!JSON.stringify(results).includes(code));
  assert.deepEqual(Object.keys(results[0] as object).sort(), ["email", "ok", "sent", "token"], "只給這四個");
});

test("欄位不對：回代碼、不寄信；很長或不是文字的也一樣，不會壞掉", T, async () => {
  const box = post();
  for (const [more, code] of [
    [{ company: "" }, "bad_company"], [{ name: "\u3000" }, "bad_name"], [{ tax: "12345678" }, "bad_tax_id"], [{ email: "boss@gmail.com" }, "free_email"], [{ email: "a+b@corp.example.com" }, "bad_signup_email"],
    [{ company: `${" ".repeat(5000)}公司` }, "bad_company"], [{ name: `${" ".repeat(5000)}王` }, "bad_name"], [{ tax: `${" ".repeat(5000)}04595257` }, "bad_tax_id"], [{ email: `${" ".repeat(5000)}boss@corp.example.com` }, "bad_signup_email"],
    [{ company: new File(["x"], "x.txt") }, "bad_company"], [{ name: null }, "bad_name"], [{ tax: undefined }, "bad_tax_id"], [{ email: ["a@corp.example.com"] }, "bad_signup_email"]
  ] as const) no(await s.start(deps(box), form(more as Partial<s.Fields>)), code);
  assert.equal(box.mails.length, 0);
});

test("寄太多次：回資料庫的代碼，不寄信", T, async () => {
  const f = form(), box = post();
  for (let i = 0; i < 5; i++) assert.ok((await s.start(deps(box), f)).ok);
  no(await s.start(deps(box), f), "signup_wait");
  assert.equal(box.mails.length, 5);
});

test("統編註冊過沒有，申請時看不出來；驗證過 Email 才說", T, async () => {
  const f = form(), a = await started(f);
  await s.enter(deps(post()), a.token, a.code);
  const b = await started({ ...f, email: mailTo() }), c = await started(form());
  const shape = (x: typeof b) => [Object.keys(x).sort(), x.mail.subject, x.mail.text.replace(x.code, "")];
  assert.deepEqual(shape(b), shape(c));
  no(await s.enter(deps(post()), b.token, wrong(b.code)), "bad_code");
  no(await s.enter(deps(post()), b.token, b.code), "tax_id_taken");
  assert.deepEqual(await companies(f.tax), ONE(f.company));
});

// ---------- 兩個交易、重複按、斷線 ----------
test("check 與 open 在不同的交易，都沒有帶身分", T, async () => {
  const on = spy(pg.app), a = await started(form(), { on: on.db });
  assert.deepEqual(await s.enter(deps(post(), { on: on.db }), a.token, a.code), { ok: true });
  assert.deepEqual([on.with("signup_check").length, on.with("signup_open").length], [1, 1]);
  assert.notEqual(on.with("signup_check")[0], on.with("signup_open")[0]);
  for (const t of [...on.with("signup_")]) assert.ok(t.some((x) => /set local role iv_app/.test(x)), "一律用網站身分");
});

test("猜錯的次數真的記下來：5 次之後對的也不行，重寄就能繼續", T, async () => {
  const f = form(), a = await started(f);
  for (let i = 1; i <= 5; i++) {
    const r = await s.enter(deps(post()), a.token, wrong(a.code, i));
    assert.ok(!r.ok && ["bad_code", ...(i === 5 ? ["signup_tries"] : [])].includes(r.code));
    assert.equal(await tries(a.email), i);
  }
  no(await s.enter(deps(post()), a.token, a.code), "signup_tries");
  const b = await started(f);
  assert.deepEqual(await s.enter(deps(post()), b.token, b.code), { ok: true });
});

test("驗證碼過期：說過期，重寄就能繼續", T, async () => {
  const f = form(), a = await started(f);
  await sys("update iv.signups set created_at = created_at - interval '11 minutes' where email = $1", [a.email]);
  no(await s.enter(deps(post()), a.token, a.code), "signup_expired");
  no(await s.enter(deps(post()), randomUUID(), "123456"), "signup_expired");
  assert.deepEqual(await companies(f.tax), []);
  const b = await started(f);
  assert.deepEqual(await s.enter(deps(post()), b.token, b.code), { ok: true });
});

test("同時按很多次：只有一家公司、3 場", T, async () => {
  const f = form(), a = await started(f);
  const all = await Promise.all(Array.from({ length: 5 }, () => s.enter(deps(post()), a.token, a.code)));
  assert.ok(all.some((r) => r.ok));
  for (const r of all) assert.ok(r.ok || r.code === "signup_expired", JSON.stringify(r));
  assert.deepEqual(await companies(f.tax), ONE(f.company));
});

test("同一個統編、兩個 Email 同時開通：只有一家，另一個知道被註冊了", T, async () => {
  const f = form(), a = await started(f), b = await started({ ...f, email: mailTo() });
  const all = await Promise.all([a, b].map((x) => s.enter(deps(post()), x.token, x.code)));
  assert.deepEqual(all.map((r) => (r.ok ? "ok" : r.code)).sort(), ["ok", "tax_id_taken"]);
  assert.deepEqual(await companies(f.tax), ONE(f.company));
});

test("最後一次才猜對、開通時斷線、後來驗證碼也過期：再按一次仍能開通", T, async () => {
  const f = form(), a = await started(f);
  for (let i = 1; i <= 4; i++) await s.enter(deps(post()), a.token, wrong(a.code, i));
  const cut = spy(pg.app, { before: (sql) => { if (sql.includes("signup_open")) throw Object.assign(new Error("lost"), { code: "CONNECTION_CLOSED" }); } });
  no(await s.enter(deps(post(), { on: cut.db }), a.token, a.code), "unavailable");
  assert.deepEqual(await companies(f.tax), []);
  await sys("update iv.signups set created_at = created_at - interval '20 minutes' where email = $1", [a.email]);
  assert.deepEqual(await s.enter(deps(post()), a.token, a.code), { ok: true });
  assert.deepEqual(await companies(f.tax), ONE(f.company));
});

test("沒猜對過的，過期或次數用完之後說的是真正的原因，不是「驗證碼不正確」", T, async () => {
  const a = await started(form()), b = await started(form());
  await s.enter(deps(post()), a.token, wrong(a.code));
  await sys("update iv.signups set created_at = created_at - interval '20 minutes' where email = $1", [a.email]);
  no(await s.enter(deps(post()), a.token, a.code), "signup_expired");
  for (let i = 1; i <= 5; i++) await s.enter(deps(post()), b.token, wrong(b.code, i));
  no(await s.enter(deps(post()), b.token, wrong(b.code)), "signup_tries");
});

test("資料庫連不上：說暫時無法使用，不丟錯", T, async () => {
  const down: Db = { tx: async () => { throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }); }, end: async () => {} };
  const box = post();
  no(await s.start(deps(box, { on: down }), form()), "unavailable");
  no(await s.enter(deps(box, { on: down }), randomUUID(), "123456"), "unavailable");
  assert.equal(box.mails.length, 0);
});

// ---------- 還沒開放、IP 次數 ----------
test("沒有寄信服務：說還沒開放，資料庫什麼都沒動", T, async () => {
  const on = spy(pg.app);
  no(await s.start(deps(null, { on: on.db }), form()), "signup_off");
  assert.equal(on.log.length, 0);
});

test("cookie 不見：說找不到申請，不碰資料庫", T, async () => {
  const on = spy(pg.app);
  for (const token of [null, ""]) no(await s.enter(deps(post(), { on: on.db }), token, "123456"), "signup_lost");
  assert.equal(on.log.length, 0);
});

test("超過 IP 次數：不碰資料庫、不寄信、不用掉猜碼的次數；限制壞掉時也不放行", T, async () => {
  const a = await started(form()), on = spy(pg.app), box = post(), asked: unknown[] = [];
  const full: s.Limiter = { hit: async (what, ip) => { asked.push([what, ip]); return false; } };
  no(await s.start(deps(box, { on: on.db, limits: full }), form()), "signup_ip");
  no(await s.enter(deps(box, { on: on.db, limits: full, ip: null }), a.token, a.code), "signup_ip");
  assert.deepEqual(asked, [["start", "203.0.113.9"], ["code", null]]);
  const broken: s.Limiter = { hit: async () => { throw new Error("limiter is down"); } };
  no(await s.start(deps(box, { on: on.db, limits: broken }), form()), "unavailable");
  no(await s.enter(deps(box, { on: on.db, limits: broken }), a.token, a.code), "unavailable");
  assert.deepEqual([on.log.length, box.mails.length, await tries(a.email)], [0, 0, 0]);
});

test("申請真的會被 IP 擋下：第 11 次不行，別的 IP 還可以", T, async () => {
  const limits = s.memoryLimits(), box = post();
  for (let i = 0; i < 10; i++) assert.ok((await s.start(deps(box, { limits }), form())).ok);
  no(await s.start(deps(box, { limits }), form()), "signup_ip");
  assert.ok((await s.start(deps(box, { limits, ip: "203.0.113.10" }), form())).ok);
  assert.equal(box.mails.length, 11);
});

const hits = async (l: s.Limiter, what: "start" | "code", ip: string | null, n: number) => (await Promise.all(Array.from({ length: n }, () => l.hit(what, ip)))).filter(Boolean).length;
test("一小時 10 次申請、30 次輸入碼，分開算；過一小時恢復，被擋下的不延長", async () => {
  let now = 1_000_000;
  const l = s.memoryLimits({ now: () => now });
  assert.deepEqual([await hits(l, "start", "203.0.113.1", 40), await hits(l, "code", "203.0.113.1", 40)], [10, 30]);
  assert.equal(await hits(l, "start", "203.0.113.2", 1), 1);
  now += HOUR - 1000;
  assert.equal(await hits(l, "start", "203.0.113.1", 5), 0);
  now += 2000;
  assert.equal(await hits(l, "start", "203.0.113.1", 40), 10);
  // 是滑動的一小時，不是整點歸零
  now += HOUR / 2;
  assert.equal(await hits(l, "start", "203.0.113.1", 1), 0);
});

test("認不出 IP 的全部算同一個，不是不擋", async () => {
  const l = s.memoryLimits();
  assert.deepEqual([await hits(l, "start", null, 40), await hits(l, "code", null, 40), await hits(l, "start", "203.0.113.1", 1)], [10, 30, 1]);
});

test("IPv6 同一個 /64 算同一個；寫法不同、包成 IPv6 的 IPv4 也一樣", async () => {
  const l = s.memoryLimits();
  let n = 0;
  for (let i = 0; i < 20; i++) n += await hits(l, "start", `2001:db8:1:2::${i.toString(16)}`, 1);
  assert.equal(n, 10);
  assert.equal(await hits(l, "start", "2001:0DB8:0001:0002:ffff:0:0:1", 1), 0);
  assert.equal(await hits(l, "start", "2001:db8:1:3::1", 1), 1);
  assert.equal(await hits(l, "start", "203.0.113.7", 10), 10);
  assert.equal(await hits(l, "start", "::ffff:203.0.113.7", 1), 0);
  assert.equal(await hits(l, "start", "::ffff:203.0.113.8", 1), 1);
});

test("記憶體裡沒有 IP，也沒有能直接試出來的雜湊；過期的會清掉", async () => {
  let now = 0;
  const ip = "203.0.113.1", stores = [new Map<string, number[]>(), new Map<string, number[]>()];
  const [l, other] = stores.map((store) => s.memoryLimits({ store, now: () => now })) as [s.Limiter, s.Limiter];
  for (const x of [l, other]) await x.hit("start", ip);
  const keys = stores.map((m) => [...m.keys()].join());
  assert.ok(keys[0] && !keys[0].includes(ip));
  assert.notEqual(keys[0], keys[1], "沒有加鹽：IPv4 只有 43 億個，全部算一遍就找得到");
  for (const enc of ["hex", "base64", "base64url"] as const) assert.ok(!keys[0].includes(createHash("sha256").update(ip).digest(enc)));
  for (let i = 0; i < 200; i++) await l.hit("start", `198.51.100.${i}`);
  now += HOUR + 1;
  await l.hit("start", ip);
  assert.equal(stores[0]!.size, 1);
});

test("取 IP：使用者能自己填的標頭一律不信；只在部署平台上看平台寫的那一個", () => {
  const forged = { "x-forwarded-for": "1.2.3.4", "x-real-ip": "1.2.3.4", forwarded: "for=1.2.3.4", "cf-connecting-ip": "1.2.3.4", "true-client-ip": "1.2.3.4", "x-client-ip": "1.2.3.4" };
  for (const env of [{}, { NODE_ENV: "production" }, { NODE_ENV: "development" }]) {
    assert.equal(s.ipOf(new Headers(forged), env), null);
    assert.equal(s.ipOf(new Headers({ ...forged, "x-vercel-forwarded-for": "1.2.3.4" }), env), null, "不在平台上，這個標頭也是使用者填的");
  }
  const on = { NODE_ENV: "production", VERCEL: "1" };
  assert.equal(s.ipOf(new Headers({ ...forged, "x-vercel-forwarded-for": "203.0.113.5" }), on), "203.0.113.5");
  assert.equal(s.ipOf(new Headers({ "x-vercel-forwarded-for": "2001:db8::1" }), on), "2001:db8::1");
  for (const bad of ["", "abc", "1.2.3.4, 203.0.113.5", "999.1.1.1", "1.2.3.4:80"]) assert.equal(s.ipOf(new Headers({ "x-vercel-forwarded-for": bad }), on), null, bad);
  assert.equal(s.ipOf(new Headers({ "x-forwarded-for": "1.2.3.4", "x-client-ip": "1.2.3.4" }), on), null);
});

// ---------- 假信箱、cookie、句子 ----------
test("假信箱只在本機開發、沒有接真的資料庫時才有；其他環境沒設定就是還沒開放", async () => {
  // 不是本機的次數記在共用的資料庫：這裡沒有資料庫可用，要丟錯，不能自己放行
  const g = globalThis as unknown as { ivDb?: Promise<Db> }, was = [g.ivDb, process.env.AUTH_SECRET] as const, AUTH_SECRET = "s".repeat(32);
  let asked = 0;
  g.ivDb = Promise.resolve({ tx: async () => { asked += 1; throw new Error("no database"); }, end: async () => {} });
  process.env.AUTH_SECRET = AUTH_SECRET;
  try {
    for (const env of [{ NODE_ENV: "production" }, { NODE_ENV: "production", DEV_LOGIN: "1", IV_FAKE_AI: "x", IV_FAKE_MAIL: "1" }, { NODE_ENV: "test" }, {}, { NODE_ENV: "development", DATABASE_URL: "postgres://x" }]) {
      const x = s.site({ ...env, AUTH_SECRET });
      assert.deepEqual([x.mailer, x.box], [null, null], JSON.stringify(env));
      await assert.rejects(async () => x.limits.hit("start", "192.0.2.1"), JSON.stringify(env));
    }
    assert.equal(asked, 5, "每一次都要問共用的那一份");
  } finally {
    g.ivDb = was[0];
    if (was[1] === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = was[1];
  }
  const env = { NODE_ENV: "development", DATABASE_URL: "" }, dev = s.site(env);
  assert.ok(dev.box && dev.mailer);
  s.forget();
  await s.site(env).mailer!.send({ to: "a@corp.example.com", subject: "主旨", text: "內容" });
  assert.deepEqual(s.site(env).box!.mails, [{ to: "a@corp.example.com", subject: "主旨", text: "內容" }], "每次拿到的是同一個信箱");
  s.site(env).box!.mode = "fail";
  await assert.rejects(async () => s.site(env).mailer!.send({ to: "a@corp.example.com", subject: "", text: "" }));
  s.site(env).box!.mode = "off";
  assert.equal(s.site(env).mailer, null);
  assert.equal(await hits(s.site(env).limits, "start", null, 40), 10);
  assert.equal(await hits(s.site(env).limits, "start", null, 1), 0, "每次拿到的是同一份次數");
  s.forget();
  const now = s.site(env);
  assert.deepEqual([now.box!.mails, now.box!.mode, await hits(now.limits, "start", null, 1)], [[], "ok", 1]);
  s.forget();
});

test("cookie：httpOnly、sameSite、正式環境 secure、只給註冊頁、1 小時；內容放得下最長的公司名稱", () => {
  const { sameSite, ...rest } = s.cookieOptions({ NODE_ENV: "production" });
  assert.ok(["lax", "strict"].includes(sameSite));
  assert.deepEqual(rest, { httpOnly: true, secure: true, path: "/signup", maxAge: 3600 });
  assert.equal(s.cookieOptions({ NODE_ENV: "development" }).secure, false);
  const kept: s.Kept = { token: randomUUID(), email: `${"a".repeat(64)}@${"b".repeat(60)}.example.com`, sent: false, form: { company: "字".repeat(80), tax: "０４５９-５２５７", email: `A@${"b".repeat(60)}.example.com`, name: "名".repeat(60) } };
  const v = s.pack(kept);
  assert.ok(encodeURIComponent(v).length < 3800, "超過 4 KB 瀏覽器會直接丟掉");
  assert.deepEqual(s.unpack(v), kept);
  assert.deepEqual(s.unpack(s.pack({ done: "a@corp.example.com" })), { done: "a@corp.example.com" });
  for (const bad of [undefined, "", "x", "{}", "null", "[]", "%", v.slice(0, -9), s.pack({} as s.Kept), s.pack({ ...kept, form: null } as unknown as s.Kept), s.pack({ ...kept, token: 1 } as unknown as s.Kept)]) assert.equal(s.unpack(bad), null, String(bad).slice(0, 40));
});

test("每一種結果都有自己的一句話與下一步", () => {
  const codes = ["bad_company", "bad_name", "bad_tax_id", "bad_signup_email", "free_email", "signup_wait", "signup_wait_day", "signup_busy", "signup_expired", "signup_tries", "bad_code", "tax_id_taken", "signup_same_step", "unavailable"];
  for (const c of codes) assert.ok(s.say(c).trim());
  for (const [c, need] of [
    ["signup_off", /還沒(?:有)?開放/], ["signup_ip", /小時|稍後/], ["signup_mail", /沒有?寄出|寄不出|沒寄成/], ["signup_mail", /再寄|重寄|重新寄/], ["signup_lost", /重新(?:填|申請|開始)|再填一次/], ["signup_other", /重新整理/],
    ["signup_expired", /重新寄|重寄/], ["signup_tries", /重新寄|重寄/], ["tax_id_taken", /管理員/]
  ] as const) assert.match(s.say(c), need, c);
  const all = [...codes.slice(0, -1), "signup_off", "signup_ip", "signup_mail", "signup_lost", "signup_other"];
  assert.equal(new Set(all.map(s.say)).size, all.length, "不能都是同一句");
  assert.equal(s.say("沒看過的"), MESSAGES.unavailable);
  assert.equal(s.say("toString"), MESSAGES.unavailable);
});
