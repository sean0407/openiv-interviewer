// tests/pages/jobs-*.ts 共用。放在 tests/ 是因為 tests/pages/ 底下的每個檔案都會被當成測試執行。
//
// 畫面要有的名稱（螢幕閱讀器也靠這些）。只靠角色與名稱找，不管版面怎麼排：
//   按鈕「用 AI 產生…」「新增能力」「儲存草稿」「定案」「開新版本」
//   每項能力是一個群組（fieldset 或 role=group），名稱以「能力 1」「能力 2」開頭，照順序編號。裡面有：
//     欄位「能力名稱」「說明」「題目 1」…「題目 5」「1 分」…「5 分」
//     按鈕「增加題目」「刪除題目 1」…「上移」「下移」「刪除能力」
//   能力和職缺內容可以收合：能力群組裡有 aria-expanded 的按鈕；職缺內容是 <details>（或 aria-expanded 的按鈕），名稱以「職缺內容」開頭。ready() 與 count() 會先全部展開，檢查才找得到欄位；一打開是收是合由 tests/pages/screens-job.ts 檢查
//   結果訊息用 role=status（成功）與 role=alert（失敗），和其他表單一樣。提醒用 role=note。
//   換掉內容、刪除或定案前要再確認時，用瀏覽器的 confirm 或 <dialog>，確認鈕名稱以「確定」開頭。
//   等 AI 時用 components/ask.tsx 的 useAsk 與 AskNote：「取消」「改用 AI 的版本」「保留我的」。AI 的草稿只填進欄位，按「儲存草稿」才存。
//   草稿是照舊的職缺內容寫的時候（outdated），用 role=note 或 role=status 提示，句子裡有「職缺內容」。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, renameSync, writeFileSync, writeSync } from "node:fs";
import type { Locator, Page } from "playwright";
import type { Reply, Skill } from "../core/standards.ts";
import type { Pages } from "../scripts/pages-kit.ts";

export const NAMES = ["顧客應對與客訴處理", "排班與人力調度", "庫存盤點與損耗控管", "帶領與培養團隊成員", "營運數字判讀與改善", "跨部門溝通與活動執行"];
export const LONG = "請以最近一年內親自處理過的案例說明當時的情況、你負責的範圍、採取的做法與取捨，以及最後的結果。";
export const skill = (i: number, questions: number, pad = ""): Skill => ({
  name: NAMES[i]! + (pad && "（含尖峰時段與連續假期的臨時應變能力）"), description: `能在忙碌時段做好${NAMES[i]}。${pad}`,
  questions: Array.from({ length: questions }, (_, k) => `第 ${k + 1} 個情境：說明你怎麼處理${NAMES[i]}。${pad}`),
  levels: ["說不出實例", "有實例但沒有做法", "有做法但沒有結果", "有做法也有結果", "能說明取捨並改善流程"].map((l) => l + (pad && `。${pad}`))
});
export const reply = (count = 4, questions = 2, pad = ""): Reply => ({ skills: Array.from({ length: count }, (_, i) => skill(i, questions, pad)) });

export const button = (at: Page | Locator, name: string) => at.getByRole("button", { name: new RegExp(`^${name}`) });
export const group = (page: Page, n: number) => page.getByRole("group", { name: new RegExp(`^能力 ${n}(?!\\d)`) });
/** <label> 包住 <textarea> 時，標籤文字後面會接著欄位內容，所以只比對開頭 */
export const field = (at: Locator, name: string) => at.getByLabel(new RegExp(`^${name}(?!\\d)`));
/** 畫面要求再確認就按確定；用瀏覽器 confirm 的由 dialog 事件處理 */
export const confirm = (page: Page) => button(page.getByRole("dialog"), "確定").click({ timeout: 700 }).catch(() => {});
export const press = async (page: Page, b: Locator) => { await b.click(); await confirm(page); };
/** 等網頁程式接手再打字：接手的那一刻會清掉選取，fill() 剛好夾在中間時，新的字會插在舊的前面 */
export const ready = async (page: Page) => {
  await page.waitForFunction(() => [...document.querySelectorAll("textarea")].every((e) => Object.keys(e).some((k) => k.startsWith("__reactFiber"))));
  await unfold(page);
};
/** 職缺頁上收著的職缺內容；沒有收合這回事，或已經展開，就找不到。 */
export const foldedJob = (page: Page) => page.locator("main details:not([open]) > summary").filter({ hasText: /^\s*職缺內容/ }).or(page.locator("main").getByRole("button", { name: /^職缺內容/, expanded: false }));
/** 把收著的職缺內容和每一項能力都展開；沒有收著的就什麼都不做。 */
export async function unfold(page: Page) {
  if (await foldedJob(page).count()) { await foldedJob(page).click(); await foldedJob(page).waitFor({ state: "detached" }); }
  for (let n = 1; await group(page, n).count(); n++) {
    const closed = group(page, n).getByRole("button", { expanded: false });
    if (await closed.count()) { await closed.click(); await closed.waitFor({ state: "detached" }); }
  }
}
export const count = async (page: Page, n: number) => {
  await group(page, n).waitFor();
  await group(page, n + 1).waitFor({ state: "detached" });
  await ready(page);
};
export const said = (at: Page, role: "status" | "alert") => at.getByRole(role).filter({ hasText: /\S/ }).first();
export async function newJob(t: Pages, page: Page, title: string) {
  await page.goto(`${t.base}/jobs/new`);
  await page.getByLabel("職缺名稱").fill(title);
  await page.getByLabel("職缺內容").fill("負責門市營運、排班與庫存，帶領 8 人團隊。");
  await button(page, "建立職缺").click();
  await page.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
  return page.url();
}
export const versions = (t: Pages, url: string) =>
  t.db(`select s.version, s.status, count(k.id)::int as n, array_agg(k.name order by k.position) as names from iv.standards s left join iv.skills k on k.standard_id = s.id
    where s.job_id = $1 group by s.id order by s.version`, [url.split("/").pop()]);
/** 按「儲存草稿」並等到資料庫真的有這個名稱：畫面上可能還留著上一次的成功訊息 */
export async function save(t: Pages, page: Page, url: string, name: string) {
  await button(page, "儲存草稿").click();
  for (let i = 0; !(await versions(t, url)).at(-1)?.names.includes(name); i++) {
    assert.ok(i < 100, `沒有存到「${name}」`);
    await page.waitForTimeout(100);
  }
}

/**
 * 讓 AI 替身停住，等我們叫它回答。把 IV_FAKE_AI 那個檔換成具名管道：網站讀它時會停在那裡，和模型還沒回覆一樣。
 * asked() 等到網站真的在問 AI；reply() 才讓它拿到回覆。每次用完一定要 reply，不然網站的讀檔會一直占著。
 */
export function hold() {
  const file = process.env.IV_FAKE_AI;
  assert.ok(file, "要由 npm run test:pages 執行");
  const pipe = `${file}.pipe`;
  execFileSync("mkfifo", [pipe]);
  renameSync(pipe, file);
  let fd = -1;
  return {
    async asked() {
      for (let i = 0; fd < 0; i++) {
        try {
          fd = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK); // 還沒有人在讀就會失敗
        } catch (e) {
          assert.ok(i < 200, `沒有問 AI：${(e as { code?: string }).code}`);
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      // 之後再問的不停住，也讓 answer() 能照常讀寫這個檔
      writeFileSync(`${file}.next`, "{}");
      renameSync(`${file}.next`, file);
    },
    reply(value: Reply) {
      writeSync(fd, JSON.stringify({ standard: value }));
      closeSync(fd);
    }
  };
}
