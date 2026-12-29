// 真瀏覽器檢查：走一遍流程、檢查權限，並在 320、375、1366 寬量版面、拍截圖到 shots/。之後依檔名執行 tests/pages/*.ts。
// npm run test:pages 全跑；npm run test:pages 2/3 只跑三份裡的第二份，開頭的流程在第一份（scripts/pages-parts.ts）。
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import type { Page } from "playwright";
import { unfold } from "../tests/jobs-pages-kit.ts";
import { openPages, type Pages } from "./pages-kit.ts";
import { split, which } from "./pages-parts.ts";

// 先看懂要跑哪一份，寫錯就不用開網站
const { part, count } = which(process.argv[2]);
const { pages, problems, shots, fresh, close } = await openPages();
const { browser, base, as, look } = pages;
const folder = join(import.meta.dirname, "../tests/pages");
const files = split(readdirSync(folder).filter((f) => f.endsWith(".ts")).sort(), count)[part - 1]!;
if (count > 1) console.log(`第 ${part}/${count} 份：${[...(part === 1 ? ["開頭的流程"] : []), ...files].join("、")}`);

async function flow() {
  const visitor = await (await browser.newContext()).newPage();
  for (const path of ["/", "/members", "/jobs/new"]) {
    await visitor.goto(base + path);
    assert.equal(new URL(visitor.url()).pathname, "/login", `${path} needs a login`);
  }
  await visitor.goto(`${base}/login?error=not_allowed`);
  await look(visitor, "login");

  // 主選單：每種身分看得到的項目，窄畫面也放得下（look 會量）
  const menu = (page: Page) => page.getByRole("navigation", { name: "主選單" }).getByRole("link").allTextContents();
  const lead = await as("lead@a.test");
  assert.deepEqual(await menu(lead), ["職缺", "應徵者", "面試", "評分", "告知頁"]);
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
  // 存過的職缺內容會收合，先展開才填得到
  await unfold(lead);
  await unfold(second);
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
  assert.deepEqual(await menu(iv), ["職缺", "應徵者", "面試", "評分"]);
  await look(iv, "menu-interviewer");
  assert.equal(await iv.getByRole("link", { name: "開新職缺" }).count(), 0);
  assert.equal((await iv.goto(made))!.status(), 404, "not on this job");
  await iv.goto(base);
  await iv.getByRole("link", { name: /門市主管/ }).click();
  await iv.waitForURL(/\/jobs\//);
  assert.equal(await iv.locator("main form").count(), 0, "an interviewer has nothing to change");

  const admin = await as("admin@a.test");
  assert.deepEqual(await menu(admin), ["職缺", "成員", "購買場次", "告知頁"]);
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
  assert.deepEqual(await menu(other), ["職缺", "應徵者", "面試", "成員", "購買場次", "告知頁"]);
  await look(other, "menu-all");
  assert.deepEqual(await other.getByRole("navigation").getByRole("link").evaluateAll((all) => all.map((a) => a.getAttribute("href"))), ["/", "/candidates", "/interviews", "/members", "/pay", "/candidates/notice"]);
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

}

try {
  if (part === 1) await flow();
  for (const file of files) {
    const { default: run } = (await import(pathToFileURL(join(folder, file)).href)) as { default: (t: Pages) => Promise<void> };
    await fresh();
    const before = problems.length;
    await run(pages);
    for (let i = before; i < problems.length; i += 1) problems[i] = `tests/pages/${file} ${problems[i]}`;
    console.log(`tests/pages/${file} ${problems.length > before ? "有問題，列在最後" : "通過"}`);
  }
} finally {
  await close();
}
assert.deepEqual([...new Set(problems)], []);
console.log(`${count > 1 ? `第 ${part}/${count} 份的` : ""}流程與版面通過，${shots()} 張截圖在 shots/`);
