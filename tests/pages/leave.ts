// 公司停止使用的畫面（真瀏覽器）。由 npm run test:pages 執行。寫功能的人不能改這個檔。
//
// 畫面的約定（其他文案、排版不限）：
//   /login?for=leave       h1「停止使用」。登入後到 /leave；公司停用中的管理員也進得來。一般 /login 有連到這裡的連結
//   /members               管理員看到連結「匯出或刪除公司資料」（連到 /leave）
//   /leave                 h1「停止使用」。沒登入轉到 /login?for=leave。不是管理員：說明只有公司管理員能做，沒有任何一區。管理好幾家：先選公司
//     region「等待刪除」   有要求時才有：誰要求、哪天刪、任何管理員都可以取消、這段時間不能開始新的面試與購買場次。按鈕「取消刪除」（不用重新登入）
//     region「匯出整家公司的資料」 欄位「輸入公司名稱…」一字不差才按得下「產生匯出檔」；產生後每一份一個按鈕「下載第 N 份，共 M 份…」，按鈕改叫「重新產生」
//     region「刪除整家公司的資料」 等待中就不出現。寫出會刪什麼、7 天可取消、之後不能復原、付款與發票會保留、備份幾天。欄位同上，按鈕「要求刪除」要再確認
//     還沒處理完的事       付款待查、退款處理中、發票沒開好各一句；還有場次：「還有 N 場沒用完…請先聯絡客服」
//     沒有剛登入           兩個欄位都不出現，改成連結「重新登入」（連到 /login?for=leave）；下載與取消照常
//   每一頁                 等待刪除時，管理員在上面看到誰要求、哪天刪，連到 /leave；其他人看不到
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium, type Locator, type Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import { FRESH, open, seal } from "../../core/token.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { csv } from "../closing-kit.ts";
import { openJob } from "./candidates.ts";
import { strict } from "../pages-strict.ts";

const region = (page: Page, name: string) => page.getByRole("region", { name: new RegExp(`^${name}`) });
const button = (at: Page | Locator, name: string) => at.getByRole("button", { name: new RegExp(`^${name}`) });
const WAIT = "等待刪除", EXPORT = "匯出整家公司的資料", WIPE = "刪除整家公司的資料";

async function leave(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} };
  const tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@leave.test`;
  const name = `名字特別長的停止使用測試股份有限公司台灣北區通路業務拓展與經銷商關係維護分公司 ${tag}`, long = "名字也特別長的公司管理員名字也特別長的公司管理員";
  const { tenant, ids } = await openCompany(site, name, [{ email: mail("admin"), name: long, admin: true }, { email: mail("second"), name: "第二位管理員", admin: true }, { email: mail("lead"), name: "負責人", hire: true }]);
  const other = await openCompany(site, `另一家公司 ${tag}`, [{ email: mail("admin"), name: "同一位管理員", admin: true }]);
  const job = await openJob(t, tenant, ids[2]!, "門市主管（停止使用測試）");
  await t.db("insert into iv.candidates (tenant_id, job_id, name, email) select $1, $2, '停用測試' || n, 'p@example.com' from generate_series(1, 120) n", [tenant, job]);
  await t.db("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', 12)", [tenant]);
  const status = async () => (await t.db("select count(*)::int as n from iv.leavings where tenant_id = $1 and canceled_at is null", [tenant]))[0]!.n;

  /** 從「停止使用」登入。 */
  const enter = async (email: string) => {
    const page = await (await t.browser.newContext({ viewport: { width: 1366, height: 800 }, acceptDownloads: true })).newPage();
    await page.goto(`${t.base}/login?for=leave`);
    assert.equal(await page.locator("h1").innerText(), "停止使用");
    const any = page.locator("button[name=email]").first();
    await any.evaluate((b, to) => { (b as HTMLButtonElement).value = to; }, email);
    await any.click();
    await page.waitForURL((u) => u.pathname === "/leave" || u.searchParams.has("error"));
    if (new URL(page.url()).pathname === "/leave") await page.locator("button[name=email]").first().waitFor({ state: "detached" });
    await page.locator("h1").waitFor();
    return page;
  };
  const fill = (page: Page, where: string, what: string) => region(page, where).getByLabel(/^輸入公司名稱/).fill(what);

  // 沒登入、不是管理員
  const out = await (await t.browser.newContext()).newPage();
  await out.goto(`${t.base}/leave`);
  assert.equal(new URL(out.url()).pathname + new URL(out.url()).search, "/login?for=leave");
  await t.look(out, "leave-login");
  await out.goto(`${t.base}/login`);
  assert.equal(await out.locator('a[href="/login?for=leave"]').count(), 1);
  const lead = await enter(mail("lead"));
  assert.match(await lead.locator("main").innerText(), /只有公司管理員/);
  assert.equal(await lead.getByRole("region").count(), 0);
  assert.equal((await lead.content()).includes(name), false, "不是管理員就不用說是哪一家");

  // 管理兩家：先選，兩家不會弄混
  const boss = await enter(mail("admin"));
  assert.equal(await boss.getByRole("region").count(), 1);
  await t.look(boss, "leave-choose");
  await boss.goto(`${t.base}/leave?company=${other.tenant}`);
  assert.equal((await boss.locator("main").innerText()).includes(tag), true);
  await boss.goto(`${t.base}/leave?company=${randomUUID()}`);
  assert.equal(await region(boss, WIPE).count(), 0, "亂給的公司編號");
  await boss.goto(`${t.base}/leave`);
  await boss.getByRole("link", { name }).click();
  await region(boss, WIPE).waitFor();
  const all = await boss.locator("main").innerText();
  for (const has of [/120 位應徵者/, /履歷、逐字稿、評分和決定/, /7 天/, /不能復原/, /付款和發票[^\n]*抬頭和統編/, /比對值[^\n]*重新註冊[^\n]*密鑰/, /備份/, /還有 12 場沒用完[\s\S]*請先聯絡客服/]) assert.match(all, has);
  assert.equal(await region(boss, WAIT).count(), 0);
  await t.look(boss, "leave-first");
  await t.look(boss, "leave-first", true);

  // 匯出：名稱要對、分份、檔案打得開
  const make = button(region(boss, EXPORT), "產生匯出檔");
  assert.ok(await make.isDisabled());
  await fill(boss, EXPORT, name.slice(1)); assert.ok(await make.isDisabled(), "少一個字");
  await fill(boss, EXPORT, name); await make.click();
  await button(boss, "下載第 1 份，共 4 份").waitFor();
  assert.equal(await button(boss, "下載第").count(), 4, "1 份公司＋120 位分 3 份");
  assert.equal(await button(region(boss, EXPORT), "重新產生").count(), 1);
  for (const [n, count] of [[1, 0], [2, 50], [4, 20]] as const) {
    const [file] = await Promise.all([boss.waitForEvent("download"), button(boss, `下載第 ${n} 份`).click()]);
    assert.match(file.suggestedFilename(), new RegExp(`^公司資料-\\d{4}-\\d\\d-\\d\\d-第${n}份-共4份\\.csv$`));
    const rows = csv(await readFile((await file.path())!, "utf8"));
    assert.equal(rows.filter((r) => r[6] === "姓名").length, count);
    if (n === 1) assert.ok(rows.some((r) => r.includes(name)));
  }
  await t.look(boss, "leave-export");
  // 過期的那一次：在原地說原因，不會跳走。瀏覽器會把 4xx 印成錯誤，所以用自己開的瀏覽器
  const own = await chromium.launch({ channel: "chrome" });
  try {
    const late = await (await own.newContext({ storageState: await boss.context().storageState() })).newPage();
    await late.goto(`${t.base}/leave?company=${tenant}`);
    await button(late, "下載第 3 份").waitFor();
    await t.db("update iv.leave_exports set expires_at = now() where tenant_id = $1", [tenant]);
    await button(late, "下載第 3 份").click();
    await late.getByRole("alert").filter({ hasText: /重新產生|過期/ }).waitFor();
    assert.equal(new URL(late.url()).pathname, "/leave");
  } finally { await own.close(); }

  // 還沒處理完的事：三種都說得出來。先放好訂單，等待時就不能再有新的
  const order = async (no: string, set: string) => (await t.db(`insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, created_by, ${set.split("|")[0]}) values ($1, $2, 'pack20', 20, 2490, '90000001', '抬頭', 'ecpay', $3, ${set.split("|")[1]}) returning id`, [tenant, no, ids[0]]))[0]!.id as string;
  const no = tag.toUpperCase();
  await order(`P${no}`, "status|'pending'");
  const back = await order(`R${no}`, "status, ecpay_no, auth_no, paid_at, refund_at|'refunding', 'E1', '1', now(), now()");
  await t.db("insert into iv.pay_invoices (order_id, tenant_id, relate_no) values ($1, $2, $3) on conflict do nothing", [back, tenant, `R${no}`]);
  await boss.goto(`${t.base}/leave?company=${tenant}`);
  for (const why of [/付款還沒確定/, /退款正在處理/, /發票還沒開好/]) assert.match(await region(boss, WIPE).innerText(), why);

  // 要求刪除：名稱要對、再確認；取消確認就什麼都不動
  const go = button(region(boss, WIPE), "要求刪除"), said: string[] = [];
  let accept = false;
  boss.on("dialog", (d) => { said.push(d.message()); void (accept ? d.accept() : d.dismiss()); });
  assert.ok(await go.isDisabled());
  await fill(boss, WIPE, other.tenant); assert.ok(await go.isDisabled());
  await fill(boss, WIPE, name); await go.click();
  await boss.waitForTimeout(300);
  assert.equal(said.length, 1); assert.ok(said[0]!.includes(name) && /7 天/.test(said[0]!) && /不能復原/.test(said[0]!));
  assert.equal(await status(), 0, "按了取消還是送出去了");
  accept = true; await go.click();
  await region(boss, WAIT).waitFor();
  assert.equal(await status(), 1);
  const day = (await t.db("select to_char(due_at at time zone 'Asia/Taipei', 'FMMM') as m, to_char(due_at at time zone 'Asia/Taipei', 'FMDD') as d from iv.leavings where tenant_id = $1 and canceled_at is null", [tenant]))[0]!;
  const told = await region(boss, WAIT).innerText();
  assert.ok(told.includes(long)); assert.match(told, new RegExp(`${day.m} ?[月/] ?${day.d}\\b`)); assert.match(told, /不能開始新的面試/); assert.match(told, /付款還沒確定/);
  assert.equal(await region(boss, WIPE).count(), 0);
  await t.look(boss, "leave-waiting");
  await t.look(boss, "leave-waiting", true);

  // 每一位管理員在每一頁都看得到，其他人看不到；另一位也能取消
  const second = await t.as(mail("second"));
  for (const path of ["/", "/members", "/pay"]) {
    await second.goto(t.base + path);
    const bar = second.locator("main p", { has: second.locator(`a[href^="/leave"]`), hasText: "要求刪除" });
    assert.equal(await bar.count(), 1, path); assert.ok((await bar.innerText()).includes(long), path);
  }
  await second.goto(`${t.base}/members`);
  await t.look(second, "leave-banner");
  const plain = await t.as(mail("lead"));
  assert.equal(await plain.locator('a[href^="/leave"]').count(), 0);
  await second.getByRole("link", { name: "匯出或刪除公司資料" }).click();
  await region(second, WAIT).waitFor();
  second.on("dialog", (d) => void d.accept());
  await button(region(second, WAIT), "取消刪除").click();
  await region(second, WAIT).waitFor({ state: "detached" });
  await region(second, WIPE).waitFor();
  assert.equal(await status(), 0);

  // 沒有剛登入：改成重新登入，下載與取消照常。密鑰不在環境變數時換不了 cookie，規則本身在 tests/leave.test.ts
  const secret = process.env.AUTH_SECRET;
  if (secret) {
    const jar = await second.context().cookies(), mine = jar.find((c) => open(c.value, secret))!;
    await second.context().addCookies([{ ...mine, value: seal({ ...open(mine.value, secret)!, at: Date.now() - FRESH - 60_000 }, secret) }]);
    await second.goto(`${t.base}/leave`);
    assert.equal(await second.getByLabel(/^輸入公司名稱/).count(), 0);
    assert.equal(await second.locator('main a[href="/login?for=leave"]').count(), 2);
    await t.look(second, "leave-again");
  } else console.log("tests/pages/leave.ts：沒有 AUTH_SECRET 環境變數，沒看「重新登入」的畫面");

  // 公司停用中：一般登入進不來，從這裡可以
  await t.db("update iv.tenants set status = 'suspended' where id = $1", [tenant]);
  const shut = await enter(mail("second"));
  assert.match(await shut.locator("main").innerText(), /停用中/);
  assert.equal(await region(shut, EXPORT).count() + await region(shut, WIPE).count(), 2);
  await t.look(shut, "leave-suspended");
  await shut.goto(t.base);
  assert.notEqual(new URL(shut.url()).pathname, "/", "停用中的公司只能進這一頁");
  const no2 = await enter(mail("lead"));
  assert.ok(new URL(no2.url()).searchParams.has("error"), "停用中，不是管理員就登不進來");
  await t.db("update iv.tenants set status = 'active' where id = $1", [tenant]);
}

export default strict(leave);
