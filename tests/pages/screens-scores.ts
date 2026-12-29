// 評分頁依能力分組的畫面（真瀏覽器）。誰看得到什麼、能不能交分的規則由 scores.ts 檢查，這裡看看得到分數之後怎麼擺。
//
// 畫面的約定（其他排版不限）：
//   region「各項能力的分數」  看得到別人分數時才有。每項能力一個 h3「能力 1：…」，下面每個人一格並排：
//     group「<誰>，能力 N：<名稱>」  <誰> 是「我」、面試官的名字、「AI 參考」，照這個順序；分數（至少 22px）和理由都在裡面
//     AI 的引句           連結「應徵者說：…」到 #line-<句子 id>；按了捲到那一句，而且不只靠顏色看得出是哪一句
//   region「其他面試官」      只寫誰、什麼時候交分；region「AI 參考分數」只寫說明和「請 AI 評分」。分數和理由都不在這兩區
//   不寫總分、平均、排名，也不標誰高誰低
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import type { Db } from "../../core/db.ts";
import type { Staff } from "../../core/scores.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { decisionKit } from "../decisions-kit.ts";
import { strict } from "../pages-strict.ts";
import { QUOTES, reply, SKILLS, TALK, type Talk } from "../scores-kit.ts";
import { apart, none, paint, readable, rgb, steps, tabTo, traces } from "../screens-kit.ts";
import { openJob } from "./candidates.ts";

/** 負責人看得到名字；面試官看不到別人的名字，照順序叫「面試官 1」。 */
const PEER = "另一位面試官", OTHER = "面試官 1", WAIT = "等這位面試官交分，才看得到分數和理由。", ONLY = "只供參考，可能有錯。怎麼評分、最後要不要錄用，都由人決定。";
const LONG = "，並且說明當時的情況、負責的範圍、採取的做法與取捨，以及最後的結果";
const flat = (s: string) => s.replace(/\s+/g, "");

async function screens(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} }, k = decisionKit(() => site), tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@grid.test`, { step, done } = steps();
  const { tenant, ids } = await openCompany(site, `子公司 ${tag}`, [
    { email: mail("admin"), name: "子管理員", admin: true }, { email: mail("lead"), name: "子負責人", hire: true }, { email: mail("other"), name: "別的負責人", hire: true }, { email: mail("peer"), name: PEER }, { email: mail("iv"), name: "子面試官" },
    ...Array.from({ length: 6 }, (_, i) => ({ email: mail(`more${i}`), name: `名字也很長的面試官第${i + 1}位` }))
  ]);
  const people = ids.map((me): Staff => ({ me, tenant })), [admin, lead, other, onJob, iv] = people as [Staff, Staff, Staff, Staff, Staff], more = people.slice(5);
  const job = await openJob(t, tenant, lead.me, "門市主管（分組）"), job2 = await openJob(t, tenant, other.me, "會計（分組）"), c = await k.company({ tenant, admin, lead, other, onJob, iv, job, job2 });
  const me = await t.as(mail("iv")), boss = await t.as(mail("lead"));
  for (const p of [me, boss]) { p.setDefaultTimeout(8000); p.setDefaultNavigationTimeout(30_000); p.on("dialog", (d) => void d.accept()); }
  const go = (page: Page, id: string) => page.goto(`${t.base}/scores/${id}`);

  const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true }), grid = (page: Page) => region(page, "各項能力的分數");
  const title = (n: number) => `能力 ${n}：${SKILLS[n - 1]}`, cell = (page: Page, who: string, n: number) => grid(page).getByRole("group", { name: `${who}，${title(n)}`, exact: true });
  const text = async (page: Page, who: string, n: number) => { assert.equal(await cell(page, who, n).count(), 1, `要有一格「${who}，${title(n)}」`); return cell(page, who, n).innerText(); };
  /** 這一格寫的是這幾個字，沒有別的分數，也不是 0 或空白。 */
  const shows = async (page: Page, who: string, n: number, want: string, reason?: string) => {
    const s = await text(page, who, n), points = (s.match(/(?<![\d.])\d+[ \t]*分/g) ?? []).map(flat);
    assert.ok(flat(s).includes(flat(want)), `「${who}，${title(n)}」要寫「${want}」，現在是「${s}」`);
    assert.deepEqual(points, /^\d 分$/.test(want) ? [flat(want)] : [], `「${who}，${title(n)}」的分數`);
    if (reason) assert.ok(s.includes(reason), `「${who}，${title(n)}」裡沒有理由「${reason}」：${s}`);
  };
  /** 每一格的名稱，照畫面的順序。 */
  const names = (page: Page) => grid(page).getByRole("group").evaluateAll((l) => l.map((e) => e.getAttribute("aria-label") ?? (e.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join("")));

  // 我、同事都交了，AI 也評了
  const r = await k.interview(c, { name: "分組的人" });
  await k.put(r, iv, [3, null, 4, 5], true, "我寫的理由");
  await k.put(r, onJob, [1, 5, 2, 3], true, "同事的理由");
  await k.quoted(r); // 5、4、3、證據不足

  await step("分組 1 每項能力一個標題，下面照順序是我、其他面試官、AI", async () => {
    await go(me, r.id);
    assert.equal(await grid(me).count(), 1, "沒有 region「各項能力的分數」");
    assert.deepEqual((await grid(me).getByRole("heading", { level: 3 }).allInnerTexts()).map(flat), [1, 2, 3, 4].map((n) => flat(title(n))), "h3");
    assert.deepEqual(await names(me), [1, 2, 3, 4].flatMap((n) => ["我", OTHER, "AI 參考"].map((who) => `${who}，${title(n)}`)), "每一格的名稱與順序");
  });
  await step("分組 2 分數和理由都在那個人那一格裡；證據不足、沒有依據用字寫", async () => {
    await go(me, r.id);
    const words = (s: number | null) => (s === null ? "證據不足" : `${s} 分`);
    for (const [who, scores, reason] of [["我", [3, null, 4, 5], "我寫的理由"], [OTHER, [1, 5, 2, 3], "同事的理由"]] as const) for (const [i, s] of scores.entries()) await shows(me, who, i + 1, words(s), `${reason}${i + 1}`);
    for (const [i, s] of [5, 4, 3].entries()) await shows(me, "AI 參考", i + 1, words(s), `機器的理由${i + 1}`);
    await shows(me, "AI 參考", 4, "證據不足", "AI 沒有給出能用的依據，所以沒有分數。");
  });
  await step("分組 3 分數的字至少 22px，讀得清楚；誰高誰低看起來都一樣", async () => {
    await go(me, r.id);
    const wrong: string[] = [];
    for (const scheme of ["light", "dark"] as const) {
      await me.emulateMedia({ colorScheme: scheme });
      const all: Awaited<ReturnType<typeof paint>>[] = [];
      for (const [who, points] of [["我", 3], [OTHER, 1], ["AI 參考", 5]] as const) {
        assert.equal(await cell(me, who, 1).count(), 1, `要有一格「${who}，${title(1)}」`);
        const p = await paint(cell(me, who, 1).getByText(new RegExp(`^\\s*${points}\\s*(分\\s*)?$`)).last());
        if (p.size < 22) wrong.push(`${who}的分數只有 ${p.size}px`);
        try { readable(p, `${scheme} ${who}的分數`); } catch (e) { wrong.push((e as Error).message); }
        all.push(p);
      }
      // 我和同事是同一種格子：3 分和 1 分的顏色、大小、粗細都要一樣
      const [a, b] = all as [typeof all[0], typeof all[0]];
      if (apart(a.text, b.text) > 3 || a.size !== b.size || a.weight !== b.weight) wrong.push(`${scheme} 3 分是 ${rgb(a.text)}、${a.size}px，1 分是 ${rgb(b.text)}、${b.size}px：分數高低不能看起來不同`);
    }
    await me.emulateMedia({ colorScheme: "light" });
    none(wrong);
    assert.doesNotMatch(await me.locator("main").innerText(), /總分|平均|排名|名次|最高|最低|高於|低於|落差|差距/);
  });
  await step("分組 4 375 寬至少兩格並排，電腦上也是；不橫向捲動", async () => {
    await go(me, r.id);
    for (const width of [375, 1366]) {
      await me.setViewportSize({ width, height: 800 });
      for (let n = 1; n <= 4; n++) {
        const boxes = await grid(me).getByRole("group").evaluateAll((l, n) => l.slice((n - 1) * 3, n * 3).map((e) => { const { left, right, top, bottom } = e.getBoundingClientRect(); return { left, right, top, bottom }; }), n);
        assert.equal(boxes.length, 3, `${title(n)}要有三格`);
        const beside = boxes.some((a, i) => boxes.some((b, j) => j > i && b.left >= a.right - 1 && b.top < a.bottom - 1 && a.top < b.bottom - 1));
        assert.ok(beside, `${width} 寬：${title(n)}沒有任何兩格並排`);
      }
      assert.ok(await me.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} 寬可以橫向捲動`);
    }
  });
  await step("分組 5 「其他面試官」只寫誰、什麼時候交分，「AI 參考分數」只寫說明；「交分，不能再改。」還在", async () => {
    await go(me, r.id);
    const [others, machine] = [await region(me, "其他面試官").innerText(), await region(me, "AI 參考分數").innerText()];
    assert.ok(others.includes(OTHER) && !others.includes(PEER) && /\d[^\n]*交分/.test(others), `其他面試官：${others}`);
    assert.ok(flat(machine).includes(flat(ONLY)), `AI 參考分數：${machine}`);
    assert.match(flat(await me.locator("main").innerText()), /\d交分，不能再改。/);
    for (const [name, s] of [["其他面試官", others], ["AI 參考分數", machine]] as const) assert.doesNotMatch(s, /(?<!\d)\d 分(?!鐘)|證據不足|同事的理由|機器的理由/, `region「${name}」裡還有分數或理由`);
    assert.equal(await me.getByRole("button", { name: /^請 AI/ }).count(), 0, "評過了就沒有按鈕");
  });

  // ---- 原話 ----
  const link = (page: Page, n: number, quote: string) => cell(page, "AI 參考", n).getByRole("link", { name: new RegExp(`^應徵者說：\\s*「?${quote}`) });
  /** 那一句除了顏色以外看起來是什麼樣子。 */
  const looks = (page: Page, id: string) => page.locator(`[id="line-${id}"]`).evaluate((e) => {
    const of = (x: Element, p?: string) => { const s = getComputedStyle(x, p); return [s.outlineStyle !== "none" && s.outlineWidth, s.borderLeftWidth, s.borderTopWidth, s.borderLeftStyle, s.fontWeight, s.textDecorationLine, p && s.content, p && s.display, p && s.width]; };
    return JSON.stringify([e, ...e.querySelectorAll("*")].map((x) => [of(x), of(x, "::before"), of(x, "::after")])) + (e as HTMLElement).innerText;
  });
  await step("原話 1 引句是連結，名稱以「應徵者說：」開頭，只有片段不是整句", async () => {
    await go(me, r.id);
    for (const [i, quote] of QUOTES.slice(0, 3).entries()) {
      assert.equal(await link(me, i + 1, quote).count(), 1, `「應徵者說：${quote}」要是連結`);
      assert.match((await link(me, i + 1, quote).getAttribute("href"))!, new RegExp(`^(?:/scores/${r.id})?#line-${r.lines[i * 2 + 1]}$`));
      assert.ok(!(await text(me, "AI 參考", i + 1)).includes(TALK[i * 2 + 1]![1]), "只放片段，不是整句");
    }
    assert.equal(await cell(me, "AI 參考", 4).getByRole("link").count(), 0, "證據不足沒有原話");
  });
  // 逐字稿很長、自己捲動，要的那一句一開始看不到
  const talk: Talk = [...Array.from({ length: 24 }, (_, i): Talk[number] => (i % 2 ? ["candidate", `前面的第 ${i} 句${LONG}`] : ["interviewer", `再多說一點${LONG}？`])), ...TALK];
  const far = await k.interview(c, { name: "逐字稿很長的人", talk }), quoted = (n: number) => far.lines[24 + n * 2 - 1]!;
  await k.put(far, iv, [3, 3, 3, 3]);
  for (const [i, score] of [5, 4, 3, null].entries()) await k.f.add("ai_scores", { tenant_id: tenant, interview_id: far.id, skill_id: far.skills[i], standard_id: far.standard, score, reason: score === null ? "" : `機器的理由${i + 1}`,
    line_ids: score === null ? [] : [quoted(i + 1), ...(i === 0 ? [quoted(1)] : [])], quotes: score === null ? [] : [QUOTES[i], ...(i === 0 ? ["我先道歉退費"] : [])], model: "fake" });
  await step("原話 2 按了捲到那一句，不只靠顏色看得出是哪一句；換一句，標示跟著換；用鍵盤也一樣", async () => {
    for (const width of [1366, 375]) {
      await me.setViewportSize({ width, height: 800 });
      await go(me, far.id);
      const seen = (n: number) => me.locator(`[id="line-${quoted(n)}"]`).evaluate((e) => {
        const r = e.getBoundingClientRect(), at = document.elementFromPoint(r.x + r.width / 2, Math.min(r.bottom, r.top + 40) - 4);
        return r.top >= -1 && r.top < innerHeight && !!at && e.contains(at);
      });
      const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; !(await ok()); i++) { assert.ok(i < 80, `${width} 寬：${what}`); await new Promise((r) => setTimeout(r, 100)); } };
      const [one, two] = [await looks(me, quoted(1)), await looks(me, quoted(3))];
      assert.ok(!(await seen(1)), "這一句一開始就看得到，看不出有沒有捲");
      assert.equal(await link(me, 1, "我先道歉退費").count(), 1, "同一句引兩段，兩段都要在");
      await link(me, 1, QUOTES[0]!).click();
      await until("按了引句，沒有捲到那一句", () => seen(1));
      await until("看不出是哪一句（除了顏色以外要有不同，例如外框或文字）", async () => (await looks(me, quoted(1))) !== one);
      assert.equal(await looks(me, quoted(3)), two, "沒按到的不能也標示");
      await me.screenshot({ path: `shots/screens-scores-said-${width}.png` });
      await tabTo(me, link(me, 3, QUOTES[2]!), "引句");
      await me.keyboard.press("Enter");
      await until("用鍵盤按引句，沒有捲到那一句", () => seen(3));
      await until("用鍵盤按的看不出是哪一句", async () => (await looks(me, quoted(3))) !== two);
      await until("換了一句，前一句的標示還在", async () => (await looks(me, quoted(1))) === one);
    }
    await me.setViewportSize({ width: 1366, height: 800 });
  });
  await step("原話 3 引用的句子後來不是應徵者說的：寫「引用已變動」和原因，沒有分數、理由、連結", async () => {
    const x = await k.interview(c, { name: "引用變了的人" });
    await k.put(x, iv, [3, 3, 3, 3]);
    await k.quoted(x);
    await k.speaker(x, 4, "interviewer"); // 第二項的引用
    const raw = await (await go(me, x.id))!.text();
    await shows(me, "AI 參考", 2, "引用已變動", "AI 引用的句子後來改成不是應徵者說的，所以這個分數不再顯示。");
    assert.equal(await cell(me, "AI 參考", 2).getByRole("link").count(), 0);
    assert.ok(!raw.includes("機器的理由2"), "不算數的理由不能送到瀏覽器");
    await shows(me, "AI 參考", 1, "5 分", "機器的理由1");
  });

  await step("原話 4 從比較頁點 AI 的分數過來：捲到那一句，寫著「引用的這一句」，不只靠顏色標示；回上一頁再點另一句也對", async () => {
    const wrong: string[] = [], until = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 50; i++) { if (await ok()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
    const line = (n: number) => boss.locator(`[id="line-${quoted(n)}"]`);
    const seen = (n: number) => line(n).evaluate((e) => {
      const r = e.getBoundingClientRect(), at = document.elementFromPoint(r.x + r.width / 2, Math.min(r.bottom, r.top + 40) - 4);
      return r.top >= -1 && r.top < innerHeight && !!at && e.contains(at);
    });
    /** 寫著「引用的這一句」的是哪幾句，寫在字裡或 ::before、::after 都算。 */
    const marked = () => boss.locator('[id^="line-"]').evaluateAll((l) => l.filter((e) => [e, ...e.querySelectorAll("*")].some((x) => x.checkVisibility() && ([...x.childNodes].some((n) => n.nodeType === 3 && n.textContent!.includes("引用的這一句")) || ["::before", "::after"].some((p) => getComputedStyle(x, p).content.includes("引用的這一句"))))).map((e) => e.id));
    for (const width of [1366, 375]) {
      await boss.setViewportSize({ width, height: 800 });
      // 直接打開、什麼都沒點的樣子
      await go(boss, far.id);
      await line(1).waitFor();
      const before = new Map<number, string>();
      for (const n of [1, 3]) before.set(n, await looks(boss, quoted(n)));
      assert.deepEqual([await seen(1), await seen(3), await marked()], [false, false, []], "一開始就看得到，看不出有沒有捲");
      await boss.goto(`${t.base}/compare/${job}?c=${far.candidate}`);
      for (const n of [1, 3]) {
        const what = `${width} 寬，${n === 1 ? "第一次點" : "回上一頁再點另一句"}`;
        await boss.locator(`main a[href="/scores/${far.id}#line-${quoted(n)}"]`).click();
        await boss.waitForURL(`${t.base}/scores/${far.id}#line-${quoted(n)}`);
        await line(n).waitFor();
        if (!(await until(() => seen(n)))) wrong.push(`${what}：那一句不在看得到的範圍`);
        if (!(await until(async () => (await marked()).join() === `line-${quoted(n)}`))) wrong.push(`${what}：要只有那一句寫著「引用的這一句」，現在有 ${(await marked()).length} 句`);
        if ((await looks(boss, quoted(n))) === before.get(n)) wrong.push(`${what}：除了顏色以外看不出是哪一句`);
        const other = n === 1 ? 3 : 1;
        if ((await looks(boss, quoted(other))) !== before.get(other)) wrong.push(`${what}：沒點的那一句也有標示`);
        await boss.screenshot({ path: `shots/screens-scores-from-compare-${n}-${width}.png` });
        await boss.goBack();
        await boss.waitForURL(`${t.base}/compare/${job}?c=${far.candidate}`);
        await boss.getByRole("table").first().waitFor();
      }
    }
    await boss.setViewportSize({ width: 1366, height: 800 });
    none(wrong);
  });

  // ---- 還沒有的 ----
  await step("還沒有 1 沒被指派的負責人：沒有「我」；還沒交分的寫「還沒交分」，草稿不外流；沒評到的寫「還沒評分」", async () => {
    const x = await k.interview(c, { name: "有人還沒交的人", team: [iv, onJob, more[0]!] });
    await k.put(x, iv, [2, 2, 2, 2], true, "交了的理由");
    await k.put(x, onJob, [4, 4, 4, 4], false, "祕密草稿");
    // 標準加過能力之類的情況：交了，但少一項
    for (const s of k.items(x, [1, 1, 1, 1], "少一項的理由").slice(0, 3)) await k.f.add("scores", { tenant_id: tenant, interview_id: x.id, account_id: more[0]!.me, ...s, submitted_at: new Date() });
    const raw = await (await go(boss, x.id))!.text();
    assert.ok(!raw.includes("祕密草稿"));
    assert.equal((await names(boss)).filter((s) => s.startsWith("我，")).length, 0, "沒被指派的人沒有「我」");
    assert.equal(await region(boss, "我的評分").count(), 0);
    for (let n = 1; n <= 4; n++) { await shows(boss, PEER, n, "還沒交分"); await shows(boss, "子面試官", n, "2 分", `交了的理由${n}`); }
    await shows(boss, "名字也很長的面試官第1位", 3, "1 分", "少一項的理由3");
    await shows(boss, "名字也很長的面試官第1位", 4, "還沒評分");
    const others = await region(boss, "其他面試官").innerText();
    assert.match(others, /還沒交分/);
    assert.ok(others.includes(WAIT), others);
    await t.look(boss, "screens-scores-waiting");
  });
  await step("還沒有 2 沒有其他面試官、還沒請 AI：照舊說明；請了之後照能力出現，字和原話都在", async () => {
    const x = await k.interview(c, { name: "只有我面試的人", team: [iv] });
    await k.put(x, iv, [4, 3, 2, 1], true, "只有我的理由");
    await go(me, x.id);
    assert.ok((await region(me, "其他面試官").innerText()).includes("還沒有其他面試官的分數。"));
    const box = region(me, "AI 參考分數"), please = box.getByRole("button", { name: "請 AI 評分", exact: true });
    assert.ok(flat(await box.innerText()).includes(flat(ONLY)));
    assert.match(await box.innerText(), /兩種都可能漏：羅馬拼音的姓名、說得含蓄的私事，可能照樣送出。按下後會直接送出，不會先讓你看過。/);
    assert.deepEqual(await names(me), [1, 2, 3, 4].map((n) => `我，${title(n)}`), "還沒請 AI 就沒有 AI 的格子");
    await t.look(me, "screens-scores-alone");
    t.answer("score", reply([4, 5, 3, 4], "剛評好的理由"));
    await please.click();
    await cell(me, "AI 參考", 1).waitFor();
    await shows(me, "AI 參考", 1, "4 分", "剛評好的理由1");
    assert.equal(await link(me, 1, QUOTES[0]!).count(), 1);
    assert.equal(await please.count(), 0);
    t.answer("score", undefined);
  });
  await step("還沒有 3 沒被指派的負責人、還沒有人交分：有人就列出來，沒有就說沒有，不能是空白", async () => {
    const x = await k.interview(c, { name: "什麼都還沒有的人", team: [iv] });
    await go(boss, x.id);
    assert.ok((await region(boss, "其他面試官").innerText()).includes("還沒有其他面試官的分數。"));
    assert.equal(await region(boss, "AI 參考分數").getByRole("button", { name: "請 AI 評分" }).count(), 1);
    if (await grid(boss).count()) assert.ok((await grid(boss).innerText()).replace(/各項能力的分數|能力 \d：\S+/g, "").trim(), "「各項能力的分數」只有標題，下面是空的");
    await t.look(boss, "screens-scores-nothing");
  });

  await step("沒交分 自己還沒交分：分組、其他面試官、AI 都沒有；別人和 AI 有沒有分數，畫面和原始碼都一樣", async () => {
    const x = await k.interview(c, { name: "我還沒評的人" });
    const seen = async () => { const raw = await (await go(me, x.id))!.text(); return { 畫面: await me.locator("main").evaluate((e) => e.outerHTML.replace(/ nonce="[^"]*"/g, "")), 原始碼: traces(raw) }; };
    await seen();
    const nobody = await seen();
    assert.match(await me.locator("main").innerText(), /交分後/);
    for (const [what, add] of [["同事交分", () => k.put(x, onJob, [1, 5, 2, 3])], ["AI 評分", () => k.quoted(x)]] as const) {
      await add();
      assert.deepEqual(await seen(), nobody, `${what}之後不一樣了`);
      for (const name of ["各項能力的分數", "其他面試官", "AI 參考分數"]) assert.equal(await region(me, name).count(), 0, `${what}之後不該有「${name}」`);
      assert.equal(await me.getByRole("group", { name: /，能力 \d/ }).count(), 0);
    }
  });

  await step("逐字稿 左右兩欄、自己捲動照舊", async () => {
    await me.setViewportSize({ width: 1366, height: 800 });
    await go(me, far.id);
    const talkBox = region(me, "逐字稿"), [a, b] = [(await talkBox.boundingBox())!, (await region(me, "其他面試官").boundingBox())!];
    assert.ok(a.x + a.width <= b.x + 1, "逐字稿不在左邊");
    assert.equal(await me.locator("#talk").count(), 1);
    assert.equal(await me.locator('[id^="line-"]').count(), talk.length);
    assert.ok(await talkBox.evaluate((e) => [e, ...e.querySelectorAll("*")].some((x) => x.scrollHeight > x.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(x).overflowY))), "逐字稿沒有自己捲動");
    if (await grid(me).count()) { const g = (await grid(me).boundingBox())!; assert.ok(a.x + a.width <= g.x + 1 || a.y + a.height <= g.y + 1, "分數蓋到逐字稿"); }
  });

  await step("版面 一般、八位面試官、理由很長", async () => {
    await go(me, r.id);
    for (const dark of [false, true]) await t.look(me, "screens-scores", dark);
    const x = await k.interview(c, { name: "歐陽測試名字特別長的應徵者", team: [iv, onJob, ...more] });
    await k.put(x, iv, [3, null, 4, 5], true, `理由很長${LONG.repeat(6)}`);
    for (const who of [onJob, ...more.slice(1)]) await k.put(x, who, [4, 1, null, 2], true, `也很長${LONG.repeat(3)}`);
    await k.put(x, more[0]!, [1, 1, 1, 1], false);
    await k.quoted(x);
    await go(me, x.id);
    for (const dark of [false, true]) await t.look(me, "screens-scores-crowded", dark);
  });
  done();
}
export default strict(screens);
