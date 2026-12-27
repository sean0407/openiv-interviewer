// 共用的 Form（components/form.tsx）：
//   網頁程式還沒載入就按送出：填的內容不能進網址，不會存到、也不會出錯頁，畫面說明沒有送出；載入後再按就成功
//   clears：成功後清空，但等待時又改過任何一格就留著
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page, Request } from "playwright";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { member, openJob } from "./candidates.ts";

const UNSENT = /剛才沒有送出/;
const ready = (page: Page) => page.waitForFunction(() => Object.keys(document.querySelector("main form")!).some((k) => k.startsWith("__react")));

/** 扣住符合的請求，直到呼叫回傳的函式。 */
async function hold(page: Page, ours: (r: Request) => boolean) {
  let open = () => {}, caught = () => {};
  const gate = new Promise<void>((ok) => { open = ok; }), held = new Promise<void>((ok) => { caught = ok; });
  await page.route("**/*", async (route) => {
    if (!ours(route.request())) return route.fallback();
    caught();
    await gate;
    await route.continue();
  });
  return { held, open };
}

export default async function form(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8);
  const boss = await member(t, "lead@a.test"), tenant = boss.tenant_id;
  const job = await openJob(t, tenant, boss.account_id, `表單測試 ${tag}`);
  const person = await f.candidate(tenant, job);
  const { token } = await f.link(tenant, person, await f.notice(tenant));
  const lead = await t.as("lead@a.test"), admin = await t.as("admin@a.test"), visitor = await (await t.browser.newContext()).newPage();
  const count = async (sql: string, p: unknown[]) => Number((await t.db(`select count(*) as n from ${sql}`, p))[0]!.n);

  const email = `early-${tag}@example.com`, title = `早按的職缺 ${tag}`, words = `年資寫錯了 ${tag}`;
  const cases = [
    {
      name: "visit", page: visitor, path: `/c/${token}`, button: "提出要求", secrets: [words, token],
      fill: async (p: Page) => { await p.locator("select[name=kind]").selectOption("correct"); await p.locator("textarea[name=body]").fill(words); },
      rows: () => count("iv.requests where candidate_id = $1", [person]), done: (p: Page) => p.getByRole("status").filter({ hasText: "已提出" }).waitFor()
    },
    {
      name: "job", page: lead, path: "/jobs/new", button: "建立職缺", secrets: [title, "內部薪資範圍"],
      fill: async (p: Page) => { await p.getByLabel("職缺名稱").fill(title); await p.getByLabel("職缺內容").fill("內部薪資範圍"); },
      rows: () => count("iv.jobs where title = $1", [title]), done: (p: Page) => p.waitForURL(/\/jobs\/[0-9a-f-]{36}$/)
    },
    {
      name: "member", page: admin, path: "/members", button: "加入", secrets: ["早按的人", email],
      fill: async (p: Page) => { await p.getByLabel("姓名").fill("早按的人"); await p.getByLabel("Google 帳號 Email").fill(email); },
      rows: () => count("iv.memberships where email = $1", [email]), done: (p: Page) => p.getByText(email).waitFor()
    }
  ];

  // ---- 網頁程式還沒載入就按送出 ----
  const leaked: string[] = [];
  for (const c of cases) {
    const { page } = c, what = c.name, script = await hold(page, (r) => r.resourceType() === "script");
    await page.goto(t.base + c.path, { waitUntil: "domcontentloaded" });
    await c.fill(page);
    const button = page.getByRole("button", { name: c.button, exact: true });
    const [sent] = await Promise.all([page.waitForRequest((r) => r.isNavigationRequest()), button.click()]);
    const res = (await sent.response())!;
    await page.waitForLoadState("domcontentloaded");
    const address = decodeURIComponent(sent.url().slice((t.base + c.path).length).replaceAll("+", " "));
    if (sent.method() !== "POST" || address.includes("?") || c.secrets.some((s) => address.includes(s))) {
      leaked.push(`${what}：${sent.method()} ${address}`);
      script.open();
      await page.unrouteAll({ behavior: "wait" });
      continue;
    }
    assert.equal(res.status(), 200, what);
    assert.equal(await c.rows(), 0, `${what}：不能存到`);
    const note = page.getByText(UNSENT).filter({ visible: true });
    assert.equal(await note.count(), 1, `${what}：只在按過的那張表單說明沒有送出`);
    // 瀏覽器會捲到那張表單，說明要看得到，也不能被上面的列蓋住
    await page.waitForFunction((e) => { const r = e!.getBoundingClientRect(); return e!.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }, await note.elementHandle(), { timeout: 5000 });
    script.open();
    await ready(page);
    await page.unrouteAll({ behavior: "wait" });
    assert.equal(await note.count(), 1, `${what}：載入後說明還在`);
    await t.look(page, `form-unsent-${c.name}`);
    await c.fill(page);
    await button.click();
    await c.done(page);
    assert.equal(await c.rows(), 1, `${what}：再送一次就成功`);
    assert.equal(await note.count(), 0, `${what}：送出後說明要不見`);
  }
  assert.deepEqual(leaked, [], "填寫的內容進了網址");

  // ---- clears：等待時又改過的不清 ----
  await admin.goto(`${t.base}/members`);
  await ready(admin);
  const name = admin.getByLabel("姓名"), mail = admin.getByLabel("Google 帳號 Email"), box = admin.locator("form.clears"), hire = box.getByLabel("可開職缺"), add = box.getByRole("button", { name: "加入" });
  const now = async () => [await name.inputValue(), await mail.inputValue(), await hire.isChecked()];
  const join = async (n: string, act: () => Promise<unknown>) => {
    await name.fill(`成員${n}`);
    await mail.fill(`${n}-${tag}@example.com`);
    const reply = await hold(admin, (r) => r.method() === "POST" && !!r.headers()["next-action"]);
    await add.click();
    await reply.held;
    await act();
    reply.open();
    await admin.getByText(`${n}-${tag}@example.com`).waitFor();
    await admin.waitForFunction(() => document.querySelector("form.clears")!.getAttribute("aria-busy") === "false");
    await admin.unrouteAll({ behavior: "wait" });
    return now();
  };
  assert.deepEqual(await join("a", () => name.fill("下一位")), ["下一位", `a-${tag}@example.com`, false], "改了文字");
  assert.deepEqual(await join("b", () => hire.check()), ["成員b", `b-${tag}@example.com`, true], "只改了勾選");
  await hire.uncheck();
  assert.deepEqual(await join("c", async () => {}), ["", "", false], "沒再改過就清空");
}
