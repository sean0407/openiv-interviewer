// 職缺頁：擬題的編輯畫面，和負責人看到的順序（真瀏覽器）。存檔、定案、AI 等待的規則由 jobs-*.ts 檢查，這裡只看畫面怎麼擺、收著的看不看得懂。
//
// 畫面的約定（其他排版不限）：
//   能力                 打開頁面、AI 填好後只展開第一項；自己展開或收合的不會被改掉。收著的也看得到幾題、「還有 N 格沒填」、「有要改的地方」
//   「上移」「下移」「刪除能力」「刪除題目 1」  不顯眼的圖示鈕，名稱照舊、有 title
//   「全部收合」「全部展開」  只有一顆：有任何一項展開時是「全部收合」
//   region「下一步」     只給負責人：一句話，最多一個動作。要做的那一塊排在最前面
//   職缺內容             有內容就收著（點開後是原來的表單），看得到開頭一行；這次自己存的不會突然收起來
//   連到 /compare/<職缺> 負責人看得到分數時是「比較應徵者」；有應徵者、看不到分數時是最下面的「應徵者的決定與紀錄」；沒有應徵者就沒有。
//                        自己還欠分時，整頁不能因為別人或 AI 打了分、有沒有決定而有任何不同
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import type { Staff } from "../../core/scores.ts";
import type { Skill } from "../../core/standards.ts";
import { openCompany } from "../../core/tenants.ts";
import { STATUS } from "../../core/words.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { decisionKit } from "../decisions-kit.ts";
import { button, field, foldedJob, group, hold, reply, skill } from "../jobs-pages-kit.ts";
import { strict } from "../pages-strict.ts";
import { contrast, icon, none, paint, readable, spoken, steps, tabTo, traces } from "../screens-kit.ts";
import { openJob } from "./candidates.ts";

const TEXT = "負責門市營運、排班與庫存，帶領 8 人團隊。每週盤點一次，和總部開會檢討營運數字。\n第二段：週末要輪班，尖峰時段要能支援收銀。\n第三段才寫的福利說明。";
const LINK = "比較應徵者", QUIET = "應徵者的決定與紀錄";
const flat = (s: string) => s.replace(/\s+/g, "");

async function jobPage(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} }, k = decisionKit(() => site), tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@job.test`, { step, done } = steps();
  const { tenant, ids } = await openCompany(site, `癸公司 ${tag}`, [
    { email: mail("admin"), name: "癸管理員", admin: true }, { email: mail("lead"), name: "癸負責人", hire: true }, { email: mail("second"), name: "第二位負責人", hire: true }, { email: mail("peer"), name: "另一位面試官" }, { email: mail("iv"), name: "癸面試官" }
  ]);
  const [admin, lead, second, onJob, iv] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff, Staff, Staff], own = { tenant_id: tenant };
  const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; !(await ok()); i++) { assert.ok(i < 80, `等不到：${what}`); await new Promise((r) => setTimeout(r, 100)); } };

  /** 開一個職缺，直接寫進資料庫。 */
  const make = async (title: string, { text = TEXT, status = "draft" }: { text?: string; status?: string } = {}) => {
    const id = await openJob(t, tenant, lead.me, `${title} ${tag}`);
    await t.db("update iv.jobs set description = $2, status = $3 where id = $1", [id, text, status]);
    return id;
  };
  const join = (at: string, who: Staff, asLead: boolean) => t.db(`insert into iv.job_members (tenant_id, job_id, account_id, lead) select $1::uuid, $2::uuid, $3::uuid, $6::boolean
    where set_config('app.me', $4, true) is not null and set_config('app.tenant', $5, true) is not null`, [tenant, at, who.me, lead.me, tenant, asLead]);
  const draft = async (job: string, skills: Skill[], version = 1) => {
    const id = (await k.f.add("standards", { ...own, job_id: job, version })).id as string;
    for (const [i, s] of skills.entries()) await k.f.add("skills", { ...own, standard_id: id, ...s, position: i + 1 });
  };
  /** 定案的標準，回傳可以加面試的公司。 */
  const settled = async (job: Awaited<ReturnType<typeof openJob>>) => k.company({ tenant, admin, lead, other: second, onJob, iv, job, job2: job });

  const boss = (await t.as(mail("lead"))).context(), open: Page[] = [];
  const visit = async (job: string, ctx = boss) => {
    const page = await ctx.newPage();
    open.push(page);
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(30_000);
    await page.setViewportSize({ width: 1366, height: 800 });
    await page.goto(`${t.base}/jobs/${job}`);
    await page.locator("h1").waitFor();
    return page;
  };
  const yes = (page: Page) => { page.on("dialog", (d) => void d.accept().catch(() => {})); return page; };
  const part = async (name: string, run: () => Promise<void>) => { await step(name, run); for (const p of open.splice(0)) await p.close({ runBeforeUnload: false }); };

  // ==== 擬題的編輯畫面 ====
  /** 每一項是展開還是收著。 */
  const opened = async (page: Page) => {
    const out: boolean[] = [];
    for (let n = 1; await group(page, n).count(); n++) {
      const is = (await group(page, n).getByRole("button", { expanded: true }).count()) === 1;
      assert.equal(await field(group(page, n), "能力名稱").isVisible(), is, `能力 ${n}：按鈕說${is ? "展開" : "收著"}，欄位卻不是`);
      out.push(is);
    }
    return out;
  };
  const toggle = async (page: Page, n: number) => {
    const was = await group(page, n).getByRole("button", { expanded: true }).count() === 1;
    await group(page, n).getByRole("button", { expanded: was }).click();
    await group(page, n).getByRole("button", { expanded: !was }).waitFor();
  };
  /** 收著的那一項看得到的字。 */
  const says = async (page: Page, n: number) => flat(await group(page, n).innerText());
  const LINES = Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 行：請說一次實際的經過。`).join("\n");
  /** 四項：第 1 項有一題很多行；第 2 項 3 題，都填好了；第 3 項有兩格空的；第 4 項有一題問到私事。 */
  const four = (): Skill[] => {
    const [a, b, c, d] = [skill(0, 2), skill(1, 3), skill(2, 1), skill(3, 2)];
    a.questions = ["請說一次處理客訴的經過。", LINES];
    c.levels[1] = ""; c.levels[4] = "";
    d.questions[1] = "你結婚了嗎？";
    return [a, b, c, d];
  };
  const editing = async (title: string) => { const id = await make(title); await draft(id, four()); return id; };

  await part("擬題 1 打開頁面只展開第一項", async () => {
    const page = await visit(await editing("只開第一項"));
    assert.deepEqual(await opened(page), [true, false, false, false]);
  });
  await part("擬題 2 收著的看得到幾題、還有幾格沒填、有要改的地方", async () => {
    const page = yes(await visit(await editing("收著的說明")));
    for (let n = 1; n <= 4; n++) if ((await opened(page))[n - 1]) await toggle(page, n);
    const wrong: string[] = [], look = async (n: number, want: RegExp, has: boolean) => { const s = await says(page, n); if (want.test(s) !== has) wrong.push(`能力 ${n} ${has ? "沒有" : "不該有"}「${want.source}」：${s}`); };
    for (const [n, q] of [[1, 2], [2, 3], [3, 1], [4, 2]] as const) await look(n, new RegExp(`(?<!\\d)${q}題`), true);
    await look(3, /還有2格沒填/, true);
    for (const n of [1, 2, 4]) await look(n, /格沒填/, false);
    await look(4, /有要改的地方/, true); // 存過的草稿裡有私事提醒
    for (const n of [1, 2, 3]) await look(n, /有要改的地方/, false);
    none(wrong);
    // 定案被擋下：有錯誤的那一項也要說，而且不會自己展開
    await button(page, "定案").click();
    await page.getByRole("alert").filter({ hasText: "還不能定案" }).waitFor();
    await until("能力 3 說有要改的地方", async () => /有要改的地方/.test(await says(page, 3)));
    assert.doesNotMatch(await says(page, 2), /有要改的地方/);
    assert.deepEqual(await opened(page), [false, false, false, false], "定案沒過，不該動到收合");
    // 前往標示處：展開第一個有問題的，焦點到那一格
    await button(page, "前往標示處").click();
    await field(group(page, 3), "2 分").waitFor();
    assert.deepEqual(await opened(page), [false, false, true, false]);
    assert.ok(await field(group(page, 3), "2 分").evaluate((e) => e === document.activeElement), "焦點沒有到要改的那一格");
  });
  await part("擬題 3 自己展開或收合的不會被改掉：存檔、等 AI、AI 要你選的時候都一樣", async () => {
    const page = yes(await visit(await editing("收合不變"))), mine = [false, true, false, true];
    for (let n = 1; n <= 4; n++) if ((await opened(page))[n - 1] !== mine[n - 1]) await toggle(page, n);
    await field(group(page, 2), "能力名稱").fill("改過的名稱");
    await button(page, "儲存草稿").click();
    await page.getByRole("status").filter({ hasText: "已儲存" }).first().waitFor();
    assert.deepEqual(await opened(page), mine, "存檔之後");
    const wait = hold();
    await button(page, "用 AI 產生").click();
    await wait.asked();
    await button(page, "取消").waitFor();
    assert.deepEqual(await opened(page), mine, "等 AI 的時候");
    await field(group(page, 2), "能力名稱").fill("等待時又改");
    wait.reply(reply());
    await button(page, "保留我的").waitFor();
    assert.deepEqual(await opened(page), mine, "AI 寫好、還沒選");
    await button(page, "保留我的").click();
    await button(page, "保留我的").waitFor({ state: "detached" });
    assert.deepEqual(await opened(page), mine, "保留自己的之後");
    assert.equal(await field(group(page, 2), "能力名稱").inputValue(), "等待時又改");
  });
  await part("擬題 4 AI 填好後只展開第一項", async () => {
    const page = yes(await visit(await make("AI 填入")));
    t.answer("standard", reply(5));
    await button(page, "用 AI 產生").click();
    await group(page, 5).waitFor();
    assert.deepEqual(await opened(page), [true, false, false, false, false]);
    // 收著的也真的填進去了
    await toggle(page, 5);
    assert.equal(await field(group(page, 5), "能力名稱").inputValue(), reply(5).skills[4]!.name);
  });
  await part("擬題 5 新增、刪除再復原：展開那一項、焦點在名稱，其他的不動", async () => {
    const page = yes(await visit(await editing("新增與復原"))), focused = (n: number) => field(group(page, n), "能力名稱").evaluate((e) => e === document.activeElement);
    const first = (await opened(page))[1];
    await button(page, "新增能力").click();
    await group(page, 5).waitFor();
    assert.equal((await opened(page))[4], true, "新增的要展開");
    assert.ok(await focused(5), "新增後焦點要在名稱");
    assert.equal((await opened(page))[1], first, "別的不該跟著變");
    if (!(await opened(page))[1]) await toggle(page, 2);
    await field(group(page, 2), "能力名稱").fill("刪掉又回來");
    await toggle(page, 2);
    if (!(await group(page, 2).getByRole("button", { name: "刪除能力", exact: true }).isVisible())) await toggle(page, 2);
    await group(page, 2).getByRole("button", { name: "刪除能力", exact: true }).click();
    await group(page, 5).waitFor({ state: "detached" });
    await button(page, "復原").click();
    await group(page, 5).waitFor();
    assert.equal((await opened(page))[1], true, "復原的要展開");
    assert.ok(await focused(2), "復原後焦點要在名稱");
    assert.equal(await field(group(page, 2), "能力名稱").inputValue(), "刪掉又回來");
  });
  /** 現在看得到的「全部…」按鈕。 */
  const all = async (page: Page) => { const l = await page.getByRole("button", { name: /^全部/ }).allInnerTexts(); return l.map((s) => s.trim()); };
  await part("擬題 6 「全部收合」「全部展開」只有一顆，照現況換字，鍵盤一直按得到", async () => {
    const page = await visit(await editing("全部收合"));
    assert.deepEqual(await all(page), ["全部收合"], "有展開的");
    await tabTo(page, page.getByRole("button", { name: "全部收合" }), "全部收合");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "全部展開" }).waitFor();
    assert.deepEqual([await all(page), await opened(page)], [["全部展開"], [false, false, false, false]]);
    await page.keyboard.press("Enter"); // 焦點要還在同一顆上
    await page.getByRole("button", { name: "全部收合" }).waitFor();
    assert.deepEqual([await all(page), await opened(page)], [["全部收合"], [true, true, true, true]]);
    for (const n of [1, 2, 3]) await toggle(page, n);
    assert.deepEqual(await all(page), ["全部收合"], "還有一項展開");
    await toggle(page, 4);
    assert.deepEqual(await all(page), ["全部展開"], "一項一項收完");
    await toggle(page, 3);
    assert.deepEqual(await all(page), ["全部收合"], "又展開一項");
  });
  await part("擬題 7 多行欄位跟內容長高：一行就一行高，很多行也不用在框裡捲", async () => {
    const page = await visit(await editing("欄位高度")), wrong: string[] = [];
    assert.ok(await page.evaluate(() => CSS.supports("field-sizing", "content")), "這個瀏覽器不支援 field-sizing，量不出來");
    const measure = (at: Locator) => at.evaluate((e) => {
      const s = getComputedStyle(e), line = parseFloat(s.lineHeight), edge = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce((n, x) => n + parseFloat(s[x as "paddingTop"]), 0);
      return { high: e.getBoundingClientRect().height, rows: (e.getBoundingClientRect().height - edge) / line, hidden: e.scrollHeight - e.clientHeight };
    });
    const g = group(page, 1);
    for (const width of [1366, 375, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const short = await measure(field(g, "1 分")), long = await measure(field(g, "題目 2")), least = width < 721 ? 44 : 40;
      if (short.rows > 1.6) wrong.push(`${width} 寬：一行字的欄位有 ${short.rows.toFixed(1)} 行高`);
      if (short.high < least - 0.5) wrong.push(`${width} 寬：欄位只有 ${short.high} 高`);
      if (long.hidden > 1 || long.rows < 6) wrong.push(`${width} 寬：六行字的欄位有 ${long.rows.toFixed(1)} 行高，還有 ${long.hidden}px 要捲才看得到`);
    }
    await page.setViewportSize({ width: 1366, height: 800 });
    await field(g, "題目 1").fill(`${LINES}\n${LINES}`);
    const grown = await measure(field(g, "題目 1"));
    if (grown.hidden > 1 || grown.rows < 12) wrong.push(`打字之後沒有跟著長高：${grown.rows.toFixed(1)} 行高，還有 ${grown.hidden}px 要捲`);
    none(wrong);
  });
  await part("擬題 8 上移、下移、刪除能力、刪除題目：不顯眼的圖示鈕，名稱照舊、有 title、夠大", async () => {
    const page = await visit(await editing("圖示鈕")), wrong: string[] = [];
    if (!(await opened(page))[1]) await toggle(page, 2);
    for (const [width, scheme] of [[1366, "light"], [1366, "dark"], [320, "light"]] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme: scheme });
      const least = width < 721 ? 44 : 40;
      for (const name of ["上移", "下移", "刪除能力", "刪除題目 1"]) {
        const b = group(page, 2).getByRole("button", { name, exact: true }), what = `${width} 寬 ${scheme}「${name}」`;
        assert.equal(await b.count(), 1, `${what}要剛好一個`);
        await b.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        const box = (await b.boundingBox())!;
        if (box.width < least - 0.5 || box.height < least - 0.5) wrong.push(`${what}只有 ${box.width.toFixed(0)}x${box.height.toFixed(0)}`);
        if (box.width > least + 16) wrong.push(`${what}有 ${box.width.toFixed(0)} 寬，不是圖示鈕`);
        if (!(await b.getAttribute("title"))?.trim()) wrong.push(`${what}沒有 title`);
        const i = await icon(b, name);
        if (!i || Math.max(i.width, i.height) < 8) wrong.push(`${what}看不到圖示`);
        if (contrast((await paint(b)).back, (await paint(b.locator(".."))).back) >= 3) wrong.push(`${what}有實心底色，太顯眼`);
      }
    }
    await page.setViewportSize({ width: 1366, height: 800 });
    // 停用的看得出來
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      const [off, on] = [group(page, 1).getByRole("button", { name: "上移", exact: true }), group(page, 2).getByRole("button", { name: "上移", exact: true })];
      assert.ok(await off.isDisabled() && await on.isEnabled(), "第一項不能上移，第二項可以");
      const [a, b] = [(await icon(off, "上移"))?.strong ?? 0, (await icon(on, "上移"))?.strong ?? 0];
      if (a > b * 0.8) wrong.push(`${scheme} 停用的「上移」對比 ${a.toFixed(1)}，和能按的 ${b.toFixed(1)} 分不出來`);
    }
    none(wrong);
  });
  await part("擬題 9 圖示鈕用鍵盤按得到，焦點看得到，移動之後焦點跟著", async () => {
    const page = await visit(await editing("鍵盤移動")), name = four()[0]!.name;
    const down = (n: number) => group(page, n).getByRole("button", { name: "下移", exact: true });
    await tabTo(page, down(1), "下移");
    await page.keyboard.press("Enter");
    await until("第一項移到第二項", async () => (await field(group(page, 2), "能力名稱").inputValue()) === name);
    assert.ok(await down(2).evaluate((e) => e === document.activeElement), "焦點沒有跟著移動的那一項");
  });
  await part("擬題 10 「用 AI 產生草稿」在四步說明前面，說的是已儲存的職缺內容", async () => {
    const page = await visit(await make("說明的順序")), ai = (await button(page, "用 AI 產生").boundingBox())!, list = (await page.getByText(/^逐項看過/).boundingBox())!;
    assert.ok(ai.y + ai.height <= list.y, "「用 AI 產生草稿」在說明的後面");
    assert.match(flat(await page.locator("main").innerText()), /已儲存的職缺內容/);
    assert.equal(await page.getByText("上面已儲存的內容").count(), 0, "職缺內容不一定在上面");
  });
  /** 按「定案」，記下問了什麼，一律先不要；確定真的沒有定案。 */
  const settling = async (title: string) => {
    const id = await make(title), page = await visit(id), asked: string[] = [];
    let go = false;
    page.on("dialog", (d) => { if (d.type() === "beforeunload") return void d.accept(); asked.push(d.message()); void (go ? d.accept() : d.dismiss()); });
    const status = async () => (await t.db("select status from iv.standards where job_id = $1 order by version desc limit 1", [id]))[0]?.status;
    return {
      page, status, yes: () => { go = true; },
      fill: async (n: number) => {
        t.answer("standard", reply(n));
        const was = go;
        go = true; // 請 AI 之前也可能會問要不要換掉
        await button(page, "用 AI 產生").click();
        await page.getByText("AI 草稿已填入").waitFor();
        await group(page, n).waitFor();
        go = was;
      },
      ask: async () => {
        asked.length = 0;
        await button(page, "定案").click();
        await until("按定案要先問", async () => asked.length > 0);
        await page.locator('main [aria-busy="true"]').waitFor({ state: "detached" });
        assert.equal(asked.length, 1, "只問一次");
        if (!go) assert.equal(await status(), "draft", "按了取消卻定案了");
        return asked[0]!;
      }
    };
  };
  const UNSEEN = (n: number) => `還有 ${n} 項這次還沒打開看過`, SAME = "沒有自動提醒不代表沒問題，請確認已經有人看過每一題。\n定案後這一版就不能再改，要調整得開新版本。確定要定案嗎？";
  const unseen = (said: string, n: number, when: string) => assert.ok(flat(said).includes(flat(UNSEEN(n))), `${when}：確認訊息要說「${UNSEEN(n)}」，現在是「${said}」`);
  await part("擬題 11 AI 填好就按定案：說還有幾項沒打開看過；展開過再收合的不算；一項一項都看過就和原本一樣；取消就不定案", async () => {
    const { page, fill, ask, yes, status } = await settling("沒看過就定案");
    await fill(5);
    unseen(await ask(), 4, "只看過第一項");
    await toggle(page, 3);
    await toggle(page, 3);
    unseen(await ask(), 3, "第 3 項展開過又收起來");
    await toggle(page, 3);
    await toggle(page, 1);
    unseen(await ask(), 3, "看過的再開再關");
    for (const n of [2, 4, 5]) await toggle(page, n);
    for (const n of [2, 4, 5]) await toggle(page, n);
    assert.equal(await ask(), SAME, "每一項都展開過，訊息要和原本相同");
    yes();
    await ask();
    await button(page, "開新版本").waitFor();
    assert.equal(await status(), "final");
  });
  await part("擬題 12 按過「全部展開」就不說還沒看過；再請 AI 寫一次，新的又要看", async () => {
    const { page, fill, ask } = await settling("全部展開再定案");
    await fill(4);
    await page.getByRole("button", { name: "全部收合" }).click();
    unseen(await ask(), 3, "全部收合不算看過");
    await page.getByRole("button", { name: "全部展開" }).click();
    await until("全部展開", async () => (await opened(page)).every(Boolean));
    assert.equal(await ask(), SAME, "全部展開之後，訊息要和原本相同");
    await page.getByRole("button", { name: "全部收合" }).click();
    assert.equal(await ask(), SAME, "看過之後全部收合也一樣");
    await fill(6);
    unseen(await ask(), 5, "AI 重新寫過");
  });
  await part("擬題的版面", async () => {
    const page = await visit(await editing("擬題版面"));
    for (const dark of [false, true]) await t.look(page, "screens-job-skills", dark);
    for (let n = 1; n <= 4; n++) if (!(await opened(page))[n - 1]) await toggle(page, n);
    for (const dark of [false, true]) await t.look(page, "screens-job-skills-open", dark);
  });

  // ==== 職缺頁的順序 ====
  const next = (page: Page) => page.getByRole("region", { name: "下一步", exact: true });
  /** 四塊從上到下的順序，用標題的位置看。 */
  const order = (page: Page) => page.evaluate(() => {
    const top = (test: RegExp) => Math.min(...[...document.querySelectorAll("main :is(h2, summary, button)")].filter((e) => e.checkVisibility() && test.test((e as HTMLElement).innerText.trim())).map((e) => e.getBoundingClientRect().top));
    return ([["職缺內容", /^職缺內容/], ["評分標準", /^評分標準/], ["狀態", /^狀態$/], ["面試成員", /^面試成員$/]] as [string, RegExp][]).map(([name, r]) => [name, top(r)] as const).filter(([, y]) => Number.isFinite(y)).sort((a, b) => a[1] - b[1]).map(([name]) => name);
  });
  /** 下一步：這一句話，和它的動作（沒有就是 null）。 */
  const told = async (page: Page, text: string, act: [name: string, href: string] | null) => {
    assert.equal(await next(page).count(), 1, "沒有 region「下一步」");
    const s = flat(await next(page).innerText());
    assert.ok(s.includes(flat(text)), `下一步要說「${text}」，現在是「${s}」`);
    const links = next(page).locator("a, button");
    assert.deepEqual(await links.evaluateAll((l) => l.map((e) => [(e as HTMLElement).innerText.trim(), e.getAttribute("href")])), act ? [act] : [], "下一步的動作");
    const [h, r, first] = [(await page.locator("h1").boundingBox())!, (await next(page).boundingBox())!, await next(page).evaluate((me) => Math.min(...[...document.querySelectorAll("main :is(h2, summary)")].filter((e) => !me.contains(e) && e.checkVisibility()).map((e) => e.getBoundingClientRect().top)))];
    assert.ok(r.y >= h.y + h.height - 1 && r.y < first, "下一步要在標題下面、其他區塊上面");
    for (const scheme of ["light", "dark"] as const) { await page.emulateMedia({ colorScheme: scheme }); readable(await paint(next(page)), `${scheme} 下一步`); if (act) readable(await paint(links.first()), `${scheme}「${act[0]}」`); }
    await page.emulateMedia({ colorScheme: "light" });
  };
  /** 全頁連到比較頁的連結，照上下順序。 */
  const ways = (page: Page, job: string) => page.locator(`a[href="/compare/${job}"]`).allInnerTexts();
  const only = async (page: Page, job: string, names: string[], what: string) => {
    assert.deepEqual((await ways(page, job)).map((s) => s.trim()), names, `${what}：連到比較頁的連結`);
    if (names[0] !== QUIET) return;
    const link = page.locator(`a[href="/compare/${job}"]`), y = (await link.boundingBox())!.y, rest = await page.locator("main :is(h2, summary, form)").evaluateAll((l) => Math.max(...l.filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect().bottom)));
    assert.ok(y >= rest - 1, `「${QUIET}」不在頁面最下面`);
    assert.ok(contrast((await paint(link)).back, (await paint(link.locator(".."))).back) < 3, `「${QUIET}」要不顯眼`);
  };

  await part("順序 1 沒有內容：先寫職缺內容，已經展開；沒有按鈕", async () => {
    const id = await make("還沒寫內容", { text: "" }), page = await visit(id);
    assert.equal((await order(page))[0], "職缺內容");
    assert.ok(await page.getByLabel("職缺內容").isVisible(), "沒有內容就要展開");
    await told(page, "先寫好職缺內容，AI 才能照著擬題。", null);
    await only(page, id, [], "沒有應徵者");
    for (const dark of [false, true]) await t.look(page, "screens-job-1", dark);
  });
  await part("順序 2 有內容、還沒定案：評分標準在最前面", async () => {
    const id = await make("還沒定案"), page = await visit(id);
    await told(page, "擬好評分標準，看過再按定案。", null);
    assert.equal((await order(page))[0], "評分標準");
    await draft(id, four());
    await page.reload();
    await told(page, "擬好評分標準，看過再按定案。", null);
    assert.equal((await order(page))[0], "評分標準", "有草稿也一樣");
    await only(page, id, [], "沒有應徵者");
    await t.look(page, "screens-job-2");
  });
  // 畫面上那個狀態叫 STATUS.open 現在的字，不能叫別的名字；準備中也能新增應徵者，所以不能說要改了狀態才能新增
  await part(`順序 3 定案了、還在${STATUS.draft}：狀態在最前面，說的是畫面上真的有的「${STATUS.open}」`, async () => {
    const id = await make("還沒開始招募");
    await settled(id);
    const page = await visit(id);
    assert.equal(await next(page).count(), 1, "沒有 region「下一步」");
    const s = flat(await next(page).innerText());
    assert.match(s, /狀態/);
    assert.ok(s.includes(STATUS.open), `要說改成「${STATUS.open}」，現在是「${s}」`);
    assert.ok((STATUS.open as string) === "招募中" || !s.includes("招募中"), "狀態的選單裡沒有「招募中」");
    assert.doesNotMatch(s, /才能新增|就能新增/, "現在準備中也能新增應徵者");
    assert.ok((await next(page).locator("a, button").count()) <= 1, "最多一個動作");
    assert.equal((await order(page))[0], "狀態");
    await only(page, id, [], "沒有應徵者");
    await t.look(page, "screens-job-3");
  });
  await part("順序 4 面試中、沒有應徵者：新增第一位應徵者", async () => {
    const id = await make("還沒有應徵者", { status: "open" });
    await settled(id);
    const page = await visit(id);
    await told(page, "新增第一位應徵者。", ["新增應徵者", "/candidates/new"]);
    await only(page, id, [], "沒有應徵者");
    await t.look(page, "screens-job-4");
    await tabTo(page, next(page).getByRole("link"), "新增應徵者");
    await page.keyboard.press("Enter");
    await page.waitForURL(`${t.base}/candidates/new`);
  });
  await part("順序 5 有應徵者、還沒有分數：安排面試；最下面有不顯眼的「應徵者的決定與紀錄」", async () => {
    const id = await make("還沒有分數", { status: "open" }), c = await settled(id), who = await k.f.candidate(tenant, id, "剛加入的人");
    const page = await visit(id), same = async (what: string) => { await told(page, "安排面試，結束後各自評分。", ["安排面試", "/interviews"]); await only(page, id, [QUIET], what); };
    await same("剛加入");
    for (const dark of [false, true]) await t.look(page, "screens-job-5", dark);
    // 別人只有草稿：不算有分數
    const r = await k.interview(c, { name: "只有草稿的人", team: [iv] });
    await k.put(r, iv, [3, 3, 3, 3], false);
    await page.reload();
    await same("只有草稿");
    // 只剩結案的人，也算有應徵者
    await t.db("update iv.candidates set status = 'closed' where job_id = $1", [id]);
    await page.reload();
    await only(page, id, [QUIET], "只剩結案的人");
    assert.equal(await page.getByText("新增第一位應徵者").count(), 0, "加過應徵者了");
    await page.locator(`a[href="/compare/${id}"]`).click();
    await page.waitForURL(`${t.base}/compare/${id}`);
    assert.ok(who);
  });
  await part("順序 5b 應徵者全部結案或停用：不再說安排面試，給「新增應徵者」，狀態在最前面；又有人進行中就照舊", async () => {
    const id = await make("沒有進行中的人", { status: "open" });
    await settled(id);
    const [first, second] = [await k.f.candidate(tenant, id, "結案的人"), await k.f.candidate(tenant, id, "停用的人", "off@example.com")], page = await visit(id);
    await t.db("update iv.candidates set status = 'closed' where id = $1", [first]);
    await page.reload();
    await told(page, "安排面試，結束後各自評分。", ["安排面試", "/interviews"]);
    await t.db("update iv.candidates set status = 'disabled' where id = $1", [second]);
    await page.reload();
    await told(page, `沒有進行中的應徵者了。還要找人就新增，不用了就把狀態改成「${STATUS.closed}」。`, ["新增應徵者", "/candidates/new"]);
    assert.doesNotMatch(await next(page).innerText(), /安排面試/);
    await only(page, id, [QUIET], "全部結案或停用");
    for (const dark of [false, true]) await t.look(page, "screens-job-5b", dark);
    const reopened = await visit(id);
    assert.equal((await order(reopened))[0], "狀態");
    await k.f.candidate(tenant, id, "新來的人", "new@example.com");
    await reopened.reload();
    await told(reopened, "安排面試，結束後各自評分。", ["安排面試", "/interviews"]);
  });
  await part("順序 6 看得到分數：下一步是「比較應徵者」，別人交的、只有 AI 的都算", async () => {
    for (const how of ["別人交了", "只有 AI"] as const) {
      const id = await make(`看得到分數（${how}）`, { status: "open" }), r = await k.interview(await settled(id), { name: "有分數的人", team: [iv] });
      if (how === "別人交了") await k.put(r, iv, [3, 4, null, 5]); else await k.quoted(r);
      const page = await visit(id);
      assert.equal(await next(page).getByRole("link", { name: LINK, exact: true }).count(), 1, `${how}：下一步沒有「${LINK}」`);
      assert.equal(await next(page).locator("a, button").count(), 1, "最多一個動作");
      await only(page, id, [LINK], how);
      if (how === "別人交了") for (const dark of [false, true]) await t.look(page, "screens-job-6", dark);
      await next(page).getByRole("link").click();
      await page.waitForURL(`${t.base}/compare/${id}`);
    }
  });
  await part("順序 7 還沒寫內容、還沒改狀態，但是已經有分數：入口不能不見", async () => {
    for (const [title, set] of [["沒內容有分數", { text: "" }], ["準備中有分數", {}]] as const) {
      const id = await make(title, set), r = await k.interview(await settled(id), { name: "有分數的人", team: [iv] });
      await k.put(r, iv, [3, 4, 2, 5]);
      await only(await visit(id), id, [LINK], title);
    }
  });
  await part("順序 8 已結案的職缺：不催人；看得到分數才有「比較應徵者」", async () => {
    const id = await make("已結案", { status: "closed" }), page = await visit(id);
    assert.equal(await next(page).count(), 0, "結案、什麼都沒有");
    await only(page, id, [], "沒有應徵者");
    const r = await k.interview(await settled(id), { name: "結案前面試的人", team: [iv] });
    await page.reload();
    assert.equal(await next(page).count(), 0, "結案、沒有分數");
    await only(page, id, [QUIET], "結案、沒有分數");
    await k.put(r, iv, [3, 4, 2, 5]);
    await page.reload();
    await only(page, id, [LINK], "結案、看得到分數");
    assert.equal(await next(page).getByRole("link", { name: LINK }).count(), 1, "下一步沒有「比較應徵者」");
    assert.doesNotMatch(await next(page).innerText(), /新增|安排面試|定案|改成/, "結案了還在催");
  });

  // 比較頁只列進行中的人，所以只有結案或停用的人有分數時，點進去什麼分數都沒有
  for (const [status, what] of [["open", STATUS.open], ["closed", STATUS.closed]] as const) await part(`順序 9 職缺${what}，分數只屬於已結案或停用的人：沒有「比較應徵者」；多一位進行中、有分數的才有，點進去真的看得到分數`, async () => {
    const wrong: string[] = [], id = await make(`分數都是結案的（${status}）`, { status }), c = await settled(id), page = await visit(id);
    for (const gone of ["closed", "disabled"]) {
      const r = await k.interview(c, { name: `不再進行的人 ${gone}`, team: [iv] });
      await k.put(r, iv, [3, 4, 2, 5]);
      await k.quoted(r);
      await t.db("update iv.candidates set status = 'disabled' where job_id = $1 and id <> $2", [id, r.candidate]);
      await t.db("update iv.candidates set status = $2 where id = $1", [r.candidate, gone]);
      await page.reload();
      try { await only(page, id, [QUIET], `只有 ${gone} 的人有分數`); } catch (e) { wrong.push((e as Error).message.replace(/\s+/g, " ")); }
      if (await next(page).getByRole("link", { name: LINK }).count()) wrong.push(`只有 ${gone} 的人有分數，下一步卻是「${LINK}」`);
    }
    none(wrong);
    // 進行中、還沒有分數的人也不算
    const now = await k.interview(c, { name: "進行中的人", team: [iv] });
    await page.reload();
    await only(page, id, [QUIET], "進行中的人還沒有分數");
    await k.put(now, iv, [1, 2, 3, 4]);
    await page.reload();
    await only(page, id, [LINK], "進行中的人有分數");
    await next(page).getByRole("link", { name: LINK, exact: true }).click();
    await page.waitForURL(`${t.base}/compare/${id}`);
    await page.getByRole("table").first().waitFor();
    assert.equal(await page.getByRole("table").first().getByRole("link", { name: /進行中的人.*1 分/s }).filter({ visible: true }).count(), 1, "點進去看不到分數");
  });

  // ==== 欠分時看不出別人交了沒 ====
  await part("欠分 別人沒交、有草稿、交了、AI 評了、有決定：負責人看到的職缺頁完全一樣；自己交了才有「比較應徵者」", async () => {
    const id = await make("自己還欠分", { status: "open" });
    await join(id, second, true);
    const r = await k.interview(await settled(id), { name: "我還沒評的人", team: [lead, iv, onJob] });
    const page = await visit(id), at = `${t.base}/jobs/${id}`;
    /** 畫面上的字、每個連結、量到的高度，和兩種載入方式的原始碼。 */
    const seen = async () => {
      const raw = await (await page.goto(at))!.text();
      const inside = await page.evaluate(async (at) => (await fetch(at, { headers: { RSC: "1" } })).text(), at);
      assert.ok(raw.includes(id) && inside.includes(id), "沒有拿到這一頁的原始碼");
      return {
        畫面: await page.locator("main").innerText(),
        連結: await page.locator("a").evaluateAll((l) => l.map((e) => [e.getAttribute("href"), e.textContent, e.getAttribute("aria-label"), e.getAttribute("title")])),
        結構: await page.locator("main").evaluate((e) => e.outerHTML.replace(/ nonce="[^"]*"/g, "")),
        高度: await page.evaluate(() => document.documentElement.scrollHeight),
        原始碼: traces(raw), 站內換頁: traces(inside)
      };
    };
    await seen(); // 第一次載入開發版會多編譯一次，不算
    const nobody = await seen();
    assert.deepEqual(await seen(), nobody, "什麼都沒變，兩次載入就不一樣，這個檢查看不出東西");
    // 欠分的時候不能有「比較應徵者」，入口是最下面那個
    await only(page, id, [QUIET], "欠分");
    const same = async (what: string) => {
      const now = await seen();
      for (const part of Object.keys(nobody) as (keyof typeof nobody)[]) assert.deepEqual(now[part], nobody[part], `${what}之後，${part}不一樣了`);
    };
    await k.put(r, onJob, [1, 1, 1, 1], false, "祕密草稿");
    await same("別人寫了草稿");
    await k.put(r, iv, [3, 4, 2, 5], true, "祕密理由");
    await same("別人交分");
    await k.quoted(r);
    await same("AI 評分");
    const other = yes(await visit(id, (await t.as(mail("second"))).context()));
    await other.goto(`${t.base}/compare/${id}/${r.candidate}`);
    await other.getByRole("combobox", { name: /^決定/ }).selectOption("no");
    await other.getByRole("textbox", { name: /^理由/ }).fill("祕密的決定理由");
    await button(other, "送出決定").click();
    await until("決定存好", async () => (await k.rows(r.candidate)).length === 1);
    await same("另一位負責人做了決定");
    // 沒有欠分的另一位負責人看得到
    await other.goto(at);
    await only(other, id, [LINK], "沒有欠分的另一位負責人");
    // 多一位沒欠分、但沒有分數的人：還是不能有
    await k.interview({ ...r, notice: r.notice }, { name: "不用我評的人", team: [iv] });
    await page.goto(at);
    await only(page, id, [QUIET], "另一位沒有分數");
    // 自己交了就有
    await k.put(r, lead, [2, 2, 2, 2]);
    await page.reload();
    await only(page, id, [LINK], "自己交分之後");
  });
  await part("欠分 只有 AI 分數、只有別人交分，各自和都沒有比：一樣", async () => {
    const id = await make("欠分各自比", { status: "open" }), c = await settled(id), page = await visit(id), all: Record<string, unknown> = {};
    const r = await k.interview(c, { name: "我還沒評的人", team: [lead, iv] });
    const seen = async () => { const raw = await (await page.goto(`${t.base}/jobs/${id}`))!.text(); return { 畫面: await page.locator("main").evaluate((e) => e.outerHTML.replace(/ nonce="[^"]*"/g, "")), 原始碼: traces(raw) }; };
    await seen();
    all.沒有 = await seen();
    await k.quoted(r);
    all.只有AI = await seen();
    assert.deepEqual(all.只有AI, all.沒有, "只有 AI 分數時不一樣");
    // 一位欠分、別人交了；一位不欠分、看得到：有「比較應徵者」是因為後面那位，前面那位有沒有分數都一樣
    const b = await k.interview(c, { name: "看得到的人", team: [iv] });
    await k.put(b, iv, [3, 3, 3, 3]);
    const before = await seen();
    await only(page, id, [LINK], "有一位看得到");
    await k.put(r, iv, [5, 5, 5, 5]);
    assert.deepEqual(await seen(), before, "欠分的那位有人交分之後不一樣");
  });

  await part("欠分 同一位面試兩場，第一場大家都交了、第二場我還欠：整位都算欠分，沒有「比較應徵者」；交了才有", async () => {
    const id = await make("兩場欠一場", { status: "open" }), r = await k.interview(await settled(id), { name: "面試兩次的人", team: [lead, iv] });
    await k.put(r, lead, [2, 2, 2, 2]);
    await k.put(r, iv, [3, 3, 3, 3]);
    const page = await visit(id);
    await only(page, id, [LINK], "只有一場、都交了");
    const again = await k.another(r);
    await page.reload();
    await only(page, id, [QUIET], "第二場還欠");
    await k.put(again, iv, [4, 4, 4, 4]);
    await page.reload();
    await only(page, id, [QUIET], "第二場別人交了");
    await k.put(again, lead, [1, 1, 1, 1]);
    await page.reload();
    await only(page, id, [LINK], "第二場也交了");
  });

  await part("其他人 面試官和管理員的頁面照舊：沒有下一步、沒有比較頁的連結、順序不變、職缺內容直接看得到", async () => {
    const id = await make("其他人看的", { status: "open" });
    await join(id, iv, false);
    const r = await k.interview(await settled(id), { name: "他們看不到的人", team: [iv] });
    await k.put(r, iv, [3, 4, 2, 5]);
    for (const [who, blocks] of [["iv", ["職缺內容", "評分標準"]], ["admin", ["職缺內容", "面試成員"]]] as const) {
      const page = await visit(id, (await t.as(mail(who))).context());
      assert.equal(await next(page).count(), 0, `${who} 不該有下一步`);
      assert.deepEqual([await ways(page, id), await page.getByText(LINK).count(), await page.getByText(QUIET).count()], [[], 0, 0], who);
      assert.deepEqual(await order(page), blocks, who);
      assert.ok(await page.getByText("第三段才寫的福利說明").isVisible(), `${who} 要直接看得到整份內容`);
      assert.ok(!(await page.content()).includes("他們看不到的人"), who);
      await t.look(page, `screens-job-${who}`);
    }
  });

  // ==== 職缺內容的收合 ====
  const body = (page: Page) => page.getByLabel("職缺內容"), store = (page: Page) => page.getByRole("button", { name: "儲存", exact: true }), saved = (page: Page) => page.locator("form", { has: body(page) }).getByRole("status").filter({ hasText: "已儲存" });
  const unfold = async (page: Page) => { await foldedJob(page).click(); await body(page).waitFor(); };
  await part("內容 1 有內容就收著，看得到開頭一行；鍵盤打得開，打開是原來的表單", async () => {
    const page = await visit(await make("收著的內容"));
    assert.equal(await foldedJob(page).count(), 1, "有內容卻沒有收著");
    assert.ok(!(await body(page).isVisible()), "收著的時候不該看得到整個欄位");
    for (const width of [320, 1366]) {
      await page.setViewportSize({ width, height: 800 });
      const start = await page.locator("main *").evaluateAll((l, text) => l.filter((e) => e.checkVisibility() && !e.matches("textarea, input")).flatMap((e) => [...e.childNodes].filter((n) => n.nodeType === 3 && n.textContent!.trim().startsWith(text)).map((n) => {
        const r = document.createRange(); r.selectNodeContents(n);
        return { rows: new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size, second: (e as HTMLElement).innerText.includes("第三段") && e.getBoundingClientRect().height > 40 };
      })), TEXT.slice(0, 8));
      assert.equal(start.length, 1, `${width} 寬：收著的時候要看得到開頭一小段`);
      assert.deepEqual(start[0], { rows: 1, second: false }, `${width} 寬：開頭只留一行`);
    }
    await tabTo(page, foldedJob(page), "職缺內容");
    await page.keyboard.press("Enter");
    await body(page).waitFor();
    assert.equal(await body(page).inputValue(), TEXT);
    assert.ok(await page.getByLabel("職缺名稱").isVisible() && await store(page).isVisible());
    await t.look(page, "screens-job-content");
  });
  await part("內容 2 還沒存就收起來：字還在，離開前照樣先問", async () => {
    const id = await make("收起來還在"), page = await visit(id), asked: string[] = [];
    page.on("dialog", (d) => { asked.push(d.message()); void d.dismiss(); });
    await unfold(page);
    await body(page).fill("打到一半、還沒存的字");
    // 再點一次收起來
    await page.locator("main summary").filter({ hasText: /^\s*職缺內容/ }).or(page.getByRole("button", { name: /^職缺內容/, expanded: true })).click();
    await body(page).waitFor({ state: "hidden" });
    await page.getByRole("navigation", { name: "主選單" }).getByRole("link", { name: "職缺", exact: true }).click();
    await until("離開前先問", async () => asked.length === 1);
    assert.equal(new URL(page.url()).pathname, `/jobs/${id}`);
    await unfold(page);
    assert.equal(await body(page).inputValue(), "打到一半、還沒存的字");
  });
  await part("內容 3 存好後還開著、看得到「已儲存」；下次打開才收著", async () => {
    const page = await visit(await make("存好不收"));
    await unfold(page);
    await body(page).fill("改過的第一行\n第二行");
    await store(page).click();
    await saved(page).waitFor();
    await page.waitForLoadState("networkidle");
    assert.ok(await body(page).isVisible() && await saved(page).isVisible(), "存好就收起來了");
    await page.reload();
    assert.equal(await foldedJob(page).count(), 1, "下次打開要收著");
    assert.equal(await page.getByText(/^改過的第一行/).filter({ visible: true }).count(), 1, "開頭要是新的");
  });
  await part("內容 4 第一次寫好內容：不收起來，看得到「已儲存」，評分標準打到一半的字也還在", async () => {
    const id = await make("第一次寫內容", { text: "" }), page = await visit(id);
    await button(page, "新增能力").click();
    await field(group(page, 1), "能力名稱").fill("還沒存的能力");
    await body(page).fill("第一次寫的職缺內容。");
    await store(page).click();
    await saved(page).waitFor();
    await page.waitForLoadState("networkidle");
    assert.ok(await body(page).isVisible() && await saved(page).isVisible(), "存好之後收起來，或「已儲存」不見了");
    assert.equal(await field(group(page, 1), "能力名稱").inputValue(), "還沒存的能力", "順序一換，打到一半的字就不見了");
  });
  await part("內容 5 展開鈕給螢幕閱讀器的名稱很短，不帶內文；沒存的字收起來之後，名稱聽得出「還沒儲存」", async () => {
    const page = await visit(await make("唸出來的名稱")), wrong: string[] = [], start = TEXT.slice(0, 8), text = page.locator("main").getByRole("textbox", { name: /^職缺內容/ });
    const hear = async (when: string, dirty: boolean, inside: string) => {
      const s = await spoken(foldedJob(page));
      if (!s.startsWith("職缺內容")) wrong.push(`${when}：名稱要以「職缺內容」開頭，現在是「${s}」`);
      if (s.includes(inside) || [...s].length > 20) wrong.push(`${when}：名稱帶著內文，會唸一長串：「${s}」`);
      if (s.includes("還沒儲存") !== dirty) wrong.push(`${when}：名稱${dirty ? "聽不出" : "不該說"}「還沒儲存」：「${s}」`);
      assert.ok(await page.locator("main").getByText(inside).filter({ visible: true }).count(), `${when}：畫面上還是要看得到開頭`);
    };
    const fold = async () => { await page.locator("main summary").filter({ hasText: /^\s*職缺內容/ }).or(page.getByRole("button", { name: /^職缺內容/, expanded: true })).click(); await text.waitFor({ state: "hidden" }); };
    await hear("剛打開", false, start);
    await foldedJob(page).click();
    await text.fill(`改寫過的開頭${TEXT}`);
    await fold();
    await hear("還沒存就收起來", true, "改寫過的開頭");
    await foldedJob(page).click();
    await store(page).click();
    await page.locator("form", { has: page.getByRole("textbox", { name: /^職缺內容/ }) }).getByRole("status").filter({ hasText: "已儲存" }).waitFor();
    await fold();
    await hear("存好再收起來", false, "改寫過的開頭");
    none(wrong);
  });
  t.answer("standard", undefined);
  done();
}
export default strict(jobPage);
