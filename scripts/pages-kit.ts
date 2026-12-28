// 頁面測試共用的工具：開一個全新的網站（假資料、AI 替身、空的埠）與瀏覽器，提供 CONTRACT.md 寫的 Pages。
import { chromium, type Browser, type Page } from "playwright";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deserialize, serialize } from "node:v8";
import assert from "node:assert/strict";
import type { Purpose } from "../core/ai.ts";
import type { Query, Row } from "../core/db.ts";

export type Pages = {
  browser: Browser;
  base: string;
  /** 用本機測試登入，回傳登入後的頁面。email 要以 .test 結尾，而且已經是某家公司的成員；屬於好幾家的人會停在選公司那一頁。 */
  as: (email: string) => Promise<Page>;
  /** 在 320、375、1366 寬各量版面並截圖到 shots/<name>-<寬>.png。 */
  look: (page: Page, name: string, dark?: boolean) => Promise<void>;
  /** 設定 AI 替身對這個用途的回覆，馬上生效；undefined 就拿掉（等於 AI 失敗）。 */
  answer: (purpose: Purpose, reply: unknown) => void;
  /** 資料庫擁有者的查詢（不受 RLS 限制），每次自成一個交易。只用來準備與核對資料。 */
  db: Query;
  /** 換網站程序的環境變數，下一個要求就生效；undefined 是拿掉。每個測試檔開始前會全部還原。 */
  set: (name: string, value: string | undefined) => Promise<void>;
};

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => resolve(port));
  });
});

/** 之後在這個瀏覽器開的每個視窗、每個分頁，錯誤都記進 problems；不管是不是用 as() 開的。 */
export function watch(browser: Browser, problems: string[]) {
  const add = (page: Page | null, what: string) => problems.push(`${page ? new URL(page.url()).pathname : "?"}: ${what.slice(0, 300)}`);
  browser.on("context", (ctx) => {
    ctx.on("weberror", (e) => add(e.page(), String((e.error() as Error)?.message ?? e.error())));
    // 404 是測試故意打開的
    ctx.on("console", (m) => { if (m.type() === "error" && !/404/.test(m.text())) add(m.page(), m.text()); });
  });
}

/** 請打開資料庫的那個程序（scripts/pages-db.ts）代查：擁有者身分，每次自成一個交易。 */
export function dbAt(socket: string): Query { return (sql, params) => askAt(socket, { sql, params }); }
function askAt(socket: string, ask: object): Promise<Row[]> {
  return new Promise<Row[]>((resolve, reject) => {
    const req = request({ socketPath: socket, method: "POST" }, async (res) => {
      try {
        const parts: Buffer[] = [];
        for await (const p of res) parts.push(p);
        const { rows, error } = deserialize(Buffer.concat(parts));
        if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
        else resolve(rows);
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
    req.end(serialize(ask));
  });
}

/** problems 是看到的版面問題與瀏覽器錯誤，全部跑完要是空的。 */
export async function openPages() {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  // 先開瀏覽器：開不起來就直接停，不會留下沒人關的網站
  const browser = await chromium.launch({ channel: "chrome" });
  const dir = mkdtempSync(join(tmpdir(), "iv-pages-")), script = join(dir, "ai.json"), socket = join(dir, "db.sock");
  const problems: string[] = [];
  watch(browser, problems);
  let shots = 0;
  let server: ReturnType<typeof spawn> | undefined;

  const close = async () => {
    await browser.close();
    if (server && server.exitCode === null && server.signalCode === null) {
      const gone = new Promise((ok) => server!.once("exit", ok));
      server.kill();
      await gone;
    }
    rmSync(dir, { recursive: true, force: true });
  };

  async function as(email: string) {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(`${base}/login`);
    const listed = page.locator(`button[value="${email}"]`);
    if (await listed.count()) await listed.click();
    else {
      // 測試自己加的人不在登入頁的清單上：借第一個按鈕送出他的 Email
      const any = page.locator("button[name=email]").first();
      await any.evaluate((b, to) => { (b as HTMLButtonElement).value = to; }, email);
      await any.click();
    }
    await page.waitForURL((u) => u.pathname !== "/login" || u.searchParams.has("error"));
    assert.notEqual(new URL(page.url()).pathname, "/login", `${email} could not log in`);
    // 網址會先變、可能還要再轉到選公司那一頁：等登入按鈕不見、新標題出來才算到了
    await page.locator("button[name=email]").first().waitFor({ state: "detached" });
    await page.locator("h1").waitFor();
    return page;
  }
  async function look(page: Page, name: string, dark = false) {
    for (const width of [320, 375, 1366]) {
      await page.setViewportSize({ width, height: width < 700 ? 700 : 800 });
      // Not by writing data-theme: on a slow machine that lands before React takes over the page, which it reports as an error.
      await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
      await page.evaluate(() => scrollTo(0, 0));
      const bad = await page.evaluate(() => {
        const out: string[] = [], w = document.documentElement.clientWidth;
        if (document.documentElement.scrollWidth > w) out.push(`page is ${document.documentElement.scrollWidth} wide`);
        const h1 = document.querySelector("h1")!.getBoundingClientRect();
        if (h1.top < 0 || h1.top > innerHeight) out.push("heading is out of view at the top");
        for (const el of document.querySelectorAll<HTMLElement>("body *")) {
          const r = el.getBoundingClientRect();
          if (!r.width || !el.checkVisibility()) continue;
          const what = `${el.tagName} "${(el.textContent ?? "").slice(0, 20)}"`;
          if (r.right > w + 1 || r.left < -1) out.push(`${what} leaves the screen`);
          const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent!.trim()).join("");
          if (own.length > 6 && r.width < 4 * parseFloat(getComputedStyle(el).fontSize) && r.height > r.width) out.push(`${what} is squeezed`);
          if (el.matches("button, .button, select, nav a, summary, input:not([type=hidden], [type=checkbox])") && r.height < (w < 721 ? 44 : 40) - 0.5) out.push(`${what} is ${r.height} high`);
          // iPhone 點進小於 16px 的欄位會自動放大整頁
          if (el.matches("input:not([type=hidden], [type=checkbox]), select, textarea") && parseFloat(getComputedStyle(el).fontSize) < 16) out.push(`${what} has small type`);
          if (el.matches("summary, nav a, button, .button, h1, h2, strong") && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline") out.push(`${what} is cut short`);
        }
        return out;
      });
      problems.push(...bad.map((b) => `${name} ${width}: ${b}`));
      await page.waitForTimeout(150);
      // Chrome 的截圖最高 16384 像素，再長的部分會變成重複的開頭，看圖的人不會發現；所以長頁面分成幾張
      const { high, scale } = await page.evaluate(() => ({ high: document.documentElement.scrollHeight, scale: devicePixelRatio }));
      const most = Math.floor(12000 / scale), file = `shots/${name}-${width}${dark ? "-dark" : ""}`;
      for (let y = 0, n = 1; y < high; y += most, n++) {
        await page.screenshot({ path: `${file}${n > 1 ? `-part${n}` : ""}.png`, fullPage: true, ...(high > most && { clip: { x: 0, y, width, height: Math.min(most, high - y) } }) });
        shots += 1;
      }
    }
  }

  const write = (all: object) => {
    // 先寫好再換上去，網站不會讀到寫一半的檔案
    writeFileSync(`${script}.new`, JSON.stringify(all));
    renameSync(`${script}.new`, script);
  };
  const answer: Pages["answer"] = (purpose, reply) => {
    const all = JSON.parse(readFileSync(script, "utf8"));
    if (reply === undefined) delete all[purpose];
    else all[purpose] = reply;
    write(all);
  };
  /** 每個測試檔開始前：關掉上一個檔案的視窗，清空 AI 替身。 */
  const fresh = async () => {
    await Promise.all(browser.contexts().map((c) => c.close()));
    write({});
    for (const name of [...changed]) await set(name, undefined);
    changed.clear();
  };

  const db = dbAt(socket), changed = new Set<string>();
  const set: Pages["set"] = async (name, value) => { changed.add(name); await askAt(socket, { env: [name, value ?? null] }); };

  try {
    write({});
    // 清空金鑰（.env.local 也蓋不過空字串），頁面測試絕不能打到真的 AI；測試檔自己呼叫 ai() 時也一樣
    Object.assign(process.env, { ANTHROPIC_API_KEY: "", IV_FAKE_AI: script });
    const env = { ...process.env, IV_DATA: join(dir, "db"), DATABASE_URL: "", DEV_LOGIN: "1", OPENSAID_CALL: "" };
    assert.equal(spawnSync("node", ["scripts/seed.ts"], { env, stdio: "inherit" }).status, 0);
    mkdirSync("shots", { recursive: true });
    const preload = `--import=${pathToFileURL(join(import.meta.dirname, "pages-db.ts")).href}`;
    server = spawn("node", ["node_modules/next/dist/bin/next", "dev", "-H", "127.0.0.1", "-p", String(port)], {
      env: { ...env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} ${preload}`.trim(), IV_PAGES_SOCKET: socket }, stdio: ["ignore", "ignore", "inherit"]
    });
    for (let i = 0; ; i += 1) {
      if (await fetch(`${base}/login`).then((r) => r.ok, () => false)) break;
      assert.ok(i < 120 && server.exitCode === null, "the server didn't start");
      await new Promise((r) => setTimeout(r, 500));
    }
    // 登入一次，網站才會打開資料庫，之後 db 就能用
    await (await as("lead@a.test")).context().close();
    await db("select 1");
  } catch (e) {
    await close();
    throw e;
  }
  const pages: Pages = { browser, base, as, look, answer, db, set };
  return { pages, problems, shots: () => shots, fresh, close };
}
