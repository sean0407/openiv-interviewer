// 公司的人沒有同意 OpenSaid 的說明與條款之前，什麼都不能存、也不能送出去（CONTRACT.md「使用者的說明與條款」）。
// 真的動作、真的網址、真的資料庫規則；next 與瀏覽器的 cookie 是假的。動作和網址從 app/ 自動找，新加的沒擋就會失敗。
// 資料庫在 tests/agree-db.test.ts，畫面在 tests/pages/agree.ts。寫功能的人不能改這三個檔。
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import { say } from "../app/interviews/words.ts";
import { localDb, type Db, type Who } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import * as signup from "../core/signup.ts";
import { openCompany } from "../core/tenants.ts";
import { seal } from "../core/token.ts";
import { C1, C2, everything, hasTable, legalFile, OPEN_ACTIONS, OPEN_ROUTES, reachable, texts, under, V1, V2, type Texts } from "./agree-kit.ts";
import { sha } from "./candidates-kit.ts";
import { closingKit } from "./closing-kit.ts";
import { part } from "./ops-kit.ts";
import { ENV } from "./pay-kit.ts";
import { mailTo, taxId } from "./signup-kit.ts";

const jar = new Map<string, string>();
Object.assign(globalThis, { testJar: { get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)! } : undefined), set: (n: string, v: string) => void jar.set(n, v), delete: (n: string | { name: string }) => void jar.delete(typeof n === "string" ? n : n.name) } });
const STUBS: Record<string, string> = {
  "next/cache": "export const revalidatePath = () => {};",
  "next/headers": "export const cookies = async () => globalThis.testJar; export const headers = async () => new Headers();",
  "next/navigation": "export const RedirectType = { replace: 'replace', push: 'push' }; export const redirect = (to) => { throw Object.assign(new Error('redirect ' + to), { digest: 'NEXT_REDIRECT;' + to }); }; export const notFound = () => { throw new Error('not found'); };"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name === "next/server" ? "next/server.js" : name, context)) });
const SITE = "https://opensaid.example.com";
Object.assign(process.env, { AUTH_SECRET: "k".repeat(32), PUBLIC_BASE_URL: SITE, DATABASE_URL: "", ANTHROPIC_API_KEY: "", IV_FAKE_AI: "" });
const load = (path: string) => import(path) as Promise<any>;

const file = legalFile();
let on: Db;
const k = closingKit(() => on), sys = k.sys;
before(async () => { on = await localDb(); (globalThis as unknown as { ivDb?: Promise<Db> }).ivDb = Promise.resolve(on); });
after(async () => { file.done(); await on?.end(); });
beforeEach(() => { file.put(texts()); process.env.IV_FAKE_LEGAL = file.path; process.env.OPENSAID_CALL = "on"; jar.clear(); });

type Staff = { me: string; tenant: string };
const login = (who: Staff, more: { device?: string } = {}) => { jar.clear(); jar.set("iv_session", seal({ ...who, at: Date.now(), exp: Date.now() + 600_000, ...more }, process.env.AUTH_SECRET!)); };
const form = (v: Record<string, string | string[]>) => { const f = new FormData(); for (const [n, x] of Object.entries(v)) for (const y of [x].flat()) f.append(n, y); return f; };
type Said = { error?: string; ok?: string; data?: unknown };
/** 叫一個動作。轉頁也算回答：{ ok: "→ 網址" }。 */
async function call(path: string, name: string, who: Staff, v: Record<string, string | string[]> = {}, more: { device?: string } = {}): Promise<Said> {
  login(who, more);
  const m = await load(`../${path}`);
  try { return await m[name](form({ tenant: who.tenant, ...v })); } catch (e) {
    const to = /^redirect (.*)$/.exec((e as Error).message)?.[1];
    if (to === undefined) throw e;
    return { ok: `→ ${to}` };
  }
}
/** 是哪一個代碼；不是錯誤就是「好」。 */
const code = (r: Said) => (r.error === undefined ? "好" : Object.keys(MESSAGES).find((c) => MESSAGES[c] === r.error) ?? r.error);
const act = async (...a: Parameters<typeof call>) => code(await call(...a));

const need = async () => assert.ok(await hasTable(sys), "還沒有 db/0018_agree.sql");
/** 直接記進資料庫：這個人（或他代表公司）同意過哪一版。 */
const agreed = async (who: Staff, kind: "user" | "company", version: string) => { await need(); await k.run(who, (q) => q("select iv.agree($1, $2)", [kind, version])); };
const all = async (c: { admin: Staff }, ...people: Staff[]) => { await agreed(c.admin, "company", C1); for (const p of [c.admin, ...people]) await agreed(p, "user", V1); };
const records = async (tenant: string) => (await sys("select account_id, kind, version from iv.agreements where tenant_id = $1 order by at, kind desc", [tenant])).map((r) => [r.account_id, r.kind, r.version]);

async function firm() {
  const c = await k.company();
  await k.f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: 9 });
  return c;
}
type Firm = Awaited<ReturnType<typeof firm>>;
const meet = (c: Firm, status: "planned" | "live") => k.interview(c, { status, consent: ["transcript", "call"] as never, team: [c.iv, c.onJob], ...(status === "live" && { talk: [["candidate", "先前的一句"]] as never }) });
async function app(who: Staff) {
  const token = randomBytes(32).toString("base64url");
  await sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [who.tenant, who.me, sha(token)]);
  return token;
}
const ROOM = "app/api/desk/interviews/[id]";
/** 桌面 App 的一次呼叫，回「狀態 代碼」或「好」。 */
const desk = async (...a: Parameters<typeof ask>) => (await ask(...a)).said;
/** 同上，也要回來的內容。 */
async function ask(token: string, method: string, route: string, at: { id?: string; line?: string } = {}, body?: unknown): Promise<{ said: string; json: any }> {
  const m = await load(`../${route}/route.ts`);
  const res: Response = await m[method](new Request(`${SITE}/api/desk`, { method, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined && { body: JSON.stringify(body) }) }), { params: Promise.resolve(at) });
  const json = res.status === 204 ? {} : await res.json();
  if (res.ok) return { said: "好", json };
  assert.equal(json.error.message, MESSAGES[json.error.code], "要有給人看的句子");
  return { said: `${res.status} ${json.error.code}`, json };
}
const line = (text = "剛說的一句") => ({ client_id: randomUUID(), speaker: "candidate", text, start_ms: 0, end_ms: 900 });
/** App 與網頁改說話的人時用的編號，是送字時自己編的那一個。 */
const spoken = async (id: string) => (await sys("select client_id from iv.lines where interview_id = $1 limit 1", [id]))[0]!.client_id as string;
const words = async (id: string) => (await sys("select text from iv.lines where interview_id = $1 order by created_at, text", [id])).map((r) => r.text);

// ---- 文字 ----
type Legal = { state: "ready" } & Texts | { state: "off" } | { state: "missing"; why: string[] };
const legal = async (env: Record<string, string | undefined>, own?: unknown) => ((await part<{ legal: (...a: unknown[]) => Legal }>("core/legal.ts", "legal")).legal(...(own === undefined ? [env] : [env, own])));
/** 看起來像正式的文字，只有這裡用。 */
const real = (): Texts => ({ user: { version: V1, approved: "2026-01-04", privacy: "虛構的隱私說明。", terms: "虛構的服務條款。" }, company: { version: C1, approved: "2026-01-04", dpa: "虛構的約定。" } });

describe("說明與條款的文字", () => {
  test("四欄都齊才能用；缺欄、空白、日期不對、還有占位或草稿字樣的都不行，而且說得出是哪一欄", async () => {
    const env = { NODE_ENV: "production" };
    assert.deepEqual(await legal(env, real()), { state: "ready", ...real() });
    const bad: [string, (t: any) => void][] = [
      ["user.version", (t) => { t.user.version = "1"; }], ["user.version", (t) => { t.user.version = "2026-02-31"; }], ["company.version", (t) => { delete t.company.version; }],
      ["user.approved", (t) => { t.user.approved = ""; }], ["company.approved", (t) => { t.company.approved = "還沒"; }],
      ["user.privacy", (t) => { t.user.privacy = " \n　"; }], ["user.terms", (t) => { t.user.terms = null; }], ["company.dpa", (t) => { t.company.dpa = 3; }],
      ...["【待填】", "【待填：公司名稱】", "【要問律師：這一段】", "草稿", "測試用"].flatMap((mark): [string, (t: any) => void][] => [["user.privacy", (t) => { t.user.privacy += mark; }], ["user.terms", (t) => { t.user.terms = mark + t.user.terms; }], ["company.dpa", (t) => { t.company.dpa += mark; }]])
    ];
    for (const [where, change] of bad) {
      const t = real();
      change(t);
      assert.deepEqual(await legal(env, t), { state: "missing", why: [where] }, where);
    }
    for (const nothing of [null, {}, [], "x"]) assert.equal((await legal(env, nothing)).state, "missing");
  });

  test("repo 裡的文字不是占位就是完整的；占位時正式環境是 missing", async () => {
    const { TEXTS } = await load("../core/legal-text.ts").catch(() => assert.fail("還沒有 core/legal-text.ts"));
    const now = await legal({ NODE_ENV: "production" });
    assert.deepEqual(now, await legal({ NODE_ENV: "production" }, TEXTS));
    assert.equal(now.state, /【待填/.test(JSON.stringify(TEXTS)) ? "missing" : "ready");
    assert.doesNotMatch(JSON.stringify(TEXTS), /虛構/, "tests/csp-verify.ts 建置時換上的假文字沒有換回來");
  });

  test("正式環境或接了真的資料庫：不理會假文字，也沒有 off", async () => {
    const hole = { user: {}, company: {} };
    for (const env of [{ NODE_ENV: "production" }, { NODE_ENV: "development", DATABASE_URL: "postgres://x" }, { NODE_ENV: "production", DATABASE_URL: "postgres://x" }, { DATABASE_URL: "postgres://x" }]) for (const more of [{}, { IV_FAKE_LEGAL: file.path }, { IV_FAKE_LEGAL: "off" }])
      assert.equal((await legal({ ...env, ...more }, hole)).state, "missing", JSON.stringify({ ...env, ...more }));
  });

  test("本機：有假文字檔就用它，每次重新讀；讀不到或不完整是 missing；沒設是 off", async () => {
    const env = { NODE_ENV: "development", IV_FAKE_LEGAL: file.path };
    assert.deepEqual(await legal(env), { state: "ready", ...texts() });
    file.put(texts(V2, C2));
    assert.deepEqual(await legal(env), { state: "ready", ...texts(V2, C2) });
    for (const broken of ["{", "null", { user: texts().user }]) { file.put(broken); assert.equal((await legal(env)).state, "missing"); }
    assert.equal((await legal({ ...env, IV_FAKE_LEGAL: `${file.path}.no` })).state, "missing");
    for (const none of [undefined, "", " "]) assert.deepEqual(await legal({ NODE_ENV: "development", IV_FAKE_LEGAL: none }), { state: "off" });
  });

  test("啟動時：缺了記一行欄位名稱，不記內容，也不丟錯；好的時候不說話", async () => {
    const { checkLegal } = await part<{ checkLegal: (env: unknown, own?: unknown) => void }>("core/legal.ts", "checkLegal");
    const said: string[] = [], was = { error: console.error, warn: console.warn, log: console.log };
    console.error = console.warn = console.log = (...a: unknown[]) => { said.push(a.join(" ")); };
    try {
      const t = real();
      t.user.terms = "機密的條款內容【待填】";
      checkLegal({ NODE_ENV: "production" }, t);
      assert.equal(said.length, 1);
      assert.match(said[0]!, /^\[legal\].*user\.terms/);
      assert.doesNotMatch(said[0]!, /機密/);
      checkLegal({ NODE_ENV: "production" }, real());
      checkLegal({ NODE_ENV: "development" });
      assert.equal(said.length, 1);
    } finally { Object.assign(console, was); }
    const { readFileSync } = await import("node:fs");
    assert.match(readFileSync("instrumentation.ts", "utf8"), /checkLegal\(\)/, "網站啟動時要叫 checkLegal()");
  });

  test("每個代碼都有自己的句子；App 會看到的三個，網站也說得出來", () => {
    const codes = ["agree_first", "agree_admin", "agree_tick", "agree_changed", "legal_missing"];
    for (const c of codes) assert.ok(MESSAGES[c], `core/errors.ts 還沒有 ${c}`);
    assert.equal(new Set(codes.map((c) => MESSAGES[c])).size, codes.length);
    for (const c of ["agree_first", "agree_admin", "legal_missing"]) {
      assert.notEqual(say(c).what, say("沒有這個代碼").what, `app/interviews/words.ts 還沒有 ${c}`);
      assert.match(say(c).what + say(c).next, /收音/, c);
      assert.match(say(c).next, /字.*留/, `${c}：字還在`);
      assert.match(say(c).next, /自己送|自動送|自動補送/, `${c}：字在等，好了之後不用人再做什麼`);
    }
    assert.match(MESSAGES.agree_admin!, /管理員/);
  });
});

// ---- 每一個動作、每一個網址 ----
const GATE = { 從沒同意過: "agree_first", 等管理員: "agree_admin", 文字還沒準備好: "legal_missing" } as const;
describe("沒有同意之前，伺服器全部擋下，一個字都不存", () => {
  for (const [state, want] of Object.entries(GATE)) {
    const world = async () => {
      const c = await firm();
      if (state === "等管理員") await agreed(c.iv, "user", V1);
      if (state === "文字還沒準備好") file.put("{");
      return c;
    };
    test(`${state}：每一個動作`, async () => {
      const c = await world(), r = await meet(c, "planned"), was = await everything(sys), wrong: string[] = [];
      let n = 0;
      for (const path of under(/(^|\/)actions\.ts$/)) {
        const m = await load(`../${path}`);
        for (const name of Object.keys(m).filter((x) => typeof m[x] === "function" && !OPEN_ACTIONS[path]?.includes(x))) {
          n++;
          const got = await call(path, name, c.iv, { job: c.job, candidate: r.candidate, interview: r.id, title: "不該存", description: "不該存", name: "不該存", email: "no@agree.test", body: "不該存" }).then(code, (e) => `丟錯 ${(e as Error).message}`);
          if (got !== want) wrong.push(`${path} ${name}：${got}`);
        }
      }
      assert.ok(n >= 25, `只找到 ${n} 個動作`);
      assert.deepEqual(wrong, [], `應該都是 ${want}`);
      assert.deepEqual(await everything(sys), was, "有東西被寫進去");
    });

    test(`${state}：每一個網址，包括問 AI 與桌面 App`, async () => {
      const c = await world(), r = await meet(c, "planned"), live = await meet(c, "live"), token = await app(c.iv), was = await everything(sys), wrong: string[] = [];
      const routes = under(/(^|\/)route(\.dev)?\.ts$/).filter((f) => !OPEN_ROUTES.includes(f));
      for (const path of routes) {
        const m = await load(`../${path}`);
        // /dev/ask 的 GET 只給測試看替身收到什麼，正式版沒有
        for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((x) => m[x] && !(x === "GET" && path.startsWith("app/dev/")))) {
          let got: string;
          if (path.startsWith("app/api/desk/")) for (const id of [r.id, live.id]) {
            got = await desk(token, method, path.replace(/\/route\.ts$/, ""), { id, line: await spoken(live.id) }, method === "GET" ? undefined : { mode: "room", lines: [line("不該存")], speaker: "unknown" });
            // 還沒開始的那一場本來就不能存字、也沒有這一句，先說哪一個都可以
            const never = id === r.id && path.includes("/lines") ? ["409 not_live", "404 not_found"] : [];
            if (![`409 ${want}`, ...never].includes(got)) wrong.push(`${method} ${path}：${got}`);
          } else {
            login(c.iv);
            const res: Response = await m[method](new Request(`${SITE}/x`, { method, headers: { origin: SITE, host: new URL(SITE).host, "sec-fetch-site": "same-origin" }, ...(method !== "GET" && { body: JSON.stringify({ tenant: c.tenant, input: { job: c.job, candidate: r.candidate, interview: r.id } }) }) }), { params: Promise.resolve({ id: r.id }) });
            got = code(await res.json().catch(() => ({ error: `${res.status}` })));
            if (got !== want) wrong.push(`${method} ${path}：${got}`);
          }
        }
      }
      assert.ok(routes.length >= 10, `只找到 ${routes.length} 個網址`);
      assert.deepEqual(wrong, [], `應該都是 ${want}`);
      assert.deepEqual(await everything(sys), was, "有東西被寫進去");
    });
  }

  for (const [state, want] of Object.entries(GATE)) test(`${state}：App 問的那一場已經不能再記錄，就先說那個，字才會馬上從電腦刪掉`, async () => {
    const c = await firm(), b = await firm(), token = await app(c.iv), wait = `409 ${want}`, none = "404 not_found";
    if (state === "等管理員") await agreed(c.iv, "user", V1);
    type Met = Awaited<ReturnType<typeof meet>>;
    const set = (item: string) => (r: Met) => k.f.add("consents", { tenant_id: c.tenant, candidate_id: r.candidate, item, granted: false, notice_id: c.notice });
    // 每一列：發生什麼、[查詢, 存面對面的字, 存線上收的字, 改說話的人, 開始, 結束]；transcript 是查詢回 200 時一定要有的
    const CASES: [string, (r: Met) => Promise<unknown>, string[]][] = [
      ["還能記錄", async () => {}, [wait, wait, wait, wait, wait, wait]],
      ["撤回逐字稿", set("transcript"), ["好", "409 no_consent", "409 no_consent", "409 no_consent", wait, wait]],
      ["結案", (r) => k.raw.close(c.lead, [r.candidate], [r.id]), ["好", "409 candidate_closed", "409 candidate_closed", "409 candidate_closed", wait, wait]],
      ["只撤回線上會議", set("call"), [wait, wait, "409 no_call_consent", wait, wait, wait]],
      ["已經結束", (r) => sys("update iv.interviews set status = 'ended' where id = $1", [r.id]), [wait, "409 not_live", "409 not_live", wait, wait, wait]],
      ["不再指派給我", (r) => sys("delete from iv.assignments where candidate_id = $1 and account_id = $2", [r.candidate, c.iv.me]), Array(6).fill(none)],
      ["刪掉了", async (r) => { await k.raw.close(c.lead, [r.candidate], [r.id]); await k.raw.drop(c.lead, r.candidate, (await sys("select name from iv.candidates where id = $1", [r.candidate]))[0]!.name as string); }, Array(6).fill(none)]
    ];
    const talk = (way: string) => ({ ...line("不該存"), way });
    const every = async (id: string, said: string) => [
      await ask(token, "GET", ROOM, { id }), await ask(token, "POST", `${ROOM}/lines`, { id }, { lines: [talk("room")] }), await ask(token, "POST", `${ROOM}/lines`, { id }, { lines: [talk("call")] }),
      await ask(token, "PATCH", `${ROOM}/lines/[line]`, { id, line: said }, { speaker: "unknown" }), await ask(token, "POST", `${ROOM}/start`, { id }, { mode: "room" }), await ask(token, "POST", `${ROOM}/end`, { id })
    ];
    const met: { what: string; id: string; said: string; want: string[] }[] = [];
    for (const [what, change, want] of CASES) {
      const r = await meet(c, "live"), said = await spoken(r.id);
      await change(r);
      met.push({ what, id: r.id, said, want });
    }
    const theirs = await meet(b, "live"), any = met[0]!.said;
    met.push({ what: "別家的", id: theirs.id, said: await spoken(theirs.id), want: Array(6).fill(none) }, { what: "不存在的", id: randomUUID(), said: any, want: Array(6).fill(none) });

    if (state === "文字還沒準備好") file.put("{");
    const was = await everything(sys), wrong: string[] = [], gone = new Set<string>();
    for (const m of met) {
      const got = await every(m.id, m.said);
      got.forEach((g, i) => { if (g.said !== m.want[i]) wrong.push(`${m.what} 第 ${i + 1} 個：${g.said}，要 ${m.want[i]}`); });
      if (m.want[0] === none) gone.add(JSON.stringify(got.map((g) => g.json)));
      if (m.want[0] === "好" && got[0]!.said === "好") {
        const { json } = got[0]!;
        assert.deepEqual([json.transcript, json.call, json.terms], [false, false, []], `${m.what}：沒同意的人不能拿到資料裡的術語`);
        assert.deepEqual(Object.keys(json).sort(), ["call", "last_ms", "status", "terms", "transcript"], m.what);
      }
    }
    assert.deepEqual(wrong, []);
    assert.equal(gone.size, 1, "沒有指派、刪掉、別家的、不存在的，要一字不差，不然問得出有沒有這一場");
    assert.deepEqual(await everything(sys), was, "有東西被寫進去，或佔住了那一場");

    // 同意之後說的一樣：先說的不是另一套規則
    file.put(texts());
    await all(c, c.iv);
    for (const m of met) {
      const now = [await desk(token, "GET", ROOM, { id: m.id }), await desk(token, "POST", `${ROOM}/lines`, { id: m.id }, { lines: [talk("room")] }), await desk(token, "POST", `${ROOM}/lines`, { id: m.id }, { lines: [talk("call")] }), await desk(token, "PATCH", `${ROOM}/lines/[line]`, { id: m.id, line: m.said }, { speaker: "unknown" })];
      now.forEach((x, i) => { if (m.want[i] !== wait) assert.equal(x, m.want[i], `${m.what} 第 ${i + 1} 個`); });
    }

    // 被登出的還是先說登入
    await sys("update iv.devices set revoked_at = now() where token_hash = $1", [sha(token)]);
    for (const m of met) assert.equal(await desk(token, "GET", ROOM, { id: m.id }), "401 signed_out", m.what);
  });

  test("頁面：context() 轉到 /agree；都同意了就照常", async () => {
    const c = await firm(), { context } = await load("../core/session.ts"), to = async (who: Staff) => { login(who); return context().then((x: any) => x.here.tenant_id, (e: Error) => e.message); };
    assert.equal(await to(c.iv), "redirect /agree");
    await all(c, c.iv);
    assert.equal(await to(c.iv), c.tenant);
    assert.equal(await to(c.lead), "redirect /agree", "別人同意的不算我的");
    file.put("{");
    assert.equal(await to(c.iv), "redirect /agree");
  });

  test("先說登入與公司的問題，再說要同意：不讓別家的人知道這家同意了沒有", async () => {
    const a = await firm(), b = await firm(), m = await load("../app/actions.ts");
    assert.equal(code(await m.addJob(form({ tenant: a.tenant }))), "signed_out");
    login(b.lead);
    assert.equal(code(await m.addJob(form({ tenant: a.tenant }))), "other_company");
    const token = await app(a.iv);
    await sys("update iv.devices set revoked_at = now() where token_hash = $1", [sha(token)]);
    assert.equal(await desk(token, "GET", "app/api/desk/interviews"), "401 signed_out");
  });

  test("同意之後，動作與 App 照常；沒有假文字的本機也不擋", async () => {
    const c = await firm(), r = await meet(c, "planned"), token = await app(c.iv);
    await all(c, c.lead, c.iv);
    assert.match((await call("app/actions.ts", "addJob", c.lead, { title: "可以開的職缺", description: "" })).ok ?? "", /→ \/jobs\//);
    assert.deepEqual([await desk(token, "GET", "app/api/desk/interviews"), await desk(token, "POST", `${ROOM}/start`, { id: r.id }, { mode: "room" }), await desk(token, "POST", `${ROOM}/lines`, { id: r.id }, { lines: [line("存得進去")] })], ["好", "好", "好"]);
    assert.deepEqual(await words(r.id), ["存得進去"]);
    delete process.env.IV_FAKE_LEGAL;
    const other = await firm();
    assert.match((await call("app/actions.ts", "addJob", other.lead, { title: "本機不擋", description: "" })).ok ?? "", /→ \/jobs\//);
  });

  test("App 換登入照常，不然看不到 /agree；同意之前說的話一句都沒有存到", async () => {
    const c = await firm(), live = await meet(c, "live"), token = await app(c.iv);
    assert.equal(await desk(token, "POST", "app/api/desk/session"), "好");
    for (let i = 0; i < 2; i++) assert.equal(await desk(token, "POST", `${ROOM}/lines`, { id: live.id }, { lines: [line("還沒同意就送")] }), "409 agree_first");
    assert.deepEqual(await words(live.id), ["先前的一句"]);
    assert.equal(await desk(token, "DELETE", "app/api/desk/session"), "好");
  });

  test("還沒同意就送來的字，連試著寫再取消也不行：資料庫一次都沒有看到", async () => {
    const c = await firm(), live = await meet(c, "live"), token = await app(c.iv);
    // 一看到這句就丟一個不認得的錯，不會被當成同意的代碼
    await sys("create function iv.saw() returns trigger language plpgsql as $$ begin if new.text like '%不能進資料庫%' then raise exception 'saw_it'; end if; return new; end $$");
    await sys("create trigger a_saw before insert on iv.lines for each row execute function iv.saw()");
    try {
      assert.equal(await desk(token, "POST", `${ROOM}/lines`, { id: live.id }, { lines: [line("不能進資料庫")] }), "409 agree_first");
      // 規則照樣查得到
      await sys("update iv.interviews set status = 'ended' where id = $1", [live.id]);
      assert.equal(await desk(token, "POST", `${ROOM}/lines`, { id: live.id }, { lines: [line("不能進資料庫")] }), "409 not_live");
    } finally {
      await sys("drop trigger a_saw on iv.lines");
      await sys("drop function iv.saw()");
    }
  });
});

// ---- 不用同意就能做的 ----
describe("收回、刪除、帶走資料、登出，不用先同意", () => {
  for (const missing of [false, true]) test(missing ? "文字還沒準備好的時候" : "從沒同意過的時候", async () => {
    const c = await firm(), r = await k.interview(c, { name: "要刪的人" }), stay = await k.interview(c, { name: "留下的人" }), token = await app(c.iv);
    const link = (await k.f.link(c.tenant, stay.candidate, c.notice)), device = (await sys("select id from iv.devices where token_hash = $1", [sha(token)]))[0]!.id;
    if (missing) file.put("{");
    const { POST } = await load("../app/closing/[id]/export/route.ts");
    login(c.lead);
    const got: Response = await POST(new Request(`${SITE}/closing/${r.candidate}/export`, { method: "POST", headers: { origin: SITE, host: new URL(SITE).host, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ tenant: c.tenant, kind: "copy" }).toString() }), { params: Promise.resolve({ id: r.candidate }) });
    assert.equal(got.status, 200, "匯出");
    assert.equal(await act("app/closing/actions.ts", "close", c.lead, { candidate: r.candidate }), "好");
    assert.equal(await act("app/closing/actions.ts", "remove", c.lead, { candidate: r.candidate, name: "要刪的人" }), "好");
    assert.equal(await k.status(r), undefined);
    assert.equal(await act("app/candidates/actions.ts", "withdraw", c.lead, { candidate: stay.candidate, item: "transcript" }), "好");
    assert.equal(await act("app/candidates/actions.ts", "revoke", c.lead, { invite: link.invite }), "好");
    assert.equal(await act("app/closing/actions.ts", "close", c.lead, { candidate: stay.candidate }), "好");
    assert.equal(await act("app/devices/actions.ts", "signOutDevice", c.iv, { device }), "好");
    assert.equal(await act("app/leave/actions.ts", "cancel", c.admin), "leave_none", "停止使用那一頁進得去");
    // 退款走到訂單那一步才被拒絕；誰能退照舊。編的收款設定，沒有這張訂單就不會連到綠界
    Object.assign(process.env, ENV, { PUBLIC_BASE_URL: SITE });
    try {
      const back = (who: Staff, more = {}) => act("app/pay/actions.ts", "refund", who, { order: randomUUID() }, more);
      assert.deepEqual([await back(c.admin), await back(c.lead), await back(c.admin, { device: sha(await app(c.admin)) })], ["not_found", "forbidden", "browser_only"], "退款");
      assert.equal(await act("app/pay/actions.ts", "buy", c.admin, { plan: "pack20" }), missing ? "legal_missing" : "agree_first", "下單還是要先同意");
    } finally { for (const n of Object.keys(ENV)) delete process.env[n]; process.env.PUBLIC_BASE_URL = SITE; }
    assert.deepEqual(await call("app/actions.ts", "switchCompany", c.iv), { ok: "→ /" });
    assert.equal(await act("app/interviews/actions.ts", "allow", c.iv, { challenge: "A".repeat(43), state: "s" }), "好", "允許 App 登入");
    assert.deepEqual(await call("app/actions.ts", "signOut", c.iv), { ok: "→ /login" });
    assert.equal(jar.has("iv_session"), false);
  });

  test("每一個不用先同意的動作，都要在不用先同意的頁面上按得到", async () => {
    const at = reachable(), wrong: string[] = [];
    for (const [path, names] of Object.entries(OPEN_ACTIONS)) {
      const m = await load(`../${path}`);
      for (const n of names) {
        assert.equal(typeof m[n], "function", `${path} 沒有 ${n}`);
        if (!at.has(`${path} ${n}`)) wrong.push(`${path} ${n}`);
      }
    }
    assert.deepEqual(wrong, [], "規則放行了，可是只有要先同意的頁面才有表單");
  });

  test("應徵者照常：公司的人都沒同意、文字也沒準備好，他還是能同意、撤回、提出要求", async () => {
    const c = await firm(), r = await k.interview(c, { status: "planned", consent: [] }), { token } = await k.f.link(c.tenant, r.candidate, c.notice);
    file.put("{");
    const m = await load("../app/c/[token]/actions.ts");
    assert.equal(code(await m.choose(form({ token, transcript: "on" }))), "好");
    assert.equal(code(await m.request(form({ token, kind: "delete", body: "請刪掉" }))), "好");
  });
});

// ---- 按下同意 ----
const PATH = "app/agree/actions.ts";
const press = async (...a: [Staff, Record<string, string>, { device?: string }?]) => { await part(PATH, "agree"); return call(PATH, "agree", ...a); };
describe("按下同意", () => {
  test("管理員一次勾兩個：記兩筆就回首頁；再按一次不多記", async () => {
    await need();
    const c = await firm();
    for (let i = 0; i < 2; i++) assert.deepEqual(await press(c.admin, { user: V1, company: C1 }), { ok: "→ /" });
    assert.deepEqual(await records(c.tenant), [[c.admin.me, "user", V1], [c.admin.me, "company", C1]]);
    assert.notEqual(await act("app/actions.ts", "addPerson", c.admin, { email: "new@agree.test", name: "新同事" }), "agree_first");
  });

  test("沒勾、勾的是舊版、有一個不對：什麼都不記", async () => {
    await need();
    const c = await firm(), nope = async (who: Staff, v: Record<string, string>, want: string, more = {}) => { assert.equal(code(await press(who, v, more)), want, JSON.stringify(v)); assert.deepEqual(await records(c.tenant), [], JSON.stringify(v)); };
    await nope(c.admin, {}, "agree_tick");
    await nope(c.admin, { user: "", company: "" }, "agree_tick");
    for (const v of [{ user: V2 }, { user: "on" }, { company: "true" }, { user: V1, company: C2 }, { user: V2, company: C1 }, { user: C1, company: V1 }]) await nope(c.admin, v as Record<string, string>, "agree_changed");
    await nope(c.lead, { user: V1, company: C1 }, "forbidden");
    await nope(c.iv, { company: C1 }, "forbidden");
    file.put(texts(V2, C1));
    await nope(c.iv, { user: V1 }, "agree_changed");
    file.put("{");
    await nope(c.iv, { user: V1 }, "legal_missing");
  });

  test("App 的視窗：自己那一份可以，代表公司那一份要到瀏覽器", async () => {
    await need();
    const c = await firm(), device = sha(await app(c.admin));
    assert.equal(code(await press(c.admin, { user: V1, company: C1 }, { device })), "browser_only");
    assert.deepEqual(await records(c.tenant), []);
    assert.equal(code(await press(c.admin, { user: V1 }, { device })), "好");
    assert.deepEqual(await records(c.tenant), [[c.admin.me, "user", V1]]);
  });

  test("面試官先同意自己的，等管理員；管理員只勾一個也記得住；之後那位管理員離開也還算數", async () => {
    await need();
    const c = await firm(), add = (who: Staff) => act("app/actions.ts", "addJob", who, { title: "職缺", description: "" });
    const first = await press(c.lead, { user: V1 });
    assert.ok(first.ok && !first.ok.startsWith("→"), "還差公司那一份，留在這一頁");
    assert.equal(await add(c.lead), "agree_admin");
    assert.equal(await add(c.admin), "agree_first");
    assert.equal(code(await press(c.admin, { user: V1 })), "好");
    assert.deepEqual([await add(c.admin), await add(c.lead)], ["agree_first", "agree_admin"], "管理員要做的是同意，不是等別人");
    assert.deepEqual(await press(c.admin, { company: C1 }), { ok: "→ /" });
    assert.equal(await add(c.lead), "好");
    await sys("update iv.memberships set is_admin = true where tenant_id = $1 and account_id = $2", [c.tenant, c.other.me]);
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [c.tenant, c.admin.me]);
    assert.equal(await add(c.lead), "好");
  });

  test("在一家同意，不算在另一家同意；表單是替別家開的不能記", async () => {
    await need();
    const c = await firm(), email = `two-${randomUUID().slice(0, 8)}@agree.test`;
    const two = await openCompany(on, "隔壁公司", [{ email, name: "兩家都有", admin: true, hire: true }]), me = two.ids[0]!;
    await k.f.add("memberships", { tenant_id: c.tenant, account_id: me, email, name: "兩家都有", can_hire: true });
    assert.deepEqual(await press({ me, tenant: two.tenant }, { user: V1, company: C1 }), { ok: "→ /" });
    assert.equal(await act("app/actions.ts", "addJob", { me, tenant: c.tenant }, { title: "職缺" }), "agree_first");
    login({ me, tenant: two.tenant });
    const { agree } = await load(`../${PATH}`);
    assert.equal(code(await agree(form({ tenant: c.tenant, user: V1 }))), "other_company");
    assert.deepEqual(await records(c.tenant), []);
  });
});

// ---- 換新版 ----
describe("換了新版要再同意", () => {
  const CHANGES: [string, () => void, string][] = [["換使用者那一組", () => file.put(texts(V2, C1)), "agree_first"], ["換公司那一組", () => file.put(texts(V1, C2)), "agree_admin"], ["文字變成不完整", () => file.put("{"), "legal_missing"]];
  for (const [what, change, want] of CHANGES) test(`${what}：進行中的那一場做得完，其他都先擋`, async () => {
    const c = await firm(), live = await meet(c, "live"), web = await meet(c, "live"), next = await meet(c, "planned"), token = await app(c.iv), late = await app(c.onJob);
    await all(c, c.lead, c.iv);
    change();
    // 進行中：查詢、重送開始、存字、改說話的人、結束，全部照常
    const at = { id: live.id, line: await spoken(live.id) }, go = (method: string, path = "", body?: unknown) => desk(token, method, ROOM + path, at, body);
    assert.deepEqual([await go("GET"), await go("POST", "/start", { mode: "room" }), await go("POST", "/lines", { lines: [line("換版之後說的")] }), await go("PATCH", "/lines/[line]", { speaker: "unknown" })], ["好", "好", "好", "好"]);
    assert.equal((await words(live.id)).includes("換版之後說的"), true);
    assert.equal(await go("POST", "/end"), "好");
    assert.equal(await go("POST", "/lines", { lines: [line("結束後才送到的最後一句")] }).then((x) => /agree|legal/.test(x)), false, "結束後補送的字，不能因為換版而不見");
    assert.equal(await act("app/interviews/actions.ts", "fixSpeaker", c.iv, { interview: web.id, line: await spoken(web.id), speaker: "unknown" }), "好");
    assert.equal(await act("app/interviews/actions.ts", "finish", c.iv, { interview: web.id }), "好");
    // 還沒開始的不能開始，別的也不能做
    assert.deepEqual([await desk(token, "POST", `${ROOM}/start`, { id: next.id }, { mode: "room" }), await desk(token, "GET", ROOM, { id: next.id }), await act("app/interviews/actions.ts", "manual", c.iv, { interview: next.id }), await act("app/actions.ts", "addJob", c.lead, { title: "不該存" })], [`409 ${want}`, `409 ${want}`, want, want]);
    assert.equal((await sys("select status from iv.interviews where id = $1", [next.id]))[0]!.status, "planned");
    // 從來沒同意過的同事，進行中的也不行
    const other = await meet(c, "live");
    const never = want === "agree_admin" ? "agree_first" : want;
    assert.equal(await desk(late, "POST", `${ROOM}/lines`, { id: other.id }, { lines: [line("不該存")] }), `409 ${never}`);
    assert.deepEqual(await words(other.id), ["先前的一句"]);
  });

  test("自己同意過舊版、公司從來沒有人代表同意過：進行中的也不行", async () => {
    const c = await firm(), live = await meet(c, "live"), token = await app(c.iv);
    await agreed(c.iv, "user", V1);
    file.put(texts(V2, C1));
    assert.equal(await desk(token, "POST", `${ROOM}/lines`, { id: live.id }, { lines: [line("不該存")] }), "409 agree_first");
    assert.deepEqual(await words(live.id), ["先前的一句"]);
  });

  test("別人的面試、不存在的面試：換版時不能多問出什麼", async () => {
    const c = await firm(), b = await firm(), theirs = await meet(b, "live"), token = await app(c.iv);
    await all(c, c.iv);
    file.put(texts(V2, C1));
    const ask = (id: string) => desk(token, "GET", ROOM, { id });
    assert.equal(await ask(theirs.id), await ask(randomUUID()), "別家進行中的和不存在的要說一樣的");
  });

  test("再同意一次就照常，舊的那筆還在", async () => {
    await need();
    const c = await firm();
    await all(c, c.lead);
    file.put(texts(V2, C2));
    assert.equal(await act("app/actions.ts", "addJob", c.lead, { title: "職缺" }), "agree_first");
    assert.equal(code(await press(c.lead, { user: V2 })), "好");
    assert.equal(await act("app/actions.ts", "addJob", c.lead, { title: "職缺" }), "agree_admin");
    assert.deepEqual(await press(c.admin, { user: V2, company: C2 }), { ok: "→ /" });
    assert.equal(await act("app/actions.ts", "addJob", c.lead, { title: "職缺", description: "" }), "好");
    assert.equal((await records(c.tenant)).length, 6);
  });
});

// ---- 註冊 ----
describe("註冊時就要勾", () => {
  const world = () => { const mails: signup.Mail[] = [], hits: string[] = []; return { mails, hits, d: { on, ip: null, mailer: { send: async (m: signup.Mail) => { mails.push(m); } }, limits: { hit: (w: string) => { hits.push(w); return true; } } } as signup.Deps }; };
  const enter = signup.enter as (d: signup.Deps, token: string | null, code: unknown, agreed?: unknown) => ReturnType<typeof signup.enter>;
  const filled = (agreed?: unknown) => ({ company: "虛構公司", tax: taxId(), email: mailTo(), name: "王測試", ...(agreed !== undefined && { agreed }) }) as signup.Fields;

  /** 輸入驗證碼那一頁沒有勾選框，重新整理沒有用：要叫人回去重新勾選。 */
  const retick = (error?: string) => { assert.match(error ?? "", /新版.*重新勾選/); assert.doesNotMatch(error!, /重新整理/); };

  test("沒勾、舊版、文字沒準備好：不碰資料庫、不寄信、不算次數", async () => {
    const w = world(), was = await everything(sys);
    for (const [agreed, want] of [[undefined, "agree_tick"], ["", "agree_tick"], [null, "agree_tick"], ["on", "agree_changed"], [V2, "agree_changed"], [C1, "agree_changed"], [3, "agree_changed"]] as const) assert.deepEqual(await signup.start(w.d, filled(agreed)), { ok: false, code: want }, String(agreed));
    file.put("{");
    assert.deepEqual(await signup.start(w.d, filled(V1)), { ok: false, code: "signup_off" });
    assert.deepEqual([w.mails, w.hits, await everything(sys)], [[], [], was]);
    assert.equal(signup.say("agree_tick"), MESSAGES.agree_tick);
    assert.match(signup.say("agree_changed"), /新版.*勾選/, "填表那一頁");
  });

  test("勾了現在這一版就能申請，填的和以前一樣；開通時還不算同意", async () => {
    await need();
    const w = world(), f = filled(V1), r = await signup.start(w.d, f);
    assert.equal(r.ok, true);
    assert.equal(w.mails.length, 1);
    const n = async () => Number((await sys("select count(*)::int as n from iv.agreements"))[0]!.n), was = await n();
    const code = /\b\d{6}\b/.exec(w.mails[0]!.text)![0];
    assert.equal((await enter(w.d, (r as signup.Started).token, code, V1)).ok, true);
    assert.equal(await n(), was, "還沒登入過，不知道是不是本人，不能先記");
  });

  test("輸入驗證碼時文字不見了或換了版：不開公司、不算一次、申請留著；恢復之後同一個驗證碼還能用", async () => {
    const w = world(), f = filled(V1), r = (await signup.start(w.d, f)) as signup.Started, code = /\b\d{6}\b/.exec(w.mails[0]!.text)![0], was = await everything(sys), hits = w.hits.length;
    const no = async (want: string, agreed: unknown) => { assert.deepEqual(await enter(w.d, r.token, code, agreed), { ok: false, code: want }); assert.deepEqual([w.hits.length, await everything(sys)], [hits, was], `${want}：什麼都不能動`); };
    file.put("{");
    await no("signup_off", V1);
    file.put(texts(V2, C1));
    await no("agree_changed", V1);
    file.put(texts(V1, C2));
    for (const none of [undefined, null, "", V2]) await no("agree_changed", none);
    assert.deepEqual(await enter(w.d, r.token, code, V1), { ok: true }, "公司那一份換版，和註冊時勾的無關");
  });

  test("真的表單：輸入驗證碼時換了版，說清楚、記得原本的申請；改勾新版就能開通", async () => {
    const box = signup.fakeMail(), limits = { hit: () => true };
    (globalThis as any).ivSignup = { limits, box };
    const was = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = "development";
    try {
      const m = await load("../app/signup/actions.ts"), f = filled(V1) as any, last = () => /\b\d{6}\b/.exec(box.mails.at(-1)!.text)![0];
      const made = async () => (await sys("select 1 from iv.tenants where tax_id = $1", [f.tax])).length, press = async () => (await m.confirm(form({ email: f.email, code: last() }))) as Said;
      jar.clear();
      await assert.rejects(m.apply(form(f)), /redirect \/signup\/code/);
      const cookie = jar.get(signup.COOKIE);
      file.put("{");
      assert.deepEqual([(await press()).error, await made(), jar.get(signup.COOKIE)], [signup.say("signup_off"), 0, cookie]);
      file.put(texts(V2, C1));
      const { error } = await press();
      assert.deepEqual([await made(), jar.get(signup.COOKIE)], [0, cookie]);
      retick(error);
      await assert.rejects(m.apply(form({ ...f, agreed: V2 })), /redirect \/signup\/code/);
      await assert.rejects(press(), /redirect \/signup\/code/);
      assert.equal(await made(), 1);
    } finally { if (was === undefined) delete (process.env as any).NODE_ENV; else (process.env as Record<string, string>).NODE_ENV = was; delete (globalThis as any).ivSignup; }
  });

  test("真的表單：重寄記得勾過哪一版，換版之後重寄要重看", async () => {
    const box = signup.fakeMail(), limits = { hit: () => true };
    (globalThis as any).ivSignup = { limits, box };
    const was = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = "development";
    try {
      const m = await load("../app/signup/actions.ts"), { agreed: _, ...f } = filled(V1) as any;
      jar.clear();
      assert.equal(code(await m.apply(form(f))), "agree_tick");
      await assert.rejects(m.apply(form({ ...f, agreed: V1 })), /redirect \/signup\/code/);
      assert.equal(code(await m.resend(form({ email: f.email }))), "好");
      file.put(texts(V2, C1));
      retick(((await m.resend(form({ email: f.email }))) as Said).error);
      assert.equal(box.mails.length, 2);
    } finally { if (was === undefined) delete (process.env as any).NODE_ENV; else (process.env as Record<string, string>).NODE_ENV = was; delete (globalThis as any).ivSignup; }
  });
});
