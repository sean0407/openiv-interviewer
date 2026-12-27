// 獨立審查後補的畫面檢查。用自己的公司，不影響別的測試檔；每一項各自跑完再一起報，看得出壞了哪幾項。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { openJob } from "./candidates.ts";

const RESUME = "2019-2023 星河超商（虛構）店長，帶領 8 人團隊，把盤點誤差從 3% 降到 0.5%。\n2023 年起負責 6 家店。";
const GOOD = { ask: "盤點誤差是用什麼做法降下來的？", quote: "把盤點誤差從 3% 降到 0.5%" };
const alert = (page: Page, has: RegExp) => page.getByRole("alert").filter({ hasText: has }).first().waitFor({ timeout: 8000 });
const idle = (page: Page) => page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));

export default async function review(t: Pages) {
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
    await f.consent(tenant, id, notice, "ai_score");
    return id;
  };
  const lead = await t.as(mail("lead")), admin = await t.as(mail("admin")), iv = await t.as(mail("iv"));
  for (const p of [lead, admin, iv]) p.on("dialog", (d) => void d.accept());
  const to = (page: Page, id: string) => page.goto(`${t.base}/candidates/${id}`);
  const follow = async (id: string) => ((await t.db("select follow_ups from iv.resumes where candidate_id = $1", [id]))[0]!.follow_ups as { ask: string }[]).map((x) => x.ask);

  const failed: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => {
    try { await run(); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 3).join(" ")}`); }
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
    await lead.getByLabel("Email", { exact: true }).fill("lin.test@example.com");
    await lead.getByRole("button", { name: /^儲存姓名/ }).click();
    await lead.waitForFunction(() => document.querySelector("h1")!.innerText.trim() === "林測試");
    assert.deepEqual((await t.db("select name, email from iv.candidates where id = $1", [id]))[0], { name: "林測試", email: "lin.test@example.com" });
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

  assert.deepEqual(failed, []);
}
