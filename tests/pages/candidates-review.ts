// 獨立審查後補的畫面檢查。用自己的公司，不影響別的測試檔；每一項各自跑完再一起報，看得出壞了哪幾項。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { openJob } from "./candidates.ts";
import { strict } from "../pages-strict.ts";

const RESUME = "2019-2023 星河超商（虛構）店長，帶領 8 人團隊，把盤點誤差從 3% 降到 0.5%。\n2023 年起負責 6 家店。";
const GOOD = { ask: "盤點誤差是用什麼做法降下來的？", quote: "把盤點誤差從 3% 降到 0.5%" };
const alert = (page: Page, has: RegExp) => page.getByRole("alert").filter({ hasText: has }).first().waitFor({ timeout: 8000 });
const idle = (page: Page) => page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
/** 按下送出後把請求停住，做完 during 再放行，等到存好。 */
async function during(page: Page, send: () => Promise<void>, act: () => Promise<void>) {
  let open = () => {}, caught = () => {};
  const gate = new Promise<void>((ok) => { open = ok; }), held = new Promise<void>((ok) => { caught = ok; });
  const url = /./;
  await page.route(url, async (r) => {
    if (r.request().method() !== "POST" || !r.request().headers()["next-action"]) return r.fallback();
    caught();
    await gate;
    await r.continue();
  });
  try {
    await send();
    await held;
    await act();
  } finally {
    open();
  }
  await idle(page);
  await page.unroute(url);
}

async function review(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8);
  const mail = (who: string) => `${who}.${tag}@review.test`;
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `丁公司 ${tag}`, [
    { email: mail("admin"), name: "丁管理員", admin: true }, { email: mail("lead"), name: "丁負責人", hire: true }, { email: mail("iv"), name: "丁面試官" }
  ]);
  const job = await openJob(t, tenant, ids[1]!, `審查 ${tag}`);
  const notice = await f.notice(tenant, "第一版告知");
  const make = async (name = "林測試", email = "lin.test@example.com") => {
    const id = await f.candidate(tenant, job, name, email);
    await f.resume(tenant, id, RESUME);
    await f.link(tenant, id, notice); // 沒發過連結，同意就不算數
    await f.consent(tenant, id, notice, "ai_score");
    return id;
  };
  const lead = await t.as(mail("lead")), admin = await t.as(mail("admin")), iv = await t.as(mail("iv"));
  for (const p of [lead, admin, iv]) p.on("dialog", (d) => void d.accept());
  const to = (page: Page, id: string) => page.goto(`${t.base}/candidates/${id}`);
  const follow = async (id: string) => ((await t.db("select follow_ups from iv.resumes where candidate_id = $1", [id]))[0]!.follow_ups as { ask: string }[]).map((x) => x.ask);

  const failed: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => {
    try { await run(); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").filter((x) => x.trim()).slice(0, 8).join(" ").slice(0, 600)}（${/candidates-review\.ts:\d+/.exec(String((e as Error).stack))?.[0]}）`); }
  };

  await step("1 撤回後，看得出哪幾格是 AI 草稿，刪掉就能存", async () => {
    const id = await make();
    t.answer("resume", { follow_ups: [GOOD] });
    await to(lead, id);
    await lead.getByRole("button", { name: /^請 ?AI/ }).click();
    await lead.getByRole("button", { name: /^確認/ }).click();
    const asks = lead.getByRole("textbox", { name: /^追問/ });
    await lead.waitForFunction((a) => [...document.querySelectorAll("textarea")].some((e) => e.value === a), GOOD.ask);
    await asks.last().fill("自己寫的追問");
    await f.consent(tenant, id, notice, "ai_score", false);
    await lead.getByRole("button", { name: /^儲存追問/ }).click();
    await alert(lead, /刪掉標著「AI 草稿」的格子，就能存/);
    await t.look(lead, "candidates-review-draft");
    const drop = lead.getByRole("button", { name: /刪掉.*AI 草稿/ });
    assert.equal(await drop.count(), 1, "只有 AI 那一格有標示");
    await drop.click();
    await lead.getByRole("button", { name: /^儲存追問/ }).click();
    await lead.getByRole("status").filter({ hasText: "追問已儲存" }).waitFor({ timeout: 8000 });
    assert.deepEqual(await follow(id), ["自己寫的追問"]);
  });

  await step("AI 提到個人事項：說拿掉幾條；全部都是就說原因，寫好的字還在", async () => {
    const id = await make(), bad = { ask: "你結婚了嗎？", quote: GOOD.quote };
    const go = async () => {
      await lead.getByRole("button", { name: /^請 ?AI/ }).click();
      await lead.getByRole("button", { name: /^確認/ }).click();
    };
    const first = lead.getByRole("textbox", { name: /^追問/ }).first();
    await to(lead, id);
    await first.fill("自己寫的追問");
    t.answer("resume", { follow_ups: [bad] });
    await go();
    await alert(lead, /問到應徵者個人事項的，面試不該問/);
    await t.look(lead, "candidates-review-unfair");
    assert.equal(await first.inputValue(), "自己寫的追問");
    t.answer("resume", { follow_ups: [bad, GOOD] });
    await go();
    await lead.getByRole("status").filter({ hasText: "另外拿掉 1 條" }).waitFor({ timeout: 8000 });
    assert.equal(await first.inputValue(), GOOD.ask);
    await t.look(lead, "candidates-review-dropped");
  });

  await step("2 應徵者頁說明連結到期或失效後要寄信到哪裡", async () => {
    const { token } = await f.link(tenant, await make(), notice);
    const page = await (await t.browser.newContext()).newPage();
    await page.goto(`${t.base}/c/${token}`);
    const says = /連結到期或失效後，請寄信到 ?hr@example\.com/;
    assert.match(await page.locator("main").innerText(), says);
    await page.locator("input[name=transcript]").check();
    await page.getByRole("button", { name: /^送出/ }).click();
    await page.getByRole("status").filter({ hasText: says }).waitFor({ timeout: 8000 });
    await t.look(page, "candidates-review-visit");
  });

  await step("3 別人先回覆：自己打到一半的字還在，也不會蓋掉別人的", async () => {
    const id = await make();
    const ask = async (body: string) => (await f.add("requests", { tenant_id: tenant, candidate_id: id, kind: "correct", body })).id as string;
    const one = await ask("第一筆要求"), two = await ask("第二筆要求");
    await to(lead, id);
    const item = (body: string) => lead.locator("li").filter({ hasText: body });
    await item("第一筆要求").getByRole("textbox").fill("打到一半的回覆");
    await t.db("update iv.requests set result = '別人先回覆的', handled_by = $2 where id = $1", [one, ids[1]]);
    // 回覆另一筆，整頁的資料會更新
    await item("第二筆要求").getByRole("textbox").fill("第二筆處理好了");
    await item("第二筆要求").getByRole("button", { name: /^回覆/ }).click();
    await item("第一筆要求").locator("p", { hasText: "別人先回覆的" }).waitFor({ timeout: 8000 });
    await idle(lead);
    assert.equal((await t.db("select result from iv.requests where id = $1", [two]))[0]!.result, "第二筆處理好了");
    assert.equal(await item("第一筆要求").getByRole("textbox").inputValue({ timeout: 3000 }), "打到一半的回覆");
    await t.look(lead, "candidates-review-reply");
    await item("第一筆要求").getByRole("button", { name: /^回覆/ }).click();
    await alert(lead, /剛被別人改過/);
    assert.equal((await t.db("select result from iv.requests where id = $1", [one]))[0]!.result, "別人先回覆的");
    assert.equal(await item("第一筆要求").getByRole("textbox").inputValue(), "打到一半的回覆");
  });

  await step("3 告知頁：舊分頁發布會被擋下，打的字還在；自己可以接著發布", async () => {
    const url = `${t.base}/candidates/notice`, old = await admin.context().newPage();
    await admin.goto(url);
    await old.goto(url);
    const publish = async (page: Page, body: string) => { await page.getByLabel("告知內容").fill(body); await page.getByRole("button", { name: /^發布/ }).click(); };
    const bodies = async () => (await t.db("select body from iv.notices where tenant_id = $1 order by version", [tenant])).map((r) => r.body);
    for (const body of ["第二版告知", "第三版告知"]) {
      await publish(admin, body);
      for (let i = 0; i < 100 && !(await bodies()).includes(body); i++) await admin.waitForTimeout(50);
      await idle(admin);
    }
    await publish(old, "舊分頁打的字");
    await alert(old, /剛被別人改過/);
    assert.equal(await old.getByLabel("告知內容").inputValue(), "舊分頁打的字");
    assert.deepEqual(await bodies(), ["第一版告知", "第二版告知", "第三版告知"]);
    await old.close();
  });

  await step("4 改得了姓名與 Email，改完要重看遮蔽結果；一個字的姓名會提醒", async () => {
    const id = await make("林側試", "lin.wrong@example.com");
    await to(lead, id);
    await lead.getByRole("button", { name: /^請 ?AI/ }).click();
    const confirm = lead.getByRole("button", { name: /^確認/ });
    await confirm.waitFor();
    await lead.getByText("修改姓名或 Email").click({ timeout: 3000 });
    const name = lead.getByLabel("姓名", { exact: true });
    const warn = lead.getByText(/只有一個字.*不會.*遮/).filter({ visible: true });
    await name.fill("林");
    await name.blur();
    await warn.waitFor({ timeout: 3000 });
    await name.fill("林測試");
    await warn.waitFor({ state: "detached", timeout: 3000 });
    await lead.getByLabel("Email", { exact: true }).fill("lin.right@example.com");
    await lead.getByRole("button", { name: /^儲存姓名/ }).click();
    await lead.waitForFunction(() => document.querySelector("h1")!.innerText.trim() === "林測試");
    assert.deepEqual((await t.db("select name, email from iv.candidates where id = $1", [id]))[0], { name: "林測試", email: "lin.right@example.com" });
    await confirm.waitFor({ state: "detached", timeout: 3000 });
    await t.look(lead, "candidates-review-person");
    await lead.goto(`${t.base}/candidates/new`);
    await lead.getByLabel("姓名", { exact: true }).fill("林");
    await lead.getByLabel("Email", { exact: true }).fill("one@example.com");
    await warn.waitFor({ timeout: 3000 });
    await t.look(lead, "candidates-review-new");
    await lead.getByRole("button", { name: /^新增/ }).click();
    await lead.waitForURL(/\/candidates\/[0-9a-f-]{36}$/);
    await warn.waitFor({ timeout: 3000 });
  });

  await step("5 告知頁的說明在各自的欄位旁邊", async () => {
    await admin.setViewportSize({ width: 375, height: 700 });
    await admin.goto(`${t.base}/candidates/notice`);
    const at = async (what: ReturnType<Page["locator"]>) => (await what.boundingBox())!;
    const help = async (label: string) => admin.locator(`#${await admin.getByLabel(label, { exact: true }).getAttribute("aria-describedby")}`);
    const days = await at(await help("備份保留天數")), contact = await at(admin.getByLabel("聯絡 Email", { exact: true }));
    assert.ok(days.y + days.height <= contact.y, "天數的說明要在 Email 欄位之前");
    await t.look(admin, "candidates-review-notice");
  });

  await step("6 面試官收到的內容（HTML 與 RSC 資料）沒有連結、要求與 Email", async () => {
    const id = await make("陳範例", `secret.mail.${tag}@example.com`);
    const { invite } = await f.link(tenant, id, notice);
    const asked = (await f.add("requests", { tenant_id: tenant, candidate_id: id, kind: "correct", body: `只給負責人的要求 ${tag}` })).id as string;
    await f.add("assignments", { tenant_id: tenant, candidate_id: id, account_id: ids[2] });
    const secrets = [`secret.mail.${tag}`, `只給負責人的要求`, invite, asked];
    const got = async (page: Page, path: string, rsc: boolean) => {
      const r = await page.context().request.get(`${t.base}${path}`, { headers: rsc ? { RSC: "1" } : {} });
      assert.equal(r.status(), 200);
      if (rsc) assert.match(r.headers()["content-type"]!, /text\/x-component/);
      return r.text();
    };
    for (const rsc of [false, true]) {
      const all = await got(lead, `/candidates/${id}`, rsc);
      for (const s of secrets) assert.ok(all.includes(s), `負責人那邊要有，才知道這個檢查有用：${s}`);
      for (const path of [`/candidates/${id}`, "/candidates"]) {
        const text = await got(iv, path, rsc);
        assert.ok(text.includes("陳範例"));
        for (const s of secrets) assert.ok(!text.includes(s), `${path} ${rsc ? "RSC" : "HTML"} 帶了 ${s}`);
      }
    }
  });

  await step("A 新版告知：先告訴負責人；應徵者要重新選，舊連結不能再同意；別處改過就換成現在的狀態", async () => {
    const v1 = (await t.db("select id from iv.notices where tenant_id = $1 and version = 1", [tenant]))[0]!.id as string;
    const id = await f.candidate(tenant, job, "林測試", "lin.test@example.com");
    const old = (await f.link(tenant, id, v1)).token;
    await f.consent(tenant, id, v1, "ai_score");
    const last = async () => (await t.db("select granted, iv.on_last_notice(candidate_id, notice_id) as current from iv.consents where candidate_id = $1 and item = 'ai_score' order by seq desc limit 1", [id]))[0];
    await to(lead, id);
    await lead.getByText(/產生新的連結後.*AI 輔助.*不算數/).first().waitFor({ timeout: 3000 });
    await t.look(lead, "candidates-review-renew");
    const asked: string[] = [];
    lead.on("dialog", (d) => { asked.push(d.message()); });
    await lead.getByRole("button", { name: /^產生/ }).click();
    const url = await lead.getByLabel(/^新的連結/).inputValue({ timeout: 8000 });
    assert.match(asked.join(), /不算數/);
    await lead.getByText(/同意過舊的說明/).first().waitFor({ timeout: 8000 });
    await t.look(lead, "candidates-review-renewed");

    const open = async (at: string) => { const p = await (await t.browser.newContext()).newPage(); await p.goto(at); return p; };
    const ai = (p: Page) => p.locator("input[name=ai_score]"), send = (p: Page) => p.getByRole("button", { name: /^送出/ }).click();
    const page = await open(url), other = await open(url), stale = await open(`${t.base}/c/${old}`);
    assert.equal(await ai(page).isChecked(), false, "不算數的不預先打勾");
    await page.getByText("公司更新了說明，請重新選擇").waitFor({ timeout: 3000 });
    await t.look(page, "candidates-review-again");
    await ai(stale).check();
    await send(stale);
    await alert(stale, /最後一次給你的連結/);
    await ai(page).check();
    await send(page);
    await page.getByRole("status").filter({ hasText: "已記下" }).waitFor({ timeout: 8000 });
    assert.deepEqual(await last(), { granted: true, current: true });
    // 不重新整理就撤回、再同意、再撤回，每次都帶得到最新的那一筆
    for (const on of [false, true, false]) {
      await ai(page).setChecked(on);
      await send(page);
      await idle(page);
      for (let i = 0; i < 100 && (await last())!.granted !== on; i++) await page.waitForTimeout(50);
      assert.equal((await last())!.granted, on);
      await idle(page);
    }
    // 另一個分頁是更早打開的：擋下，換成現在的狀態，看過再送就可以
    await ai(other).check();
    await send(other);
    await alert(other, /剛剛有更新/);
    assert.equal((await last())!.granted, false);
    assert.equal(await ai(other).isChecked(), false);
    await t.look(other, "candidates-review-changed");
    await ai(other).check();
    await send(other);
    await other.getByRole("status").filter({ hasText: "已記下" }).waitFor({ timeout: 8000 });
    assert.equal((await last())!.granted, true);

    // 結案：應徵者看得懂；負責人不能再產生連結，也知道是因為結案
    await t.db("update iv.candidates set status = 'closed' where id = $1", [id]);
    await other.locator("input[name=keep]").check();
    await send(other);
    await alert(other, /這次應徵已經結束/);
    await to(lead, id);
    assert.equal(await lead.getByRole("button", { name: /^產生/ }).isDisabled(), true);
    await lead.getByText(/已結案或停用，不能再產生連結/).waitFor({ timeout: 3000 });
    await t.look(lead, "candidates-review-closed");
  });

  // 送出後、存好前又打的字：存的是送出的那一份，新打的留著，接著存也不會被當成別人改過
  const press = (page: Page, name: RegExp) => () => page.getByRole("button", { name }).click();
  const said = (page: Page, has: RegExp) => page.getByRole("status").filter({ hasText: has }).first().waitFor({ timeout: 8000 });

  await step("送出中又打的字：姓名與 Email", async () => {
    const id = await make(), name = lead.getByLabel("姓名", { exact: true });
    const now = async () => (await t.db("select name from iv.candidates where id = $1", [id]))[0]!.name;
    await to(lead, id);
    await lead.getByText("修改姓名或 Email").click();
    await name.fill("林測試一");
    await during(lead, press(lead, /^儲存姓名/), () => name.fill("林測試二"));
    assert.equal(await now(), "林測試一");
    assert.equal(await name.inputValue(), "林測試二");
    await press(lead, /^儲存姓名/)();
    await lead.waitForFunction(() => document.querySelector("h1")!.innerText.trim() === "林測試二");
    assert.equal(await now(), "林測試二");
  });

  await step("送出中又打的字：回覆要求，第一次回覆與修改回覆都一樣", async () => {
    const id = await make();
    const one = (await f.add("requests", { tenant_id: tenant, candidate_id: id, kind: "correct", body: "請更正" })).id as string;
    const now = async () => (await t.db("select result from iv.requests where id = $1", [one]))[0]!.result;
    await to(lead, id);
    const field = lead.getByLabel(/^處理結果/);
    const twice = async (first: string, then: string) => {
      await field.fill(`${first} `); // 存的時候會去掉尾端空白，也不能認成別人改過
      await during(lead, press(lead, /^回覆應徵者/), () => field.fill(then));
      await lead.locator("p", { hasText: `已回覆：${first}` }).waitFor({ timeout: 8000 });
      assert.equal(await now(), first);
      assert.equal(await field.isVisible(), true, "還沒送出的字要看得到");
      assert.equal(await field.inputValue(), then);
      assert.equal(await lead.getByText(/這一筆已經有人回覆/).count(), 0, "不是別人回覆的");
    };
    await twice("第一次回覆", "第一次回覆，再補一句");
    await lead.getByText(/送出後又改的內容，還沒送出/).waitFor({ timeout: 3000 });
    await t.look(lead, "candidates-review-more");
    await press(lead, /^回覆應徵者/)();
    await lead.locator("p", { hasText: "已回覆：第一次回覆，再補一句" }).waitFor({ timeout: 8000 });
    await idle(lead);
    assert.equal(await field.isVisible(), false, "都送出了就收起來");
    await lead.getByText("修改回覆", { exact: true }).click();
    await twice("改過的回覆", "改過的回覆，又補一句");
  });

  await step("送出中又打的字：應徵者提出要求；沒再打字就清空", async () => {
    const id = await make(), { token } = await f.link(tenant, id, notice);
    const page = await (await t.browser.newContext()).newPage();
    const asked = async () => (await t.db("select body from iv.requests where candidate_id = $1 order by created_at", [id])).map((r) => r.body);
    const kind = page.locator("select[name=kind]"), body = page.locator("textarea[name=body]");
    await page.goto(`${t.base}/c/${token}`);
    await kind.selectOption("correct");
    await body.fill("年資寫錯了");
    await during(page, press(page, /^提出要求/), () => body.fill("年資寫錯了，學歷也是"));
    await said(page, /已提出/);
    assert.deepEqual(await asked(), ["年資寫錯了"]);
    assert.deepEqual([await kind.inputValue(), await body.inputValue()], ["correct", "年資寫錯了，學歷也是"]);
    await press(page, /^提出要求/)();
    await page.waitForFunction(() => !document.querySelector<HTMLTextAreaElement>("textarea[name=body]")!.value, null, { timeout: 8000 });
    assert.equal(await kind.inputValue(), "");
    assert.deepEqual(await asked(), ["年資寫錯了", "年資寫錯了，學歷也是"]);
  });

  await step("送出中又打的字：履歷、追問、告知頁、同意的勾選", async () => {
    const id = await make(), { token } = await f.link(tenant, id, notice);
    await to(lead, id);
    const resume = lead.getByLabel("履歷內容"), first = lead.getByRole("textbox", { name: /^追問/ }).first();
    await resume.fill(`${RESUME}\n新增一行`);
    await during(lead, press(lead, /^儲存履歷/), () => resume.fill(`${RESUME}\n新增兩行`));
    assert.equal(await resume.inputValue(), `${RESUME}\n新增兩行`);
    await lead.getByText(/有修改還沒儲存/).waitFor({ timeout: 3000 });
    await press(lead, /^儲存履歷/)();
    await lead.getByText(/有修改還沒儲存/).waitFor({ state: "detached", timeout: 8000 });
    await first.fill("第一版追問");
    await during(lead, press(lead, /^儲存追問/), () => first.fill("第二版追問"));
    assert.deepEqual([await first.inputValue(), await follow(id)], ["第二版追問", ["第一版追問"]]);

    await admin.goto(`${t.base}/candidates/notice`);
    // 等網頁程式接手再打字：接手的那一刻會清掉選取，新的字就變成插在舊的前面
    await admin.waitForFunction(() => Object.keys(document.querySelector("textarea[name=body]") ?? {}).some((k) => k.startsWith("__reactFiber")));
    const words = admin.getByLabel("告知內容");
    await words.fill("送出的告知");
    await during(admin, press(admin, /^發布/), () => words.fill("送出後又改的告知"));
    await said(admin, /已發布/);
    assert.equal(await words.inputValue(), "送出後又改的告知");
    assert.equal((await t.db("select body from iv.notices where tenant_id = $1 order by version desc limit 1", [tenant]))[0]!.body, "送出的告知");

    const page = await (await t.browser.newContext()).newPage();
    await page.goto(`${t.base}/c/${token}`);
    const pick = page.locator("input[name=transcript]");
    await pick.check();
    await during(page, press(page, /^送出/), () => pick.uncheck());
    assert.equal(await pick.isChecked(), false);
    await page.getByText("你改了選擇，還沒有送出").waitFor({ timeout: 3000 });
  });

  await step("存追問時 AI 草稿剛好填進來：還是換得回自己寫的", async () => {
    const id = await make(), first = lead.getByRole("textbox", { name: /^追問/ }).first(), back = lead.getByRole("button", { name: "換回原本的內容" });
    t.answer("resume", { follow_ups: [GOOD] });
    await to(lead, id);
    await first.fill("自己寫的追問");
    await press(lead, /^請 ?AI/)();
    await lead.getByRole("button", { name: /^確認/ }).waitFor();
    await during(lead, press(lead, /^儲存追問/), async () => {
      await press(lead, /^確認/)();
      await back.waitFor({ timeout: 8000 });
    });
    assert.deepEqual(await follow(id), ["自己寫的追問"]);
    await back.click({ timeout: 3000 });
    assert.equal(await first.inputValue(), "自己寫的追問");
  });

  assert.deepEqual(failed, []);
}
export default strict(review);
