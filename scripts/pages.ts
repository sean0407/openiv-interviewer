// 真瀏覽器檢查：走一遍流程、檢查權限，並在 320、375、1366 寬量版面、拍截圖到 shots/。
import { chromium, type Page } from "playwright";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const PORT = 3219, base = `http://127.0.0.1:${PORT}`;
// 先開瀏覽器：開不起來就直接停，不會留下沒人關的網站
const browser = await chromium.launch({ channel: "chrome" });
const env = { ...process.env, IV_DATA: join(mkdtempSync(join(tmpdir(), "iv-pages-")), "db"), DATABASE_URL: "", DEV_LOGIN: "1" };
assert.equal(spawnSync("node", ["scripts/seed.ts"], { env, stdio: "inherit" }).status, 0);
mkdirSync("shots", { recursive: true });
const server = spawn("node", ["node_modules/next/dist/bin/next", "dev", "-H", "127.0.0.1", "-p", String(PORT)], { env, stdio: ["ignore", "ignore", "inherit"] });
const problems: string[] = [];
let shots = 0;

async function as(email: string) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => problems.push(`${email}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !/404/.test(m.text()) && problems.push(`${email}: ${m.text().slice(0, 300)}`));
  await page.goto(`${base}/login`);
  await page.locator(`button[value="${email}"]`).click();
  await page.waitForURL(email.startsWith("both") ? `${base}/choose` : `${base}/`);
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
    await page.screenshot({ path: `shots/${name}-${width}${dark ? "-dark" : ""}.png`, fullPage: true });
    shots += 1;
  }
}

try {
  for (let i = 0; ; i += 1) {
    if (await fetch(`${base}/login`).then((r) => r.ok, () => false)) break;
    assert.ok(i < 120, "the server didn't start");
    await new Promise((r) => setTimeout(r, 500));
  }
  const visitor = await (await browser.newContext()).newPage();
  for (const path of ["/", "/members", "/jobs/new"]) {
    await visitor.goto(base + path);
    assert.equal(new URL(visitor.url()).pathname, "/login", `${path} needs a login`);
  }
  await visitor.goto(`${base}/login?error=not_allowed`);
  await look(visitor, "login");

  const lead = await as("lead@a.test");
  await look(lead, "jobs");
  await look(lead, "jobs", true);
  assert.equal(await lead.getByText("乙公司的機密職缺").count(), 0);
  await lead.goto(`${base}/jobs/new`);
  await look(lead, "new");
  await lead.getByLabel("職缺名稱").fill("行政專員");
  await lead.getByLabel("職缺內容").fill("協助行政庶務");
  await lead.getByRole("button", { name: "建立職缺" }).click();
  await lead.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
  const made = lead.url();

  // 兩個分頁同時改：後存的看到提醒，打的字還在
  const second = await lead.context().newPage();
  await second.goto(made);
  await lead.getByLabel("職缺內容").fill("第一個人改的");
  await lead.getByRole("button", { name: "儲存" }).click();
  await lead.waitForFunction(() => (document.querySelector("input[name=version]") as HTMLInputElement).value === "2");
  await lead.getByRole("status").filter({ hasText: "已儲存" }).waitFor();
  await second.getByLabel("職缺內容").fill("第二個人打的字");
  await second.getByRole("button", { name: "儲存" }).click();
  await second.getByRole("alert").filter({ hasText: "剛被別人改過" }).waitFor();
  assert.equal(await second.getByLabel("職缺內容").inputValue(), "第二個人打的字");

  await lead.goto(base);
  await lead.getByRole("link", { name: /門市主管/ }).click();
  await lead.waitForURL(/\/jobs\//);
  await look(lead, "job");
  await look(lead, "job", true);
  assert.equal((await lead.goto(`${base}/members`))!.status(), 404);

  const iv = await as("iv@a.test");
  assert.equal(await iv.getByRole("link", { name: "開新職缺" }).count(), 0);
  assert.equal((await iv.goto(made))!.status(), 404, "not on this job");
  await iv.goto(base);
  await iv.getByRole("link", { name: /門市主管/ }).click();
  await iv.waitForURL(/\/jobs\//);
  assert.equal(await iv.locator("main form").count(), 0, "an interviewer has nothing to change");

  const admin = await as("admin@a.test");
  await admin.goto(`${base}/members`);
  await look(admin, "members");
  await look(admin, "members", true);
  await admin.getByLabel("姓名").fill("新同事");
  await admin.getByLabel("Google 帳號 Email").fill("new@a.test");
  await admin.locator("form.clears").getByRole("button", { name: "加入" }).click();
  await admin.getByRole("status").waitFor();
  await admin.getByText("new@a.test").waitFor();
  const row = admin.getByRole("form", { name: "甲面試官 的權限" });
  await row.getByLabel("可開職缺").check();
  await row.getByRole("button").click();
  await row.getByRole("status").filter({ hasText: "已儲存" }).waitFor();
  assert.ok(await row.getByLabel("可開職缺").isChecked());
  // 登入過期時送出：留在原畫面，字還在
  await admin.getByLabel("姓名").fill("還沒存的人");
  await admin.getByLabel("Google 帳號 Email").fill("later@a.test");
  const jar = await admin.context().cookies();
  await admin.context().clearCookies();
  await admin.locator("form.clears").getByRole("button", { name: "加入" }).click();
  await admin.getByRole("alert").filter({ hasText: "登入已過期" }).waitFor();
  assert.equal(await admin.getByLabel("姓名").inputValue(), "還沒存的人");
  await admin.context().addCookies(jar);
  const self = admin.getByRole("form", { name: "甲管理員 的權限" });
  await self.getByLabel("可開職缺").check();
  await self.getByRole("button").click();
  await self.getByRole("alert").filter({ hasText: "不能替自己加權限" }).waitFor();

  // 兩家公司都是管理員：舊分頁停在甲公司、另一個分頁切到乙公司，舊分頁不能寫進乙公司
  const boss = await as("both.admin@x.test");
  await boss.getByRole("button", { name: /^甲測試/ }).click();
  await boss.waitForURL(`${base}/`);
  await boss.goto(`${base}/members`);
  const tab = await boss.context().newPage();
  await tab.goto(base);
  await tab.locator("summary").click();
  await tab.getByRole("button", { name: "乙測試公司" }).click();
  await tab.locator(".brand", { hasText: "乙測試公司" }).waitFor();
  await boss.getByLabel("姓名").fill("只屬於甲");
  await boss.getByLabel("Google 帳號 Email").fill("only-a@a.test");
  await boss.locator("form.clears").getByRole("button", { name: "加入" }).click();
  await boss.getByRole("alert").filter({ hasText: "這次沒有儲存" }).waitFor();
  assert.equal(await boss.getByLabel("姓名").inputValue(), "只屬於甲");
  await tab.goto(`${base}/members`);
  assert.equal(await tab.getByText("only-a@a.test").count(), 0);

  const other = await as("admin@b.test");
  assert.equal((await other.goto(made))!.status(), 404, "another company's job");
  await look(other, "missing");

  const both = await as("both@x.test");
  await look(both, "choose");
  await both.getByRole("button", { name: "乙測試公司" }).click();
  await both.waitForURL(`${base}/`);
  await both.locator("summary").click();
  await look(both, "menu");
  // 切換公司後只看得到那一家的東西，選單會收起來
  await both.getByRole("button", { name: /^甲測試/ }).click();
  await both.getByRole("link", { name: /門市主管/ }).waitFor();
  assert.equal(await both.locator("details[open]").count(), 0);
  await both.locator("summary").click();
  await both.getByRole("button", { name: "乙測試公司" }).click();
  await both.locator(".brand", { hasText: "乙測試公司" }).waitFor();
  await both.getByText("還沒有人把你加入職缺").waitFor();
  assert.equal(await both.getByRole("link", { name: /門市主管/ }).count(), 0);
  await both.locator("summary").click();
  await both.getByRole("button", { name: "登出" }).click();
  await both.waitForURL(/\/login$/);
  await both.goto(base);
  assert.match(both.url(), /\/login$/);
} finally {
  await browser.close();
  server.kill();
}
assert.deepEqual([...new Set(problems)], []);
console.log(`流程與版面通過，${shots} 張截圖在 shots/`);
