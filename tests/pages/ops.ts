// 停止 AI、停止新公司登記時的畫面（真瀏覽器）。由 npm run test:pages 與 node tests/ops-verify.ts 執行。寫功能的人不能改這個檔。
// 畫面的約定：停止 AI 時，職缺頁與應徵者頁寫出「AI」「暫停」，沒有 AI 按鈕，手動的都照常；/signup 停止時寫「暫停註冊」，沒有表單，登入照常。
// 停止不必重新部署：開關直接改資料庫，下一次載入就要變。已經開著的頁面按下去也要說清楚，填的內容留著。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { button, field, group, newJob, press, reply, said, save } from "../jobs-pages-kit.ts";
import { taxId } from "../signup-kit.ts";

export default async function ops(t: Pages) {
  const turn = (name: "ai" | "signup", stopped: boolean) => t.db("update iv.ops_switches set stopped = $2 where name = $1", [name, stopped]);
  const paused = /AI[^。]*暫停/, tag = randomUUID().slice(0, 8), f = fixtures(t.db);
  assert.ok((await t.db("select to_regclass('iv.ops_switches') as x"))[0]!.x, "還沒有 db/0011_ops.sql");
  try {
    // ---- 職缺頁：先開著一頁，再停止 ----
    const page = await t.as("lead@a.test");
    page.on("dialog", (d) => void d.accept());
    const url = await newJob(t, page, `停止 AI 時手動寫 ${tag}`), ai = button(page, "用 AI 產生");
    t.answer("standard", reply());
    await ai.waitFor();
    await turn("ai", true);
    await press(page, ai);
    await page.getByRole("alert").filter({ hasText: paused }).first().waitFor();
    assert.doesNotMatch(await said(page, "alert").innerText(), /上限|下個月/);
    assert.equal(await group(page, 1).count(), 0, "停止了還填進草稿");
    await page.reload();
    await page.getByText(paused).first().waitFor();
    assert.equal(await ai.count(), 0, "停止時還有 AI 按鈕");
    await button(page, "新增能力").click();
    await field(group(page, 1), "能力名稱").fill("停止時手動寫的");
    await field(group(page, 1), "題目 1").fill("請說一次實際經過");
    await save(t, page, url, "停止時手動寫的");
    await t.look(page, "ops-ai-job");

    // ---- 應徵者頁：有同意、有履歷，也不能請 AI；手動追問照常 ----
    const { tenant_id } = (await t.db("select tenant_id from iv.jobs where id = $1", [url.split("/").pop()]))[0]!;
    const id = await f.candidate(tenant_id, url.split("/").pop()!, `停止測試 ${tag}`), notice = await f.notice(tenant_id);
    await f.link(tenant_id, id, notice);
    await f.consent(tenant_id, id, notice, "ai_score");
    await f.resume(tenant_id, id, "虛構履歷：帶領 8 人團隊。");
    await page.goto(`${t.base}/candidates/${id}`);
    await page.getByText(paused).first().waitFor();
    const ask = page.getByRole("button", { name: /^請 AI/ });
    if (await ask.count()) assert.ok(await ask.first().isDisabled() || (await ask.first().getAttribute("aria-disabled")) === "true", "停止時還能請 AI");
    await page.getByLabel(/^追問/).first().fill("停止時手動寫的追問");
    await button(page, "儲存追問").click();
    for (let i = 0; !JSON.stringify(await t.db("select follow_ups from iv.resumes where candidate_id = $1", [id])).includes("停止時手動寫的追問"); i++) { assert.ok(i < 100, "手動的追問沒有存到"); await page.waitForTimeout(100); }
    await t.look(page, "ops-ai-candidate");
    await turn("ai", false);
    await page.goto(url);
    await ai.waitFor();
    assert.equal(await page.getByText(paused).count(), 0);

    // ---- 註冊頁：先開著填好，再停止 ----
    const visitor = await (await t.browser.newContext({ viewport: { width: 375, height: 700 } })).newPage(), company = `虛構停止門市 ${tag}`;
    await visitor.goto(`${t.base}/signup`);
    await visitor.getByLabel("公司名稱").fill(company);
    await visitor.getByLabel(/^統一編號/).fill(taxId());
    await visitor.getByLabel("公司 Email").fill(`boss@c${tag}.test`);
    await visitor.getByLabel("你的姓名").fill("王測試");
    await turn("signup", true);
    await button(visitor, "寄驗證碼給我").click();
    await visitor.getByRole("alert").filter({ hasText: /暫停/ }).first().waitFor();
    assert.equal(await visitor.getByLabel("公司名稱").inputValue(), company, "填的內容不見了");
    assert.equal((await t.db("select 1 from iv.signups where email = $1", [`boss@c${tag}.test`])).length, 0);
    await visitor.reload();
    await visitor.getByText("暫停註冊").first().waitFor();
    assert.equal(await visitor.locator("form").count(), 0, "停止時還有表單");
    await t.look(visitor, "ops-signup");
    await visitor.getByRole("link", { name: "回到登入" }).click();
    await visitor.waitForURL(/\/login$/);
    await t.as("admin@a.test"); // 已經有的公司照常登入
    await turn("signup", false);
    await visitor.goto(`${t.base}/signup`);
    await visitor.getByLabel("公司名稱").waitFor();
  } finally {
    await turn("ai", false);
    await turn("signup", false);
  }
}
