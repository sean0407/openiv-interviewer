// 人員變動通知的接線：真的 app/actions.ts、/closing/sweep 與資料庫規則（PGlite）；next、說明與條款是替身，寄信服務的 fetch 換掉，不連外。
// 通知本身的規則在 tests/role-notices.test.ts。全部虛構。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { as, localDb, type Db, type Query, type Who } from "../core/db.ts";
import { messageOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { openCompany } from "../core/tenants.ts";
import { seal } from "../core/token.ts";
import { jobDb } from "./closing-kit.ts";

const fake = globalThis as unknown as { roleJar: Map<string, string>; roleJobs: Promise<unknown>[]; ivDb?: Promise<Db>; ivJob?: Promise<Db> };
const STUBS: Record<string, string> = {
  "next/headers": "const jar = () => globalThis.roleJar; export const cookies = async () => ({ get: (n) => jar().has(n) ? { name: n, value: jar().get(n) } : undefined, set: (n, v) => void jar().set(n, v), delete: (n) => void jar().delete(n) }); export const headers = async () => new Headers({ host: 'opensaid.example.com' });",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};",
  "next/server": "export const after = (job) => { globalThis.roleJobs.push(job); };"
};
STUBS["next/server.js"] = STUBS["next/server"]!;
// 說明與條款擋不擋是別的檔在查；寄信服務只在正式環境開，那時占位文字會擋住每個人
STUBS["./legal.ts"] = "export const blocked = async () => null;";
registerHooks({
  resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)),
  // 直接畫元件：.tsx 用專案的 TypeScript 轉掉 JSX，樣式檔只要有 class 名稱
  load: (url, context, next) => {
    if (url.endsWith(".module.css")) return { format: "module", source: "export default new Proxy({}, { get: (_, k) => k });", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const source = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true } }).outputText;
    return { format: "module", source, shortCircuit: true };
  }
});
const SECRET = "k".repeat(32), CRON = "cron-secret-for-test-only-".padEnd(40, "c");
Object.assign(process.env, {
  NODE_ENV: "production", VERCEL_ENV: "production", MAIL_KEY: "re_fake_KEY_0123456789", MAIL_FROM: "面試官 <no-reply@mail.example.com>", AUTH_SECRET: SECRET, JOB_CRON_SECRET: CRON,
  DATABASE_URL: "postgres://fake@localhost/none", JOB_DATABASE_URL: "postgres://fake@localhost/none", ANTHROPIC_API_KEY: "", IV_FAKE_AI: "", ALERT_TO: ""
});
const load = (path: string) => import(path) as Promise<Record<string, any>>;
const acts = await load("../app/actions.ts");
const route = await load("../app/closing/sweep/route.ts");
const { RoleNotices } = await load("../components/role-notices.tsx");
const roles = await load("../core/roles.ts");

type Staff = { me: string; tenant: string };
type Mail = { to: string; subject: string; text: string };
let on: Db;
const sys = (sql: string, params?: unknown[]) => on.tx((q) => q(sql, params));
const run = <X>(who: Who, f: (q: Query) => Promise<X>) => as(who, f, on);
/** 寄信服務：ok 寄成、fail 回 500、down 連不上、hang 卡到放行。 */
let mode: "ok" | "fail" | "down" | "hang" = "ok", mails: Mail[] = [], release = () => {}, atSend: (() => Promise<void>) | null = null;
const web = globalThis.fetch;
before(async () => {
  on = await localDb();
  fake.ivDb = Promise.resolve(on);
  fake.ivJob = Promise.resolve(jobDb(on));
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    assert.equal(String(url), "https://api.resend.com/emails", "只准寄信");
    const m = JSON.parse(String(init!.body)) as Mail;
    if (atSend) await atSend();
    if (mode === "down") throw new Error("ECONNREFUSED");
    if (mode === "hang") await new Promise<void>((ok) => { const was = release; release = () => { was(); ok(); }; });
    if (mode === "fail") return Response.json({ message: "no" }, { status: 500 });
    mails.push(m);
    return Response.json({ id: "fake-id" });
  }) as typeof fetch;
}, { timeout: 60_000 });
after(async () => { globalThis.fetch = web; await on?.end(); });
/** 別的測試留下的全部當作兩天前寄過。 */
const quiet = () => sys("update iv.role_notice_people set mailed_at = now() - interval '2 days', mail_tried_at = now() - interval '2 days' where mailed_at is null or mailed_at > now() - interval '1 hour'");
beforeEach(async () => { await quiet(); mode = "ok"; mails = []; release = () => {}; atSend = null; fake.roleJar = new Map(); fake.roleJobs = []; });

const signIn = (who: Staff) => { fake.roleJar = new Map([["iv_session", seal({ ...who, exp: Date.now() + 600_000, at: Date.now() }, SECRET)]]); };
const form = (who: Staff, v: Record<string, string>) => { const f = new FormData(); f.set("tenant", who.tenant); for (const [n, x] of Object.entries(v)) f.set(n, x); return f; };
type Result = { ok?: string; error?: string };
/** 用這個人按一次；超過 3 秒沒回來就是在等寄信。 */
async function press(who: Staff, action: string, values: Record<string, string>): Promise<Result> {
  signIn(who);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([acts[action](form(who, values)) as Promise<Result>, new Promise<never>((_, no) => { timer = setTimeout(no, 3000, new Error(`${action} 一直沒回來：在等寄信`)); })]);
  } finally { clearTimeout(timer); }
}
/** after() 登記的工作全部做完；不能丟錯。 */
const settled = async () => { await Promise.all(fake.roleJobs.splice(0)); };

let serial = 0;
async function firm(second = true) {
  const tag = `w${++serial}-${randomUUID().slice(0, 6)}`, email = (k: string) => `${k}@${tag}.test`;
  const people = [["a", { admin: true, hire: true }], ...(second ? [["b", { admin: true }] as const] : []), ["l", { hire: true }], ["i", { hire: true }]] as const;
  const { tenant, ids } = await openCompany(on, `${tag}虛構公司`, people.map(([k, more]) => ({ email: email(k), name: `${k}同事`, ...more })));
  const who = Object.fromEntries(people.map(([k], n) => [k, { me: ids[n]!, tenant }])) as Record<"a" | "b" | "l" | "i", Staff>;
  const job = await run(who.l ?? who.a, (q) => h.addJob(q, who.l, "門市主管", "虛構的職缺內容"));
  return { ...who, tenant, job, tag, email, name: `${tag}虛構公司` };
}
type Firm = Awaited<ReturnType<typeof firm>>;
const version = async (x: Staff) => String((await sys("select version from iv.memberships where tenant_id = $1 and account_id = $2", [x.tenant, x.me]))[0]!.version);
const save = async (c: Firm, x: Staff, v: { admin?: boolean; active?: boolean }) => press(c.a, "editPerson", { account: x.me, version: await version(x), hire: "on", ...(v.admin ? { admin: "on" } : {}), ...(v.active === false ? {} : { active: "on" }) });
const assign = (c: Firm, x: Staff, lead: boolean, by = c.a) => press(by, "assign", { job: c.job, account: x.me, lead: lead ? "1" : "0" });
const unassign = (c: Firm, x: Staff, by = c.a) => press(by, "unassign", { job: c.job, account: x.me });
const addPerson = (c: Firm, who: string, admin: boolean) => press(c.a, "addPerson", { email: c.email(who), name: `${who}同事`, ...(admin ? { admin: "on" } : {}) });
const sentTo = () => mails.map((m) => m.to).sort();
const marks = async (tenant: string) => (await sys("select count(mail_tried_at)::int as tried, count(mailed_at)::int as mailed, count(*)::int as all from iv.role_notice_people where tenant_id = $1", [tenant]))[0] as { tried: number; mailed: number; all: number };
const told = (n: number) => `已通知 ${n} 位管理員或負責人。`, ALONE = "目前沒有別人可通知，這次的紀錄會留著。";
const ADDED = "已加入。對方用這個 Email 的 Google 帳號就能登入。";
const T = { timeout: 30_000 };

describe("按下去之後的那一句", () => {
  test("assign：已通知 N 位／目前沒有別人／不用通知只有原本那句", T, async () => {
    const c = await firm(), one = await firm(false);
    assert.deepEqual(await assign(c, c.i, true), { ok: `已更新。${told(2)}` });
    assert.deepEqual(await assign(c, c.i, true), { ok: "已更新。" });
    // 只剩一位管理員、職缺的負責人就是他自己
    await sys("update iv.memberships set can_hire = true where tenant_id = $1", [one.tenant]);
    const mine = await run(one.a, (q) => h.addJob(q, one.a, "店員", "內容"));
    assert.deepEqual(await assign({ ...one, job: mine }, one.i, true), { ok: `已更新。${ALONE}` });
  });

  test("unassign", T, async () => {
    const c = await firm();
    await assign(c, c.i, true);
    assert.deepEqual(await unassign(c, c.i), { ok: `已移除。${told(3)}` });
    await assign(c, c.i, false);
    assert.deepEqual(await unassign(c, c.i), { ok: "已移除。" });
    // 被拿掉的那位已經停用、也沒有別人
    const one = await firm(false);
    await sys("update iv.memberships set can_hire = true where tenant_id = $1", [one.tenant]);
    const mine = await run(one.a, (q) => h.addJob(q, one.a, "店員", "內容"));
    await assign({ ...one, job: mine }, one.i, true);
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [one.tenant, one.i.me]);
    assert.deepEqual(await unassign({ ...one, job: mine }, one.i), { ok: `已移除。${ALONE}` });
  });

  test("addPerson", T, async () => {
    const c = await firm(), one = await firm(false);
    assert.deepEqual(await addPerson(c, "boss", true), { ok: ADDED + told(1) });
    assert.deepEqual(await addPerson(c, "plain", false), { ok: ADDED });
    assert.deepEqual(await addPerson(one, "boss", true), { ok: ADDED + ALONE });
  });

  test("editPerson", T, async () => {
    const c = await firm(), one = await firm(false);
    assert.deepEqual(await save(c, c.i, { admin: true }), { ok: `已儲存。${told(1)}` });
    assert.deepEqual(await save(c, c.i, { admin: true }), { ok: "已儲存。" });
    assert.deepEqual(await save(c, c.i, {}), { ok: `已儲存。${told(2)}` });
    assert.deepEqual(await save(one, one.i, { admin: true }), { ok: `已儲存。${ALONE}` });
  });
});

describe("做完之後寄信", () => {
  const CHANGES: [string, (c: Firm) => Promise<Result>, ("b" | "l" | "i")[]][] = [
    ["assign", (c) => assign(c, c.i, true), ["b", "l"]],
    ["unassign", async (c) => { await on.tx(async (q) => { await q("select set_config('app.tenant', $1, true)", [c.tenant]); await q("insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, true)", [c.tenant, c.job, c.i.me]); }); return unassign(c, c.i); }, ["b", "i", "l"]],
    ["addPerson", (c) => addPerson(c, "boss", true), ["b"]],
    ["editPerson", (c) => save(c, c.i, { admin: true }), ["b"]]
  ];
  for (const [name, change, want] of CHANGES) test(`${name}：提交之後用 after() 寄給收件人，記成寄過`, T, async () => {
    const c = await firm();
    atSend = async () => { assert.ok((await sys("select 1 from iv.role_notices where tenant_id = $1", [c.tenant]))[0], "還沒提交就在寄"); };
    assert.ok((await change(c)).ok);
    assert.equal(fake.roleJobs.length, 1, "要登記給 after()，平台才會等它做完");
    await settled();
    assert.deepEqual(sentTo(), want.map((k) => c.email(k)));
    assert.ok(mails.every((m) => m.text.includes(c.name)));
    const m = await marks(c.tenant);
    assert.equal(m.mailed, m.all);
  });

  test("不用通知、沒做成的：不寄", T, async () => {
    const c = await firm();
    await assign(c, c.i, false, c.l);
    assert.ok((await unassign(c, c.l)).error, "唯一的負責人移不掉");
    assert.ok((await addPerson(c, "a", true)).error, "重複的成員");
    await settled();
    assert.deepEqual(mails, []);
  });

  for (const [how, m] of [["卡住", "hang"], ["回 500", "fail"], ["連不上", "down"]] as const) test(`寄信${how}：結果照舊、不讓人等，變動成立`, T, async () => {
    const c = await firm();
    mode = m;
    assert.deepEqual(await assign(c, c.i, true), { ok: `已更新。${told(2)}` });
    assert.equal((await sys("select lead from iv.job_members where job_id = $1 and account_id = $2", [c.job, c.i.me]))[0]!.lead, true);
    if (m === "hang") {
      // 放行到寄完
      const work = settled();
      let over = false;
      void work.then(() => { over = true; });
      while (!over) { release(); release = () => {}; await new Promise((r) => setTimeout(r, 20)); }
      await work;
    } else {
      await settled();
      assert.deepEqual([(await marks(c.tenant)).mailed, mails.length], [0, 0]);
    }
  });

  test("還不能寄（沒設金鑰）：結果照舊，不領也不寄", T, async () => {
    const c = await firm(), key = process.env.MAIL_KEY;
    delete process.env.MAIL_KEY;
    try {
      assert.deepEqual(await assign(c, c.i, true), { ok: `已更新。${told(2)}` });
      await settled();
      assert.deepEqual([mails.length, (await marks(c.tenant)).tried], [0, 0]);
    } finally { process.env.MAIL_KEY = key; }
  });
});

describe("seeRoles", () => {
  const ids = async (who: Staff) => (await run(who, (q) => q("select id, seen from iv.my_role_notices()"))) as { id: string; seen: boolean }[];
  test("按知道了只記自己看過；亂填的回一句話", T, async () => {
    const c = await firm();
    await assign(c, c.i, true);
    const [n] = await ids(c.b);
    assert.deepEqual(await press(c.b, "seeRoles", { ids: "x" }), { error: messageOf("not_found") });
    assert.deepEqual(await press(c.b, "seeRoles", {}), { error: messageOf("not_found") });
    assert.equal((await ids(c.b))[0]!.seen, false);
    assert.deepEqual(await press(c.b, "seeRoles", { ids: n!.id }), { ok: "已記下。之後有新的變動，會再出現在這裡。" });
    assert.deepEqual([(await ids(c.b))[0]!.seen, (await ids(c.l))[0]!.seen], [true, false]);
  });
});

describe("/closing/sweep 補寄", () => {
  const call = async (key = CRON) => { const r: Response = await route.GET(new Request("https://opensaid.example.com/closing/sweep", { headers: { authorization: `Bearer ${key}` } })); return { status: r.status, body: await r.json() }; };
  /** 有一件通知還沒寄（不經過網站的動作）。 */
  async function waiting() {
    const c = await firm();
    await run(c.a, (q) => h.assign(q, c.tenant, c.job, c.i.me, true));
    return c;
  }
  test("寄出還沒寄成的，只寄一次；密鑰不對不寄", T, async () => {
    const c = await waiting();
    assert.equal((await call("x".repeat(40))).status, 401);
    assert.deepEqual(mails, []);
    assert.equal((await call()).status, 200);
    assert.deepEqual(sentTo(), [c.email("b"), c.email("l")]);
    await call();
    assert.equal(mails.length, 2);
  });

  test("做完寄失敗的，過 5 分鐘由排程補上", T, async () => {
    const c = await firm();
    mode = "down";
    await assign(c, c.i, true);
    await settled();
    await sys("update iv.role_notice_people set mail_tried_at = mail_tried_at - interval '6 minutes' where tenant_id = $1", [c.tenant]);
    mode = "ok";
    assert.equal((await call()).status, 200);
    assert.deepEqual(sentTo(), [c.email("b"), c.email("l")]);
  });

  test("maxDuration 容得下寄信的 40 秒上限加最後一封，也不超過平台的 300 秒", T, async () => {
    const most = route.maxDuration as number;
    assert.equal(typeof most, "number", "沒有設 maxDuration");
    // 40 秒、最後一封最多 4.5 秒，再加停用與提醒
    assert.ok(most >= 60 && most <= 300, `maxDuration 是 ${most}`);
  });

  test("補寄失敗不影響回覆", T, async () => {
    const clean = await call();
    const c = await waiting();
    for (const m of ["fail", "down"] as const) {
      mode = m;
      assert.deepEqual(await call(), clean, m);
      await sys("update iv.role_notice_people set mail_tried_at = mail_tried_at - interval '6 minutes' where tenant_id = $1", [c.tenant]);
    }
    assert.equal((await marks(c.tenant)).mailed, 0);
  });
});

// ---- 那一塊畫出來的樣子 ----
/** 畫出來的 HTML 裡看得到的：按鈕的字、送出去的編號、各區的則數。 */
function drawn(groups: unknown[]) {
  const html = renderToStaticMarkup(createElement(RoleNotices, { groups }));
  const plain = (x: string) => x.replace(/<[^>]*>/g, "");
  const top = html.split("<details")[0]!;
  return {
    html, text: plain(html), button: plain(/<button[^>]*>(.*?)<\/button>/.exec(html)?.[1] ?? ""),
    ids: /name="ids" value="([^"]*)"/.exec(html)?.[1]?.split(",") ?? [], open: (top.match(/<li>/g) ?? []).length, first: plain(/<li>(.*?)<\/li>/.exec(html)?.[1] ?? "")
  };
}
/** 假的 n 則，前 big 則動到負責人，但排在最後面（最舊）。 */
const fake_ = (n: number, big = 0) => Array.from({ length: n }, (_, k) => {
  const important = k >= n - big, id = `id-${k}`, was = "none", now = important ? "lead" : "interviewer";
  return { key: id, actor: { id: "a", name: "甲", email: "a@x.test" }, person: { id, name: `${important ? "重大" : "小事"}${k}`, email: `${k}@x.test` }, job: { id: "j", title: "店長" },
    steps: [{ id, at: new Date(), was, now, job_id: "j" }], count: 1, last: now, held: important ? "lead" : null, alone: false, seen: false, ids: [id] };
});
describe("畫出來：太多時分次看", () => {
  for (const [n, button, more] of [[1, "知道了", 0], [3, "知道了", 0], [4, "知道了，4 則都看過了", 0], [500, "知道了，500 則都看過了", 0], [501, "知道了，這 500 則都看過了", 1], [1100, "知道了，這 500 則都看過了", 600]] as const) test(`${n} 則沒看過`, T, async () => {
    const d = drawn(fake_(n));
    assert.equal(d.button, button);
    assert.equal(d.ids.length, Math.min(n, 500));
    assert.equal(d.open, Math.min(n, 3));
    assert.ok(d.text.includes(`${n} 則沒看過`));
    if (more) assert.ok(d.text.includes(`另外還有 ${more} 則`)); else assert.ok(!d.text.includes("另外還有"));
    assert.equal((d.html.match(/<li>/g) ?? []).length, Math.min(n, 500), "一次只畫這一批");
  });

  test("重大的排最前、一定在這一批裡", T, async () => {
    const d = drawn(fake_(1100, 2));
    assert.ok(d.first.includes("重大1098"), d.first);
    assert.ok(d.ids.includes("id-1098") && d.ids.includes("id-1099"));
    assert.equal(d.ids.length, 500);
  });

  test("姓名與 Email 用 bdi 隔開：特殊字元不會把後面的 Email 倒過來", T, async () => {
    const g = fake_(1);
    g[0]!.person.name = "\u202e王";
    assert.match(drawn(g).html, /<bdi>\u202e王<\/bdi>.*<bdi>0@x\.test<\/bdi>/);
  });

  test("1,100 則按三次全部清完：每一次真的動作都收下，重大的第一批就清掉", { timeout: 300_000 }, async () => {
    const c = await firm(), head = randomUUID().slice(0, 8);
    await sys(`insert into iv.accounts (id, email) select ($1 || '-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, $1 || '-' || i || '@many.test' from generate_series(1, 1100) i`, [head]);
    await on.tx(async (q) => {
      await q("select set_config('app.tenant', $1, true)", [c.tenant]);
      await q("insert into iv.memberships (tenant_id, account_id, email, name) select $1, id, email, '很多人' from iv.accounts where email like $2", [c.tenant, `${head}-%`]);
    });
    // 600 件舊的管理員變動（重大），500 件新的加面試官（小事）
    await sys(`with n as (insert into iv.role_notices (tenant_id, at, actor, account_id, job_id, was, now, alone)
        select $1, now() - interval '1 day' + make_interval(secs => k), $2, id, case when k > 600 then $3::uuid end, case when k > 600 then 'none' else 'member' end, case when k > 600 then 'interviewer' else 'admin' end, false
          from (select id, row_number() over (order by id) as k from iv.accounts where email like $4) x returning id, tenant_id)
      insert into iv.role_notice_people (tenant_id, notice_id, account_id) select tenant_id, id, $5 from n`, [c.tenant, c.a.me, c.job, `${head}-%`, c.b.me]);
    const page = async () => drawn(roles.group(await run(c.b, (q) => roles.list(q))));
    const took: number[] = [];
    for (const [button, size, more] of [["知道了，這 500 則都看過了", 500, 600], ["知道了，這 500 則都看過了", 500, 100], ["知道了，100 則都看過了", 100, 0]] as const) {
      const d = await page();
      assert.deepEqual([d.button, d.ids.length], [button, size]);
      if (more) assert.ok(d.text.includes(`另外還有 ${more} 則`), `另外還有 ${more} 則`);
      if (!took.length) assert.ok(!d.text.includes("加入職缺"), "第一批要全是重大的");
      signIn(c.b);
      const at = Date.now();
      assert.deepEqual(await acts.seeRoles(form(c.b, { ids: d.ids.join(",") })), { ok: "已記下。之後有新的變動，會再出現在這裡。" });
      took.push(Date.now() - at);
    }
    console.log(`知道了三次各花 ${took.join("、")} 毫秒`);
    const done = await page();
    assert.equal(done.button, "");
    assert.ok(done.text.includes("看過的 1100 則"));
    assert.ok(took.every((ms) => ms < 10_000), `按一次要 ${Math.max(...took)} 毫秒`);
  });
});
