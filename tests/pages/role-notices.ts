// 人員變動通知（真瀏覽器）：分身案例走真的畫面。規則在 tests/role-notices*.test.ts，這裡看人看得到什麼、按得到嗎、版面破不破。全部虛構。
//
// 畫面的約定（其他排版不限）：
//   region「人員變動」   首頁、職缺頁（只有這個職缺的）、成員頁。沒有通知就沒有這一塊。沒看過的直接看得到；看過的收在「看過的 N 則」
//   順序                 首頁在職缺清單上面；職缺頁在「下一步」下面（沒有下一步的在標題下面）
//   「知道了」           沒看過的只攤開最新 3 則，其餘在「還有 N 則沒看過」裡，按鈕叫「知道了，N 則都看過了」。按了之後收起來，寫「已記下…」、焦點移過去
//   「看每一步」         合成一則的（兩次以上）點開看得到每一步。摘要寫「最後一次…」，不寫「現在是」
//   重大的               動到負責人或管理員的一定攤開、排前面；全部都是就全部攤開，沒有「還有 N 則」
//   可以點開的標題       有底線
//   動作的結果           「已通知 N 位管理員或負責人。」「目前沒有別人可通知，這次的紀錄會留著。」做的人看得到
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";
import { paint, readable, steps, tabTo } from "../screens-kit.ts";
import { openJob } from "./candidates.ts";

const NOTED = "已記下。之後有新的變動，會再出現在這裡。", ALONE = "目前沒有別人可通知，這次的紀錄會留著。", told = (n: number) => `已通知 ${n} 位管理員或負責人。`;

async function roleNotices(t: Pages) {
  const site = { tx: <T>(run: (q: typeof t.db) => Promise<T>) => run(t.db), end: async () => {} }, tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@role.test`, { step, done } = steps();
  const company = async (name: string, people: [string, string, { admin?: boolean; hire?: boolean }?][]) => {
    const { tenant, ids } = await openCompany(site, `${name} ${tag}`, people.map(([k, called, more]) => ({ email: mail(k), name: called, ...more })));
    return { tenant, id: Object.fromEntries(people.map(([k], i) => [k, ids[i]!])) as Record<string, string> };
  };
  const account = async (tenant: string, email: string) => (await t.db("select account_id from iv.memberships where tenant_id = $1 and email = $2", [tenant, email]))[0]!.account_id as string;
  /** 不經過畫面，帶著 by 的身分改，和網站做的一樣會產生通知。 */
  const as = (by: string, tenant: string, sql: string, params: unknown[]) => t.db(`${sql} where set_config('app.me', $1, true) is not null and set_config('app.tenant', $2, true) is not null`, [by, tenant, ...params]);
  const join = (by: string, tenant: string, job: string, who: string, lead: boolean) => as(by, tenant, "insert into iv.job_members (tenant_id, job_id, account_id, lead) select $3::uuid, $4::uuid, $5::uuid, $6::boolean", [tenant, job, who, lead]);
  const out = (by: string, tenant: string, job: string, who: string) => t.db("delete from iv.job_members where job_id = $3 and account_id = $4 and set_config('app.me', $1, true) is not null and set_config('app.tenant', $2, true) is not null", [by, tenant, job, who]);

  const box = (page: Page) => page.getByRole("region", { name: /^人員變動/ });
  const open = async (page: Page, path: string) => { await page.setViewportSize({ width: 1366, height: 800 }); await page.goto(`${t.base}${path}`); await page.locator("h1").waitFor(); };
  const text = async (at: Locator) => (await at.innerText()).replace(/\s+/g, " ");
  const shown = async (at: Locator, what: string) => at.waitFor({ timeout: 8000 }).catch(() => assert.fail(what));
  const headings = async (page: Page) => {
    const levels = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("h1, h2, h3, h4")].filter((h) => h.checkVisibility()).map((h) => Number(h.tagName[1])));
    assert.equal(levels[0], 1, "第一個標題要是 h1");
    assert.equal(levels.filter((l) => l === 1).length, 1, "只有一個 h1");
    for (let i = 1; i < levels.length; i++) assert.ok(levels[i]! <= levels[i - 1]! + 1, `標題跳級：${levels.join(",")}`);
  };
  const unfold = async (page: Page) => { for (const d of await box(page).locator("summary").all()) if (await d.isVisible()) await d.click(); for (const d of await box(page).locator("summary").all()) if (await d.isVisible() && !(await d.evaluate((e) => (e.parentElement as HTMLDetailsElement).open))) await d.click(); };

  /** 看得到的可以點開的標題都有底線。 */
  const underlined = async (page: Page, what: string) => {
    const found = await box(page).locator("summary").evaluateAll((l) => l.filter((e) => e.checkVisibility()).map((e) => [(e as HTMLElement).innerText, getComputedStyle(e).textDecorationLine]));
    assert.ok(found.length, `${what}：沒有可以點開的標題`);
    for (const [name, line] of found) assert.ok(line!.includes("underline"), `${what}：「${name}」沒有底線`);
  };

  // ==== 分身案例 ====
  const c = await company("壬公司", [["a", "王管理", { admin: true }], ["b", "李第二管理員", { admin: true }], ["l", "陳負責人", { hire: true }], ["iv", "周面試官"]]);
  const job = await openJob(t, c.tenant, c.id.l!, `倉儲主管 ${tag}`);
  await join(c.id.l!, c.tenant, job, c.id.iv!, false);
  const boss = await t.as(mail("a"));
  boss.setDefaultTimeout(10_000);
  let alt = "";
  const team = () => boss.locator("main section", { has: boss.getByRole("heading", { name: "面試成員", exact: true }) });
  const status = (at: Locator | Page, want: string) => shown(at.getByRole("status").filter({ hasText: want }).first(), `做的人看不到「${want}」`);
  const addToJob = async (who: string, lead: boolean) => {
    await open(boss, `/jobs/${job}`);
    await boss.getByLabel("加入成員").selectOption(who);
    await boss.getByLabel("身分").selectOption(lead ? "1" : "0");
    await team().getByRole("button", { name: "加入", exact: true }).click();
  };
  const gone = async (who: string) => { for (let i = 0; (await t.db("select 1 from iv.job_members where job_id = $1 and account_id = $2", [job, who])).length; i++) { assert.ok(i < 100, "移除沒有成立"); await new Promise((r) => setTimeout(r, 100)); } };
  /** 不只是閃一下：畫面換好之後還看得到。 */
  const stays = async (page: Page, want: string) => { await status(page, want); await page.waitForTimeout(1500); assert.ok(await page.getByRole("status").filter({ hasText: want, visible: true }).count(), `「${want}」閃一下就不見了`); };
  const lost: string[] = [];
  /** 按的那顆按鈕不見了，焦點要接到那句話上，不能掉回頁首。先記下來，最後一起算，後面的檢查才照跑。 */
  const held = async (page: Page, want: string) => {
    const at = await page.evaluate(() => `${document.activeElement?.tagName} ${(document.activeElement as HTMLElement | null)?.innerText?.slice(0, 60) ?? ""}`);
    if (at.startsWith("BODY") || !at.includes(want)) lost.push(`按完之後焦點要在「${want}」上，現在在 ${at.split(" ")[0]}`);
  };
  /** 這個東西的上緣離頁面最上面幾像素。 */
  const down = async (at: Locator) => Math.round(await at.evaluate((e) => e.getBoundingClientRect().top + scrollY));
  const remove = async (name: string, who: string) => {
    await open(boss, `/jobs/${job}`);
    await boss.getByRole("form", { name: `移除 ${name}` }).getByRole("button", { name: "移除" }).click();
    await gone(who);
  };

  await step("1 管理員在成員頁加第二個帳號、在職缺頁設成負責人：看得到「已通知 2 位」", async () => {
    await open(boss, "/members");
    const form = boss.locator("main section", { has: boss.getByRole("heading", { name: "加入成員", exact: true }) });
    await form.getByLabel("姓名").fill("王第二帳號");
    await form.getByLabel("Google 帳號 Email").fill(mail("alt"));
    await form.getByLabel("可開職缺").check();
    await form.getByRole("button", { name: "加入" }).click();
    await status(form, "已加入");
    assert.doesNotMatch(await form.getByRole("status").innerText(), /通知/, "加一般成員不用通知");
    alt = await account(c.tenant, mail("alt"));
    await addToJob(alt, true);
    await stays(boss, told(2));
  });
  await step("2 移除原負責人：做的人看得到「已通知 3 位」、停得住，焦點在那句話上", async () => {
    await remove("陳負責人", c.id.l!);
    await stays(boss, `已移除。${told(3)}`);
    await held(boss, told(3));
    await t.look(boss, "role-notices-removed");
  });

  const lead = await t.as(mail("l"));
  lead.setDefaultTimeout(10_000);
  await step("3 原負責人登入：首頁看得到兩則、誰把誰怎麼了；只用鍵盤按「知道了」就收起來", async () => {
    await open(lead, "/");
    assert.equal(await box(lead).count(), 1, "首頁沒有「人員變動」");
    const s = await text(box(lead));
    for (const has of ["2 則沒看過", "王管理", mail("a"), "王第二帳號", mail("alt"), "陳負責人", "加入職缺，擔任負責人", "移出職缺（原本是負責人）", `倉儲主管 ${tag}`]) assert.ok(s.includes(has), `沒有「${has}」：${s}`);
    assert.equal(await box(lead).getByRole("listitem").filter({ visible: true }).count(), 2);
    await headings(lead);
    for (const dark of [false, true]) await t.look(lead, "role-notices-two", dark);
    await lead.emulateMedia({ colorScheme: "dark" });
    readable(await paint(box(lead).locator("li p").last()), "深色的時間那一行");
    await lead.emulateMedia({ colorScheme: "light" });
    await lead.setViewportSize({ width: 1366, height: 800 });
    const ok = box(lead).getByRole("button", { name: "知道了" });
    await tabTo(lead, ok, "知道了");
    await lead.keyboard.press("Enter");
    await ok.waitFor({ state: "detached" });
    await stays(lead, NOTED);
    await held(lead, NOTED);
    const summary = box(lead).locator("summary", { hasText: "看過的 2 則" });
    await shown(summary, "看過的沒有收成「看過的 2 則」");
    assert.equal(await box(lead).getByRole("listitem").filter({ visible: true }).count(), 0, "看過的還攤開著");
    assert.ok(!(await text(box(lead))).includes("沒看過"));
    await t.look(lead, "role-notices-seen");
    await lead.setViewportSize({ width: 1366, height: 800 });
    await tabTo(lead, summary, "看過的 2 則");
    await lead.keyboard.press("Enter");
    assert.equal(await box(lead).getByRole("listitem").filter({ visible: true }).count(), 2);
  });
  await step("4 再有新動作：那一則又變成沒看過，展開看得到每一步", async () => {
    await addToJob(c.id.l!, true);
    await status(team(), "已更新。");
    await remove("陳負責人", c.id.l!);
    await open(lead, "/");
    const s = await text(box(lead));
    for (const has of ["1 則沒看過", "做了 3 次變動", "看過的 1 則", "最後一次移出職缺（原本是負責人）"]) assert.ok(s.includes(has), `沒有「${has}」：${s}`);
    const summary = box(lead).locator("summary", { hasText: "看每一步" });
    assert.equal(await box(lead).locator("ol li").filter({ visible: true }).count(), 0, "步驟預設收著");
    await tabTo(lead, summary, "看每一步");
    await lead.keyboard.press("Enter");
    const each = box(lead).locator("ol li").filter({ visible: true });
    const lines = await each.allInnerTexts();
    assert.equal(lines.length, 3, "移除、加回來、再移除，三步都要看得到");
    for (const [i, want] of [/移出職缺/, /加入職缺，擔任負責人/, /移出職缺/].entries()) { assert.match(lines[i]!, /\d{1,2}[:：]\d{2}/); assert.match(lines[i]!, want); }
    for (const dark of [false, true]) await t.look(lead, "role-notices-steps", dark);
  });
  await step("5 另一位管理員：首頁、成員頁、職缺頁都看得到；面試官與動手的人沒有這一塊", async () => {
    const second = await t.as(mail("b"));
    for (const path of ["/", "/members", `/jobs/${job}`]) {
      await open(second, path);
      assert.equal(await box(second).count(), 1, `${path} 沒有「人員變動」`);
      assert.ok((await text(box(second))).includes(mail("alt")), path);
      await headings(second);
    }
    const iv = await t.as(mail("iv"));
    for (const path of ["/", `/jobs/${job}`]) { await open(iv, path); assert.equal(await box(iv).count(), 0, `面試官 ${path} 不該有`); }
    await t.look(iv, "role-notices-iv");
    for (const path of ["/", "/members", `/jobs/${job}`]) { await open(boss, path); assert.equal(await box(boss).count(), 0, `動手的人 ${path} 不該有`); }
  });

  // ==== 只有一位管理員 ====
  await step("6 只有一位管理員：加第二位、改權限時看到「目前沒有別人可通知」", async () => {
    await company("癸一人公司", [["solo", "唯一管理員", { admin: true }], ["x", "某同事"]]);
    const page = await t.as(mail("solo"));
    page.setDefaultTimeout(10_000);
    await open(page, "/members");
    const form = page.locator("main section", { has: page.getByRole("heading", { name: "加入成員", exact: true }) });
    await form.getByLabel("姓名").fill("新管理員");
    await form.getByLabel("Google 帳號 Email").fill(mail("new"));
    await form.getByLabel("公司管理員").check();
    await form.getByRole("button", { name: "加入" }).click();
    await status(form, ALONE);
    await t.look(page, "role-notices-alone");
    const row = page.getByRole("form", { name: "某同事 的權限" });
    await page.getByRole("form", { name: "新管理員 的權限" }).getByLabel("啟用").uncheck();
    await page.getByRole("form", { name: "新管理員 的權限" }).getByRole("button", { name: "儲存" }).click();
    await status(page.getByRole("form", { name: "新管理員 的權限" }), "已儲存。");
    await row.getByLabel("管理員").check();
    await row.getByRole("button", { name: "儲存" }).click();
    await status(row, ALONE);
  });

  // ==== 很多則：下面的東西不能被推遠 ====
  // 名字與 Email 一樣長，量到的差距才只來自多出來的則數
  const two = (n: number) => String(n).padStart(2, "0");
  await step("7 十三則：只攤開最新 3 則；320 寬的職缺清單不比 3 則時遠多少、下一步在第一個畫面、通知在下一步下面", async () => {
    const d = await company("寅公司", [["boss8", "林管理", { admin: true }], ["see8", "許管理", { admin: true }], ["keep8", "蔡負責人", { hire: true }], ...Array.from({ length: 13 }, (_, i): [string, string] => [`m${two(i)}`, `同事${two(i + 1)}號`])]);
    const j = await openJob(t, d.tenant, d.id.keep8!, `門市主管 ${tag}`);
    await t.db("update iv.jobs set description = '負責門市營運。' where id = $1", [j]);
    for (let i = 0; i < 3; i++) await join(d.id.boss8!, d.tenant, j, d.id[`m${two(i)}`]!, false);
    const page = await t.as(mail("keep8"));
    page.setDefaultTimeout(10_000);
    const narrow = async (path: string) => { await page.setViewportSize({ width: 320, height: 700 }); await page.goto(`${t.base}${path}`); await page.locator("h1").waitFor(); };
    const list = () => page.locator(`main a[href="/jobs/${j}"]`), next = () => page.getByRole("region", { name: "下一步", exact: true });
    await narrow("/");
    const few = await down(list());
    assert.equal(await box(page).getByRole("button", { name: "知道了", exact: true }).count(), 1, "3 則以內按鈕叫「知道了」");
    for (let i = 3; i < 13; i++) await join(d.id.boss8!, d.tenant, j, d.id[`m${two(i)}`]!, false);
    await narrow("/");
    const many = await down(list());
    console.log(`320 寬：職缺清單 3 則時在 ${few}px、13 則時在 ${many}px`);
    assert.ok(many - few <= 100, `多了 10 則，職缺清單又往下 ${many - few}px`);
    assert.ok(many <= 1400, `職缺清單在 ${many}px，超過兩個畫面`);
    assert.equal(await box(page).getByRole("listitem").filter({ visible: true }).count(), 3);
    const open3 = await text(box(page));
    for (const has of ["13 則沒看過", "還有 10 則沒看過", "同事13號", "同事11號"]) assert.ok(open3.includes(has), has);
    assert.ok(!open3.includes("同事10號"), "攤開的要是最新的 3 則");
    await underlined(page, "13 則");
    await t.look(page, "role-notices-13");
    await narrow(`/jobs/${j}`);
    const [h1, step_, roles, first] = [await down(page.locator("h1")), await down(next()), await down(box(page)), await down(page.getByRole("heading", { name: /^職缺內容|^狀態$|^評分標準/ }).first())];
    console.log(`320 寬職缺頁：標題 ${h1}px、下一步 ${step_}px、人員變動 ${roles}px`);
    assert.ok(h1 < step_ && step_ < roles && roles < first, "順序要是標題、下一步、人員變動、其他");
    assert.ok(step_ < 700, `下一步在 ${step_}px，不在第一個畫面`);
    await t.look(page, "role-notices-13-job");
    // 沒有下一步的人（管理員）：在標題下面
    const admin = await t.as(mail("see8"));
    await open(admin, `/jobs/${j}`);
    assert.ok(await down(box(admin)) < await down(admin.getByRole("heading", { name: "職缺內容" })), "沒有下一步時要在職缺內容上面");
    assert.equal(await admin.getByRole("region", { name: "下一步", exact: true }).count(), 0);
    // 用鍵盤：展開其餘的、按「知道了」
    await open(page, "/");
    const rest = box(page).locator("summary", { hasText: "還有 10 則沒看過" });
    await tabTo(page, rest, "還有 10 則沒看過");
    await page.keyboard.press("Enter");
    assert.equal(await box(page).getByRole("listitem").filter({ visible: true }).count(), 13);
    const all = box(page).getByRole("button", { name: "知道了，13 則都看過了", exact: true });
    await tabTo(page, all, "知道了，13 則都看過了");
    await page.keyboard.press("Enter");
    await all.waitFor({ state: "detached" });
    await stays(page, NOTED);
    await held(page, NOTED);
    await page.reload();
    assert.ok((await text(box(page))).includes("看過的 13 則"), "13 則要都算看過");
    assert.ok(!(await text(box(page))).includes("沒看過"));
  });

  await step("8 別人之後改過：不寫「現在是」，寫「最後一次」", async () => {
    const d = await company("卯公司", [["a9", "甲管理", { admin: true }], ["b9", "乙管理", { admin: true }], ["l9", "丙負責人", { hire: true }], ["x9", "丁同事", { hire: true }]]);
    const j = await openJob(t, d.tenant, d.id.l9!, `會計 ${tag}`);
    await join(d.id.a9!, d.tenant, j, d.id.x9!, false);
    await t.db("update iv.job_members set lead = true where job_id = $3 and account_id = $4 and set_config('app.me', $1, true) is not null and set_config('app.tenant', $2, true) is not null", [d.id.a9, d.tenant, j, d.id.x9]);
    await out(d.id.l9!, d.tenant, j, d.id.x9!);
    const page = await t.as(mail("b9"));
    page.setDefaultTimeout(10_000);
    await open(page, "/");
    const mine = box(page).getByRole("listitem").filter({ hasText: "甲管理" });
    const s = await text(mine);
    assert.ok(s.includes("做了 2 次變動，最後一次從面試官改成負責人"), s);
    assert.doesNotMatch(await text(box(page)), /現在是/);
    await underlined(page, "首頁");
    for (const width of [320, 375, 1366]) { await page.setViewportSize({ width, height: 700 }); assert.ok((await text(mine)).includes("最後一次"), `${width}`); }
    await t.look(page, "role-notices-last");
  });

  await step("9 後面的小事擠不掉重大的；全部都重大就全部攤開", async () => {
    const d = await company("辰公司", [["a10", "王管理", { admin: true }], ["b10", "李管理", { admin: true }], ["l10", "陳負責人", { hire: true }], ["alt10", "王分身", { hire: true }], ...Array.from({ length: 8 }, (_, i): [string, string, { hire: boolean }] => [`n${i}`, `小事${i + 1}號`, { hire: true }])]);
    const j = await openJob(t, d.tenant, d.id.l10!, `倉管 ${tag}`);
    await join(d.id.a10!, d.tenant, j, d.id.alt10!, true);
    for (let i = 0; i < 5; i++) await join(d.id.a10!, d.tenant, j, d.id[`n${i}`]!, false);
    const page = await t.as(mail("b10"));
    page.setDefaultTimeout(10_000);
    await open(page, "/");
    const seen = () => box(page).getByRole("listitem").filter({ visible: true }).allInnerTexts();
    let open3 = await seen();
    assert.equal(open3.length, 3);
    assert.ok(open3[0]!.includes("王分身"), `分身那一則要在最前面：${open3[0]}`);
    assert.ok(open3[1]!.includes("小事5號") && open3[2]!.includes("小事4號"), "其餘放最新的");
    assert.equal(await box(page).locator("summary", { hasText: "還有 3 則沒看過" }).count(), 1);
    await underlined(page, "有「還有 N 則」時");
    // 管理員的變動也算重大：兩件重大，只剩一個位子給小事
    await t.db("update iv.memberships set is_admin = true where tenant_id = $3 and account_id = $4 and set_config('app.me', $1, true) is not null and set_config('app.tenant', $2, true) is not null", [d.id.a10, d.tenant, d.tenant, d.id.n7]);
    await page.reload();
    open3 = await seen();
    assert.equal(open3.length, 3);
    assert.ok(open3[0]!.includes("小事8號") && open3[1]!.includes("王分身") && open3[2]!.includes("小事5號"), open3.join(" | "));
    // 4 則以上都是重大的
    for (const i of [5, 6]) await join(d.id.a10!, d.tenant, j, d.id[`n${i}`]!, true);
    await t.db("delete from iv.role_notice_people p using iv.role_notices n where n.id = p.notice_id and n.tenant_id = $1 and n.was = 'none' and n.now = 'interviewer'", [d.tenant]);
    await page.reload();
    assert.equal((await seen()).length, 4, "4 則重大的要全部攤開");
    assert.equal(await box(page).locator("summary", { hasText: "還有" }).count(), 0);
    assert.equal(await box(page).getByRole("button", { name: "知道了", exact: true }).count(), 1, "全部攤開時按鈕寫「知道了」");
    await page.setViewportSize({ width: 320, height: 700 });
    console.log(`320 寬、4 則重大：職缺清單在 ${await down(page.locator("main .list a").first()).catch(() => -1)}px、「知道了」在 ${await down(box(page).getByRole("button", { name: "知道了", exact: true }))}px`);
    await t.look(page, "role-notices-big");
  });

  // ==== 很長、很多 ====
  await step("10 很長的姓名與職缺名、十幾則：320／375／1366 與深色都不破版", async () => {
    const longName = (k: string) => `${"歐陽名字特別長".repeat(9)}${k}`.slice(0, 60), word = "Maximiliansson".repeat(3).slice(0, 40);
    const many = Array.from({ length: 12 }, (_, i): [string, string] => [`very.long.account.name.number.${i}.of-a-subsidiary`, i % 2 ? longName(String(i)) : `${word} ${i}`]);
    const d = await company("子公司".repeat(12), [["boss", longName("長"), { admin: true }], ["see", "看通知的管理員", { admin: true }], ["keep", "長職缺負責人", { hire: true }], ...many]);
    const title = `${"負責北區通路業務拓展與經銷商關係維護".repeat(5)}SeniorBackendEngineerPaymentsAndReconciliation`.slice(0, 110);
    const j = await openJob(t, d.tenant, d.id.keep!, title);
    for (const [k] of many) await join(d.id.boss!, d.tenant, j, d.id[k]!, false);
    // 一則做很多次，最後看起來像沒事
    await t.db("update iv.memberships set can_hire = true where tenant_id = $1", [d.tenant]);
    for (let i = 0; i < 6; i++) await t.db("update iv.job_members set lead = not lead where job_id = $3 and account_id = $4 and set_config('app.me', $1, true) is not null and set_config('app.tenant', $2, true) is not null", [d.id.boss, d.tenant, j, d.id[many[0]![0]]]);
    await join(d.id.boss!, d.tenant, j, d.id.see!, true);
    await out(d.id.boss!, d.tenant, j, d.id.see!);
    const page = await t.as(mail("keep"));
    page.setDefaultTimeout(10_000);
    await open(page, "/");
    assert.match(await text(box(page)), /1[34] 則沒看過/);
    for (const dark of [false, true]) await t.look(page, "role-notices-many", dark);
    await page.setViewportSize({ width: 1366, height: 800 });
    await unfold(page);
    for (const dark of [false, true]) await t.look(page, "role-notices-many-open", dark);
    await open(page, `/jobs/${j}`);
    await t.look(page, "role-notices-many-job");
    const admin = await t.as(mail("see"));
    await open(admin, "/members");
    await unfold(admin);
    await t.look(admin, "role-notices-many-members");
    await open(page, "/");
    await page.setViewportSize({ width: 320, height: 700 });
    console.log(`320 寬、名字和職缺名都很長：職缺清單在 ${await down(page.locator(`main a[href="/jobs/${j}"]`))}px`);
    await page.goto(`${t.base}/jobs/${j}`);
    await page.locator("h1").waitFor();
    console.log(`320 寬、很長的職缺頁：下一步在 ${await down(page.getByRole("region", { name: "下一步", exact: true }))}px`);
    await open(page, "/");
    await box(page).getByRole("button", { name: /^知道了/ }).click();
    await box(page).locator("summary", { hasText: "看過的" }).waitFor();
    await unfold(page);
    await t.look(page, "role-notices-many-seen");
  });
  await step("焦點", async () => { assert.deepEqual(lost, []); });
  done();
}
export default strict(roleNotices);
