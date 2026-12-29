// 照 docs/STAGING.md 灰底的指令走一遍。執行：node tests/staging-verify.ts（會真的建置，不能用 root）。全過才印 VERIFY 那一行，否則結束碼是 1。約定在 CONTRACT.md「測試環境」。
// 本機的 Postgres 代替 Neon、next start 代替 Vercel；標「雲端」的不走。指令照文件的原文交給 bash 執行，只把 <…> 換成值，文件貼上去不能用的這裡也不能用。
// 走完再用真瀏覽器：同意虛構條款、開職缺、乙公司看不到、應徵者連結、要求刪除公司再取消、手機寬度。Google 登入走不了，cookie 用和正式登入一樣的規則做。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import { chromium, type Browser, type Page } from "playwright";
import { as, db, type Query } from "../core/db.ts";
import { signInKey } from "../core/leave.ts";
import { seal } from "../core/token.ts";
import { fixtures } from "./candidates-kit.ts";
import { openPostgres } from "./quota-kit.ts";

/** 文件灰底的指令：標籤與每一行。文件改了要先改這裡。佔位外面有沒有引號都算一樣。 */
const STEPS: [string, string[]][] = [
  ["資料庫", ["export MIGRATE_DATABASE_URL=<測試資料庫的直接網址>", "node scripts/migrate.ts", "node scripts/migrate.ts --yes <測試資料庫的主機名>"]],
  ["雲端", ["export TEST_DATABASE_URL=<另一個專案的直接網址>", "node tests/remote-verify.ts"]],
  ["設定", ["export STAGING_DATABASE_URL=<測試資料庫的直接網址>", "export STAGING_SITE=<測試網站的網址>", "export STAGING_EMAILS=<測試用的 Google 帳號>", "node scripts/staging.ts setup --yes <測試資料庫的主機名> <設定檔>"]],
  ["建置", ["node scripts/staging.ts build"]],
  ["雲端", ["npx vercel deploy --target=preview", "npx vercel alias set <剛部署的網址> <測試網站的主機名>"]],
  ["驗", ["node scripts/staging.ts check <設定檔>"]],
  ["營運", ["export OPS_DATABASE_URL=<設定檔.ops 裡的網址>", "node scripts/ops.ts status"]]
];
process.chdir(join(import.meta.dirname, ".."));
const blocks = [...readFileSync("docs/STAGING.md", "utf8").matchAll(/^```(.*)\n([\s\S]*?)^```$/gm)].map((m): [string, string[]] => [m[1]!, m[2]!.trim().split("\n")]);
const plain = (l: string) => l.replace(/(['"])(<[^<>]+>)\1/g, "$2");
assert.deepEqual(blocks.map(([label, lines]) => [label, lines.map(plain)]), STEPS.map(([label, lines]) => [`sh ${label}`, lines]), "docs/STAGING.md 灰底的指令和這裡寫的不一樣");

const LEGAL = "core/legal-text.ts", FILES = [LEGAL, "next-env.d.ts"], kept = FILES.map((f) => [f, readFileSync(f, "utf8")] as const);
assert.ok(!kept[0]![1].includes("虛構"), `${LEGAL} 還是上次沒換回來的假文字，先用 git 還原`);
const same = (when: string) => { for (const [f, text] of kept) assert.equal(readFileSync(f, "utf8"), text, `${when}：${f} 沒有換回原來的`); };
const back = () => { for (const [f, text] of kept) if (readFileSync(f, "utf8") !== text) writeFileSync(f, text); };
const HOST = "127.0.0.1", EMAILS = ["admin@staging.test", "lead@staging.test", "iv1@staging.test", "iv2@staging.test"], BYPASS = `bypass-${"x".repeat(32)}`;
const port = await new Promise<number>((ok, no) => {
  const x = createServer().once("error", no);
  x.listen(0, HOST, () => { const p = (x.address() as AddressInfo).port; x.close(() => ok(p)); });
});
const base = `http://${HOST}:${port}`;

let n = 0;
const ok = (what: string) => { n++; console.log(`  ok ${what}`); };
/** 自己開的程式，每個都是自己的一組，關的時候連它開的一起關。 */
const mine = new Set<ChildProcess>();
const signal = (p: ChildProcess, s: NodeJS.Signals) => { try { process.kill(-p.pid!, s); } catch { /* 已經不在 */ } };
function start(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const p = spawn(command, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  mine.add(p);
  let out = "";
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { out += d; });
  const gone = new Promise<number | null>((done, no) => p.once("error", no).once("close", (code) => { mine.delete(p); done(code); }));
  gone.catch(() => {});
  return { p, gone, out: () => out };
}
async function shut(s: ReturnType<typeof start>) {
  signal(s.p, "SIGTERM");
  if (await Promise.race([s.gone.then(() => false, () => false), sleep(10_000, true, { ref: false })])) { signal(s.p, "SIGKILL"); await s.gone.catch(() => {}); }
}
/** 同一個視窗：每一行 export 的留給後面用。不帶這台電腦別的設定，也不讀到 .env.local 的（空字串它蓋不過）。 */
const EMPTY = Object.fromEntries(["ANTHROPIC_API_KEY", "ECPAY_MODE", "MAIL_KEY", "MAIL_FROM", "ALERT_TO", "CLAIM_EMAIL", "LEAVE_KEEP_YEARS", "OPENSAID_CALL", "PAY_SALES", "AUTH_GOOGLE_CLIENT_ID", "AUTH_GOOGLE_CLIENT_SECRET"].map((k) => [k, ""]));
const clean = Object.fromEntries(["PATH", "HOME", "LANG", "TMPDIR"].flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])));
let shell: Record<string, string> = { ...clean, STAGING_BYPASS: BYPASS };
const secrets = new Set<string>([BYPASS, ...EMAILS]);
const quiet = (text: string, where: string) => { for (const s of secrets) assert.ok(!text.includes(s), `${where} 有不該出現的祕密`); };

const dir = mkdtempSync(join(tmpdir(), "iv-staging-verify-")), FILE = join(dir, ".env.staging"), values: Record<string, string> = {};
/** 照文件的一行執行，回傳印出來的。 */
async function type(line: string): Promise<string> {
  const real = line.replace(/<([^<>]+)>/g, (_, name: string) => { assert.ok(values[name], `不知道 <${name}> 要換成什麼`); return values[name]!; }), at = join(dir, "env");
  const s = start("bash", ["-c", `${real}\ncode=$?\nenv -0 > "$1"\nexit $code`, "bash", at], shell as unknown as NodeJS.ProcessEnv), code = await s.gone;
  quiet(s.out(), line);
  assert.equal(code, 0, `${line}\n${s.out().slice(-1600)}`);
  shell = Object.fromEntries(readFileSync(at, "utf8").split("\0").filter(Boolean).map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]));
  const set = /^export (\w+)=['"]?<([^<>]+)>/.exec(line);
  if (set) assert.equal(shell[set[1]!], values[set[2]!], `照文件貼上之後 ${set[1]} 不是貼的那個值：Neon 的網址有 ? 與 &，Email 可能有空格，文件要用引號包起來`);
  return s.out();
}
const step = async (label: string) => { const out: string[] = []; for (const l of blocks.find(([x]) => x === `sh ${label}`)![1]) out.push(await type(l)); ok(`文件「${label}」`); return out; };

let pg: Awaited<ReturnType<typeof openPostgres>> | undefined, browser: Browser | undefined;
let ending: Promise<void> | undefined;
const end = () => (ending ??= (async () => {
  await browser?.close().catch(() => {});
  for (const p of [...mine]) signal(p, "SIGTERM");
  for (let i = 0; mine.size && i < 100; i++) await sleep(100);
  for (const p of [...mine]) signal(p, "SIGKILL");
  back();
  await pg?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
})());
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(s, () => { void end().finally(() => process.exit(1)); });

/** 這個程式開的每一個，一層一層找。沒有 /proc 的電腦是空的。 */
const under = (pid: number): number[] => {
  const f = `/proc/${pid}/task/${pid}/children`, own = existsSync(f) ? readFileSync(f, "utf8").trim().split(/\s+/).filter(Boolean).map(Number) : [];
  return own.flatMap((x) => [x, ...under(x)]);
};
/** 建到一半停掉：文字要換回來，開到一半的建置也要停。to：只停它自己（平台），或整組一起（按 Ctrl-C）。 */
async function stopped(how: NodeJS.Signals, group: boolean) {
  const s = start(process.execPath, ["scripts/staging.ts", "build"], clean as unknown as NodeJS.ProcessEnv), what = `${how}${group ? "（Ctrl-C）" : ""}`;
  for (let i = 0; !readFileSync(LEGAL, "utf8").includes("虛構"); i++) { assert.ok(i < 600 && s.p.exitCode === null, `等不到它換上虛構文字：${s.out().slice(-800)}`); await sleep(50); }
  await sleep(2500);
  assert.equal(s.p.exitCode, null, "還沒停就結束了，這個案例沒有測到要測的");
  const kids = under(s.p.pid!);
  if (existsSync("/proc/self")) assert.ok(kids[0], "沒有真的在建置");
  if (group) signal(s.p, how); else s.p.kill(how);
  const code = await Promise.race([s.gone, sleep(20_000, "沒停", { ref: false })]);
  assert.ok(code !== "沒停" && code !== 0, `${what} 之後結束碼是 ${code}`);
  for (let i = 0; kids.some((x) => existsSync(`/proc/${x}`)); i++) { assert.ok(i < 100, `${what}：建置還在跑`); await sleep(100); }
  same(what);
  ok(`建置中途 ${what}：文字換回來，沒有留下還在跑的`);
}

async function walk() {
  // ---- 步驟 2、3 ----
  pg = await openPostgres();
  const url = new URL(pg.urlOf("iv_boss"));
  url.pathname = `/${await pg.another("staging_verify")}`;
  secrets.add(decodeURIComponent(url.password));
  const owner = pg.link("iv_boss", { database: url.pathname.slice(1), max: 2 });
  const q: Query = async (sql, params) => [...(await owner.unsafe(sql, (params ?? []) as any[]))];
  // Neon 給的連線字串後面一定有這兩個
  url.search = "?sslmode=require&channel_binding=require";
  Object.assign(values, { "測試資料庫的直接網址": url.toString(), "測試資料庫的主機名": url.hostname, "測試網站的網址": base, "測試用的 Google 帳號": EMAILS.join(","), "設定檔": FILE });
  const [, see, went] = await step("資料庫"), all = readdirSync("db").filter((f) => f.endsWith(".sql"));
  for (const f of all) assert.ok(see!.includes(f) && went!.includes(f), `沒有套用 ${f}`);
  assert.equal(Number((await q("select count(*) as n from public.migrations"))[0]!.n), all.length);
  await step("設定");
  const conf = parseEnv(readFileSync(FILE, "utf8")) as Record<string, string>, ops = parseEnv(readFileSync(`${FILE}.ops`, "utf8")) as Record<string, string>;
  for (const [k, v] of Object.entries({ ...conf, ...ops })) if (k !== "PUBLIC_BASE_URL") { secrets.add(v); if (k.endsWith("_URL")) secrets.add(decodeURIComponent(new URL(v).password)); }
  values["設定檔.ops 裡的網址"] = ops.OPS_DATABASE_URL!;

  // ---- 步驟 5 ----
  await stopped("SIGTERM", false);
  await stopped("SIGINT", true);
  await step("建置");
  same("建置之後");
  ok("建置之後 core/legal-text.ts 與 next-env.d.ts 和原本一樣");

  // ---- 網站：設定檔加上平台給的 ----
  const site = start(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", HOST, "-p", String(port)], { ...clean, ...EMPTY, ...conf, VERCEL: "1", VERCEL_ENV: "preview", NODE_ENV: "production" });
  for (let i = 0; !(await fetch(`${base}/login`).catch(() => null)); i++) { assert.ok(i < 150 && site.p.exitCode === null, `網站沒有啟動：${site.out().slice(-800)}`); await sleep(200); }

  // ---- 步驟 7 ----
  assert.match((await step("驗"))[0]!, /STAGING ok/);
  assert.match((await step("營運"))[1]!, /：/);

  // ---- 真瀏覽器 ----
  const company = async (x: string) => { const all = await q("select id, name from iv.tenants where name like $1", [`%${x}%`]); assert.equal(all.length, 1, `要剛好一家${x}公司`); return all[0] as { id: string; name: string }; };
  const a = await company("甲"), b = await company("乙");
  // 和 app/api/google/callback 一樣：用網站的帳號登記這次登入，連同 login_key 一起放進 cookie
  process.env.DATABASE_URL = conf.DATABASE_URL;
  const who = await as({ me: null, tenant: null }, (run) => signInKey(run, EMAILS[0]!, "fake-google-sub", false));
  await (await db()).end();
  assert.ok(who, "管理員登入不了");
  const value = seal({ ...who, tenant: null, exp: Date.now() + 3600_000, at: Date.now() }, conf.AUTH_SECRET!);
  secrets.add(value);
  browser = await chromium.launch({ channel: "chrome" });
  const bad: string[] = [];
  const window = async (width: number, cookie?: string) => {
    const ctx = await browser!.newContext({ viewport: { width, height: 800 }, ...(cookie && { storageState: { cookies: [{ name: "iv_session", value: cookie, domain: HOST, path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" as const }], origins: [] } }) });
    ctx.setDefaultTimeout(15_000);
    ctx.on("weberror", (e) => bad.push(String((e.error() as Error)?.message ?? e.error()).slice(0, 300)));
    // 404 是故意打開的
    ctx.on("console", (m) => { if (m.type() === "error" && !/404/.test(m.text())) bad.push(m.text().slice(0, 300)); });
    const page = await ctx.newPage();
    page.on("dialog", (d) => { void d.accept(); });
    return page;
  };
  const path = (p: Page) => new URL(p.url()).pathname, h1 = (p: Page, name: string | RegExp) => p.getByRole("heading", { level: 1, name }).waitFor();
  const agree = async (p: Page) => {
    await p.waitForURL(`${base}/agree`);
    assert.match(await p.locator("main").innerText(), /虛構[\s\S]*測試環境|測試環境[\s\S]*虛構/);
    for (const box of await p.getByRole("checkbox").all()) await box.check();
    await p.getByRole("button", { name: "同意並繼續" }).click();
    await p.waitForURL(`${base}/`);
    await h1(p, "職缺");
  };
  const page = await window(1366, value);
  await page.goto(base);
  await h1(page, "選擇公司");
  await page.getByRole("button", { name: a.name }).click();
  await agree(page);
  await page.getByRole("banner").getByRole("link", { name: a.name }).waitFor();
  ok("管理員登入，選甲公司，同意虛構條款，看到甲公司");

  const TITLE = "甲公司的虛構門市主管";
  await page.getByRole("link", { name: "開新職缺" }).click();
  await page.getByLabel("職缺名稱").fill(TITLE);
  await page.getByRole("button", { name: "建立職缺" }).click();
  await page.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = path(page);
  await page.goto(base);
  await page.getByRole("link", { name: TITLE }).waitFor();
  ok("開職缺");

  // 告知頁、應徵者、連結直接放進資料庫：畫面在 tests/pages/candidates*.ts 查過，這裡看的是正式建置打不打得開
  const f = fixtures(q), notice = await f.notice(a.id, "虛構的告知內容。"), person = await f.candidate(a.id, job.split("/")[2]!, "林虛構"), { token } = await f.link(a.id, person, notice);
  const guest = await window(320);
  await guest.goto(`${base}/c/${token}`);
  await h1(guest, "你的面試資料，由你決定");
  assert.ok((await guest.locator("main").innerText()).includes(TITLE));
  await guest.locator("input[name=transcript]").check();
  await guest.getByRole("button", { name: /^送出/ }).first().click();
  for (let i = 0; !(await q("select 1 from iv.consents where candidate_id = $1 and item = 'transcript' and granted", [person])).length; i++) { assert.ok(i < 100, "應徵者的同意沒有存下來"); await sleep(100); }
  const none = await window(320);
  assert.equal((await none.goto(`${base}/c/${"A".repeat(32)}`))!.status(), 404);
  ok("應徵者連結打得開、送得出同意；亂打的打不開");

  const change = async (to: { name: string }) => { await page.goto(base); await page.locator("header summary").click(); await page.getByRole("banner").getByRole("button", { name: to.name }).click(); };
  await change(b);
  await agree(page);
  await page.getByRole("banner").getByRole("link", { name: b.name }).waitFor();
  // 重新載入，看伺服器給的原文：換公司時頁面沒有重載，舊的內容還在瀏覽器裡
  assert.ok(!(await (await page.goto(base))!.text()).includes(TITLE), "乙公司的職缺清單有甲公司的職缺");
  for (const p of [job, `/candidates/${person}`, `/closing/${person}`]) {
    const r = (await page.goto(base + p))!;
    assert.equal(r.status(), 404, `乙公司打得開 ${p.split("/")[1]}`);
    assert.doesNotMatch(await r.text(), new RegExp(`${TITLE}|林虛構`));
  }
  ok("換到乙公司，看不到甲公司的任何東西");

  await change(a);
  // 已經同意過：不會再問
  await page.getByRole("link", { name: TITLE }).waitFor();
  const leave = `/leave?company=${a.id}`;
  await page.goto(base + leave);
  const wipe = page.getByRole("region", { name: "刪除整家公司的資料" }), due = async () => (await q("select status from iv.tenants where id = $1", [a.id]))[0]!.status;
  await wipe.getByRole("textbox").fill(a.name);
  await wipe.getByRole("button", { name: "要求刪除" }).click();
  await page.getByRole("region", { name: "等待刪除" }).getByRole("button", { name: "取消刪除" }).click();
  await wipe.getByRole("button", { name: "要求刪除" }).waitFor();
  assert.equal(await page.getByRole("region", { name: "等待刪除" }).count(), 0);
  assert.equal(await due(), "active");
  ok("要求刪除公司，再取消");

  await page.setViewportSize({ width: 320, height: 700 });
  for (const p of ["/", job, "/jobs/new", "/candidates", `/candidates/${person}`, "/candidates/notice", "/interviews", "/scores", "/members", "/pay", "/closing", "/devices", "/choose", "/agree", leave]) {
    const r = (await page.goto(base + p))!;
    assert.deepEqual([r.status(), path(page)], [200, new URL(base + p).pathname], `${p.replace(/[0-9a-f-]{36}/, "…")} 打不開`);
    await page.locator("h1").waitFor();
    const [wide, screen] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    assert.ok(wide! <= screen!, `320 寬：${p.replace(/[0-9a-f-]{36}/, "…")} 有橫向捲動（${wide}）`);
  }
  ok("320 寬：登入後的頁面沒有橫向捲動");
  assert.deepEqual(bad, [], "瀏覽器有錯誤");
  assert.doesNotMatch(site.out(), /⨯/, "網站有錯誤");
  quiet(site.out(), "網站的紀錄");
  ok("瀏覽器與網站的紀錄沒有錯誤，紀錄裡沒有祕密");
  await shut(site);
}
let failed: unknown;
try { await walk(); } catch (e) { failed = e; } finally { await end(); }
if (failed) { console.error(failed); process.exitCode = 1; } else {
  same("全部走完");
  console.log(`VERIFY cases=${n}`);
}
