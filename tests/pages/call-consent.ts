// 應徵者與負責人看到的「線上面試轉成文字」（真瀏覽器）。約定見 CONTRACT.md「線上會議」的「同意」；面試頁在 tests/pages/live-call.ts。
//
// 畫面的約定（其他文案、排版不限）：
//   網站沒打開 OPENSAID_CALL  應徵者頁和以前一樣，三個 checkbox，沒有任何線上面試轉文字的字
//   打開之後               多第四個 checkbox，name 是 call，預設不勾；旁邊有說明全文與第幾版；說清楚不影響應徵、會改用面對面或筆記
//   負責人的應徵者頁         group「線上面試轉成文字」看得到狀態，按「登記撤回」可以代為撤回；其他面試官只看到能不能用，不說是誰不同意
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { CALL_NOTICE } from "../../core/call.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { strict } from "../pages-strict.ts";
import { openJob } from "./candidates.ts";

async function consent(t: Pages) {
  const tag = randomUUID().slice(0, 8), f = fixtures(t.db), mail = (who: string) => `${who}@${tag}.test`;
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `${tag} 測試公司`, [
    { email: mail("admin"), name: "管理員", admin: true }, { email: mail("lead"), name: "負責人", hire: true }, { email: mail("iv"), name: "面試官" }
  ]);
  const job = await openJob(t, tenant, ids[1]!, `線上同意 ${tag}`), notice = await f.notice(tenant, "我們會用你的資料安排面試。\n".repeat(30));
  const candidate = await f.candidate(tenant, job, "歐陽測試名字特別長的應徵者 Alexandria Featherstonehaugh");
  await f.add("assignments", { tenant_id: tenant, candidate_id: candidate, account_id: ids[2] });
  const { token } = await f.link(tenant, candidate, notice), url = `${t.base}/c/${token}`;
  const rows = async () => (await t.db("select granted, wording from iv.consents where candidate_id = $1 and item = 'call' order by seq", [candidate])).map((r) => [r.granted, r.wording]);
  const phone = async () => { const p = await (await t.browser.newContext({ viewport: { width: 375, height: 700 } })).newPage(); p.setDefaultTimeout(8000); await p.goto(url); return p; };
  const box = (p: Page, name: string) => p.locator(`input[type=checkbox][name=${name}]`), send = async (p: Page) => { await p.getByRole("button", { name: /^送出/ }).click(); await p.getByRole("status").filter({ hasText: /\S/ }).first().waitFor(); };

  // ---- 沒打開：和以前一樣 ----
  const before = await phone();
  assert.equal(await before.locator("input[type=checkbox]").count(), 3);
  assert.doesNotMatch(await before.locator("main").innerText(), /線上面試時|線上面試轉成文字/, "還沒開放就不能出現");
  await box(before, "transcript").check();

  // ---- 打開之後：第四項、說明全文與版本、不影響應徵；預設不勾 ----
  await t.set("OPENSAID_CALL", "on");
  // 開放前就打開的舊分頁：送出不會算成不同意，也不會算成同意
  await send(before);
  assert.deepEqual(await rows(), []);
  const page = await phone();
  assert.equal(await page.locator("input[type=checkbox]").count(), 4);
  assert.deepEqual([await box(page, "transcript").isChecked(), await box(page, "call").isChecked()], [true, false], "同意過逐字稿的人，這一項不能幫他勾");
  const text = await page.locator("main").innerText();
  assert.ok(text.includes(CALL_NOTICE.text), "要有說明全文");
  assert.match(text, new RegExp(`第 ?${CALL_NOTICE.version} ?版`));
  for (const has of [/不同意[^。]*不影響應徵/, /面對面/, /筆記/]) assert.match(text, has);
  assert.doesNotMatch(text, /三件事/);
  await t.look(page, "call-consent-visit");
  await page.setViewportSize({ width: 360, height: 480 });
  await box(page, "call").scrollIntoViewIfNeeded();
  await page.screenshot({ path: "shots/call-consent-visit-360x480.png" });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "360x480 可以橫向捲動");
  // 用鍵盤也勾得到
  await box(page, "call").focus();
  await page.keyboard.press("Space");
  assert.ok(await box(page, "call").isChecked());
  await send(page);
  assert.deepEqual(await rows(), [[true, CALL_NOTICE.version]]);

  // ---- 負責人看得到、可以代為登記撤回 ----
  const lead = await t.as(mail("lead")), iv = await t.as(mail("iv")), at = `${t.base}/candidates/${candidate}`;
  await lead.goto(at);
  const row = (p: Page) => p.getByRole("listitem").filter({ hasText: "線上面試轉成文字" }).first();
  const own = lead.getByRole("group", { name: "線上面試轉成文字" });
  assert.match(await own.innerText(), /已?同意/);
  await own.getByRole("button", { name: "登記撤回" }).waitFor();
  await t.look(lead, "call-consent-lead");
  await iv.goto(at);
  assert.match(await row(iv).innerText(), /可以用線上會議/);

  // ---- 本人只撤回這一項：逐字稿還在 ----
  await page.reload();
  await box(page, "call").uncheck();
  await send(page);
  assert.deepEqual(await rows(), [[true, CALL_NOTICE.version], [false, null]]);
  assert.equal((await t.db("select granted from iv.consents where candidate_id = $1 and item = 'transcript' order by seq desc limit 1", [candidate]))[0]!.granted, true);
  await page.reload();
  assert.deepEqual([await box(page, "transcript").isChecked(), await box(page, "call").isChecked()], [true, false]);
  await iv.reload();
  const s = await row(iv).innerText();
  assert.match(s, /面對面|手動/);
  assert.match(s, /不影響應徵/);
  assert.doesNotMatch(s, /拒絕|不同意|沒有同意|撤回/, "面試官看到的要中性");
  await t.look(iv, "call-consent-iv");

  // ---- 關掉之後又沒有這一項 ----
  await t.set("OPENSAID_CALL", undefined);
  await page.reload();
  assert.equal(await page.locator("input[type=checkbox]").count(), 3);

  // ---- 開放時同意過，關掉之後：還看得到，只能撤回；撤回後就沒有了，也不能再同意 ----
  await t.set("OPENSAID_CALL", "on");
  await page.reload();
  await box(page, "call").check();
  await send(page);
  await t.set("OPENSAID_CALL", undefined);
  await page.reload();
  assert.ok(await box(page, "call").isChecked(), "關掉之後，同意過的人要看得到這一項");
  assert.match(await page.locator("main").innerText(), /只能撤回/);
  await t.look(page, "call-consent-closed");
  const asked = (await rows()).length;
  // 只改別的，這一項不動：照樣存得進，也不會多一筆
  await box(page, "keep").check();
  await send(page);
  assert.match(await page.getByRole("status").filter({ hasText: /\S/ }).first().innerText(), /已記下/);
  assert.equal((await rows()).length, asked);
  await box(page, "call").uncheck();
  await page.getByRole("button", { name: /^送出/ }).click();
  await box(page, "call").waitFor({ state: "detached" });
  assert.deepEqual((await rows()).slice(asked), [[false, null]]);
  await page.reload();
  assert.equal(await page.locator("input[type=checkbox]").count(), 3);
}
export default strict(consent);
