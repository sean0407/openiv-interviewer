// 應徵者用手機打開 /c/<token>（真瀏覽器，不登入）。
//
// 畫面的約定（其他文案、排版不限）：
//   三個 checkbox，name 是 transcript、ai_score、keep，各有看得懂的名稱；預設不勾，之後反映目前的狀態
//   一個「送出…」按鈕存三項的選擇；取消勾選再送出就是撤回
//   提出要求：種類是 name="kind" 的下拉或單選（值 correct、review），內容欄位 name="body"，按「提出…」；下面列出提過的與處理結果
//   無效的連結一律是同一頁，沒有任何表單
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { Page, Request } from "playwright";
import { fixtures, type Pages } from "../candidates-kit.ts";
import { member, openJob } from "./candidates.ts";

const ITEMS = ["transcript", "ai_score", "keep"] as const;
type Item = (typeof ITEMS)[number];
const box = (page: Page, item: Item) => page.locator(`input[type=checkbox][name=${item}]`);
const checked = (page: Page) => Promise.all(ITEMS.map((i) => box(page, i).isChecked()));
const saved = (page: Page) => page.getByRole("status").filter({ hasText: /\S/ }).first().waitFor();

export default async function visit(t: Pages) {
  const f = fixtures(t.db);
  const boss = await member(t, "lead@a.test"), tenant = boss.tenant_id;
  const job = await openJob(t, tenant, boss.account_id, `應徵者頁測試 ${randomUUID().slice(0, 8)}`);
  // 內容故意不提撤回、刪除、AI：那些是頁面一定要自己寫清楚的
  const body = `第一段開頭\n${"我們會用你提供的資料安排這個職缺的面試。\n".repeat(400)}https://example.com/${"a".repeat(300)}\n最後一段結尾`;
  const notice = await f.notice(tenant, body, 23);
  const person = async (name = "林測試") => {
    const id = await f.candidate(tenant, job, name, "lin.test@example.com");
    return { id, ...(await f.link(tenant, id, notice)) };
  };
  const state = async (id: string) => Object.fromEntries((await t.db("select distinct on (item) item, granted from iv.consents where candidate_id = $1 order by item, seq desc", [id])).map((r) => [r.item, r.granted]));
  const rows = async (table: "consents" | "requests", id: string) => (await t.db(`select 1 from iv.${table} where candidate_id = $1`, [id])).length;

  const errors: string[] = [], elsewhere: string[] = [], leaked: string[] = [];
  const phone = async () => {
    const page = await (await t.browser.newContext({ viewport: { width: 375, height: 700 }, hasTouch: true })).newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== t.base) elsewhere.push(r.url());
      if (r.headers().referer?.includes("/c/")) leaked.push(r.url());
    });
    return page;
  };
  /** 不能被收錄、不能把網址帶出去。 */
  const quiet = async (page: Page, url: string) => {
    const res = (await page.goto(url))!;
    assert.equal(res.headers()["referrer-policy"], "no-referrer");
    const meta = await page.locator('meta[name="robots"]').evaluateAll((all) => all.map((m) => m.getAttribute("content")).join());
    assert.match(`${res.headers()["x-robots-tag"] ?? ""},${meta}`, /noindex/i);
    return res.status();
  };

  // ---- 第一次打開：告知完整，三項都沒勾 ----
  const a = await person("歐陽測試名字特別長的應徵者".repeat(4));
  const page = await phone(), url = `${t.base}/c/${a.token}`;
  assert.equal(await quiet(page, url), 200);
  assert.deepEqual(await checked(page), [false, false, false]);
  const text = await page.locator("main").innerText();
  for (const [what, need] of [
    ["告知全文", /第一段開頭[\s\S]*最後一段結尾/], ["備份保留幾天", /備份[\s\S]{0,60}23 ?天|23 ?天[\s\S]{0,60}備份/], ["怎麼撤回", /撤回/], ["怎麼要求刪除", /刪除/],
    ["AI 只供參考", /AI[\s\S]{0,120}參考/], ["由人決定", /由[^。\n]{0,12}人[^。\n]{0,12}決定|人[^。\n]{0,8}做(?:最後)?決定/], ["不同意 AI 不影響面試", /不同意[^\n]{0,60}不(?:會)?影響|不(?:會)?影響[^\n]{0,60}不同意/]
  ] as const) assert.match(text, need, what);
  assert.equal(await page.getByText(/全部同意|全選|一鍵同意|同意全部/).count(), 0);
  for (const item of ITEMS) assert.equal(await page.getByRole("checkbox").and(box(page, item)).evaluate((e) => ((e as HTMLInputElement).labels?.[0]?.innerText ?? e.getAttribute("aria-label") ?? "").trim().length > 2), true, `${item} 有名稱`);
  assert.equal(await page.locator('a[href*="/login"], header nav').count(), 0, "應徵者頁沒有公司的選單");
  await t.look(page, "candidates-visit");
  await page.setViewportSize({ width: 320, height: 600 });

  // ---- 告知很長，仍點得到最下面的按鈕；連點只算一次；重新整理後狀態正確 ----
  const send = page.getByRole("button", { name: /^送出/ });
  await box(page, "transcript").check();
  let post: Request | undefined;
  page.on("request", (r) => { if (r.method() === "POST") post ??= r; });
  await send.dblclick();
  await saved(page);
  assert.deepEqual(await state(a.id), { transcript: true, ai_score: false, keep: false });
  await page.reload();
  assert.deepEqual(await checked(page), [true, false, false]);
  assert.equal(await rows("consents", a.id), 3);

  // ---- 同一連結撤回；第一次的送出晚到又重送一次，不會變回同意 ----
  await box(page, "transcript").uncheck();
  await send.click();
  await saved(page);
  assert.equal((await state(a.id)).transcript, false);
  assert.ok(post);
  assert.ok((await page.context().request.fetch(post)).status() < 500);
  assert.equal((await state(a.id)).transcript, false);
  await page.reload();
  assert.deepEqual(await checked(page), [false, false, false]);

  // ---- 全部不同意也能送出、能提要求，並看到處理結果 ----
  const kind = page.locator('[name="kind"]'), field = page.locator('[name="body"]');
  if (await kind.first().evaluate((e) => e.tagName === "SELECT")) await kind.first().selectOption("review");
  else await page.locator('[name="kind"][value="review"]').check();
  await field.fill("請由人重新看過我的面試");
  await page.getByRole("button", { name: /^提出/ }).dblclick();
  await page.getByRole("listitem").filter({ hasText: "請由人重新看過我的面試" }).waitFor();
  assert.equal(await rows("requests", a.id), 1);
  await t.db("update iv.requests set handled_by = $2, result = '已由人重新看過' where candidate_id = $1", [a.id, boss.account_id]);
  await page.reload();
  await page.getByText("已由人重新看過").waitFor();
  await t.look(page, "candidates-visit-done");

  // ---- 斷線時送出：說沒存到，勾選還在，恢復後再送就好 ----
  await box(page, "keep").check();
  await page.context().setOffline(true);
  await send.click();
  await page.getByRole("alert").filter({ hasText: /\S/ }).first().waitFor();
  assert.ok(await box(page, "keep").isChecked());
  await page.context().setOffline(false);
  await send.click();
  await saved(page);
  assert.equal((await state(a.id)).keep, true);

  // ---- 只用鍵盤 ----
  const b = await person();
  const keys = await phone();
  await keys.goto(`${t.base}/c/${b.token}`);
  const tabTo = async (what: string, there: () => Promise<boolean>) => {
    for (let i = 0; i < 60; i++) {
      await keys.keyboard.press("Tab");
      if (await there()) return;
    }
    assert.fail(`鍵盤到不了${what}`);
  };
  await tabTo("AI 輔助", () => box(keys, "ai_score").evaluate((e) => e === document.activeElement));
  await keys.keyboard.press("Space");
  await tabTo("送出", () => keys.evaluate(() => /^送出/.test((document.activeElement as HTMLElement).innerText ?? "")));
  await keys.keyboard.press("Enter");
  await saved(keys);
  assert.deepEqual(await state(b.id), { transcript: false, ai_score: true, keep: false });

  // ---- 過期、作廢、亂打：同一頁，看不出原因 ----
  const late = await person(), gone = await person();
  await f.expire(late.invite);
  await f.revoke(gone.invite);
  const seen: string[] = [];
  const bad = await phone();
  for (const token of [late.token, gone.token, randomBytes(24).toString("base64url"), "x", "a%20b"]) {
    const status = await quiet(bad, `${t.base}/c/${token}`);
    assert.equal(await bad.locator("form, input").count(), 0);
    seen.push(`${status} ${await bad.title()} ${await bad.locator("body").innerText()}`);
  }
  assert.equal(new Set(seen).size, 1, "每一種看起來都一樣");
  assert.doesNotMatch(seen[0]!, /林測試|已作廢|已撤銷/);
  await t.look(bad, "candidates-visit-bad");

  // ---- 開著頁面時連結被作廢：送出時換成說明，沒有存 ----
  await f.revoke(b.invite);
  await box(keys, "transcript").check();
  await keys.getByRole("button", { name: /^送出/ }).click();
  await keys.getByText(/失效|無法使用|過期/).first().waitFor();
  assert.equal((await state(b.id)).transcript, false);

  assert.deepEqual({ errors, elsewhere, leaked }, { errors: [], elsewhere: [], leaked: [] });
  for (const p of [page, keys, bad]) await p.context().close();
}
