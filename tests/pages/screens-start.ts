// 登入，和還沒有資料時的職缺頁、面試頁（真瀏覽器）。
//
// 畫面的約定（其他排版不限）：
//   /login               h1「OpenSaid」和「問對題目，看出合不合適」；旁邊的標誌是裝飾，不報讀；分頁標題「OpenSaid」
//                        region「登入」裡有主按鈕「用 Google 帳號登入」、怎樣才能登入；錯誤（role=alert）在按鈕上方
//                        「註冊公司，試用 3 場」「管理員從這裡登入」在 region 外面，字比主按鈕小
//   /login?for=leave     h1 還是「停止使用」；也有標誌與 OpenSaid，但不是標題
//   region「開始使用」   h2「三步驟開始」和三項清單。只給做得到的人、還沒有資料時看：
//     /                  能開職缺、還沒有職缺：裡面有全頁唯一的「開新職缺」
//     /interviews        負責人還沒有進行中的應徵者：裡面有全頁唯一的「新增應徵者」；已經有應徵者：放在安排面試的表單下面，沒有按鈕
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { strict } from "../pages-strict.ts";
import { paint, readable, solid, steps, tabTo } from "../screens-kit.ts";
import { openJob } from "./candidates.ts";

const GOOGLE = "用 Google 帳號登入", TAGLINE = "問對題目，看出合不合適", HOW = "要先由公司管理員把你的 Email 加入，才能登入。";
const THREE = [["貼職缺", "貼上職缺內容。"], ["AI 擬題", "可以請 AI 寫草稿，也能自己寫，按定案才算。"], ["面試評分", "面試官各自評分，自己交分後才看得到別人的分數。"]] as const;
const NOT_ON_JOB = "還沒有人把你加入職缺。加入後會出現在這裡。", NOT_LEAD = "還沒有面試。負責人安排並指派給你之後，會出現在這裡。";
const flat = (s: string) => s.replace(/\s+/g, "");

async function start(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@start.test`, { step, done } = steps();
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `庚公司 ${tag}`, [
    { email: mail("admin"), name: "庚管理員", admin: true }, { email: mail("lead"), name: "庚負責人", hire: true }, { email: mail("iv"), name: "庚面試官" }, { email: mail("boss"), name: "庚管理員兼開職缺", admin: true, hire: true }
  ]);
  const own = { tenant_id: tenant }, visitor = await (await t.browser.newContext({ viewport: { width: 1366, height: 800 } })).newPage();
  const [admin, lead, iv, boss] = [await t.as(mail("admin")), await t.as(mail("lead")), await t.as(mail("iv")), await t.as(mail("boss"))];

  const main = (page: Page) => page.locator("main"), guide = (page: Page) => page.getByRole("region", { name: "開始使用", exact: true });
  const link = (at: Page | Locator, name: string) => at.getByRole("link", { name, exact: true });
  const says = async (page: Page, text: string, what = "") => assert.ok(flat(await main(page).innerText()).includes(flat(text)), `${what}畫面上沒有「${text}」`);
  const one = async (at: Locator, what: string) => { const n = await at.count(); assert.ok(n === 1, `${what}要剛好一個，現在有 ${n} 個`); };

  /** 有看得到的標誌，圖有載入，而且螢幕閱讀器不會唸。near：它旁邊的名稱。 */
  const logo = async (page: Page, near: Locator) => {
    const all: { top: number; bottom: number; loaded: boolean }[] = await main(page).locator("img, svg").evaluateAll((l) => l.filter((e) => e.checkVisibility()).map((e) => {
      const { top, bottom, width } = e.getBoundingClientRect();
      return { top, bottom, loaded: width >= 16 && (!(e instanceof HTMLImageElement) || (e.complete && e.naturalWidth > 0)) };
    }));
    assert.ok(all.length, "沒有標誌");
    assert.ok(all.every((l) => l.loaded), "標誌沒有載入，或小到看不清楚");
    assert.equal(await main(page).getByRole("img").count(), 0, "標誌會被螢幕閱讀器唸出來；它是裝飾，要 alt=\"\" 或 aria-hidden");
    const name = (await near.boundingBox())!;
    assert.ok(all.some((l) => l.top < name.y + name.height && l.bottom > name.y), "標誌不在名稱 OpenSaid 的旁邊");
    const [tab, shown] = await page.evaluate(() => Promise.all([document.querySelector<HTMLLinkElement>("link[rel=icon]")!.href, document.querySelector<HTMLImageElement>("main img")!.src].map(async (u) => (await fetch(u)).text())));
    assert.ok(tab!.includes("<svg") && tab === shown, "瀏覽器分頁的小圖示和這一頁的標誌不是同一個");
  };
  /** 登入卡片：唯一的主按鈕在裡面，淺色深色都讀得清楚。 */
  const card = async (page: Page, href: string) => {
    const box = page.getByRole("region", { name: "登入", exact: true });
    await one(box, "region「登入」");
    await one(link(main(page), GOOGLE), `連結「${GOOGLE}」`);
    await one(link(box, GOOGLE), `卡片裡的連結「${GOOGLE}」`);
    assert.equal(await link(box, GOOGLE).getAttribute("href"), href);
    return box;
  };

  // ---- 登入 ----
  await step("登入 1 標題、一句話、分頁標題", async () => {
    await visitor.goto(`${t.base}/login`);
    assert.deepEqual((await visitor.getByRole("heading", { level: 1 }).allInnerTexts()).map((s) => s.trim()), ["OpenSaid"], "h1");
    await says(visitor, TAGLINE);
    assert.equal(await visitor.title(), "OpenSaid", "分頁標題");
  });
  await step("登入 2 標誌是裝飾，在名稱旁邊", async () => {
    await visitor.goto(`${t.base}/login`);
    await logo(visitor, visitor.getByRole("heading", { level: 1 }));
  });
  await step("登入 3 只有一個主按鈕；讀得清楚", async () => {
    await visitor.goto(`${t.base}/login`);
    assert.deepEqual(await solid(visitor), [GOOGLE], "看起來像主按鈕的");
    for (const scheme of ["light", "dark"] as const) {
      await visitor.emulateMedia({ colorScheme: scheme });
      readable(await paint(link(visitor, GOOGLE)), `${scheme} 主按鈕`);
      readable(await paint(visitor.getByText(HOW)), `${scheme}「${HOW}」`);
    }
    await visitor.emulateMedia({ colorScheme: "light" });
  });
  await step("登入 4 主按鈕和怎樣才能登入在卡片裡，兩個次要連結在外面、字較小", async () => {
    await visitor.goto(`${t.base}/login`);
    const box = await card(visitor, "/api/google/start"), size = (await paint(link(visitor, GOOGLE))).size;
    assert.ok(flat(await box.innerText()).includes(flat(HOW)), `卡片裡沒有「${HOW}」`);
    for (const [name, href] of [["註冊公司，試用 3 場", "/signup"], ["管理員從這裡登入", "/login?for=leave"]] as const) {
      await one(link(visitor, name), `連結「${name}」`);
      assert.equal(await link(visitor, name).getAttribute("href"), href);
      assert.equal(await link(box, name).count(), 0, `「${name}」要在卡片外面`);
      const p = await paint(link(visitor, name));
      assert.ok(p.size < size, `「${name}」的字 ${p.size}px，沒有比主按鈕的 ${size}px 小`);
      readable(p, `「${name}」`);
    }
  });
  await step("登入 5 錯誤訊息在卡片裡、按鈕上方", async () => {
    for (const [path, href] of [["/login?error=not_allowed", "/api/google/start"], ["/login?for=leave&error=not_allowed", "/api/google/start?for=leave"]] as const) {
      await visitor.goto(t.base + path);
      const alert = visitor.getByRole("alert").filter({ hasText: "這個帳號現在不在任何一家公司裡" });
      await one(alert, `${path} 的錯誤訊息`);
      const box = await card(visitor, href);
      await one(box.getByRole("alert").filter({ hasText: /\S/ }), `${path}：卡片裡的錯誤訊息`);
      const [a, b] = [(await alert.boundingBox())!, (await link(visitor, GOOGLE).boundingBox())!];
      assert.ok(a.y + a.height <= b.y, `${path}：錯誤訊息不在按鈕上方`);
      readable(await paint(alert), "錯誤訊息");
    }
    await t.look(visitor, "screens-login-leave-error");
  });
  await step("登入 6 只用鍵盤走得到主按鈕，焦點看得到", async () => {
    for (const scheme of ["light", "dark"] as const) {
      await visitor.emulateMedia({ colorScheme: scheme });
      await visitor.goto(`${t.base}/login`);
      await tabTo(visitor, link(visitor, GOOGLE), `${GOOGLE}（${scheme}）`);
    }
    await visitor.emulateMedia({ colorScheme: "light" });
  });
  await step("登入 7 停止使用：標題和說明照舊", async () => {
    await visitor.goto(`${t.base}/login?for=leave`);
    assert.deepEqual((await visitor.getByRole("heading", { level: 1 }).allInnerTexts()).map((s) => s.trim()), ["停止使用"], "h1");
    await says(visitor, "匯出或刪除整家公司的資料，只有公司管理員能做，而且要重新登入一次。公司停用中也可以。");
    assert.equal(await link(visitor, GOOGLE).getAttribute("href"), "/api/google/start?for=leave");
    assert.equal(await link(visitor, "回到一般登入").getAttribute("href"), "/login");
    assert.deepEqual(await solid(visitor), [GOOGLE], "看起來像主按鈕的");
  });
  await step("登入 8 停止使用也有標誌、名稱和卡片，名稱不是標題", async () => {
    await visitor.goto(`${t.base}/login?for=leave`);
    const name = main(visitor).getByText("OpenSaid", { exact: true });
    await one(name, "名稱 OpenSaid");
    assert.equal(await visitor.getByRole("heading", { name: /OpenSaid/ }).count(), 0, "名稱不能是標題");
    await logo(visitor, name);
    await card(visitor, "/api/google/start?for=leave");
  });
  await step("登入的版面", async () => {
    for (const [name, path] of [["login", "/login"], ["login-leave", "/login?for=leave"]] as const) for (const dark of [false, true]) {
      await visitor.goto(t.base + path);
      await t.look(visitor, `screens-${name}`, dark);
    }
  });

  // ---- 還沒有資料 ----
  /** 三步驟都在，順序對，標題是粗體。 */
  const three = async (page: Page) => {
    await one(guide(page), "region「開始使用」");
    await one(guide(page).getByRole("heading", { level: 2, name: "三步驟開始", exact: true }), "h2「三步驟開始」");
    const items = guide(page).getByRole("listitem"), texts = (await items.allInnerTexts()).map(flat);
    assert.equal(texts.length, 3, "三步驟的項數");
    for (const [i, [title, text]] of THREE.entries()) {
      const at = texts[i]!.indexOf(flat(title)), then = texts[i]!.indexOf(flat(text), at + flat(title).length);
      assert.ok(at >= 0 && then > at, `第 ${i + 1} 步要先是「${title}」，再來「${text}」，現在是「${texts[i]}」`);
      const [bold, plain] = [await paint(items.nth(i).getByText(title, { exact: true }).first()), await paint(items.nth(i).getByText(text).last())];
      assert.ok(bold.weight >= 600 && bold.weight > plain.weight, `「${title}」要是粗體，現在是 ${bold.weight}，說明是 ${plain.weight}`);
      readable(plain, `「${text}」`);
    }
    assert.doesNotMatch(await guide(page).innerText(), /錄取|錄用/, "不能讓人以為 AI 決定錄不錄取");
  };
  /** 沒有三步驟，也沒有只有負責人才能做的事。 */
  const plain = async (page: Page, path: string, who: string, text?: string) => {
    await page.goto(t.base + path);
    if (text) await says(page, text, `${who}：`);
    assert.equal(await guide(page).count(), 0, `${who}：不該有三步驟`);
    assert.equal(await page.getByText("三步驟開始").count(), 0, `${who}：不該有三步驟`);
    for (const name of ["開新職缺", "新增應徵者"]) assert.equal(await link(page, name).count(), 0, `${who}：不該有「${name}」`);
    assert.deepEqual(await solid(page), [], `${who}：不該有主按鈕`);
  };
  /** 三步驟的卡片裡有全頁唯一的主按鈕，鍵盤走得到、按 Enter 就到。 */
  const act = async (page: Page, name: string, href: string) => {
    await one(link(page, name), `全頁的「${name}」`);
    await one(link(guide(page), name), `三步驟卡片裡的「${name}」`);
    assert.equal(await link(page, name).getAttribute("href"), href);
    assert.deepEqual(await solid(page), [name], "看起來像主按鈕的");
    for (const scheme of ["light", "dark"] as const) { await page.emulateMedia({ colorScheme: scheme }); readable(await paint(link(page, name)), `${scheme}「${name}」`); }
    await page.emulateMedia({ colorScheme: "light" });
    await tabTo(page, link(page, name), name);
    await page.keyboard.press("Enter");
    await page.waitForURL(t.base + href);
  };

  await step("職缺 1 能開職缺、還沒有職缺：三步驟和唯一的「開新職缺」", async () => {
    for (const [page, who] of [[lead, "負責人"], [boss, "管理員兼開職缺"]] as const) {
      await page.goto(t.base);
      assert.equal((await page.locator("h1").innerText()).trim(), "職缺", who);
      await three(page);
      await act(page, "開新職缺", "/jobs/new");
    }
  });
  await step("職缺 2 不能開職缺的人（面試官、管理員）：照舊一句話", async () => {
    await plain(iv, "/", "面試官", NOT_ON_JOB);
    await plain(admin, "/", "管理員", NOT_ON_JOB);
  });
  await step("面試 1 沒有負責任何職缺：照舊一句話", async () => {
    for (const [page, who] of [[lead, "能開職缺、還沒有職缺的人"], [iv, "面試官"], [admin, "管理員"]] as const) await plain(page, "/interviews", who, NOT_LEAD);
  });
  for (const [page, name, path] of [[lead, "jobs-empty", "/"], [iv, "jobs-empty-interviewer", "/"], [iv, "interviews-empty-interviewer", "/interviews"]] as const) await step(`版面 ${name}`, async () => {
    await page.goto(t.base + path);
    await t.look(page, `screens-${name}`);
    if (page === lead) await t.look(page, `screens-${name}`, true);
  });

  const title = `門市主管 ${tag}`, job = await openJob(t, tenant, ids[1]!, title);
  await step("職缺 3 有職缺之後：三步驟消失，「開新職缺」還是一個，回到標題旁邊", async () => {
    await lead.goto(t.base);
    await lead.getByRole("link", { name: new RegExp(title) }).waitFor();
    assert.equal(await guide(lead).count(), 0, "有職缺了，三步驟還在");
    await one(link(lead, "開新職缺"), "全頁的「開新職缺」");
    assert.deepEqual(await solid(lead), ["開新職缺"], "看起來像主按鈕的");
    const [h, b] = [(await lead.locator("h1").boundingBox())!, (await link(lead, "開新職缺").boundingBox())!];
    assert.ok(b.y < h.y + h.height && b.y + b.height > h.y && b.x > h.x, "「開新職缺」不在標題右邊");
    await plain(iv, "/", "沒被加入這個職缺的面試官", NOT_ON_JOB);
    await plain(admin, "/", "管理員");
  });
  await step("面試 2 負責人還沒有應徵者：三步驟和唯一的「新增應徵者」", async () => {
    await lead.goto(`${t.base}/interviews`);
    assert.equal((await lead.locator("h1").innerText()).trim(), "面試");
    await says(lead, "還沒有進行中的應徵者");
    assert.equal(await lead.getByRole("button", { name: "安排面試" }).count(), 0);
    await three(lead);
    await act(lead, "新增應徵者", "/candidates/new");
  });
  await step("版面 interviews-empty", async () => {
    await lead.goto(`${t.base}/interviews`);
    for (const dark of [false, true]) await t.look(lead, "screens-interviews-empty", dark);
  });

  const who = `林測試${tag}`, candidate = await f.candidate(tenant, job, who);
  await step("面試 3 負責人有應徵者、還沒有面試：安排面試是唯一的主按鈕，照舊一句話", async () => {
    await lead.goto(`${t.base}/interviews`);
    await one(lead.getByRole("button", { name: "安排面試", exact: true }), "按鈕「安排面試」");
    assert.ok((await lead.getByLabel("應徵者").innerText()).includes(who), "選單裡沒有應徵者");
    await says(lead, "選一位應徵者，按「安排面試」開始。");
    assert.equal(await link(lead, "新增應徵者").count(), 0, "不該再有「新增應徵者」");
    assert.deepEqual(await solid(lead), ["安排面試"], "看起來像主按鈕的");
  });
  await step("面試 4 負責人有應徵者、還沒有面試：三步驟在表單下面，沒有按鈕", async () => {
    await lead.goto(`${t.base}/interviews`);
    await three(lead);
    assert.equal(await guide(lead).locator("a, button").count(), 0, "三步驟裡不該有按鈕或連結");
    const [form, below] = [(await lead.getByRole("button", { name: "安排面試", exact: true }).boundingBox())!, (await guide(lead).boundingBox())!];
    assert.ok(below.y >= form.y + form.height, "三步驟不在安排面試的下面");
  });
  await step("面試 5 管理員、沒被指派的人不會多看到什麼", async () => {
    for (const [page, name] of [[admin, "管理員"], [boss, "管理員兼開職缺"], [iv, "沒被指派的面試官"]] as const) {
      await plain(page, "/interviews", name, NOT_LEAD);
      assert.ok(!(await page.content()).includes(who), `${name}看得到應徵者的名字`);
    }
  });
  await step("版面 interviews-ready", async () => {
    await lead.goto(`${t.base}/interviews`);
    for (const dark of [false, true]) await t.look(lead, "screens-interviews-ready", dark);
  });

  const standard = (await f.add("standards", { ...own, job_id: job, version: 1 })).id as string;
  for (let position = 1; position <= 4; position++) await f.add("skills", { ...own, standard_id: standard, name: "能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position });
  await t.db("update iv.standards set status = 'final' where id = $1", [standard]);
  await f.add("interviews", { ...own, candidate_id: candidate, standard_id: standard, mode: "room" });
  await step("面試 6 有面試之後：三步驟消失，照舊能再安排", async () => {
    await lead.goto(`${t.base}/interviews`);
    await lead.getByRole("link", { name: new RegExp(who) }).waitFor();
    assert.equal(await guide(lead).count(), 0, "有面試了，三步驟還在");
    await one(lead.getByRole("button", { name: "安排面試", exact: true }), "按鈕「安排面試」");
    await plain(admin, "/interviews", "管理員", NOT_LEAD);
    assert.ok(!(await admin.content()).includes(who), "管理員看得到應徵者的名字");
  });
  await step("面試 7 有面試、沒有進行中的應徵者：照舊一句話和連結，沒有三步驟", async () => {
    await t.db("update iv.candidates set status = 'closed' where id = $1", [candidate]);
    await lead.goto(`${t.base}/interviews`);
    await lead.getByRole("link", { name: new RegExp(who) }).waitFor();
    await says(lead, "你負責的職缺還沒有進行中的應徵者。");
    await one(link(lead, "新增應徵者"), "全頁的「新增應徵者」");
    assert.equal(await link(lead, "新增應徵者").getAttribute("href"), "/candidates/new");
    assert.equal(await guide(lead).count(), 0, "有面試了，不該有三步驟");
    await t.look(lead, "screens-interviews-closed");
  });
  await visitor.context().close();
  done();
}
export default strict(start);
