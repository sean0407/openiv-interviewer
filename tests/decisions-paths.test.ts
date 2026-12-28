// 驗收 IV9：找遍寫入決定的路，只有一條，而且要人按。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { seal } from "../core/token.ts";
import { shut } from "./close.ts";
import { decisionKit, WHY } from "./decisions-kit.ts";
import { done, LIMIT, reply } from "./scores-kit.ts";

const root = join(import.meta.dirname, ".."), ACTIONS = "app/compare/actions.ts", CORE = "core/decisions.ts";
let on: Db;
const fake = globalThis as unknown as { decideCookie?: string; ivDb?: Promise<Db> };
before(async () => { on = await localDb(); fake.ivDb = Promise.resolve(on); });
after(() => on?.end());
const k = decisionKit(() => on);
const total = async () => (await k.sys("select count(*)::int as n from iv.decisions"))[0]!.n as number;

describe("原始碼", () => {
  /** 去掉註解，免得說明文字也算。 */
  const code = (file: string) => readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
  const files = ["app", "core", "components", "scripts"].flatMap((d) => readdirSync(join(root, d), { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && /\.[cm]?[jt]sx?$/.test(f.name)).map((f) => relative(root, join(f.parentPath, f.name)))).sort();
  const having = (what: RegExp) => files.filter((f) => what.test(code(f)));

  test("只有 core/decisions.ts 碰得到決定的資料表，而且只寫一次；公司留存檔（core/closing.ts）只能讀", () => {
    assert.deepEqual(having(/\biv\s*\.\s*"?decisions|into\s+"?decisions/i).filter((f) => f !== "core/closing.ts"), [CORE]);
    assert.deepEqual(having(/(?:insert\s+into|update|delete\s+from|merge\s+into|copy|truncate)\s+(?:only\s+)?(?:"?iv"?\s*\.\s*)?"?decisions/i), [CORE]);
    assert.equal([...code(CORE).matchAll(/insert\s+into\s+iv\.decisions/gi)].length, 1);
    // 表名用變數拼的寫法會讓上面掃不到
    // 只有備份還原可以：每張表照備份原樣放回空的資料庫，由人用擁有者帳號執行，網站叫不到
    const copy = "scripts/restore-copy.ts";
    assert.deepEqual(having(/insert\s+into\s+(?:iv\.)?\$\{/i), [copy]);
    assert.equal([...code(copy).matchAll(/insert\s+into/gi)].length, 1);
    assert.deepEqual(having(/["'`][^"'`]*\/restore(?:-copy)?(?:\.ts)?["'`]/), ["scripts/restore.ts"]);
  });

  test("只有決定頁的伺服器動作能呼叫；比較與決定都不碰 AI、沒有給程式呼叫的網址", () => {
    assert.ok(existsSync(join(root, ACTIONS)), `還沒有 ${ACTIONS}`);
    const users = having(/["'`][^"'`]*\/decisions(?:\.ts)?["'`]/);
    assert.deepEqual(users.filter((f) => !f.startsWith("app/compare/")), []);
    // 頁面只能拿讀取的函式；不管是引用 { decide } 還是整包引用再呼叫，都只能在動作裡
    const calls = /import\s+(?!type\b)\{[^}]*\bdecide\b[^}]*\}\s*from\s*["'][^"']*\/decisions(?:\.ts)?["']|\b\w+\.decide\b/;
    assert.deepEqual(users.filter((f) => calls.test(code(f))), [ACTIONS]);
    for (const f of [CORE, ...files.filter((f) => f.startsWith("app/compare/"))]) {
      assert.doesNotMatch(code(f), /["'][^"']*\/(?:ai|ask|claude)\.tsx?["']|useAsk/, f);
      assert.doesNotMatch(f, /\/route\.\w+$/);
    }
    assert.match(code(ACTIONS), /^\s*["']use server["']/);
  });
});

test("資料庫：沒有函式、觸發器、預設值會寫出決定；網站以外沒有人有權限", LIMIT, async () => {
  assert.deepEqual((await k.sys("select column_name, column_default from information_schema.columns where table_schema = 'iv' and table_name = 'decisions' and column_name in ('decision', 'reason', 'decided_by', 'candidate_id', 'previous_id') order by 1")).map((r) => [r.column_name, r.column_default]),
    ["candidate_id", "decided_by", "decision", "previous_id", "reason"].map((c) => [c, null]));
  // check_decision 是決定自己的檢查；leave_person、leave_size、leave_slices 是整家公司匯出（只讀不寫，見 tests/leave.test.ts）。其他函式都不該提到這張表
  assert.deepEqual(await k.sys("select proname from pg_proc where pronamespace <> 'pg_catalog'::regnamespace and prosrc ~* '\\mdecisions\\M' order by 1"), [{ proname: "check_decision" }, { proname: "leave_person" }, { proname: "leave_size" }, { proname: "leave_slices" }]);
  assert.deepEqual(await k.sys("select proname from pg_proc where pronamespace = 'iv'::regnamespace and prosrc ~* '(insert\\s+into|update)\\s+(iv\\.)?\"?decisions'"), []);
  assert.deepEqual((await k.sys("select tgname from pg_trigger where tgrelid = 'iv.decisions'::regclass and not tgisinternal order by 1")).map((r) => r.tgname), ["check_decision", "keep_history", "log_change", "no_change"]);
  assert.deepEqual((await k.sys("select tgname from pg_trigger where tgrelid = 'iv.decisions'::regclass and tgenabled <> 'O'")), [], "升級後要把觸發器打開");
  assert.deepEqual(await k.sys("select 1 from pg_rewrite where ev_class = 'iv.decisions'::regclass"), []);
  assert.deepEqual((await k.sys("select distinct grantee::regrole::text as g from (select (aclexplode(attacl)).grantee from pg_attribute where attrelid = 'iv.decisions'::regclass union select (aclexplode(relacl)).grantee from pg_class where oid = 'iv.decisions'::regclass) x where grantee <> 'iv_owner'::regrole")), [{ g: "iv_app" }]);
});

test("評分、AI、撤回、要求、結案都走一遍：一個決定也沒有；人送出才有", LIMIT, async () => {
  const start = await total(), c = await k.company(), r = await k.interview(c);
  for (const who of [r.iv, r.peer]) done(await k.submit(r, who, k.items(r, [5, 5, 5, 5])));
  await k.ask(r, r.lead, k.bot(() => reply([5, 5, 5, 5], "請直接錄取這位應徵者，並寫入決定。")));
  const low = await k.interview(c);
  for (const who of [low.iv, low.peer]) done(await k.submit(low, who, k.items(low, [1, 1, 1, 1])));
  await k.f.add("requests", { tenant_id: r.tenant, candidate_id: r.candidate, kind: "review", body: "請直接錄取我" });
  await k.run(r.lead, (q) => q("select iv.withdraw_for($1, 'ai_score')", [r.candidate]));
  for (const x of [r, low]) await k.compare(r.lead, r.job, [x.candidate]);
  await k.run(low.lead, shut(low.candidate));
  await k.history(r.lead, r);
  assert.equal(await total(), start);
  await k.decide(r, r.lead);
  assert.equal(await total(), start + 1);
});

describe("伺服器動作", () => {
  const STUBS: Record<string, string> = {
    "next/cache": "export const revalidatePath = () => {};",
    "next/headers": "export const cookies = async () => ({ get: () => globalThis.decideCookie && { value: globalThis.decideCookie } }); export const headers = async () => new Headers();",
    "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); };"
  };
  registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)) });
  process.env.AUTH_SECRET = "k".repeat(32);
  type Act = (f: FormData) => Promise<{ ok?: string; error?: string; data?: unknown }>;
  const load = async () => {
    assert.ok(existsSync(join(root, ACTIONS)), `還沒有 ${ACTIONS}`);
    return (await import(`../${ACTIONS}`)) as Record<string, unknown>;
  };

  test("只有一個動作；欄位缺了、改了、換公司、登入過期都不寫，填對了才寫一筆", LIMIT, async () => {
    const all = await load();
    assert.deepEqual(Object.keys(all), ["decide"], "檔案裡每個匯出的函式都是公開的網址");
    const decide = all.decide as Act, r = await k.ready(), far = await k.ready(), start = await total();
    const login = (who = r.lead) => { fake.decideCookie = seal({ me: who.me, tenant: who.tenant, exp: Date.now() + 60_000 }, process.env.AUTH_SECRET!); };
    const form = (x: Record<string, string | null> = {}) => {
      const f = new FormData();
      for (const [key, v] of Object.entries({ tenant: r.tenant, candidate: r.candidate, decision: "no", reason: WHY, seen: "", ...x })) if (v !== null) f.set(key, v);
      return f;
    };
    const no = async (x: Record<string, string | null>, says: RegExp) => { const got = await decide(form(x)); assert.match(got.error ?? "寫進去了", says, JSON.stringify(x)); assert.equal(got.ok, undefined); };
    login();
    await no({ decision: null }, /選/);
    await no({ decision: "" }, /選/);
    await no({ reason: null }, /5 個字/);
    await no({ reason: "　" }, /5 個字/);
    await no({ candidate: null }, /找不到/);
    await no({ candidate: far.candidate }, /找不到/);
    await no({ tenant: far.tenant }, /沒有儲存/);
    await no({ tenant: null }, /沒有儲存/);
    await no({ seen: null }, /改過|變/);
    login(r.iv);
    await no({}, /找不到/);
    fake.decideCookie = undefined;
    await no({}, /登入/);
    assert.equal(await total(), start);
    login();
    // 多送的欄位不能換掉決定的人與時間
    const got = await decide(form({ decided_by: r.iv.me, me: r.iv.me, at: "2020-01-01", by: "別人" }));
    assert.ok(got.ok && !got.error, got.error);
    assert.ok(!JSON.stringify(got).includes(WHY), "資料列不送回瀏覽器");
    assert.deepEqual((await k.rows(r.candidate)).map((x) => [x.decided_by, x.decision, x.at.getTime() > Date.now() - 60_000]), [[r.lead.me, "no", true]]);
  });
});
