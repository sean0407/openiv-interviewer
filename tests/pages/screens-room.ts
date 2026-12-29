// 收音畫面的樣子（真瀏覽器、live.ts 的假 App）。會做什麼由 live.ts、live-call.ts、live-stop.ts 檢查，這裡只看畫面。
//
// 畫面的約定（其他排版不限）：
//   按鈕「停止收音」     紅底、有方塊圖示，和藍色的「現在誰在說話」分得出來；收尾中停用、變淡。每頁最上面那一條（region「收音」）同一個樣子
//   還沒講完的句子       灰字、虛線左框，旁邊有「正在聽…」；都在 aria-live=off 裡。講完就換成正常深色，「正在聽…」消失
//   逐字稿的字           至少 18px，時間維持小字
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { strict } from "../pages-strict.ts";
import { apart, icon, none, paint, readable, rgb, steps, tabTo, type RGB } from "../screens-kit.ts";
import { openJob } from "./candidates.ts";
import { BRIDGE } from "./live.ts";

const HEARING = "正在聽…", SCHEMES = ["light", "dark"] as const;
const LONG = "這一句特別長，中間沒有停下來，應徵者一口氣說完整個專案的來龍去脈以及每一個人負責的部分，".repeat(3) + "Averyveryverylongwordwithoutanyspaceswhatsoever".repeat(2);
const push = (page: Page, more: object) => page.evaluate((m) => (window as unknown as { app: { push: (m: object) => void } }).app.push(m), more);
const say = (text: string, start_ms: number, speaker = "candidate") => ({ client_id: randomUUID(), speaker, text, start_ms, end_ms: start_ms + 900, saved: true });
const red = ([r, g, b]: RGB) => r - Math.max(g, b) >= 40, blue = ([r, , b]: RGB) => b - r >= 40;

async function room(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8), mail = `lead.${tag}@room.test`, { step, done } = steps();
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `壬公司 ${tag}`, [{ email: `admin.${tag}@room.test`, name: "壬管理員", admin: true }, { email: mail, name: "壬負責人", hire: true }]);
  const job = await openJob(t, tenant, ids[1]!, `收音 ${tag}`), own = { tenant_id: tenant };
  const standard = (await f.add("standards", { ...own, job_id: job, version: 1 })).id as string;
  for (let position = 1; position <= 4; position++) await f.add("skills", { ...own, standard_id: standard, name: "能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position });
  await t.db("update iv.standards set status = 'final' where id = $1", [standard]);
  await f.add("quota_ledger", { ...own, kind: "trial", amount: 5 });
  const notice = await f.notice(tenant), candidate = await f.candidate(tenant, job, "收音測試");
  await f.link(tenant, candidate, notice);
  await f.consent(tenant, candidate, notice, "transcript");
  await f.add("assignments", { ...own, candidate_id: candidate, account_id: ids[1] });
  const id = (await f.add("interviews", { ...own, candidate_id: candidate, standard_id: standard, mode: "room" })).id as string;

  const signed = await t.as(mail);
  /** 每一段自己開一頁，前一段沒過也不影響。state：App 一開始的狀態。 */
  const on = async (path: string, state: object, run: (page: Page) => Promise<void>) => {
    const page = await signed.context().newPage();
    try {
      await page.setViewportSize({ width: 1100, height: 760 });
      await page.addInitScript(`${BRIDGE};Object.assign(window.app.state, ${JSON.stringify({ seq: 5, interview: id, ...state })})`);
      await page.goto(t.base + path);
      await page.locator("h1").waitFor();
      await run(page);
    } finally { await page.close(); }
  };
  const here = `/interviews/${id}`, listening = { phase: "listening" };
  const button = (at: Page | Locator, name: string) => at.getByRole("button", { name, exact: true }), log = (page: Page) => page.getByRole("log", { name: "逐字稿" });
  const speaker = (page: Page, name: RegExp) => page.getByRole("group", { name: "現在誰在說話" }).getByRole("button", { name });

  /** 「停止收音」：紅底、有方塊、字讀得清楚；滑鼠移上去也是。回傳各配色的底色。 */
  const stop = async (page: Page, at: Page | Locator) => {
    const b = button(at, "停止收音"), wrong: string[] = [], fills: RGB[] = [];
    await b.waitFor();
    for (const scheme of SCHEMES) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const how of ["", "滑鼠移上去"]) {
        if (how) await b.hover();
        else await page.mouse.move(0, 0);
        const p = await paint(b);
        if (!how) fills.push(p.back);
        try { readable(p, `${scheme} ${how}「停止收音」`); } catch (e) { wrong.push((e as Error).message); }
        if (!red(p.back)) wrong.push(`${scheme} ${how}「停止收音」的底色是 ${rgb(p.back)}，不是紅色`);
      }
      await page.mouse.move(0, 0);
      const i = await icon(b, "停止收音");
      if (!i) wrong.push(`${scheme}「停止收音」只有字，沒有圖示`);
      else if (Math.min(i.width, i.height) < 6 || i.width / i.height > 1.4 || i.height / i.width > 1.4) wrong.push(`${scheme}「停止收音」的圖示 ${i.width.toFixed(0)}x${i.height.toFixed(0)}，看不出是方塊`);
    }
    await page.emulateMedia({ colorScheme: "light" });
    none(wrong);
    return fills;
  };

  await step("停止 1 「停止收音」是紅底、有方塊圖示，淺色深色都讀得清楚", () => on(here, listening, async (page) => { await stop(page, page); }));

  await step("停止 2 和選中的說話者底色明顯不同；選中的說話者是藍色", () => on(here, listening, async (page) => {
    await speaker(page, /應徵者/).click();
    await page.locator('[aria-pressed="true"]', { hasText: "應徵者" }).waitFor();
    await page.mouse.move(0, 0);
    const wrong: string[] = [];
    for (const scheme of SCHEMES) {
      await page.emulateMedia({ colorScheme: scheme });
      const [s, w] = [await paint(button(page, "停止收音")), await paint(speaker(page, /應徵者/))];
      assert.ok(blue(w.back), `${scheme} 選中的說話者是 ${rgb(w.back)}，不是藍色`);
      readable(w, `${scheme} 選中的說話者`);
      if (apart(s.back, w.back) < 100) wrong.push(`${scheme}「停止收音」${rgb(s.back)} 和選中的說話者 ${rgb(w.back)} 分不出來`);
    }
    none(wrong);
  }));

  await step("停止 3 正在收尾：停用，而且變淡", () => on(here, listening, async (page) => {
    const b = button(page, "停止收音"), before: RGB[] = [];
    await b.waitFor();
    await page.mouse.move(0, 0);
    for (const scheme of SCHEMES) { await page.emulateMedia({ colorScheme: scheme }); before.push((await paint(b)).back); }
    await push(page, { phase: "stopping" });
    await page.getByText("正在收尾").first().waitFor();
    assert.ok(await b.isDisabled(), "收尾中還能按");
    for (const [i, scheme] of SCHEMES.entries()) {
      await page.emulateMedia({ colorScheme: scheme });
      const now = await paint(b), around = (await paint(b.locator(".."))).back;
      assert.ok(apart(now.back, around) < apart(before[i]!, around) - 20, `${scheme} 停用時沒有變淡：${rgb(before[i]!)} → ${rgb(now.back)}`);
    }
  }));

  await step("停止 4 只用鍵盤走得到「停止收音」，焦點看得到", () => on(here, listening, async (page) => {
    await button(page, "停止收音").waitFor();
    for (const scheme of SCHEMES) { await page.emulateMedia({ colorScheme: scheme }); await tabTo(page, button(page, "停止收音"), `停止收音（${scheme}）`); }
  }));

  await step("停止 5 「開始收音」還是藍色主按鈕", () => on(here, { phase: "idle" }, async (page) => {
    const b = button(page, "開始收音");
    await b.waitFor();
    await page.mouse.move(0, 0);
    for (const scheme of SCHEMES) {
      await page.emulateMedia({ colorScheme: scheme });
      const p = await paint(b);
      assert.ok(blue(p.back), `${scheme}「開始收音」是 ${rgb(p.back)}，不是藍色`);
      readable(p, `${scheme}「開始收音」`);
    }
  }));

  await step("最上面那條 1 「停止收音」同一個樣子，鍵盤也走得到", () => on("/", listening, async (page) => {
    const bar = page.getByRole("region", { name: "收音", exact: true });
    await button(bar, "停止收音").waitFor();
    assert.equal(await button(page, "停止收音").count(), 1);
    await tabTo(page, button(bar, "停止收音"), "最上面的停止收音");
    const fills = await stop(page, bar);
    await on(here, listening, async (other) => {
      await button(other, "停止收音").waitFor();
      await other.mouse.move(0, 0);
      for (const [i, scheme] of SCHEMES.entries()) {
        await other.emulateMedia({ colorScheme: scheme });
        const { back } = await paint(button(other, "停止收音"));
        assert.ok(apart(back, fills[i]!) < 12, `${scheme} 最上面那條是 ${rgb(fills[i]!)}，面試頁是 ${rgb(back)}`);
      }
    });
  }));

  /** 畫面上每一處「正在聽…」，寫在字裡或 ::before、::after 都算。live：離它最近的 aria-live。 */
  const hearing = async (page: Page) => {
    const out: { at: Locator; pseudo: string | null; live: string | null; inLog: boolean }[] = [], all = page.locator("body *");
    const found = await all.evaluateAll((l, text) => l.flatMap((e, i) => {
      if (!e.checkVisibility()) return [];
      const own = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(""), more = { i, live: e.closest("[aria-live]")?.getAttribute("aria-live") ?? null, inLog: !!e.closest('[role="log"]') };
      return [[null, own] as const, ...["::before", "::after"].map((p) => [p, getComputedStyle(e, p).content] as const)].filter(([, s]) => s.includes(text)).map(([pseudo]) => ({ ...more, pseudo }));
    }), HEARING);
    for (const { i, ...more } of found) out.push({ at: all.nth(i), ...more });
    return out;
  };
  /** 等 React 換好：條件成立才繼續，不等固定的時間。 */
  const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; !(await ok()); i++) { assert.ok(i < 80, `等不到：${what}`); await new Promise((r) => setTimeout(r, 100)); } };
  /** 還沒講完的那一句：灰、讀得清楚、和定稿的不一樣。 */
  const grey = async (page: Page, partial: Locator, final: Locator) => {
    const wrong: string[] = [];
    for (const scheme of SCHEMES) {
      await page.emulateMedia({ colorScheme: scheme });
      const [p, l, h] = [await paint(partial), await paint(final), await paint(page.locator("h1"))];
      assert.ok(apart(l.text, h.text) < 8, `${scheme} 定稿的句子 ${rgb(l.text)} 不是正常的字色 ${rgb(h.text)}`);
      try { readable(p, `${scheme} 還沒講完的句子`); } catch (e) { wrong.push((e as Error).message); }
      if (apart(p.text, l.text) < 40) wrong.push(`${scheme} 還沒講完的 ${rgb(p.text)} 和定稿的 ${rgb(l.text)} 分不出來`);
      else if (p.ratio >= l.ratio || Math.max(...p.text) - Math.min(...p.text) > 45) wrong.push(`${scheme} 還沒講完的 ${rgb(p.text)} 不是比較淡的灰色`);
    }
    await page.emulateMedia({ colorScheme: "light" });
    none(wrong);
  };
  /** 句子自己或包著它的那一層（逐字稿以內）有虛線左框。 */
  const dashed = (partial: Locator) => partial.evaluate((e) => {
    for (let x: Element | null = e; x && x.getAttribute("role") !== "log"; x = x.parentElement) { const s = getComputedStyle(x); if (s.borderLeftStyle === "dashed" && parseFloat(s.borderLeftWidth) >= 1) return true; }
    return false;
  });
  const quiet = (at: Locator) => at.evaluate((e) => e.closest("[aria-live]")?.getAttribute("aria-live") ?? null);
  const done1 = say("我帶過八個人的團隊", 0), partial = "然後我們把盤點";

  await step("句子 1 還沒講完的：原本的字不變，不會一直被唸；定稿後換成那一句", () => on(here, { ...listening, lines: [done1], partial }, async (page) => {
    await log(page).getByText(partial).waitFor();
    assert.equal(await quiet(log(page).getByText(partial)), "off", "還沒講完的字要在 aria-live=off 裡");
    await push(page, { partial: "", lines: [say("然後我們把盤點誤差降下來", 2000)] });
    await log(page).getByText("然後我們把盤點誤差降下來").waitFor();
    assert.equal(await log(page).getByText(partial, { exact: true }).count(), 0);
    assert.equal(await quiet(log(page).getByText("然後我們把盤點誤差降下來")), null, "定稿的句子要讓螢幕閱讀器唸得到");
  }));
  await step("句子 2 還沒講完的是灰字，讀得清楚，和定稿的不同色", () => on(here, { ...listening, lines: [done1], partial }, async (page) => {
    await log(page).getByText(partial).waitFor();
    await grey(page, log(page).getByText(partial), log(page).getByText(done1.text));
  }));
  await step("句子 3 還沒講完的有虛線左框，定稿的沒有", () => on(here, { ...listening, lines: [done1], partial }, async (page) => {
    await log(page).getByText(partial).waitFor();
    assert.equal(await dashed(log(page).getByText(done1.text)), false, "定稿的不該有虛線");
    assert.ok(await dashed(log(page).getByText(partial)), "還沒講完的句子沒有虛線左框");
  }));
  await step("句子 4 「正在聽…」：講的時候有、不會被唸、讀得清楚；定稿後消失，再講又有", () => on(here, { ...listening, lines: [done1] }, async (page) => {
    await log(page).getByText(done1.text).waitFor();
    assert.equal((await hearing(page)).length, 0, "沒有人在講，不該有「正在聽…」");
    for (const n of [1, 2]) {
      await push(page, { partial: `第 ${n} 次說到一半` });
      await log(page).getByText(`第 ${n} 次說到一半`).waitFor();
      const seen = await hearing(page);
      assert.ok(seen.length === 1, `正在講的句子旁邊要剛好有一處「${HEARING}」，現在有 ${seen.length} 處`);
      assert.deepEqual([seen[0]!.live, seen[0]!.inLog], ["off", true], `「${HEARING}」要在逐字稿裡、在 aria-live=off 裡`);
      for (const scheme of SCHEMES) { await page.emulateMedia({ colorScheme: scheme }); readable(await paint(seen[0]!.at, seen[0]!.pseudo), `${scheme}「${HEARING}」`); }
      await push(page, { partial: "", lines: [say(`第 ${n} 次說完了`, n * 2000)] });
      await log(page).getByText(`第 ${n} 次說完了`).waitFor();
      await until(`定稿後「${HEARING}」消失`, async () => (await hearing(page)).length === 0);
    }
  }));
  await step("句子 5 停止收音後沒有「正在聽…」", () => on(here, { ...listening, lines: [done1], partial }, async (page) => {
    await log(page).getByText(partial).waitFor();
    await push(page, { phase: "idle", partial: "" });
    await button(page, "開始收音").waitFor();
    await until(`停止後「${HEARING}」消失`, async () => (await hearing(page)).length === 0);
  }));

  const both = [{ speaker: "candidate", text: "應徵者說到一半" }, { speaker: "interviewer", text: "面試官也說到一半" }];
  const call = { ...listening, way: "call", sides: { candidate: "ok", interviewer: "ok" }, lines: [done1], partials: both };
  await step("線上會議 1 兩個人同時在講：字都在，都不會一直被唸", () => on(here, call, async (page) => {
    for (const p of both) { await log(page).getByText(p.text).waitFor(); assert.equal(await quiet(log(page).getByText(p.text)), "off", p.text); }
    assert.equal(await speaker(page, /./).count(), 0, "線上會議不用選誰在說話");
  }));
  await step("線上會議 2 兩句都是灰字、虛線左框，有「正在聽…」；都講完才消失", () => on(here, call, async (page) => {
    const wrong: string[] = [];
    for (const p of both) {
      const at = log(page).getByText(p.text);
      await at.waitFor();
      try { await grey(page, at, log(page).getByText(done1.text)); } catch (e) { wrong.push(`${p.text}：${(e as Error).message}`); }
      if (!(await dashed(at))) wrong.push(`${p.text}：沒有虛線左框`);
    }
    const seen = await hearing(page);
    if (!seen.length) wrong.push(`沒有「${HEARING}」`);
    if (seen.some((s) => s.live !== "off" || !s.inLog)) wrong.push(`「${HEARING}」要在逐字稿裡、在 aria-live=off 裡`);
    none(wrong);
    await push(page, { partials: both.slice(1), lines: [say("應徵者說完了", 3000)] });
    await log(page).getByText("應徵者說完了").waitFor();
    assert.ok((await hearing(page)).length > 0, `還有人在講，「${HEARING}」就不見了`);
    await push(page, { partials: [], lines: [say("面試官也說完了", 4000, "interviewer")] });
    await log(page).getByText("面試官也說完了").waitFor();
    await until(`都講完後「${HEARING}」消失`, async () => (await hearing(page)).length === 0);
  }));
  await step("線上會議 3 「停止收音」同一個樣子", () => on(here, call, async (page) => { await stop(page, page); }));

  await step("字級：桌面和手機的逐字稿都至少 18px，時間是小字", () => on(here, { ...listening, lines: [done1], partial }, async (page) => {
    await log(page).getByText(partial).waitFor();
    const wrong: string[] = [];
    for (const width of [320, 375, 1366]) {
      await page.setViewportSize({ width, height: 760 });
      for (const text of [done1.text, partial]) { const { size } = await paint(log(page).getByText(text)); if (size < 18) wrong.push(`${width} 寬「${text}」只有 ${size}px`); }
      const { size } = await paint(log(page).getByText("0:00", { exact: true }));
      assert.ok(size < 16, `${width} 寬時間 ${size}px，要維持小字`);
    }
    none(wrong);
  }));

  const lines = [say("請先介紹一下自己", 0, "interviewer"), done1, say(LONG, 5000), say("這句不確定是誰說的", 9000, "unknown")];
  await step("版面", async () => {
    await on(here, { ...listening, speaking: "candidate", lines, partial: LONG }, async (page) => {
      await log(page).getByText("這句不確定是誰說的").waitFor();
      for (const dark of [false, true]) await t.look(page, "screens-room", dark);
    });
    await on(here, { ...call, lines, partials: [{ speaker: "candidate", text: LONG }, both[1]] }, async (page) => {
      await log(page).getByText(both[1]!.text).waitFor();
      for (const dark of [false, true]) await t.look(page, "screens-room-call", dark);
    });
    await on("/", listening, async (page) => {
      await button(page, "停止收音").waitFor();
      for (const dark of [false, true]) await t.look(page, "screens-room-bar", dark);
    });
  });
  done();
}
export default strict(room);
