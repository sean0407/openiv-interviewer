// 付款頁的真瀏覽器檢查共用。畫面的約定（其他文案、排版不限）：
//   /pay：只有公司管理員，其他人 404。標題「購買場次」；剩餘場數寫成「剩 N 場」
//     表單：單選 name="plan"（pack20、pack60，旁邊有「20 場」「NT$2,490」「60 場」「NT$5,990」）、單選 name="carrier"（ecpay、mobile）、
//       選了 mobile 才顯示的 name="barcode"、公司還沒有統編才顯示的 name="tax"、
//       沒有統編或公司名稱超過 60 字才顯示的 name="buyer"（發票抬頭）；都有標籤。按鈕「前往付款」；錯誤是 role=alert，填的內容要留著
//       按下後，瀏覽器把伺服器給的欄位用 POST 送到綠界的付款頁（同一個分頁）
//     排程停了：按下後說「付款暫時不能使用」，不離開這一頁，填的內容留著，也不多一張訂單
//     手機條碼查不到、統編檢查碼不對：付款前就說，不離開這一頁，填的內容留著，不多一張訂單
//     每張訂單一個元素 data-order="<trade_no>"，裡面有狀態：待付款、已付款、付款失敗、已逾時、退款處理中、已退款；有發票時有發票號碼
//       能退的有按鈕「退款」，按了再按「確定退款」才真的退；已付款但不能退的寫出原因
//       手機條碼開不成、發票改存綠界載具的，在那張訂單寫出「手機條碼」「綠界載具」與寄到 Email
//     停賣（PAY_SALES=off）時寫「暫停購買」，沒有「前往付款」，舊訂單還看得到、還能退款
//     沒有收款設定時寫「還沒開放購買」，沒有「前往付款」，舊訂單還看得到
//   POST /pay/notify：綠界的通知，不用登入；回覆就是 core/pay.ts notify() 的文字，text/plain
//   GET /pay/sweep：排程，要有 Authorization: Bearer <CRON_SECRET>；沒設定、沒帶或不對都是 401 或 404，什麼都不做
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import type { Pages } from "../scripts/pages-kit.ts";
import { form, type Ecpay, type Fields, type Trade } from "./pay-ecpay.ts";
import { clean, DAY } from "./pay-kit.ts";
import { taxId } from "./signup-kit.ts";

export const CRON = "fake-cron-secret-for-tests-only-0000";
const tenantOf = async (t: Pages, email: string) => (await t.db("select tenant_id, account_id from iv.memberships where email = $1", [email]))[0]! as { tenant_id: string; account_id: string };
const one = (p: Page, no: string) => p.locator(`[data-order="${no}"]`);
const go = async (t: Pages, p: Page) => { await p.goto(`${t.base}/pay`); await p.getByRole("heading", { level: 1, name: "購買場次" }).waitFor(); };

/** 直接放進資料庫的假訂單：各種狀態、很多筆。欄位照 db/0006_pay.sql。 */
export async function crowd(t: Pages, email: string, n = 24) {
  const { tenant_id, account_id } = await tenantOf(t, email), made: { no: string; status: string }[] = [];
  const states = ["pending", "paid", "failed", "expired", "refunding", "refunded"];
  for (let i = 0; i < n; i++) {
    const status = states[i % states.length]!, done = ["paid", "refunding", "refunded"].includes(status), no = `FAKE${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`, big = i % 4 === 0, at = new Date(Date.now() - (i + 10) * DAY);
    const id = (await t.db(`insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, status, tax_id, buyer_name, carrier, barcode, created_by, created_at, ecpay_no, paid_at, refunded_at)
      values ($1, $2, $3, $4, $5, $6, $7, '虛構買受人', 'mobile', '/AB+1-.9', $8, $9, $10, $11, $12) returning id`, [tenant_id, no, big ? "pack60" : "pack20", big ? 60 : 20, big ? 5990 : 2490, status, taxId(), account_id, at, done ? `T${no}`.slice(0, 20) : null, done ? at : null, status === "refunded" ? at : null]))[0]!.id;
    // 付成的都加過場次；沒加過的是「公司刪了才收到的錢」，不能退的原因不同（iv.pay_refund_why）
    if (status === "paid") await t.db("insert into iv.quota_ledger (tenant_id, kind, amount, order_id) values ($1, 'purchase', $2, $3)", [tenant_id, big ? 60 : 20, id]);
    if (done) await t.db("insert into iv.pay_invoices (order_id, tenant_id, relate_no, status, number, issued_at) values ($1, $2, $3, $4, $5, $6)", [id, tenant_id, `R${no}`, status === "refunded" ? "void" : "issued", `YY${String(10_000_000 + i)}`, at]);
    made.push({ no, status });
  }
  return made;
}

/** 沒有收款設定的網站（npm run test:pages 就是這樣）。 */
export async function closed(t: Pages) {
  for (const email of ["lead@a.test", "iv@a.test"]) assert.equal((await (await t.as(email)).goto(`${t.base}/pay`))!.status(), 404, email);
  const admin = await t.as("admin@a.test");
  await go(t, admin);
  await admin.getByText("還沒開放購買").first().waitFor();
  assert.equal(await admin.getByRole("button", { name: "前往付款" }).count(), 0);
  await t.look(admin, "pay-closed");
  const made = await crowd(t, "admin@a.test");
  await go(t, admin);
  const words: Record<string, string> = { pending: "待付款", paid: "已付款", failed: "付款失敗", expired: "已逾時", refunding: "退款處理中", refunded: "已退款" };
  for (const { no, status } of made) await one(admin, no).getByText(words[status]!).first().waitFor();
  assert.equal(await admin.getByRole("button", { name: "退款", exact: true }).count(), 0, "都超過 7 天了");
  assert.match(await one(admin, made[1]!.no).innerText(), /7 ?天/, "已付款但不能退，要說原因");
  await t.look(admin, "pay-many");
  await t.look(admin, "pay-many", true);
  const other = await t.as("admin@b.test");
  await go(t, other);
  for (const { no } of made) assert.equal(await one(other, no).count(), 0, "看到別家公司的訂單");
  const shut = await fetch(`${t.base}/pay/notify`, { method: "POST", body: "RtnCode=1" });
  assert.ok(!(await shut.text()).includes("1|OK"));
  assert.ok([401, 404].includes((await fetch(`${t.base}/pay/sweep`)).status), "沒有設定密碼時，誰都不能叫排程");
}

/** 有設定（編的）的網站：從選方案到付款、通知、發票、退款。 */
export async function whole(t: Pages, ec: Ecpay) {
  const { tenant_id } = await tenantOf(t, "admin@a.test"), admin = await t.as("admin@a.test");
  const sum = async () => Number((await t.db("select coalesce(sum(amount), 0) as n from iv.quota_ledger where tenant_id = $1", [tenant_id]))[0]!.n);
  const seen: string[] = [], arrived: Trade[] = [];
  // 瀏覽器到綠界的付款頁：由這裡接住，不會真的連出去
  await admin.context().route((u) => /(^|\.)ecpay\.com\.tw$/.test(u.hostname), async (r) => {
    assert.equal(r.request().method(), "POST");
    arrived.push(ec.checkout(r.request().url(), Object.fromEntries(new URLSearchParams(r.request().postData() ?? "")) as Fields));
    await r.fulfill({ contentType: "text/html; charset=utf-8", body: "<!doctype html><title>假的付款頁</title><link rel=icon href=data:,><h1>假的付款頁</h1>" });
  });
  const pay = admin.getByRole("button", { name: "前往付款" }), alert = (has: RegExp) => admin.getByRole("alert").filter({ hasText: has }).first().waitFor();
  const buy = async () => { await pay.click(); await admin.getByRole("heading", { name: "假的付款頁" }).waitFor(); return arrived.at(-1)!; };
  const notify = async (body: string) => {
    const r = await fetch(`${t.base}/pay/notify`, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
    return [r.status, r.headers.get("content-type")?.split(";")[0], await r.text()];
  };
  const cron = (secret?: string) => fetch(`${t.base}/pay/sweep`, { headers: secret ? { authorization: `Bearer ${secret}` } : {} }).then((r) => r.status);
  const before = await sum(), tax = taxId(), buyer = "虛構抬頭股份有限公司";

  // 從別頁按選單進來：連結要整頁載入（一般的 <a>），不然會沿用上一頁的安全規則，下面的表單送不到綠界
  await admin.goto(`${t.base}/members`);
  await admin.getByRole("navigation", { name: "主選單" }).getByRole("link", { name: "購買場次" }).click();
  await admin.getByRole("heading", { level: 1, name: "購買場次" }).waitFor();
  for (const word of ["20 場", "NT$2,490", "60 場", "NT$5,990", `剩 ${before} 場`]) assert.ok((await admin.locator("main").innerText()).includes(word), word);
  // 網路慢：程式還沒載入完就選了手機條碼，載入後欄位一樣要出現
  let open = () => {};
  const loaded = new Promise<void>((r) => { open = r; }), scripts = /\/_next\/.*\.js/;
  await admin.route(scripts, async (r) => { await loaded; await r.continue(); });
  await admin.goto(`${t.base}/pay`, { waitUntil: "commit" });
  await admin.locator('input[name=carrier][value=mobile]').check();
  assert.equal(await admin.locator("input[name=barcode]").count(), 0);
  open();
  await admin.locator("input[name=barcode]").waitFor();
  await admin.unroute(scripts);
  await admin.locator('input[name=plan][value=pack60]').check();
  await admin.locator("input[name=barcode]").fill("/ab");
  await admin.locator("input[name=tax]").fill(tax);
  await admin.getByLabel(/抬頭/).fill(buyer);
  assert.equal(await admin.locator("input[name=buyer]").inputValue(), buyer);
  await t.look(admin, "pay-form");
  await pay.click();
  await alert(/手機條碼/);
  assert.deepEqual([await admin.locator("input[name=barcode]").inputValue(), await admin.locator("input[name=tax]").inputValue()], ["/ab", tax], "填的內容要留著");
  await admin.locator("input[name=barcode]").fill("/AB+1-.9");
  await admin.locator("input[name=tax]").fill("12345678");
  await pay.click();
  await alert(/統一編號/);
  await t.look(admin, "pay-wrong");
  await admin.locator("input[name=tax]").fill(tax);
  await admin.locator("input[name=buyer]").fill("字".repeat(61));
  await pay.click();
  await alert(/抬頭/);
  assert.equal(await admin.locator("input[name=buyer]").inputValue(), "字".repeat(61), "不能默默截短");
  await admin.locator("input[name=buyer]").fill(buyer);
  // 排程從來沒跑過：不能付款，說得清楚，也沒有訂單；跑一次就可以
  await pay.click();
  await alert(/付款暫時不能使用/);
  assert.deepEqual([await admin.locator("input[name=tax]").inputValue(), await admin.locator("input[name=buyer]").inputValue()], [tax, buyer]);
  await t.look(admin, "pay-stopped");
  assert.equal(arrived.length, 0);
  assert.equal((await t.db("select count(*)::int as n from iv.pay_orders where tenant_id = $1", [tenant_id]))[0]!.n, 0);
  assert.equal(await cron(CRON), 200);
  // 格式對、可是沒有這個手機條碼：付款前就說
  ec.wrong("/ZZZZZZZ");
  await admin.locator("input[name=barcode]").fill("/ZZZZZZZ");
  await pay.click();
  await alert(/查不到這個手機條碼/);
  assert.deepEqual([await admin.locator("input[name=barcode]").inputValue(), await admin.locator("input[name=tax]").inputValue()], ["/ZZZZZZZ", tax]);
  await t.look(admin, "pay-barcode-unknown");
  assert.equal((await t.db("select count(*)::int as n from iv.pay_orders where tenant_id = $1", [tenant_id]))[0]!.n, 0);
  await admin.locator("input[name=barcode]").fill("/AB+1-.9");
  const big = await buy();
  assert.equal(big.amount, 5990);

  // 先回到網站，通知還沒到
  await go(t, admin);
  await one(admin, big.no).getByText("待付款").first().waitFor();
  assert.equal(await sum(), before);
  // 偽造的不收，真的才收；重複送不多加
  ec.pay(big);
  assert.notEqual((await notify(form({ ...Object.fromEntries(new URLSearchParams(ec.notice(big))), TradeAmt: "1" })))[2], "1|OK");
  assert.equal(await sum(), before);
  for (let i = 0; i < 2; i++) assert.deepEqual(await notify(ec.notice(big)), [200, "text/plain", "1|OK"]);
  assert.equal(await sum(), before + 60);
  await admin.reload();
  await one(admin, big.no).getByText("已付款").first().waitFor();
  assert.ok((await admin.locator("main").innerText()).includes(`剩 ${before + 60} 場`));
  assert.notEqual((await (await fetch(`${t.base}/pay/notify`)).text()), "1|OK", "用網址打開不能當作通知");

  // 排程：要有密碼
  for (const secret of [undefined, "", "wrong", CRON.slice(1)]) assert.ok([401, 404].includes(await cron(secret)), String(secret));
  assert.equal(ec.invoices.size, 0);
  assert.equal(await cron(CRON), 200);
  const bill = [...ec.invoices.values()].find((x) => x.data.CarrierNum === "/AB+1-.9");
  assert.ok(bill, "沒有開發票");
  assert.deepEqual([bill.data.CustomerIdentifier, bill.data.CustomerName], [tax, buyer]);
  await admin.reload();
  await one(admin, big.no).getByText(bill.number).waitFor();
  await t.look(admin, "pay-paid");

  // 第二筆：通知先到，人後回來
  await admin.locator('input[name=plan][value=pack20]').check();
  await admin.locator('input[name=carrier][value=ecpay]').check();
  if (await admin.locator("input[name=tax]").count()) await admin.locator("input[name=tax]").fill(tax);
  if (await admin.locator("input[name=buyer]").count()) await admin.locator("input[name=buyer]").fill(buyer);
  const small = await buy();
  assert.equal(small.amount, 2490);
  assert.equal((await notify(ec.notice(ec.pay(small))))[2], "1|OK");
  await go(t, admin);
  await one(admin, small.no).getByText("已付款").first().waitFor();

  // 退款：要再確認一次；按第一下還不能退
  const row = one(admin, small.no);
  await row.getByRole("button", { name: "退款", exact: true }).click();
  await row.getByRole("button", { name: "確定退款" }).waitFor();
  assert.equal(small.refunded, 0);
  await t.look(admin, "pay-refund-ask");
  await row.getByRole("button", { name: "確定退款" }).click();
  // 剛好在 20:15–20:30 執行時會是處理中
  await row.getByText(/已退款|退款處理中/).first().waitFor();
  assert.equal(await sum(), before + 60);
  if (await row.getByText("已退款").count()) assert.equal(small.refunded, 2490);
  await t.look(admin, "pay-refunded");
  // 超過 7 天：沒有按鈕，說得出原因
  await t.db("update iv.pay_orders set paid_at = paid_at - interval '8 days' where trade_no = $1", [big.no]);
  await admin.reload();
  assert.match(await one(admin, big.no).innerText(), /7 ?天/);
  assert.equal(await one(admin, big.no).getByRole("button", { name: "退款", exact: true }).count(), 0);

  seen.push(await admin.content());
  const other = await t.as("admin@b.test");
  await go(t, other);
  for (const x of [big, small]) assert.equal(await one(other, x.no).count(), 0, "看到別家公司的訂單");
  for (const html of seen) { clean("網頁", html); assert.ok(!html.includes(CRON)); }
  // 有登記統編：兩格都不用填；公司名稱超過 60 字時只要填抬頭
  const company = (name: string) => t.db("update iv.tenants set tax_id = $1, name = $2 where id = $3", [tax, name, tenant_id]);
  const asks = async () => [await admin.locator("input[name=tax]").count(), await admin.locator("input[name=buyer]").count()];
  const [was] = await t.db("select name from iv.tenants where id = $1", [tenant_id]);
  await company("名稱很長的虛構股份有限公司".repeat(5));
  await crowd(t, "admin@a.test");
  await go(t, admin);
  assert.deepEqual(await asks(), [0, 1]);
  await t.look(admin, "pay-long-name");
  await company(was!.name as string);
  await go(t, admin);
  assert.deepEqual(await asks(), [0, 0]);
  await t.look(admin, "pay-whole-many");
  assert.deepEqual(ec.problems, []);
}

/** 停賣（PAY_SALES=off）：不能買，紀錄與退款照常；其中一張的發票已改存綠界載具。 */
export async function paused(t: Pages) {
  const admin = await t.as("admin@a.test"), made = await crowd(t, "admin@a.test", 6);
  const paid = made.find((x) => x.status === "paid")!, waiting = made.find((x) => x.status === "pending")!;
  await t.db("update iv.pay_invoices set ecpay_at = now() where order_id = (select id from iv.pay_orders where trade_no = $1)", [paid.no]);
  await go(t, admin);
  await admin.getByText("暫停購買").first().waitFor();
  assert.equal(await admin.getByRole("button", { name: "前往付款" }).count(), 0);
  assert.match(await one(admin, paid.no).innerText(), /手機條碼[^]*綠界載具[^]*Email/);
  assert.doesNotMatch(await one(admin, waiting.no).innerText(), /綠界載具/);
  await t.look(admin, "pay-paused");
  // 有一筆還在 7 天內：停賣也退得了
  await t.db("update iv.pay_orders set paid_at = now() where trade_no = $1", [paid.no]);
  await admin.reload();
  await one(admin, paid.no).getByRole("button", { name: "退款", exact: true }).waitFor();
}
