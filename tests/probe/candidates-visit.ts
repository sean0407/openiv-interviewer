// 應徵者用手機打開 /c/<token>（真瀏覽器，不登入）。Chrome 一定跑；本機開得了 WebKit（iPhone 的瀏覽器）就再跑一次，開不了會印出略過。
//
// 畫面的約定（其他文案、排版不限）：
//   三個 checkbox，name 是 transcript、ai_score、keep，各有看得懂的名稱；預設不勾，之後反映目前的狀態
//   一個「送出…」按鈕存三項的選擇；取消勾選再送出就是撤回
//   提出要求：種類是 name="kind" 的下拉或單選（值 correct、review、delete），內容欄位 name="body"（delete 可以不填），
//   按「提出…」；下面用清單列出提過的與處理結果
//   無效的連結一律是同一頁，沒有任何表單
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chromium, devices, webkit, type Browser, type Page, type Request } from "playwright";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { member, openJob } from "../pages/candidates.ts";
import { strict } from "../pages-strict.ts";

const ITEMS = ["transcript", "ai_score", "keep"] as const;
type Item = (typeof ITEMS)[number];
const box = (page: Page, item: Item) => page.locator(`input[type=checkbox][name=${item}]`);
const checked = (page: Page) => Promise.all(ITEMS.map((i) => box(page, i).isChecked()));
/** 連點時會先出現「上一次還在儲存」，那時還沒存好，不能算。 */
const saved = (page: Page) => page.getByRole("status").filter({ hasText: /\S/, hasNotText: "上一次還在儲存" }).first().waitFor();

/** 應徵者會走的每一步。鍵盤與斷線只在 Chrome 測：WebKit 預設不會用 Tab 走到按鈕。 */
async function walk(t: Pages, browser: Browser, engine: "chrome" | "webkit") {
  const f = fixtures(t.db);
  const boss = await member(t, "lead@a.test"), tenant = boss.tenant_id;
  const title = `應徵者頁測試 ${randomUUID().slice(0, 8)}`;
  const job = await openJob(t, tenant, boss.account_id, title);
  const company = (await t.db("select name from iv.tenants where id = $1", [tenant]))[0]!.name as string;
  // 內容故意不提撤回、刪除、AI、聯絡方式：那些是頁面一定要自己寫清楚的
  const body = `第一段開頭\n${"我們會用你提供的資料安排這個職缺的面試。\n".repeat(200)}https://example.com/${"a".repeat(300)}\n最後一段結尾`;
  const notice = await f.notice(tenant, body, 23, "privacy.contact@example.com");
  const person = async (name = "林測試") => {
    const id = await f.candidate(tenant, job, name, "lin.test@example.com");
    return { id, ...(await f.link(tenant, id, notice)) };
  };
  const state = async (id: string) => Object.fromEntries((await t.db("select distinct on (item) item, granted from iv.consents where candidate_id = $1 order by item, seq desc", [id])).map((r) => [r.item, r.granted]));
  const rows = async (table: "consents" | "requests", id: string, only = "true") => (await t.db(`select 1 from iv.${table} where candidate_id = $1 and ${only}`, [id])).length;

  const errors: string[] = [], elsewhere: string[] = [], leaked: string[] = [];
  const phone = async () => {
    // 一倍解析度：告知很長，三倍時整頁截圖超過瀏覽器的上限，最下面的表單會拍不到
    const page = await (await browser.newContext({ ...devices["iPhone 13"], deviceScaleFactor: 1, viewport: { width: 375, height: 700 } })).newPage();
    const cut: string[] = [];
    page.on("requestfailed", (r) => cut.push(`${r.resourceType()} ${r.url().replace(t.base, "").slice(0, 120)} ${r.failure()?.errorText}`));
    // 只說 [object Event] 的是有檔案沒載到，要說得出是哪一個
    page.on("pageerror", (e) => console.log("ERR", Date.now() % 1e6, e.message, "|", cut.slice(-6).join("；")));
    page.on("requestfailed", (r) => console.log("CUT", Date.now() % 1e6, r.method(), r.resourceType(), r.url().replace(t.base, "").slice(0, 60)));
    page.on("pageerror", (e) => errors.push(e.message === "[object Event]" ? `${e.message}，沒載到：${cut.slice(-5).join("；") || "沒有"}` : e.message));
    page.on("request", (r) => {
      if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== t.base) elsewhere.push(r.url());
      if (r.headers().referer?.includes("/c/")) leaked.push(r.url());
    });
    // 檢查比人快：上一頁還在載入、或送出的回應還沒收完就換頁，WebKit 會把被切斷的那個當成網頁的錯誤。所以先等都收完，等不到就是有要求沒有回來。
    const open = new Set<Request>();
    page.on("request", (r) => open.add(r));
    page.on("requestfinished", (r) => open.delete(r));
    page.on("requestfailed", (r) => open.delete(r));
    const calm = async () => {
      for (let i = 0, quiet = 0; quiet < 3; i++) {
        assert.ok(i < 200, `一直沒有收完：${[...open].map((r) => `${r.method()} ${r.resourceType()}`).join("、")}`);
        await new Promise((ok) => setTimeout(ok, 50));
        quiet = open.size ? 0 : quiet + 1;
      }
    };
    const goto = page.goto.bind(page), reload = page.reload.bind(page);
    page.goto = async (url, o) => { await calm(); return goto(url, o); };
    page.reload = async (o) => { await calm(); return reload(o); };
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

  // ---- 第一次打開：是誰、為了什麼、找誰、到什麼時候；告知完整；三項都沒勾 ----
  const a = await person("歐陽測試名字特別長的應徵者".repeat(4));
  const page = await phone(), url = `${t.base}/c/${a.token}`;
  assert.equal(await quiet(page, url), 200);
  assert.deepEqual(await checked(page), [false, false, false]);
  const text = await page.locator("main").innerText();
  for (const need of [company, title, "privacy.contact@example.com"]) assert.ok(text.includes(need), `看不到「${need}」`);
  const { expires_at } = (await t.db("select expires_at from iv.invites where id = $1", [a.invite]))[0]!;
  const [year, month, day] = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date(expires_at)).split("-").map(Number);
  assert.match(text, new RegExp(`${year} ?[年/.-] ?0?${month} ?[月/.-] ?0?${day}(?!\\d)`), "連結到期的日期（台灣時間）");
  for (const [what, need] of [
    ["告知全文", /第一段開頭[\s\S]*最後一段結尾/], ["備份保留幾天", /備份[\s\S]{0,60}23 ?天|23 ?天[\s\S]{0,60}備份/], ["怎麼撤回", /撤回/], ["怎麼要求刪除", /刪除/],
    ["刪除由公司處理，不會立刻刪", /不會(?:立刻|立即|馬上)[^。\n]{0,6}刪除/],
    ["AI 只供參考", /AI[\s\S]{0,120}參考/], ["由人決定", /由[^。\n]{0,12}人[^。\n]{0,12}決定|人[^。\n]{0,8}做(?:最後)?決定/], ["不同意 AI 不影響面試", /不同意[^\n]{0,60}不(?:會)?影響|不(?:會)?影響[^\n]{0,60}不同意/]
  ] as const) assert.match(text, need, what);
  assert.equal(await page.getByText(/全部同意|全選|一鍵同意|同意全部/).count(), 0);
  for (const item of ITEMS) assert.equal(await page.getByRole("checkbox").and(box(page, item)).evaluate((e) => ((e as HTMLInputElement).labels?.[0]?.innerText ?? e.getAttribute("aria-label") ?? "").trim().length > 2), true, `${item} 有名稱`);
  assert.equal(await page.locator('a[href*="/login"], header nav').count(), 0, "應徵者頁沒有公司的選單");
  await t.look(page, `candidates-visit-${engine}`);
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

  // ---- 舊分頁：別處同意、又被撤回，值看起來一樣，送出仍被擋下，並說得出發生什麼事 ----
  const alert = (on: Page, has: RegExp) => on.getByRole("alert").filter({ hasText: has }).first().waitFor();
  for (const granted of [true, false]) await f.consent(tenant, a.id, notice, "keep", granted);
  await box(page, "keep").check();
  await send.click();
  await alert(page, /更新|改過|變過|重新整理|撤回/);
  assert.equal((await state(a.id)).keep, false);
  await page.reload();
  assert.deepEqual(await checked(page), [false, false, false]);

  // ---- 全部不同意也能送出、能提要求，並看到處理結果 ----
  const kind = page.locator('[name="kind"]'), field = page.locator('[name="body"]');
  const pick = async (value: string) => {
    if (await kind.first().evaluate((e) => e.tagName === "SELECT")) await kind.first().selectOption(value);
    else await page.locator(`[name="kind"][value="${value}"]`).check();
  };
  await pick("review");
  await field.fill("請由人重新看過我的面試");
  await page.getByRole("button", { name: /^提出/ }).dblclick();
  await page.getByRole("listitem").filter({ hasText: "請由人重新看過我的面試" }).waitFor();
  assert.equal(await rows("requests", a.id), 1);
  await t.db("update iv.requests set handled_by = $2, result = '已由人重新看過' where candidate_id = $1", [a.id, boss.account_id]);
  await page.reload();
  await page.getByText("已由人重新看過").waitFor();

  // ---- 要求刪除：不用寫理由，再送還是同一筆；資料與連結都還在，之後看得到公司的回覆 ----
  const deletes = () => rows("requests", a.id, "kind = 'delete'");
  await pick("delete");
  await field.fill("");
  await page.getByRole("button", { name: /^提出/ }).dblclick();
  await saved(page); // 說明裡可能也有寫到刪除的清單，所以先等送出完成
  await page.getByRole("listitem").filter({ hasText: "刪除" }).first().waitFor();
  assert.equal(await deletes(), 1);
  await page.reload();
  assert.equal(await box(page, "keep").count(), 1);
  await pick("delete");
  await page.getByRole("button", { name: /^提出/ }).click();
  await saved(page);
  assert.equal(await deletes(), 1);
  await t.db("update iv.requests set handled_by = $2, result = '將在七天內處理完' where candidate_id = $1 and kind = 'delete'", [a.id, boss.account_id]);
  await page.reload();
  await page.getByText("將在七天內處理完").waitFor();
  await t.look(page, `candidates-visit-done-${engine}`);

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
  for (const word of ["林測試", company, title, "已作廢", "已撤銷"]) assert.ok(!seen[0]!.includes(word), word);
  await t.look(bad, `candidates-visit-bad-${engine}`);

  // ---- 開著頁面時連結被作廢：送出時換成說明，沒有存 ----
  await f.revoke(a.invite);
  await box(page, "transcript").check();
  await send.click();
  await page.getByText(/失效|無法使用|過期/).first().waitFor();
  assert.equal((await state(a.id)).transcript, false);

  assert.deepEqual({ errors, elsewhere, leaked }, { errors: [], elsewhere: [], leaked: [] });
  for (const p of [page, bad]) await p.context().close();
  if (engine === "webkit") return;

  // ---- 只用鍵盤 ----
  const b = await person();
  const keys = await (await browser.newContext({ viewport: { width: 375, height: 700 } })).newPage();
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

  // ---- 公司給了新版告知的連結：不預先打勾，重新選才算數；舊連結不能新增同意（說得出要用新的連結），撤得掉 ----
  const counts = async () => (await t.db("select iv.consented($1, 'ai_score') as yes", [b.id]))[0]!.yes;
  const next = await f.link(tenant, b.id, await f.notice(tenant, "新版的告知內容"));
  await keys.goto(`${t.base}/c/${next.token}`);
  assert.deepEqual([await checked(keys), await counts()], [[false, false, false], false]);
  await box(keys, "ai_score").check();
  await keys.getByRole("button", { name: /^送出/ }).click();
  await saved(keys);
  assert.equal(await counts(), true);
  await keys.goto(`${t.base}/c/${b.token}`);
  await box(keys, "keep").check();
  await keys.getByRole("button", { name: /^送出/ }).click();
  await alert(keys, /(?:最後|最新|新的?)[^。]*連結/);
  assert.equal((await state(b.id)).keep, false);
  await keys.reload();
  for (const item of ITEMS) await box(keys, item).uncheck();
  await keys.getByRole("button", { name: /^送出/ }).click();
  await saved(keys);
  assert.equal((await state(b.id)).ai_score, false);

  // ---- 結案後：不能新增同意，說得出原因，不是給公司看的那一句；仍能提要求 ----
  await t.db("update iv.candidates set status = 'closed' where id = $1", [b.id]);
  await keys.goto(`${t.base}/c/${next.token}`);
  await box(keys, "keep").check();
  await keys.getByRole("button", { name: /^送出/ }).click();
  await alert(keys, /結束|結案/);
  assert.equal(await keys.getByText("這位應徵者").count(), 0);
  assert.equal((await state(b.id)).keep, false);
  await keys.locator('[name="body"]').fill("結案後的要求");
  if (await keys.locator('select[name="kind"]').count()) await keys.locator('select[name="kind"]').selectOption("correct");
  else await keys.locator('[name="kind"][value="correct"]').check();
  await keys.getByRole("button", { name: /^提出/ }).click();
  await keys.getByRole("listitem").filter({ hasText: "結案後的要求" }).waitFor();
  await keys.context().close();

  // ---- 斷線時送出：說沒存到，勾選還在，恢復後再送就好 ----
  // 斷線一定會有瀏覽器錯誤，所以用另外開的瀏覽器，不混進共用的錯誤紀錄
  const c = await person();
  const other = await chromium.launch({ channel: "chrome" });
  try {
    const cut = await (await other.newContext({ viewport: { width: 375, height: 700 } })).newPage();
    await cut.goto(`${t.base}/c/${c.token}`);
    await box(cut, "keep").check();
    await cut.context().setOffline(true);
    await cut.getByRole("button", { name: /^送出/ }).click();
    await cut.getByRole("alert").filter({ hasText: /\S/ }).first().waitFor();
    assert.ok(await box(cut, "keep").isChecked());
    assert.equal(await rows("consents", c.id), 0);
    await cut.context().setOffline(false);
    await cut.getByRole("button", { name: /^送出/ }).click();
    await saved(cut);
    assert.equal((await state(c.id)).keep, true);
  } finally {
    await other.close();
  }
}

async function visit(t: Pages) {
  // 不下載：本機沒有這一版的 WebKit 就略過，而且要說出來
  const safari = await webkit.launch().catch((e: Error) => {
    console.log(`略過 WebKit（iPhone 的瀏覽器），應徵者頁沒有在上面測過：${e.message.split("\n")[0]}`);
    return null;
  });
  if (!safari) return;
  try {
    for (let n = 0; n < Number(process.env.ROUNDS ?? 8); n++) { try { await walk(t, safari, "webkit"); console.log("W ok"); } catch (e) { console.log("W bad", String((e as Error).message).replace(/\n/g, " ").slice(0, 300)); } }
  } finally {
    await safari.close();
  }
}
export default strict(visit);
