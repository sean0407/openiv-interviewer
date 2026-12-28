// 找遍結案、匯出、刪除的路，以及驗收 IV15：沒有錄音錄影、沒有留在磁碟的檔案、紀錄與 git 裡沒有 AI 金鑰。寫功能的人不能改這個檔。
// 桌面 App 的磁碟與安裝檔要等 I3 合併後再補（CONTRACT.md「結案、匯出、刪除」最後一段）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { claudeAi } from "../core/claude.ts";
import { localDb, type Db } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { scoreByAi } from "../core/scores.ts";
import { seal } from "../core/token.ts";
import { closingKit, csv } from "./closing-kit.ts";
import { LIMIT } from "./scores-kit.ts";
import { fakeClaude, reply } from "../scripts/fake-claude.ts";

const root = join(import.meta.dirname, ".."), ACTIONS = "app/closing/actions.ts", CORE = "core/closing.ts", EXPORT = "app/closing/[id]/export/route.ts", SWEEP = "app/closing/sweep/route.ts";
let on: Db;
const fake = globalThis as unknown as { closeCookie?: string; ivDb?: Promise<Db>; ivJob?: Promise<Db> };
before(async () => { on = await localDb(); fake.ivDb = Promise.resolve(on); });
after(() => on?.end());
const k = closingKit(() => on);
const code = (file: string) => readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const files = ["app", "core", "components", "scripts"].flatMap((d) => readdirSync(join(root, d), { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && /\.[cm]?[jt]sx?$/.test(f.name)).map((f) => relative(root, join(f.parentPath, f.name)))).sort();
const having = (what: RegExp, among = files) => among.filter((f) => what.test(code(f)));
const site = files.filter((f) => !f.startsWith("scripts/"));
const need = (f: string) => assert.ok(existsSync(join(root, f)), `還沒有 ${f}`);

const STUBS: Record<string, string> = {
  "next/cache": "export const revalidatePath = () => {};",
  "next/headers": "export const cookies = async () => ({ get: () => globalThis.closeCookie && { value: globalThis.closeCookie } }); export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); };"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)) });
process.env.AUTH_SECRET = "k".repeat(32);
const login = (who?: { me: string; tenant: string }) => { fake.closeCookie = who && seal({ me: who.me, tenant: who.tenant, exp: Date.now() + 60_000 }, process.env.AUTH_SECRET!); };

describe("原始碼", () => {
  test("只有 core/closing.ts 叫得到結案、匯出、刪除與停用；別處不能直接改狀態或刪應徵者", () => {
    assert.deepEqual(having(/iv\s*\.\s*"?(?:close_candidates|note_export|delete_candidate|closing_run|closing_counts)/), [CORE]);
    assert.deepEqual(having(/delete\s+from\s+iv\.(?!job_members|assignments|skills)|(?:insert\s+into|update)\s+iv\.closings|update\s+iv\.candidates\s+set\s+[^`"']*\bstatus\b/i, site), []);
    const calls = (name: string) => having(new RegExp(`import\\s+(?!type\\b)\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["'][^"']*/closing(?:\\.ts)?["']|\\b\\w+\\.${name}\\(`), site.filter((f) => f !== CORE));
    assert.deepEqual([calls("closeCandidates"), calls("deleteCandidate"), calls("exportFile"), calls("sweep").filter((f) => !f.startsWith("app/pay/"))], [[ACTIONS], [ACTIONS], [EXPORT], [SWEEP]]);
  });

  test("這一塊不碰 AI、不寫檔案、不把內容寫進紀錄；檔案內容不進網址", () => {
    const mine = [CORE, ...files.filter((f) => f.startsWith("app/closing/"))];
    assert.ok(mine.length > 1, "還沒有 app/closing/");
    for (const f of mine) {
      assert.doesNotMatch(code(f), /["'][^"']*\/(?:ai|ask|claude)\.tsx?["']|useAsk/, f);
      assert.doesNotMatch(code(f), /["'](?:node:)?(?:fs|fs\/promises|os|child_process)["']|localStorage|sessionStorage|indexedDB|caches\./, f);
      assert.doesNotMatch(code(f), /console\.\w+\([^)]*(?:name|email|body|file|form)/i, f);
      assert.doesNotMatch(code(f), /unstable_cache|["']use cache["']|force-cache|createObjectURL\([^)]*\)[^;]*console/, f);
    }
  });
});

describe("伺服器動作", () => {
  type Act = (f: FormData) => Promise<{ ok?: string; error?: string; data?: unknown }>;
  const form = (x: Record<string, string | string[]>) => { const f = new FormData(); for (const [key, v] of Object.entries(x)) for (const one of [v].flat()) f.append(key, one); return f; };
  test("只有結案與刪除兩個；換公司、沒登入、不是負責人、姓名不對都不動；對了才做，而且不送回資料", LIMIT, async () => {
    need(ACTIONS);
    const all = (await import(`../${ACTIONS}`)) as Record<string, Act>, r = await k.ready({ status: "live" }), b = await k.interview(r), far = await k.ready();
    assert.deepEqual(Object.keys(all).sort(), ["close", "remove"], "檔案裡每個匯出的函式都是公開的網址");
    assert.match(code(ACTIONS), /^\s*["']use server["']/);
    const no = async (go: Act, x: Record<string, string | string[]>, says: RegExp) => { const got = await go(form(x)); assert.match(got.error ?? "做了", says, JSON.stringify(x)); assert.equal(got.ok, undefined); };
    const both = { tenant: r.tenant, candidate: [r.candidate, b.candidate], live: r.id }, one = { tenant: r.tenant, candidate: r.candidate, name: "林測試" };
    login();
    await no(all.close!, both, /登入/); await no(all.remove!, one, /登入/);
    login(r.iv);
    await no(all.close!, both, /找不到|權限/); await no(all.remove!, one, /找不到|權限/);
    login(r.lead);
    await no(all.close!, { ...both, tenant: far.tenant }, /沒有儲存/);
    await no(all.close!, { candidate: r.candidate }, /沒有儲存/);
    await no(all.close!, { tenant: r.tenant }, /./);
    await no(all.close!, { ...both, candidate: [r.candidate, far.candidate] }, /找不到|權限/);
    await no(all.close!, { tenant: r.tenant, candidate: [r.candidate, b.candidate] }, /改過|變/);
    await no(all.remove!, one, /還沒結案/);
    assert.deepEqual([await k.status(r), await k.status(b)], ["active", "active"]);
    const done = await all.close!(form(both));
    assert.ok(done.ok && !done.error, done.error);
    assert.deepEqual([await k.status(r), await k.status(b)], ["closed", "closed"]);
    await no(all.remove!, { ...one, name: "別人" }, /姓名/);
    await no(all.remove!, { tenant: r.tenant, candidate: r.candidate }, /姓名/);
    const gone = await all.remove!(form(one));
    assert.ok(gone.ok && !gone.error, gone.error);
    for (const x of [done, gone]) assert.ok(!JSON.stringify(x).includes("林測試"));
    assert.equal(await k.status(r), undefined);
    await no(all.remove!, one, /找不到/);
  });
});

describe("下載", () => {
  const ORIGIN = "http://127.0.0.1:3210";
  const load = async () => { need(EXPORT); return (await import(`../${EXPORT}`)) as Record<string, (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>>; };
  const ask = async (id: string, x: Record<string, string>, headers: Record<string, string> = {}) =>
    (await load()).POST!(new Request(`${ORIGIN}/closing/${id}/export`, { method: "POST", headers: { origin: ORIGIN, host: "127.0.0.1:3210", "sec-fetch-site": "same-origin", ...headers }, body: new URLSearchParams(x) }), { params: Promise.resolve({ id }) });

  test("只收自己網站送來的 POST；下載回應不能快取、檔名沒有個資、內容和 exportFile 一樣", LIMIT, async () => {
    const r = await k.ready();
    await k.shut(r.lead, [r]);
    assert.deepEqual(Object.keys(await load()).filter((x) => /^[A-Z]+$/.test(x)), ["POST"], "GET 會被預先載入，也會留在網址紀錄");
    login(r.lead);
    for (const kind of ["copy", "company"]) {
      const res = await ask(r.candidate, { tenant: r.tenant, kind });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      const name = decodeURIComponent(res.headers.get("content-disposition") ?? "");
      assert.match(name, /^attachment;/); assert.ok(!name.includes("林測試") && !name.includes(r.candidate), "檔名不能有姓名或編號");
      assert.match(name, kind === "copy" ? /應徵者資料副本-[\d-]+\.txt/ : /公司留存檔-[\d-]+\.csv/);
      const got = Buffer.from(await res.arrayBuffer()).toString("utf8");
      assert.equal(got, (await k.save(r.lead, r, kind)).body);
      if (kind === "company") csv(got);
    }
  });

  test("別的網站、沒登入、換公司、不是負責人、種類亂填：沒有內容、有一句話、不能快取", LIMIT, async () => {
    const r = await k.ready(), far = await k.ready(), logged = () => k.audits(r.candidate).then((x) => x.filter((y) => /export/.test(y.action)).length);
    const good = { tenant: r.tenant, kind: "copy" };
    const cases: [string, typeof r.lead | undefined, string, Record<string, string>, Record<string, string>, number[]][] = [
      ["別的網站", r.lead, r.candidate, good, { origin: "https://evil.example.com", "sec-fetch-site": "cross-site" }, [403]], ["沒有來源", r.lead, r.candidate, good, { origin: "null" }, [403]],
      ["沒登入", undefined, r.candidate, good, {}, [401]], ["面試官", r.iv, r.candidate, good, {}, [404]], ["別家公司", far.lead, r.candidate, { ...good, tenant: far.tenant }, {}, [404]],
      ["換公司", r.lead, r.candidate, { ...good, tenant: far.tenant }, {}, [409]], ["亂打的 id", r.lead, "亂打", good, {}, [404]], ["種類", r.lead, r.candidate, { ...good, kind: "all" }, {}, [400, 409]]
    ];
    for (const [what, who, id, body, headers, want] of cases) {
      login(who);
      const res = await ask(id, body, headers), text = await res.text();
      assert.ok(want.includes(res.status), `${what} ${res.status}`);
      assert.match(res.headers.get("cache-control") ?? "", /no-store/, what);
      assert.equal(res.headers.get("content-disposition"), null, what);
      assert.ok(Object.values(MESSAGES).includes(JSON.parse(text).error), `${what} ${text}`);
      for (const no of ["林測試", "lin.test@"]) assert.ok(!text.includes(no), what);
    }
    assert.equal(await logged(), 0);
  });
});

describe("每天的排程", () => {
  const call = async (auth?: string) => { need(SWEEP); const { GET } = (await import(`../${SWEEP}`)) as { GET: (r: Request) => Promise<Response> }; return GET(new Request("http://127.0.0.1:3210/closing/sweep", { headers: auth === undefined ? {} : { authorization: auth } })); };
  test("設定範例有排程要的兩個名稱：有說明、沒有值；約定寫了怎麼部署", () => {
    const env = readFileSync(join(root, ".env.example"), "utf8").split("\n");
    for (const name of ["JOB_CRON_SECRET", "JOB_DATABASE_URL"]) {
      const at = env.findIndex((l) => l.startsWith(`${name}=`));
      assert.ok(at > 0, `.env.example 沒有 ${name}`);
      assert.equal(env[at], `${name}=`, `${name} 不能放值`);
      assert.match(env[at - 1]!, /^# .{8,}/, `${name} 上一行要有說明`);
    }
    const plan = readFileSync(join(root, "CONTRACT.md"), "utf8").split("**部署每天的停用**")[1]?.split("\n\n")[0] ?? "";
    for (const has of [/沒接上之前不能上線/, /UTC 16:30/, /\/closing\/sweep/, /iv_job/, /NOINHERIT/i, /401/, /500/, /通知/]) assert.match(plan, has);
  });

  test("沒有密鑰、密鑰不對、網站沒設密鑰都是 401，什麼都不做；對了只回數量；重跑是 0", LIMIT, async () => {
    const r = await k.ready(), key = randomBytes(24).toString("hex");
    await k.shut(r.lead, [r]); await k.aged(r, 31);
    login(r.lead); // 登入的人也不能叫
    delete process.env.JOB_CRON_SECRET;
    for (const auth of [undefined, "", "Bearer ", "Bearer undefined", `Bearer ${key}`]) assert.equal((await call(auth)).status, 401);
    process.env.JOB_CRON_SECRET = " ";
    assert.equal((await call("Bearer ")).status, 401);
    process.env.JOB_CRON_SECRET = key;
    for (const other of ["CRON_SECRET", "SIGNUP_CRON_SECRET", "LEAVE_CRON_SECRET"]) {
      const was = process.env[other];
      process.env[other] = key;
      try { assert.equal((await call(`Bearer ${key}`)).status, 401, `和 ${other} 一樣就不能用`); } finally { if (was === undefined) delete process.env[other]; else process.env[other] = was; }
    }
    for (const auth of [undefined, "", "Bearer ", key, `Bearer ${key}x`, `bearer ${key}`]) assert.equal((await call(auth)).status, 401, auth);
    assert.equal(await k.status(r), "closed");
    const res = await call(`Bearer ${key}`), text = await res.text();
    assert.equal(res.status, 200); assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    const got = JSON.parse(text);
    assert.deepEqual(Object.keys(got).sort(), ["disabled", "done", "reminded"]);
    assert.ok(got.disabled >= 1 && got.done === true);
    for (const no of [r.candidate, r.tenant, "林測試", key]) assert.ok(!text.includes(no));
    assert.equal(await k.status(r), "disabled");
    assert.deepEqual(await (await call(`Bearer ${key}`)).json(), { disabled: 0, reminded: 0, done: true });
  });

  test("還有沒做完的：回 500，數量照實說", LIMIT, async () => {
    const key = "m".repeat(40), was = fake.ivDb;
    process.env.JOB_CRON_SECRET = key;
    const endless: Db = { tx: (run) => run(async () => [{ disabled: 1, reminded: 0, more: true }]), end: async () => {} };
    fake.ivDb = Promise.resolve(endless); fake.ivJob = undefined;
    try {
      const res = await call(`Bearer ${key}`), got = (await res.json()) as { disabled: number; done: boolean };
      assert.equal(res.status, 500);
      assert.ok(got.disabled > 0 && got.done === false);
    } finally { [fake.ivDb, fake.ivJob] = [was, undefined]; }
  });

  test("資料庫連不上：回 500，讓排程的人看得到；不外露錯誤內容", LIMIT, async () => {
    const key = "s".repeat(40), was = [fake.ivDb, fake.ivJob] as const, said: string[] = [], log = console.error;
    process.env.JOB_CRON_SECRET = key;
    const broken: Db = { tx: async () => { throw Object.assign(new Error("secret-host 10.0.0.1"), { code: "ECONNREFUSED" }); }, end: async () => {} };
    fake.ivDb = Promise.resolve(broken); fake.ivJob = undefined;
    console.error = (...x) => { said.push(x.map(String).join(" ")); };
    try {
      const res = await call(`Bearer ${key}`);
      assert.equal(res.status, 500);
      for (const x of [await res.text(), ...said]) assert.ok(!x.includes("secret-host"), x);
    } finally { console.error = log; [fake.ivDb, fake.ivJob] = [was[0], undefined]; }
  });
});

describe("驗收 IV15", () => {
  const MEDIA = /\.(?:wav|mp3|m4a|aac|ogg|opus|flac|caf|aiff?|webm|mp4|mov|mkv|avi|pcm|amr|3gp)$/i;
  const KEY = /sk-ant-(?:api|admin|oat)\d\d-[\w-]{20,}/;

  test("資料庫沒有可以放錄音錄影的欄位；網站的程式沒有錄音、錄影、上傳、收檔案", async () => {
    assert.deepEqual(await k.sys(`select table_name, column_name from information_schema.columns where table_schema = 'iv' and (data_type = 'bytea' or data_type = 'oid'
      or column_name ~* 'audio|video|record(ing)?$|media|blob|wav|mp3|file')`), []);
    assert.deepEqual(await k.sys("select 1 from pg_largeobject_metadata"), []);
    assert.deepEqual(having(/MediaRecorder|getUserMedia|getDisplayMedia|AudioWorklet|type=["']file["']|\bBlob\(\s*\[[^\]]*audio/, site), []);
    assert.deepEqual(having(/["'](?:node:)?fs(?:\/promises)?["']/, site.filter((f) => !["core/db.ts", "core/ai.ts", "core/legal.ts"].includes(f))), [], "網站不寫檔案；core/db.ts 讀 db/*.sql，core/ai.ts 只讀本機替身的回覆，core/legal.ts 只讀本機的假條款");
    for (const f of ["core/db.ts", "core/ai.ts", "core/legal.ts"].filter((f) => site.includes(f))) assert.doesNotMatch(code(f), /writeFile|appendFile|createWriteStream|mkdtemp|mkdirSync|openSync/, f);
  });

  test("桌面 App 只有 keep.rs 寫檔案，寫的是鎖過的字；沒有存聲音，沒有 AI 金鑰，安裝檔只多帶授權說明", () => {
    const rust = readdirSync(join(root, "desktop"), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => relative(root, join(f.parentPath, f.name))).filter((f) => /^desktop\/(?:app|live)\/(?:src\/.*\.rs|ui\/.*\.(?:js|html))$/.test(f) && f !== "desktop/live/src/races.rs").sort();
    assert.match(readFileSync(join(root, "desktop/live/src/lib.rs"), "utf8"), /^#\[cfg\(test\)\]\nmod races;$/m, "races.rs 只在測試時編譯、不會裝進 App，才可以不查");
    assert.ok(rust.length >= 12, "桌面 App 的程式不在預期的位置");
    assert.deepEqual(having(/\bFile::(?:create|options)|OpenOptions|\bfs::(?:write|copy)|\bfs::\{[^}]*(?:write|File)|localStorage|indexedDB/, rust), ["desktop/live/src/keep.rs"]);
    assert.match(code("desktop/live/src/keep.rs"), /encrypt/);
    assert.deepEqual(having(/\bhound\b|WavWriter|\.(?:wav|m4a|caf|mp3)\b|MediaRecorder/i, rust), []);
    assert.deepEqual(having(/ANTHROPIC|sk-ant-|api\.anthropic|x-api-key/i, rust), []);
    const bundle = JSON.parse(readFileSync(join(root, "desktop/app/tauri.conf.json"), "utf8")).bundle;
    assert.deepEqual([bundle.resources, bundle.externalBin], [{ "ui/licenses.html": "licenses.html" }, undefined], "只多帶授權說明那一頁");
  });

  test("git 現在的檔案與全部歷史：沒有影音檔，沒有 AI 金鑰，沒有環境設定檔", { timeout: 120_000 }, (t) => {
    if (!existsSync(join(root, ".git"))) return t.skip("這裡不是 git 專案");
    const git = (...x: string[]) => execFileSync("git", ["-C", root, ...x], { encoding: "utf8", maxBuffer: 1 << 30 });
    // 雲端預設只抓最後一個提交：這時只查得到現在的檔案。本機有完整歷史
    if (git("rev-parse", "--is-shallow-repository").trim() === "true") t.diagnostic("只有部分歷史；要全查，checkout 要設 fetch-depth: 0");
    const all = new Set([...git("ls-files", "-z").split("\0"), ...git("log", "--format=", "--name-only", "-z", "HEAD").split("\0")].map((x) => x.trim()).filter(Boolean));
    assert.ok(all.size > 50);
    assert.deepEqual([...all].filter((f) => MEDIA.test(f)), []);
    assert.deepEqual([...all].filter((f) => /(?:^|\/)\.env(?!\.example$)/.test(f)), []);
    // 只說在哪個提交，不印出內容
    assert.deepEqual(git("log", "--format=%h", "-E", "-G", KEY.source.replace("(?:", "(").replace(/\\d/g, "[0-9]").replace(/\\w/g, "A-Za-z0-9_"), "HEAD").split("\n").filter(Boolean), []);
  });

  test("跑完整場：請 AI、交分、決定、匯出、結案、刪除；暫存資料夾、紀錄、資料庫都沒有內容、錄音與金鑰", { timeout: 60_000 }, async () => {
    const key = `sk-ant-api03-${randomBytes(30).toString("base64url")}`, mark = `祕密原話${randomBytes(6).toString("hex")}`, old = { ...process.env };
    const temp = mkdtempSync(join(tmpdir(), "iv-closing-")), said: string[] = [], wrote: string[] = [];
    const real = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
    const kept = { writeFileSync: fs.writeFileSync, appendFileSync: fs.appendFileSync, createWriteStream: fs.createWriteStream, writeFile: fs.writeFile }, prom = { writeFile: fs.promises.writeFile, appendFile: fs.promises.appendFile, open: fs.promises.open };
    // 只准連本機的替身：core/claude.ts 不看 ANTHROPIC_BASE_URL，網址一定要自己給；給錯也連不出去
    const fetched = globalThis.fetch, asked: string[] = [];
    globalThis.fetch = (url, init) => { const u = new URL(url instanceof Request ? url.url : String(url)); asked.push(u.hostname); if (u.hostname !== "127.0.0.1") throw new Error(`測試不能連到 ${u.hostname}`); return fetched(url, init); };
    const claude = await fakeClaude((_, res) => reply(res, JSON.stringify({ scores: [1, 2, 3, 4].map((skill) => ({ skill, score: skill === 1 ? 4 : null, reason: "理由", quotes: skill === 1 ? [{ line: 2, text: mark }] : [] })) }), {}));
    try {
      Object.assign(process.env, { TMPDIR: temp, ANTHROPIC_API_KEY: key });
      for (const n of Object.keys(real) as (keyof typeof real)[]) console[n] = (...x: unknown[]) => { said.push(x.map((y) => (y instanceof Error ? `${y.message} ${y.stack}` : typeof y === "string" ? y : JSON.stringify(y) ?? "")).join(" ")); };
      for (const n of Object.keys(kept) as (keyof typeof kept)[]) (fs as any)[n] = (path: unknown, ...x: unknown[]) => { wrote.push(String(path)); return (kept as any)[n](path, ...x); };
      for (const n of Object.keys(prom) as (keyof typeof prom)[]) (fs.promises as any)[n] = (path: unknown, ...x: unknown[]) => { wrote.push(String(path)); return (prom as any)[n](path, ...x); };
      syncBuiltinESMExports(); // 用名字引用的 { writeFileSync } 也要換掉
      const r = await k.ready({ talk: [["interviewer", "請說"], ["candidate", `${mark}，我先道歉再退費。`]] });
      for (const who of [r.iv, r.peer]) await k.submit(r, who, k.items(r));
      const scored = await scoreByAi({ who: r.lead, ai: claudeAi({ key, baseURL: claude.url, db: on }), on }, r.id);
      assert.equal(scored.filter((x) => x.score === 4).length, 1, "真的走過請 AI 的程式");
      assert.deepEqual([...new Set(asked)], ["127.0.0.1"]);
      await k.decide(r, r.lead);
      await k.shut(r.lead, [r]);
      for (const kind of ["copy", "company"]) { const f = await k.save(r.lead, r, kind); assert.ok(f.body.includes(mark)); assert.ok(!f.body.includes(key)); }
      assert.deepEqual(await k.where([key]), []);
      await k.drop(r.lead, r);
      assert.deepEqual(await k.where([mark, key]), []);
    } finally {
      Object.assign(console, real); Object.assign(fs, kept); Object.assign(fs.promises, prom); syncBuiltinESMExports();
      globalThis.fetch = fetched;
      for (const n of ["TMPDIR", "ANTHROPIC_API_KEY"]) if (old[n] === undefined) delete process.env[n]; else process.env[n] = old[n];
      await claude.close();
    }
    const left = readdirSync(temp, { recursive: true }) as string[];
    rmSync(temp, { recursive: true, force: true });
    assert.deepEqual(left, [], "暫存資料夾要是空的");
    assert.deepEqual(wrote, [], "伺服器不寫檔案");
    for (const x of said) for (const no of [mark, key, "林測試", "lin.test@"]) assert.ok(!x.includes(no), `紀錄裡有不該有的內容（${no === key ? "金鑰" : no}）`);
  });
});
