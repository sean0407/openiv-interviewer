// 履歷裡的私事送出前就拿掉（CONTRACT.md「履歷裡的私事」）：負責人看得到會送出的內容與拿掉幾處，看不到是什麼；全部拿掉時說得出原因，不能送。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { strict } from "../pages-strict.ts";
import { openJob } from "./candidates.ts";

const JOBS = Array.from({ length: 12 }, (_, i) => `${2010 + i} 年在第 ${i + 1} 家門市（虛構）擔任儲備幹部，負責排班、訂貨、盤點與新人訓練，並把報廢金額降低 ${i + 3}%。`);
const LONG = ["姓名：林測試　性別：女　年齡：34　婚姻：已婚　駕照：普通小客車", "把盤點誤差從 3% 降到 0.5%。", ...JOBS, "2020 年因懷孕離職。", "VeryLongEnglishToolNameWithoutAnySpaces".repeat(4)].join("\n");
const GONE = ["性別", "34", "已婚", "懷孕"];
const COUNT = /(?:拿掉|略過|移除|沒有送|不會送)[^。\n]{0,30}?(\d+) ?處|(\d+) ?處[^。\n]{0,40}(?:拿掉|略過|移除|沒有送|不會送)/;
const GOOD = { ask: "盤點誤差是用什麼做法降下來的？", quote: "把盤點誤差從 3% 降到 0.5%" };

async function privacy(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8), mail = `lead.${tag}@private.test`;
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
  for (const x of ["34", "已婚", "懷孕"]) assert.ok(!(await words()).includes(x), `畫面說出了拿掉的內容：${x}`);
  assert.match(await words(), /程式可能會漏/);
  assert.equal(await lead.getByRole("textbox", { name: /^履歷/ }).inputValue(), LONG, "存著的履歷不改");
  await t.look(lead, "candidates-private");
  // 最小的寬度：說明整句看得到，會送出的內容能捲到最後一行，按得到確認
  await lead.setViewportSize({ width: 320, height: 700 });
  const note = await main.getByText(COUNT).last().boundingBox();
  assert.ok(note && note.x >= 0 && note.x + note.width <= 320 && note.width > 200, "說明沒有超出畫面，也沒有被擠扁");
  await shown.evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await confirm.scrollIntoViewIfNeeded();
  await confirm.click();
  await lead.waitForFunction((ask) => [...document.querySelectorAll("textarea")].some((e) => e.value === ask), GOOD.ask);
  await lead.setViewportSize({ width: 1366, height: 800 });

  // ---- 沒有拿掉：不說拿掉 ----
  await open(await make(JOBS.join("\n")));
  await shown.waitFor();
  assert.equal(await shown.innerText(), JOBS.join("\n"));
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
