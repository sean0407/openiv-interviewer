// 公司註冊的 IP 次數記在共用的資料庫，換一台主機也算得到（core/signup.ts 的 sharedLimits、db/0022_signup_shared.sql）。
// 真的 Postgres、多條連線、網站身分；回復檔用 PGlite。IP 是文件保留的範圍，密鑰是假的。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { as, localDb, type Db, type Query, type Row } from "../core/db.ts";
import * as s from "../core/signup.ts";
import { openPostgres } from "./quota-kit.ts";
import { codeIn, mailTo, taxId } from "./signup-kit.ts";

type Make = (o?: { on?: Db; secret?: string }) => s.Limiter;
const root = join(import.meta.dirname, ".."), UP = join(root, "db/0022_signup_shared.sql"), DOWN = join(root, "db/rollback/0022_signup_shared.sql");
const T = { timeout: 30_000 }, SECRET = "s".repeat(32), IP = "203.0.113.77", NOBODY = { me: null, tenant: null };
const make = (s as unknown as { sharedLimits?: Make }).sharedLimits!;
const site = globalThis as unknown as { ivDb?: Promise<Db> };
let pg: Awaited<ReturnType<typeof openPostgres>>, has = false;
const sys: Query = (sql, params) => pg.owner.tx((q) => q(sql, params));
before(async () => { pg = await openPostgres(); has = (await sys("select to_regclass('iv.signup_hits') is not null as ok"))[0]!.ok; }, { timeout: 25000 });
after(async () => { await pg?.close(); });
beforeEach(async () => {
  for (const t of ["signup_sends", "signups", ...(has ? ["signup_hits"] : [])]) await sys(`delete from iv.${t}`);
});
const need = () => {
  assert.ok(has, "還沒有 db/0022_signup_shared.sql");
  assert.equal(typeof make, "function", "core/signup.ts 還沒有 sharedLimits");
};
const check = (name: string, f: () => Promise<void>) => test(name, T, async () => { need(); await f(); });

const shared = (more: { on?: Db; secret?: string } = {}) => make({ on: pg.app, secret: SECRET, ...more });
const host = async () => shared({ on: (await pg.program()).db });
const count = async (l: s.Limiter, what: "start" | "code", ip: string | null, n: number) => (await Promise.all(Array.from({ length: n }, () => l.hit(what, ip)))).filter(Boolean).length;
const inOrder = async (n: number, f: (i: number) => boolean | Promise<boolean>) => { const got: boolean[] = []; for (let i = 0; i < n; i++) got.push(await f(i)); return got; };
const first = (yes: number, n: number) => Array.from({ length: n }, (_, i) => i < yes);
const rows = async () => (await sys("select key, last, times, h::text as whole from iv.signup_hits h order by key")) as { key: string; last: Date; times: Date[]; whole: string }[];
/** 把紀錄往前撥幾分鐘；不給 key 就是全部。 */
const age = (minutes: number, key?: string) => sys(`update iv.signup_hits set last = last - make_interval(mins => $1),
  times = array(select u.t - make_interval(mins => $1) from unnest(times) with ordinality u(t, n) order by u.n) where $2::text is null or key = $2`, [minutes, key ?? null]);
/** 記下送進資料庫的每一句與參數，和開了幾個交易。 */
function watch(on: Db) {
  const it = { txs: 0, seen: [] as string[], db: { end: async () => {}, tx: (run) => { it.txs += 1; return on.tx((q) => run((sql, params) => { it.seen.push(sql, JSON.stringify(params ?? [])); return q(sql, params); })); } } as Db };
  return it;
}
const down = () => Promise.reject(Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }));
const broken: Db = { tx: down, end: async () => {} };
/** 網站自己的資料庫與密鑰換成測試的；globalThis.ivSignup 清掉，等於剛開起來的主機。 */
async function website(f: () => Promise<void>, on?: Db, secret: string | null = SECRET) {
  const was = [site.ivDb, process.env.AUTH_SECRET] as const;
  site.ivDb = Promise.resolve(on ?? pg.app);
  if (secret === null) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = secret;
  s.forget();
  try { await f(); } finally {
    s.forget();
    site.ivDb = was[0];
    if (was[1] === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = was[1];
  }
}

describe("很多台主機", () => {
  // 不先看檔案或函式在不在：現在的程式要因為次數沒有跟著走而失敗
  test("換一台主機，次數還在：用網站自己的 site()", T, async () => {
    await website(async () => {
      const env = { NODE_ENV: "production", AUTH_SECRET: SECRET };
      const one = s.site(env).limits;
      assert.deepEqual([await count(one, "start", IP, 12), await count(one, "code", IP, 32)], [10, 30], "第一台");
      s.forget();
      // 網址多一段，Node 會重新載入一份模組：模組裡的變數也是全新的
      const fresh = "../core/signup.ts?second-host";
      const two = ((await import(fresh)) as typeof s).site(env).limits;
      assert.deepEqual([await two.hit("start", IP), await two.hit("code", IP)], [false, false], "換一台主機，次數又從零開始：同一個 IP 又能申請、又能輸入碼");
    });
  });

  check("兩個程式輪流用同一個 IP：合起來剛好 10 次申請、30 次輸入碼，分開算", async () => {
    const two = [await host(), await host()];
    assert.deepEqual(await inOrder(14, (i) => two[i % 2]!.hit("start", IP)), first(10, 14));
    assert.deepEqual(await inOrder(34, (i) => two[i % 2]!.hit("code", IP)), first(30, 34));
    assert.deepEqual([await two[1]!.hit("start", IP), await two[0]!.hit("start", "203.0.113.78")], [false, true]);
  });

  check("很多次同時來（多條連線、還沒有紀錄的新來源）：每一輪也剛好是上限", async () => {
    const hosts: s.Limiter[] = [];
    for (let i = 0; i < 8; i++) hosts.push(await host());
    for (let round = 1; round <= 5; round++) for (const [what, most] of [["start", 10], ["code", 30]] as const) {
      const got = await Promise.all(Array.from({ length: most + 20 }, (_, i) => hosts[i % hosts.length]!.hit(what, `198.51.100.${round}`)));
      assert.equal(got.filter(Boolean).length, most, `第 ${round} 輪 ${what}`);
    }
  });

  check("兩個交易撞在一起：第二個等第一個提交，才看得到次數", async () => {
    const key = randomBytes(32).toString("base64url"), one = (q: Query) => q("select iv.signup_hit('start', $1) as ok", [key]);
    const race = async () => { const r = await pg.inTurn<Row[], Row[]>([NOBODY, one], [NOBODY, one]); return [r.first.value?.[0]?.ok, r.second.value?.[0]?.ok]; };
    assert.deepEqual(await race(), [true, true], "還沒有紀錄時");
    for (let i = 0; i < 7; i++) await as(NOBODY, one, pg.app);
    assert.deepEqual(await race(), [true, false], "只剩一次時");
    assert.deepEqual((await rows()).map((r) => r.times.length), [10]);
  });
});

describe("滑動的一小時", () => {
  check("59 分鐘還擋著、61 分鐘恢復；被擋的那次不記、不延長", async () => {
    const l = shared();
    assert.equal(await count(l, "start", IP, 10), 10);
    await age(59);
    const was = await rows();
    assert.deepEqual(await inOrder(3, () => l.hit("start", IP)), first(0, 3));
    assert.deepEqual(await rows(), was, "被擋下的不能改到紀錄");
    await age(2);
    assert.deepEqual(await inOrder(12, () => l.hit("start", IP)), first(10, 12));
    assert.deepEqual((await rows()).map((r) => r.times.length), [10], "過期的時間不能一直留著");
  });

  check("不是整點歸零：只有滿一小時的那幾次讓出來", async () => {
    const l = shared();
    assert.equal(await count(l, "start", IP, 4), 4);
    await age(40);
    assert.equal(await count(l, "start", IP, 9), 6);
    await age(21);
    assert.deepEqual(await inOrder(6, () => l.hit("start", IP)), first(4, 6));
  });
});

describe("隱私與壞掉時不放行", () => {
  check("資料庫裡、送進資料庫的東西都沒有 IP，也沒有不需要密鑰就試得出來的雜湊", async () => {
    const on = watch(pg.app), l = shared({ on: on.db }), v6 = "2001:db8:aa:bb::5";
    for (const ip of [IP, v6]) for (const what of ["start", "code"] as const) assert.equal(await l.hit(what, ip), true);
    const kept = await rows(), all = [...kept.map((r) => r.whole), ...on.seen].join("\n").toLowerCase();
    assert.ok(kept.length >= 2);
    const plain = [IP, v6, "2001:db8:aa:bb", "2001:0db8:00aa:00bb", "20010db800aa00bb", "cb00714d"];
    for (const p of plain) assert.ok(!all.includes(p.toLowerCase()), p);
    const guesses = plain.flatMap((p) => [p, ...["start", "code"].flatMap((w) => [`${w} ${p}`, `${w}${p}`, `${w}:${p}`, `${w}\0${p}`])]);
    for (const g of guesses) for (const enc of ["hex", "base64", "base64url"] as const) {
      // 只比前 20 個字：截短的也算
      for (const alg of ["sha256", "sha1", "md5", "sha512"]) assert.ok(!all.includes(createHash(alg).update(g).digest(enc).slice(0, 20).toLowerCase()), `${alg} ${enc} ${JSON.stringify(g)}`);
      // 有密鑰但沒有加用途的，和別處用同一把密鑰算的分不開
      assert.ok(!all.includes(createHmac("sha256", SECRET).update(g).digest(enc).slice(0, 20).toLowerCase()), `沒有加用途 ${JSON.stringify(g)}`);
    }
    assert.ok(!all.includes(SECRET));
  });

  check("換密鑰，鍵就不同", async () => {
    assert.equal(await count(shared(), "start", IP, 11), 10);
    const [a] = await rows();
    assert.equal(await count(shared({ secret: "t".repeat(32) }), "start", IP, 11), 10);
    const all = await rows();
    assert.equal(all.length, 2);
    assert.ok(all.some((r) => r.key === a!.key));
  });

  check("來源的算法和記憶體那一份一樣：IPv6 看 /64、包成 IPv6 的 IPv4 還原、認不出的算同一個", async () => {
    const l = shared(), n = async (ip: string | null, times = 1) => (await inOrder(times, () => l.hit("start", ip))).filter(Boolean).length;
    let got = 0;
    for (let i = 0; i < 20; i++) got += await n(`2001:db8:1:2::${i.toString(16)}`);
    assert.deepEqual([got, await n("2001:0DB8:0001:0002:ffff:0:0:1"), await n("2001:db8:1:3::1")], [10, 0, 1]);
    assert.deepEqual([await n("203.0.113.7", 10), await n("::ffff:203.0.113.7"), await n("::ffff:cb00:7107"), await n("::ffff:203.0.113.8")], [10, 0, 0, 1]);
    assert.deepEqual([await n(null, 5), await n("", 7), await n(null), await n("192.0.2.1")], [5, 5, 0, 1]);
  });

  check("沒有密鑰或不到 32 字：hit 丟錯、什麼都不記，申請與輸入碼回 unavailable；不給就用 AUTH_SECRET", async () => {
    await website(async () => {
      for (const l of [make({ on: pg.app }), make({ on: pg.app, secret: "" }), make({ on: pg.app, secret: "x".repeat(31) })]) await assert.rejects(async () => l.hit("start", IP));
      process.env.AUTH_SECRET = "y".repeat(31);
      await assert.rejects(async () => make({ on: pg.app }).hit("code", IP));
      delete process.env.AUTH_SECRET;
      let sent = 0;
      const d: s.Deps = { mailer: { send: async () => { sent += 1; } }, limits: make({ on: pg.app }), ip: IP, on: pg.app };
      assert.deepEqual(await s.start(d, { company: "虛構公司", tax: taxId(), email: mailTo(), name: "王測試" }), { ok: false, code: "unavailable" });
      assert.deepEqual(await s.enter(d, "no-such-token", "123456"), { ok: false, code: "unavailable" });
      assert.deepEqual([sent, await rows(), await sys("select 1 from iv.signups")], [0, [], []]);
      process.env.AUTH_SECRET = SECRET;
      assert.equal(await count(make({ on: pg.app }), "start", IP, 4), 4);
      assert.equal(await count(shared(), "start", IP, 10), 6, "和明講同一把密鑰是同一份");
    }, undefined, null);
  });

  check("資料庫壞掉：hit 丟錯，不放行；不給資料庫就用網站的", async () => {
    await assert.rejects(async () => shared({ on: broken }).hit("start", IP));
    const midway: Db = { end: async () => {}, tx: (run) => pg.app.tx((q) => run((sql, params) => (sql.includes("signup_hit") ? down() : q(sql, params)))) };
    await assert.rejects(async () => shared({ on: midway }).hit("start", IP));
    const mine = watch(pg.app);
    await website(async () => {
      assert.equal(await make({ secret: SECRET }).hit("start", IP), true);
      assert.equal(mine.txs, 1);
      site.ivDb = Promise.resolve(broken);
      await assert.rejects(async () => make({ secret: SECRET }).hit("start", IP));
    }, mine.db);
  });

  check("每一次 hit 是自己的一個交易，回來時已經提交", async () => {
    const on = watch(pg.app), l = shared({ on: on.db });
    for (let i = 1; i <= 3; i++) {
      assert.equal(await l.hit("start", IP), true);
      assert.deepEqual([on.txs, (await rows()).map((r) => r.times.length)], [i, [i]]);
    }
  });

  check("site()：只有本機開發、沒接資料庫時記在記憶體；其他一律記在共用的資料庫", async () => {
    const on = watch(pg.app);
    await website(async () => {
      assert.equal(await count(s.site({ NODE_ENV: "development", DATABASE_URL: "" }).limits, "start", IP, 11), 10);
      assert.deepEqual([on.txs, await rows()], [0, []], "本機假信箱那種不碰資料庫");
      const others = [{ NODE_ENV: "production" }, { NODE_ENV: "test" }, {}, { NODE_ENV: "development", DATABASE_URL: "postgres://x" }];
      for (const env of others) assert.equal(await s.site({ ...env, AUTH_SECRET: SECRET }).limits.hit("start", IP), true, JSON.stringify(env));
      assert.deepEqual([on.txs, (await rows()).map((r) => r.times.length)], [others.length, [others.length]]);
    }, on.db);
  });
});

describe("真的走一遍", () => {
  check("第 11 次申請 signup_ip：沒寄信、申請沒增加；被拒絕的申請也算一次", async () => {
    const mails: s.Mail[] = [], on = watch(pg.app);
    const d: s.Deps = { mailer: { send: async (m) => { mails.push(m); } }, limits: shared(), ip: IP, on: on.db };
    const form = (more: Partial<s.Fields> = {}) => ({ company: "虛構公司", tax: taxId(), email: mailTo(), name: "王測試", ...more }) as s.Fields;
    for (let i = 0; i < 7; i++) assert.ok((await s.start(d, form())).ok);
    for (const [more, code] of [[{ tax: "12345678" }, "bad_tax_id"], [{ email: "boss@gmail.com" }, "free_email"], [{ company: "" }, "bad_company"]] as const) assert.deepEqual(await s.start(d, form(more)), { ok: false, code });
    const kept = async () => (await sys("select x::text as x from iv.signups x union all select y::text from iv.signup_sends y order by 1")).map((r) => r.x);
    const was = await kept(), txs = on.txs;
    assert.deepEqual(await s.start(d, form()), { ok: false, code: "signup_ip" });
    assert.deepEqual([mails.length, on.txs, await kept()], [7, txs, was]);
    assert.equal(was.length, 14);
  });

  check("第 31 次輸入碼 signup_ip：申請一個字都沒動，過一小時同一個驗證碼還能開通", async () => {
    const mails: s.Mail[] = [], on = watch(pg.app);
    const d: s.Deps = { mailer: { send: async (m) => { mails.push(m); } }, limits: shared(), ip: IP, on: on.db };
    const r = await s.start(d, { company: "虛構公司", tax: taxId(), email: mailTo(), name: "王測試" });
    assert.ok(r.ok);
    const code = codeIn(mails[0]!.text);
    for (let i = 0; i < 30; i++) assert.deepEqual(await s.enter(d, r.token, "x"), { ok: false, code: "bad_code" });
    const was = await sys("select x::text as x from iv.signups x"), txs = on.txs;
    assert.deepEqual(await s.enter(d, r.token, code), { ok: false, code: "signup_ip" });
    assert.deepEqual([on.txs, await sys("select x::text as x from iv.signups x")], [txs, was]);
    await age(61);
    assert.deepEqual(await s.enter(d, r.token, code), { ok: true });
  });
});

const key = () => randomBytes(32).toString("base64url");
const hit = async (what: unknown, k: unknown) => (await as(NOBODY, (q) => q("select iv.signup_hit($1, $2) as ok", [what, k]), pg.app))[0]!.ok as boolean;
const purge = () => as(NOBODY, (q) => q("select iv.signup_purge()"), pg.app);
/** 叫一次，回傳資料表裡新增那一列的鍵（存的鍵長什麼樣由寫的人決定）。 */
async function added(what = "start") {
  const had = new Set((await rows()).map((r) => r.key));
  assert.equal(await hit(what, key()), true);
  const more = (await rows()).map((r) => r.key).filter((k) => !had.has(k));
  assert.equal(more.length, 1);
  return more[0]!;
}
const left = async () => (await rows()).map((r) => r.key).sort();
/** 兩秒內要做完：清除不能等別人的鎖。 */
async function soon<T>(p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([p, new Promise<never>((_, no) => { timer = setTimeout(no, 2000, new Error("卡住了")); })]); } finally { clearTimeout(timer); }
}

describe("表、權限、函式", () => {
  check("只有 key、last、times；key 是主鍵；有 RLS、沒有規則；網站身分讀寫不了", async () => {
    const columns = await sys("select attname as c, format_type(atttypid, atttypmod) as t from pg_attribute where attrelid = 'iv.signup_hits'::regclass and attnum > 0 and not attisdropped order by 1");
    assert.deepEqual(columns.map((r) => [r.c, r.t]), [["key", "text"], ["last", "timestamp with time zone"], ["times", "timestamp with time zone[]"]]);
    assert.deepEqual((await sys("select pg_get_constraintdef(oid) as d from pg_constraint where conrelid = 'iv.signup_hits'::regclass and contype = 'p'")).map((r) => r.d), ["PRIMARY KEY (key)"]);
    const [t] = await sys(`select relrowsecurity as rls, relowner::regrole::text as owner, (select count(*)::int from pg_policies where schemaname = 'iv' and tablename = 'signup_hits') as rules
      from pg_class where oid = 'iv.signup_hits'::regclass`);
    assert.deepEqual({ ...t }, { rls: true, owner: "iv_owner", rules: 0 });
    for (const role of ["iv_app", "iv_pay", "iv_job", "iv_ops"]) assert.equal((await sys("select has_any_column_privilege($1, 'iv.signup_hits', 'select, insert, update, references') or has_table_privilege($1, 'iv.signup_hits', 'delete, truncate, trigger') as yes", [role]))[0]!.yes, false, role);
    for (const sql of ["select 1 from iv.signup_hits", "insert into iv.signup_hits (key) values ('x')", "update iv.signup_hits set times = '{}'", "delete from iv.signup_hits", "truncate iv.signup_hits"])
      await assert.rejects(as(NOBODY, (q) => q(sql), pg.app), { code: "42501" }, sql);
  });

  check("signup_hit：擁有者權限、search_path 固定、volatile、只有網站身分能用", async () => {
    const f = await sys(`select p.oid::regprocedure::text as f, p.prorettype::regtype::text as gives, p.prosecdef as definer, p.proowner::regrole::text as owner, p.provolatile as v, p.proconfig as config,
      array(select r from unnest(array['iv_app', 'iv_pay', 'iv_job', 'iv_ops', 'public']) r where has_function_privilege(r, p.oid, 'execute')) as who
      from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.proname = 'signup_hit'`);
    assert.deepEqual(f.map((r) => ({ ...r })), [{ f: "iv.signup_hit(text,text)", gives: "boolean", definer: true, owner: "iv_owner", v: "v", config: ["search_path=pg_catalog, pg_temp"], who: ["iv_app"] }]);
  });

  check("參數不對一律 refused，什麼都不記", async () => {
    const k = key();
    const bad: [unknown, unknown][] = [
      ...[null, "", "START", "start ", "signup", "other"].map((w): [unknown, unknown] => [w, k]),
      ...[null, "", k.slice(1), `${k}a`, `${k}\n`, `\n${k}`, `+${k.slice(1)}`, `/${k.slice(1)}`, `=${k.slice(1)}`, ` ${k.slice(1)}`, "字".repeat(43)].map((x): [unknown, unknown] => ["start", x])
    ];
    for (const [what, k] of bad) await assert.rejects(hit(what, k), { code: "P0001", message: "refused" }, JSON.stringify([what, k]));
    assert.deepEqual(await rows(), []);
  });

  check("直接叫函式：申請 10、輸入碼 30；同一個 p_key 兩種也不互相吃次數", async () => {
    const a = key(), b = key();
    assert.deepEqual(await inOrder(12, () => hit("start", a)), first(10, 12));
    assert.deepEqual(await inOrder(32, () => hit("code", a)), first(30, 32));
    assert.deepEqual(await inOrder(32, () => hit("code", b)), first(30, 32));
    assert.deepEqual(await inOrder(12, () => hit("start", b)), first(10, 12));
    assert.deepEqual([await hit("start", a), await hit("start", key()), await hit("start", "-_".repeat(21) + "A")], [false, true, true]);
  });

  check("時間用資料庫的 clock_timestamp：同一個交易裡的兩次也不一樣", async () => {
    const k = key();
    await as(NOBODY, async (q) => {
      for (const sql of ["select iv.signup_hit('start', $1)", "select pg_sleep(0.05), $1::text", "select iv.signup_hit('start', $1)"]) await q(sql, [k]);
    }, pg.app);
    const [r] = await rows();
    assert.ok(r!.times[1]!.getTime() - r!.times[0]!.getTime() >= 40);
  });
});

describe("清除", () => {
  check("signup_purge 清掉過一小時的，沒到的留著；原本清申請與寄送紀錄的事照做", async () => {
    const old = [await added(), await added("code")], near = await added(), fresh = await added();
    for (const k of old) await age(61, k);
    await age(59, near);
    for (const days of [2, 0]) await sys(`insert into iv.signups (token_hash, code_hash, company, tax_id, email, name, created_at) values ($1, 'c', '虛構公司', '04595257', $1, '王測試', now() - make_interval(days => $2))`, [`t${days}`, days]);
    await sys("insert into iv.signup_sends (email_hash, tax_id, at) values ('old', '04595257', now() - interval '25 hours'), ('new', '04595257', now() - interval '23 hours')");
    await purge();
    assert.deepEqual(await left(), [near, fresh].sort());
    assert.deepEqual((await sys("select token_hash as k from iv.signups union all select email_hash from iv.signup_sends order by 1")).map((r) => r.k), ["new", "t0"]);
  });

  check("signup_hit 也順手清一些，沒到期的不動；自己那一列過期了就重新算", async () => {
    const old: string[] = [];
    for (let i = 0; i < 20; i++) old.push(await added());
    const near = await added(), mine = key();
    for (let i = 0; i < 10; i++) await hit("start", mine);
    await age(61);
    await age(-2, near);
    const there = async () => (await left()).filter((k) => old.includes(k)).length;
    assert.equal(await hit("start", mine), true);
    assert.ok((await there()) < 20, "一次都沒清");
    for (let i = 0; i < 20; i++) await hit("code", mine);
    assert.equal(await there(), 0);
    const all = await rows();
    assert.ok(all.some((r) => r.key === near));
    assert.deepEqual(all.filter((r) => r.key !== near).map((r) => r.times.length).sort((a, b) => a - b), [1, 20]);
  });

  check("別人鎖著一列過期的：清除與 hit 都先跳過它、不等，別的照清", async () => {
    const [a, b, c] = [await added(), await added(), await added()];
    await age(61);
    await pg.owner.tx(async (q) => {
      await q("select 1 from iv.signup_hits where key = $1 for update", [a]);
      assert.equal(await soon(hit("start", key())), true);
      await soon(purge());
      const now = await left();
      assert.deepEqual([now.includes(a), now.includes(b), now.includes(c)], [true, false, false]);
    });
    await purge();
    assert.ok(!(await left()).includes(a));
  });

  check("過期的那一列正在記新的一次（還沒提交）：清除不等它，也不能刪掉", async () => {
    const k = key();
    await hit("start", k);
    await age(61);
    let release!: () => void, ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), reached = new Promise<void>((r) => { ready = r; });
    const writing = as(NOBODY, async (q) => { await q("select iv.signup_hit('start', $1)", [k]); ready(); await gate; }, pg.app);
    try {
      await Promise.race([reached, writing]);
      await soon(purge());
    } finally { release(); }
    await writing;
    assert.deepEqual((await rows()).map((r) => r.times.length), [1]);
  });

  check("很多過期的同時被記與被清：不互相卡住、不出錯", async () => {
    for (let round = 0; round < 3; round++) {
      const keys = Array.from({ length: 16 }, key);
      await Promise.all(keys.map((k) => hit("start", k)));
      await age(61);
      const got = await Promise.all([...keys.map((k) => hit("start", k)), purge(), ...keys.map(() => hit("code", key())), purge()]);
      assert.equal(got.filter((x) => x === true).length, 32);
    }
    assert.ok((await rows()).every((r) => r.times.length === 1));
  });
});

test("回復檔：表與函式不見、別的規則不變、signup_purge 照舊能用；再套一次和原來一樣", { timeout: 60_000 }, async () => {
  for (const f of [UP, DOWN]) assert.ok(existsSync(f), `還沒有 ${f}`);
  const mine = await localDb();
  try {
    const apply = (path: string) => mine.tx((q) => q(`do $file$ begin execute $body$${readFileSync(path, "utf8")}$body$; end $file$`));
    const rules = async () => (await mine.tx((q) => q(`select oid::regprocedure::text || pg_get_functiondef(oid) || proowner::regrole || coalesce(proacl::text, '') as x from pg_proc where pronamespace = 'iv'::regnamespace
      union all select conrelid::regclass || conname || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'iv'::regnamespace
      union all select tablename || policyname || coalesce(qual, '') || coalesce(with_check, '') from pg_policies where schemaname = 'iv'
      union all select indexdef from pg_indexes where schemaname = 'iv'
      union all select a.attrelid::regclass || '.' || attname || format_type(atttypid, atttypmod) || attnotnull || coalesce(attacl::text, '') from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'iv'::regnamespace and c.relkind = 'r' and attnum > 0 and not attisdropped
      union all select relname || relrowsecurity || relowner::regrole || coalesce(relacl::text, '') from pg_class where relnamespace = 'iv'::regnamespace order by 1`))).map((r) => r.x as string);
    const purgeNow = async () => (await mine.tx((q) => q("select prosrc, prosecdef, proowner::regrole::text as owner, proacl::text as acl, proconfig::text as config from pg_proc where oid = 'iv.signup_purge()'::regprocedure")))[0]!;
    const NEW = /^(iv\.)?signup_hits| ON iv\.signup_hits |^iv\.signup_hit\(/, PURGE = /^iv\.signup_purge\(\)/;
    const full = await rules(), with22 = await purgeNow();
    await as(NOBODY, (q) => q("select iv.signup_hit('start', $1)", [key()]), mine);
    await apply(DOWN);
    const plain = await rules(), without = await purgeNow();
    assert.deepEqual(plain.filter((x) => !PURGE.test(x)), full.filter((x) => !NEW.test(x) && !PURGE.test(x)));
    assert.doesNotMatch(without.prosrc, /signup_hit/);
    assert.deepEqual({ ...without, prosrc: "" }, { ...with22, prosrc: "" });
    await mine.tx((q) => q("insert into iv.signup_sends (email_hash, tax_id, at) values ('old', '04595257', now() - interval '25 hours')"));
    await as(NOBODY, (q) => q("select iv.signup_purge()"), mine);
    assert.deepEqual(await mine.tx((q) => q("select 1 from iv.signup_sends")), []);
    await apply(UP);
    assert.deepEqual(await rules(), full);
    await apply(DOWN); assert.deepEqual(await rules(), plain); await apply(UP);
  } finally { await mine.end(); }
});
