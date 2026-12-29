// 履歷裡的私事送出前就拿掉（CONTRACT.md「履歷裡的私事」）：負責人看得到會送出的內容與拿掉幾處，看不到是什麼；全部拿掉時說得出原因，不能送。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { strict } from "../pages-strict.ts";
import { openJob } from "./candidates.ts";

const JOBS = Array.from({ length: 12 }, (_, i) => `${2010 + i} 年在第 ${i + 1} 家門市（虛構）擔任儲備幹部，負責排班、訂貨、盤點與新人訓練，並把報廢金額降低 ${i + 3}%。`);
const SUBTLE = "那幾年常跑醫院，體力不如從前。";
const LONG = ["姓名：林測試　性別：女　年齡：67　婚姻：已婚　駕照：普通小客車", `把盤點誤差從 3% 降到 0.5%。${SUBTLE}會開堆高機。`, ...JOBS, "2020 年因懷孕離職。", "VeryLongEnglishToolNameWithoutAnySpaces".repeat(4)].join("\n");
/** 年齡用時間、日期裡不會出現的數字，tag 也不放數字：頁面上有同意的時間，剛好 34 分就會誤認成漏出來的年齡。 */
const GONE = ["性別", "67", "已婚", "懷孕"];
const COUNT = /(?:拿掉|略過|移除|沒有送|不會送)[^。\n]{0,30}?(\d+) ?處|(\d+) ?處[^。\n]{0,40}(?:拿掉|略過|移除|沒有送|不會送)/;
const GOOD = { ask: "盤點誤差是用什麼做法降下來的？", quote: "把盤點誤差從 3% 降到 0.5%" };

async function privacy(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8).replace(/\d/g, (d) => "ghijklmnop"[Number(d)]!), mail = `lead.${tag}@private.test`;
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `戊公司 ${tag}`, [{ email: `admin.${tag}@private.test`, name: "戊管理員", admin: true }, { email: mail, name: "戊負責人", hire: true }]);
  const job = await openJob(t, tenant, ids[1]!, `私事 ${tag}`), notice = await f.notice(tenant);
  const make = async (body: string) => {
    const id = await f.candidate(tenant, job);
    await f.resume(tenant, id, body);
    await f.consent(tenant, id, notice, "ai_score");
    return id;
  };
  const lead = await t.as(mail), main = lead.locator("main");
  const askAi = lead.getByRole("button", { name: /^請 ?AI/ }), confirm = lead.getByRole("button", { name: /^確認/ }), shown = lead.getByRole("region", { name: "遮蔽後的內容" });
  const open = async (id: string) => { await lead.goto(`${t.base}/candidates/${id}`); await askAi.click(); };
  /** 除了履歷欄位（那是原文，本來就看得到）以外，整頁的字。 */
  const words = () => main.innerText();

  // ---- 拿掉一部分：會送出的內容裡沒有，說得出幾處，不說是什麼 ----
  const some = await make(LONG);
  t.answer("resume", { follow_ups: [GOOD] });
  await open(some);
  await shown.waitFor();
  const text = await shown.innerText();
  for (const x of GONE) assert.ok(!text.includes(x), `會送出的內容裡還有「${x}」`);
  for (const x of ["駕照：普通小客車", JOBS[0]!, JOBS[11]!]) assert.ok(text.includes(x), `不該拿掉「${x}」`);
  const said = COUNT.exec(await words());
  assert.equal(Number(said?.[1] ?? said?.[2]), 4, "性別、年齡、婚姻、懷孕那一句，一共 4 處");
  // 拿掉的地方標得出位置：第一行一個，懷孕那一句一個；不能按回來
  const marks = shown.getByText("已拿掉", { exact: true }), boxes = shown.getByRole("checkbox");
  assert.equal(await marks.count(), 2);
  assert.equal(await shown.getByText("已拿掉").locator("input, button").count(), 0);
  const order = await shown.innerText();
  assert.ok(order.indexOf(JOBS[11]!) < order.lastIndexOf("已拿掉") && order.lastIndexOf("已拿掉") < order.indexOf("VeryLong"), "標在原本的位置");
  for (const x of ["67", "已婚", "懷孕"]) assert.ok(!(await words()).includes(x), `畫面說出了拿掉的內容：${x}`);
  // 話要誠實：會漏什麼、要人看；不能說成都拿掉了
  assert.match(await words(), /程式[^。]*漏[^。]*健康[^。]*年齡[^。]*外貌[^。]*含蓄[^。]*。[^。]*自己看/);
  assert.doesNotMatch(await words(), /(?:私事|個人事項)[^。，]{0,6}(?:都|全部?|完全)|(?:都|全部?|完全)[^。，]{0,8}(?:私事|個人事項)|保證|不用再看/);
  assert.equal(await lead.getByRole("textbox", { name: /^履歷/ }).inputValue(), LONG, "存著的履歷不改");
  await t.look(lead, "candidates-private");
  // ---- 逐句拿掉：一行裡的一句，用滑鼠或鍵盤，放得回來；狀態不只靠顏色 ----
  const subtle = shown.getByRole("checkbox", { name: "那幾年常跑醫院" });
  assert.equal(await subtle.count(), 1);
  assert.ok((await boxes.count()) > 14, "一句一格");
  for (const b of await boxes.all()) assert.ok(await b.isChecked(), "一開始都會送");
  const state = async () => [await subtle.isChecked(), /不送/.test(await subtle.locator("xpath=ancestor::label").innerText())];
  assert.deepEqual(await state(), [true, false]);
  await subtle.uncheck();
  assert.deepEqual(await state(), [false, true], "看得到「不送」兩個字");
  await main.getByRole("status").filter({ hasText: /1 ?段不送/ }).waitFor();
  await subtle.press("Space");
  assert.deepEqual(await state(), [true, false], "鍵盤放得回來");
  await subtle.press("Space");
  await t.look(lead, "candidates-pick");
  const later = shown.getByRole("checkbox", { name: "VeryLong" });
  await later.uncheck();
  // 說得出勾著是什麼意思、選擇不會一直留著；很長時用鍵盤直接到確認
  assert.equal(await subtle.evaluate((e) => document.getElementById(e.getAttribute("aria-describedby") ?? "")?.textContent), "勾著的會送給 AI。");
  assert.match(await words(), /重新整理或換頁後，要重新選/);
  await lead.getByRole("button", { name: "跳到確認" }).press("Enter");
  assert.ok(await confirm.evaluate((e) => e === document.activeElement), "焦點到確認按鈕");
  await later.scrollIntoViewIfNeeded();
  // 先不要送，再打開：同一份履歷，剛才的選擇還在
  await lead.getByRole("button", { name: "先不要送" }).click();
  await askAi.click();
  await shown.waitFor();
  assert.deepEqual([await subtle.isChecked(), await later.isChecked(), await boxes.first().isChecked()], [false, false, true]);
  // 最小的寬度：說明整句看得到，會送出的內容能捲到最後一行，按得到確認
  await lead.setViewportSize({ width: 320, height: 700 });
  const note = await main.getByText(COUNT).last().boundingBox();
  assert.ok(note && note.x >= 0 && note.x + note.width <= 320 && note.width > 200, "說明沒有超出畫面，也沒有被擠扁");
  for (const x of [...await shown.locator("label").all(), ...await marks.all()]) {
    const said = await x.boundingBox();
    assert.ok(said && said.x >= 0 && said.x + said.width <= 320, "一段都沒有超出畫面");
  }
  assert.ok(await shown.evaluate((e) => e.scrollWidth <= e.clientWidth), "框裡的長字要換行，不用左右捲");
  const target = await shown.locator("label").first().boundingBox();
  assert.ok(target && target.height >= 44, "手指按得到");
  await shown.evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await confirm.scrollIntoViewIfNeeded();
  const sent = lead.waitForRequest((r) => r.url().endsWith("/candidates/suggest"));
  t.answer("resume", undefined);
  await confirm.click();
  const { input } = JSON.parse((await sent).postData()!) as { input: Record<string, unknown> };
  assert.deepEqual(Object.keys(input).sort(), ["candidate", "mark", "seen", "skip"], "只送「哪幾段不送」，不送文字");
  assert.equal((input.skip as number[]).length, 2);
  // AI 失敗後再試：選擇還在，不會不小心送出去
  await main.getByRole("alert").filter({ hasText: /AI/ }).first().waitFor();
  await askAi.click();
  await shown.waitFor();
  assert.deepEqual([await subtle.isChecked(), await later.isChecked()], [false, false]);
  t.answer("resume", { follow_ups: [GOOD, { ask: "那幾年怎麼排班？", quote: "體力不如從前" }] });
  await confirm.click();
  await lead.waitForFunction((ask) => [...document.querySelectorAll("textarea")].some((e) => e.value === ask), GOOD.ask);
  await main.getByRole("status").filter({ hasText: "另外拿掉 1 條" }).waitFor(); // 引用了不送的那一句
  assert.ok(!(await Promise.all((await lead.getByRole("textbox", { name: /^追問/ }).all()).map((x) => x.inputValue()))).includes("那幾年怎麼排班？"));
  assert.equal(await lead.getByRole("textbox", { name: /^履歷/ }).inputValue(), LONG, "拿掉之後，存著的履歷還是沒變");
  await lead.setViewportSize({ width: 1366, height: 800 });

  // ---- 沒有拿掉：不說拿掉 ----
  await open(await make(JOBS.join("\n")));
  await shown.waitFor();
  assert.equal((await shown.innerText()).replace(/\s/g, ""), JOBS.join("").replace(/\s/g, ""));
  assert.equal(await marks.count(), 0);
  // 全部設成不送：說得出原因，沒有送出
  for (const b of await boxes.all()) await b.uncheck();
  await confirm.click();
  await main.getByRole("alert").filter({ hasText: /不送/ }).first().waitFor();
  await t.look(lead, "candidates-pick-all");
  await askAi.click();
  await shown.waitFor();
  assert.doesNotMatch(await words(), COUNT);

  // ---- 全部拿掉：說得出原因，沒有東西可以確認；自己寫追問照樣可以 ----
  await open(await make("姓名：林測試\n性別：女\n已婚，育有兩個孩子。"));
  const why = main.getByRole("alert").filter({ hasText: /個人事項|私人事項|私事/ }).first();
  await why.waitFor();
  assert.doesNotMatch(await why.innerText(), /已婚|孩子|女/);
  assert.deepEqual([await confirm.count(), await shown.count()], [0, 0]);
  await t.look(lead, "candidates-private-none");
  await lead.getByRole("textbox", { name: /^追問/ }).first().fill("自己寫的追問");
  await lead.getByRole("button", { name: /^儲存追問/ }).click();
  await lead.getByRole("status").filter({ hasText: "追問已儲存" }).waitFor();
}
export default strict(privacy);
