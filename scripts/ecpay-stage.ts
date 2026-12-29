// 只給人工核對綠界「測試環境」用，不進 npm test。執行：node scripts/ecpay-stage.ts <步驟> [參數]；結果寫在 docs/ecpay-stage.md。
// 用的是 core/pay.ts 原本的簽章、加密、送出與判讀（載入時多匯出幾個內部函式，檔案本身不改）。
// 只連綠界的測試主機（isStage），其他一律丟錯；瀏覽器也連不到別的主機。全部步驟合計最多 160 個要求，每個至少隔 1.1 秒，收到 403 就停。
// 商店、金鑰、卡號、驗證碼都是綠界文件公開的測試資料（https://developers.ecpay.com.tw 的 /2856/、/7849/），不能換成別的。
import assert from "node:assert/strict";
import { chromium, type Page, type Request } from "playwright";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Db, Row } from "../core/db.ts";
import type { Deps } from "../core/pay.ts";

const HOSTS = ["payment-stage.ecpay.com.tw", "einvoice-stage.ecpay.com.tw", "ecpayment-stage.ecpay.com.tw"], MOST = 160, GAP = 1100;
/** 准許的主機：https，ecpay.com.tw 底下一層，名稱以 -stage 結尾。正式主機沒有 -stage，一律不連。 */
export const isStage = (url: string): boolean => {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  return u.protocol === "https:" && !u.port && !u.username && !u.password && /^[a-z0-9]+(-[a-z0-9]+)*-stage\.ecpay\.com\.tw$/.test(u.hostname);
};
// 每次執行都先測一遍，不對就不跑
for (const h of ["pay-stage", "payment-stage", "gpayment-stage", "einvoice-stage", "ecpayment-stage"]) assert.ok(isStage(`https://${h}.ecpay.com.tw/a`), h);
for (const u of ["https://payment.ecpay.com.tw/", "https://ecpay.com.tw/", "https://pay-stage.ecpay.com.tw.example.com/", "https://stage-pay.ecpay.com.tw/", "https://pay-stage-x.ecpay.com.tw/", "https://pay-stage.payment.ecpay.com.tw/", "https://a.pay-stage.ecpay.com.tw/", "https://-stage.ecpay.com.tw/", "https://stage.ecpay.com.tw/", "https://pay-stage.evilecpay.com.tw/", "https://pay-stage.ecpay.com/", "http://pay-stage.ecpay.com.tw/", "https://pay-stage.ecpay.com.tw:8443/", "https://pay-stage.ecpay.com.tw@payment.ecpay.com.tw/", "https://payment.ecpay.com.tw/?x=pay-stage.ecpay.com.tw", "https://payment.ecpay.com.tw/pay-stage.ecpay.com.tw", "pay-stage.ecpay.com.tw"]) assert.ok(!isStage(u), u);
const ENV = {
  ECPAY_MODE: "test", PUBLIC_BASE_URL: "https://pay.example.com",
  ECPAY_MERCHANT_ID: "3002607", ECPAY_HASH_KEY: "pwFHCqoQZGmho4w6", ECPAY_HASH_IV: "EkRm7iFT261dpevs",
  // 發票：/7849/ 的一般特店；加 OTHER=1 用 /13763/（離線電子發票文件）的測試特店
  ...(process.env.OTHER ? { ECPAY_INVOICE_MERCHANT_ID: "3085340", ECPAY_INVOICE_HASH_KEY: "HwiqPsywG1hLQNuN", ECPAY_INVOICE_HASH_IV: "YqITWD4TyKacYXpn" }
    : { ECPAY_INVOICE_MERCHANT_ID: "2000132", ECPAY_INVOICE_HASH_KEY: "ejCk326UnaZWKisg", ECPAY_INVOICE_HASH_IV: "q9jcZX8Ib9LM8wYk" })
};
const CARD = { no: "4311951111111111", code: "222", sms: "1234", name: "TEST BUYER" };

// ---- 上限與紀錄 ----
const DIR = process.env.ECPAY_STAGE_DIR;
if (!DIR) throw new Error("ECPAY_STAGE_DIR：放次數、訂單與截圖的暫存資料夾");
mkdirSync(DIR, { recursive: true });
const FILE = join(DIR, "state.json");
type State = { used: number; last: number; stopped: boolean; orders: Record<string, Row>; bills: Record<string, Row> };
const state: State = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : { used: 0, last: 0, stopped: false, orders: {}, bills: {} };
const save = () => writeFileSync(FILE, JSON.stringify(state, null, 1));
let turn: Promise<unknown> = Promise.resolve();
/** 每個要求送出前都要過這裡：主機、次數、間隔。 */
function gate(url: string): Promise<void> {
  const mine = turn.then(async () => {
    const u = new URL(url);
    if (!isStage(url)) throw new Error(`不是測試主機：${u.host}`);
    if (state.stopped) throw new Error("之前收到 403，停止");
    if (state.used >= MOST) throw new Error("到達總次數上限");
    await new Promise((r) => { setTimeout(r, Math.max(0, state.last + GAP - Date.now())); });
    state.used++;
    state.last = Date.now();
    save();
  });
  turn = mine.catch(() => {});
  return mine;
}
const HIDE = /^(CheckMacValue|HashKey|HashIV|card4no|card6no|auth_code|IIS_Check_Number|IIS_Random_Number|RandomNumber|QRCode_.*|PosBarCode)$/i;
const show = (v: unknown) => JSON.stringify(v, (k, x) => (HIDE.test(k) ? "（略）" : x));
const guarded = (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
  const url = String(input instanceof globalThis.Request ? input.url : input);
  await gate(url);
  const r = await fetch(url, init), text = await r.clone().text();
  if (r.status === 403) { state.stopped = true; save(); }
  console.log(`  [${state.used}] ${r.status} ${new URL(url).pathname} ${r.headers.get("content-type")}`);
  if (init?.body && r.headers.get("content-type")?.includes("json") && !url.includes("//payment-")) {
    const o = JSON.parse(text), k = url.includes("einvoice") ? config.bill : config.shop, c = createDecipheriv("aes-128-cbc", k.key, k.iv);
    console.log("  外層", show({ ...o, Data: o.Data ? "（加密）" : o.Data }));
    if (o.Data) console.log("  內容", show(JSON.parse(decodeURIComponent(Buffer.concat([c.update(Buffer.from(o.Data, "base64")), c.final()]).toString("utf8").replace(/\+/g, "%20")))));
  } else if (url.includes("//payment-") && init?.body) console.log("  原文", text.replace(/(CheckMacValue|card4no|card6no|auth_code)=[^&]*/g, "$1=（略）").slice(0, 1500));
  return r;
}) as typeof fetch;

// ---- 正式會用的程式 ----
registerHooks({ load(url, context, next) {
  const r = next(url, context);
  return url.endsWith("/core/pay.ts") ? { ...r, source: `${String(r.source)}\nexport const inner = { ask, sealed, bill, verified, parse, hosts, signed, taipei, fromTaipei, cardTime, authNo, nextStep, act, lookUp, issue, findInvoice, cancelInvoice };\n` } : r;
} });
const pay = await import("../core/pay.ts"), inner = (pay as unknown as { inner: Record<string, (...a: any[]) => any> }).inner;
const none: Db = { end: async () => {}, tx: (run) => run(async () => [{ yes: false }]) };
const config = pay.payConfig(ENV)!;
if (config.mode !== "test" || Object.values(inner.hosts!(config) as Record<string, string>).some((h) => !isStage(h))) throw new Error("不是測試環境");
const d: Deps = { on: none, sys: none, config, sales: true, wrong: null, fetch: guarded, now: Date.now };
/** 做一件事，把結果或丟的錯印出來；不讓一個失敗擋住後面。 */
async function tell<T>(what: string, f: () => Promise<T>): Promise<T | null> {
  console.log(`# ${what}`);
  try { const r = await f(); console.log("  結果", show(r)); return r; } catch (e) { console.log("  丟錯", (e as Error).message.slice(0, 200)); return null; }
}

// ---- 付款頁 ----
/** 付款頁的指令檔只下載一次，之後從磁碟給 */
const kept = (url: string) => { const u = new URL(url); return join(DIR, `js-${(u.hostname === HOSTS[0] ? "" : u.hostname) + u.pathname}`.replace(/js-(.*)$/, (_, x: string) => `js-${x.replace(/\W+/g, "_")}`)); };
/** 開一個只連得到測試主機的 Chrome；run 拿到的頁面從本機的表單出發。 */
async function browse(fields: Record<string, string>, action: string, run: (p: Page) => Promise<void>) {
  await gate(action); // 先占一個位子，第一頁不再算
  const safe = (s: string) => s.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  const home = createServer((_, res) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><form method="post" action="${safe(action)}">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${safe(k)}" value="${safe(v)}">`).join("")}<button>前往付款</button></form>`));
  await new Promise<void>((ok) => { home.listen(0, "127.0.0.1", ok); });
  const browser = await chromium.launch({ channel: "chrome", args: [`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE *-stage.ecpay.com.tw`] });
  let first = true;
  try {
    const c = await browser.newContext({ locale: "zh-TW", serviceWorkers: "block", viewport: { width: 1000, height: 1400 } });
    c.on("request", (r: Request) => { if (r.redirectedFrom()) { state.used++; save(); console.log(`  [${state.used}] 轉址 ${new URL(r.url()).host}${new URL(r.url()).pathname}`); if (!isStage(r.url())) { console.log("  轉到不准的主機，關閉"); void c.close(); } } });
    // 掃碼用的即時連線，不需要
    await c.routeWebSocket(/./, (ws) => { void ws.close(); });
    await c.route("**/*", async (route) => {
      const r = route.request(), url = r.url(), kind = r.resourceType();
      if (new URL(url).hostname === "127.0.0.1") return route.continue();
      if (new URL(url).pathname === JQ && existsSync(kept(JQ_URL))) return route.fulfill({ contentType: "text/javascript", headers: { "access-control-allow-origin": "*" }, body: readFileSync(kept(JQ_URL)) });
      if (!isStage(url) || new URL(url).hostname.startsWith("signalr-")) { console.log("  擋下", new URL(url).host); return route.abort(); }
      if (["image", "font", "media", "stylesheet"].includes(kind)) return route.abort();
      if (kind === "script" && existsSync(kept(url))) return route.fulfill({ contentType: "text/javascript", body: readFileSync(kept(url)) });
      try {
        if (first) first = false; else await gate(url);
        console.log(`  [${state.used}] ${kind} ${r.method()} ${new URL(url).host}${new URL(url).pathname}`);
        if (kind !== "script") return await route.continue();
        const got = await route.fetch({ maxRedirects: 0 });
        if (got.status() === 200) writeFileSync(kept(url), await got.body());
        await route.fulfill({ response: got });
      } catch (e) { console.log("  停", (e as Error).message.slice(0, 120)); await route.abort().catch(() => {}); }
    });
    const p = await c.newPage();
    p.on("pageerror", (e) => { console.log("  頁面錯誤", e.message.slice(0, 200), (e.stack ?? "").split("\n").slice(1, 4).join(" ").slice(0, 400)); });
    await p.goto(`http://127.0.0.1:${(home.address() as AddressInfo).port}/`);
    await p.getByRole("button").click();
    await run(p);
  } finally { await browser.close(); home.close(); }
}
const tradeNo = () => `IVST${randomBytes(8).toString("hex").toUpperCase()}`;
/** 和 buy() 送的欄位一樣 */
const checkout = (no: string, at = Date.now(), amount = 2490) => inner.signed!({
  MerchantID: config.shop.merchant, MerchantTradeNo: no, MerchantTradeDate: inner.taipei!(at), PaymentType: "aio", TotalAmount: String(amount), TradeDesc: "OpenSaid 面試場次", ItemName: "面試場次 20 場",
  ReturnURL: `${config.base}/pay/notify`, ClientBackURL: `${config.base}/pay`, ChoosePayment: "Credit", EncryptType: "1", NeedExtraPaidInfo: "Y", UnionPay: "2"
}, config) as Record<string, string>;
const ACTION = `https://${HOSTS[0]}/Cashier/AioCheckOut/V5`;
const snap = async (p: Page, name: string) => { await p.screenshot({ path: join(DIR, `${name}.png`), fullPage: true }); console.log("  頁面", new URL(p.url()).host + new URL(p.url()).pathname, (await p.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 700)); };

// 付款頁的 jQuery 放在 gpayment-stage，不在准許的主機裡。同一個檔若准許的主機也有，而且雜湊值和頁面寫的一樣，就從本機給
const JQ = "/Scripts/jquery-3.7.1.min.js", JQ_SHA = "eqaw4I9IoPldjffqieTL/h7z0ejA9zc/fyXt+05KMl4=", JQ_URL = `https://${HOSTS[0]}${JQ}`;
type Made = { number: string; at: Date };
const order = (name: string): Row => { const o = state.orders[name]; if (!o) throw new Error(`沒有這筆：${name}`); return { ...o, paid_at: o.paid_at && new Date(o.paid_at) }; };
/** 查詢訂單，記下綠界的編號、授權單號與付款時間，用的是 paid() 的判讀 */
const look = (name: string) => tell(`查詢訂單 ${name}`, async () => {
  const f = inner.verified!(await inner.ask!(d, "/Cashier/QueryTradeInfo/V5", { MerchantID: config.shop.merchant, MerchantTradeNo: order(name).trade_no, TimeStamp: String(Math.floor(Date.now() / 1000)) }), config);
  if (f.TradeStatus !== "1") return f.TradeStatus;
  const o = { ecpay_no: f.TradeNo, auth_no: inner.authNo!(f.gwsr), paid_at: inner.fromTaipei!(f.PaymentDate) };
  Object.assign(state.orders[name]!, o);
  save();
  return o;
});
/** 只送一個要求：同一份回應存檔、比對，再交給 core/pay.ts 的 nextStep 判斷下一步。只判斷，不會送退款。 */
const detail = (name: string, o = order(name), via = guarded) => tell(`用訂單編號查明細 ${name}`, async () => {
  const url = `https://${HOSTS[2]}/1.0.0/CreditDetail/QueryTrade`, got = await via(url, { method: "POST", ...await wrapped(o) }), text = await got.text();
  const again: Deps = { ...d, fetch: (async () => new Response(text, { status: got.status })) as typeof fetch };
  const r: Row | string = await inner.sealed!(again, url, config.shop, {}).catch((e: Error) => e.message), v = typeof r === "string" ? null : r.RtnValue;
  const file = join(DIR, `detail-${o.trade_no}-${Date.now()}.json`);
  writeFileSync(file, show({ 時間: inner.taipei!(Date.now()), 訂單: o.trade_no, http: got.status, 內容: r }));
  console.log("  存檔", file);
  // 停手時 nextStep 會丟錯，訊息就是正式記錄會寫的代碼
  console.log("  nextStep", await (o.paid_at ? inner.nextStep!(again, { ...o }).then((x: string) => `下一步 ${x}`, (e: Error) => `停手 ${e.message}`) : "沒有付款時間，要先 look"));
  const at = (() => { try { return inner.cardTime!(v?.AuthTime); } catch (e) { return (e as Error).message; } })();
  return { 同一個授權單號: inner.authNo!(v?.TradeID) === o.auth_no, 授權比付款晚幾秒: typeof at === "number" ? (at - o.paid_at) / 1000 : at };
});
/** 和 sealed() 送的一樣：借它包好內容，不送出去 */
async function wrapped(o: Row): Promise<RequestInit> {
  let sent: RequestInit = {};
  await inner.sealed!({ ...d, fetch: async (_: string, init: RequestInit) => { sent = init; throw new Error(); } }, "", config.shop, { MerchantTradeNo: o.trade_no }).catch(() => {});
  return sent;
}
/** 直接送動作，不經過 act() 的時間限制（E 平常要等隔天） */
const send = (name: string, Action: string) => tell(`${name} 送 ${Action}`, async () => inner.parse!(await inner.ask!(d, "/CreditDetail/DoAction", { MerchantID: config.shop.merchant, MerchantTradeNo: order(name).trade_no, TradeNo: order(name).ecpay_no, Action, TotalAmount: String(order(name).amount) })).RtnCode);
const row = (more: Row = {}): Row => ({ order_id: "stage", work: "issue", relate_no: tradeNo(), tries: 1, plan: "pack20", credits: 20, amount: 2490, tax_id: "01034056", buyer_name: "虛構測試(台灣)股份有限公司 Fake Co., Ltd.", carrier: "ecpay", barcode: null, email: "buyer@example.com", ...more });
const steps: Record<string, (...a: string[]) => Promise<unknown>> = {
  /** 付款頁要先有這個檔 */
  jquery: async () => {
    const got = Buffer.from(await (await guarded(JQ_URL)).arrayBuffer()), sha = createHash("sha256").update(got).digest("base64");
    if (sha !== JQ_SHA) throw new Error("不是同一個檔");
    writeFileSync(kept(JQ_URL), got);
  },
  /** 只打開付款頁，看長什麼樣子 */
  look: async (name = "look") => {
    const no = tradeNo();
    state.orders[name] = { trade_no: no, amount: 2490 };
    save();
    await browse(checkout(no), ACTION, async (p) => {
      await p.waitForLoadState("load", { timeout: 60_000 }).catch(() => {});
      await p.waitForTimeout(8_000);
      await snap(p, name);
      console.log(show(await p.locator("input:visible, button:visible, a[id]:visible, [role=button]:visible, li:visible").evaluateAll((all) => all.map((e) => [e.tagName, e.id, e.getAttribute("name"), e.getAttribute("type"), (e.textContent ?? "").trim().slice(0, 20)]))));
    });
  },
  /** 先做過 look 與 pay。沒付款的、不存在的訂單：查詢、用訂單編號查明細、退款各回什麼 */
  unpaid: async () => {
    for (const no of [state.orders.look!.trade_no, state.orders.a!.trade_no, tradeNo()]) {
      const f = await tell(`查詢訂單 ${no}`, async () => inner.verified!(await inner.ask!(d, "/Cashier/QueryTradeInfo/V5", { MerchantID: config.shop.merchant, MerchantTradeNo: no, TimeStamp: String(Math.floor(Date.now() / 1000)) }), config));
      await tell("用訂單編號查明細", () => inner.sealed!(d, `https://${HOSTS[2]}/1.0.0/CreditDetail/QueryTrade`, config.shop, { MerchantTradeNo: no }));
      if (no === state.orders.a!.trade_no) await tell("對沒付款的訂單送 N", () => inner.act!(d, { trade_no: no, ecpay_no: f?.TradeNo, amount: 2490, paid_at: new Date() }, "N"));
    }
  },
  /** 同一個訂單編號再送一次付款頁：一樣的內容、金額不同 */
  again: async () => {
    for (const amount of [2490, 5990]) await browse(checkout(state.orders.a!.trade_no, Date.now(), amount), ACTION, async (p) => { await p.waitForTimeout(6_000); await snap(p, `again-${amount}`); });
  },
  /** 統編與手機條碼檢核。只用文件公開的測試商店統編、文件範例的條碼與明顯不成立的號碼 */
  checks: async () => {
    for (const no of ["01034056", "00000000", "12345678"]) await tell(`統編 ${no}`, () => inner.bill!(d, "/B2CInvoice/GetCompanyNameByTaxID", { UnifiedBusinessNo: no }));
    for (const code of ["/1234567", "/ZZZZZZZ", "/+++++++", "/ab"]) await tell(`手機條碼 ${code}`, () => inner.bill!(d, "/B2CInvoice/CheckBarcode", { BarCode: code }));
  },
  barcode: () => tell("手機條碼 /+++++++", () => inner.bill!(d, "/B2CInvoice/CheckBarcode", { BarCode: "/+++++++" })),
  /** 發票：開、重複開、查、作廢、折讓 */
  bills: async () => {
    const a = row(), b = row();
    // 第一張開不成（例如沒有字軌）就停，不浪費次數
    const made = await tell("開發票（名稱有括號、句點、逗號）", () => inner.issue!(d, a) as Promise<Made>);
    if (!made) return;
    await tell("同一個自訂編號再開一次", () => inner.issue!(d, a));
    await tell("作廢", () => inner.cancelInvoice!(d, { ...a, number: made.number, issued_at: made.at }));
    await tell("查已作廢的", () => inner.findInvoice!(d, a));
    const other = await tell("第二張", () => inner.issue!(d, b) as Promise<Made>);
    if (!other) return;
    const less = { InvoiceNo: other.number, InvoiceDate: inner.taipei!(other.at.getTime()).slice(0, 10).replaceAll("/", "-"), AllowanceNotify: "E", NotifyMail: b.email, AllowanceAmount: 2490, Items: [{ ItemSeq: 1, ItemName: "面試場次 20 場", ItemCount: 1, ItemWord: "式", ItemPrice: 2490, ItemTaxType: "1", ItemAmount: 2490 }] };
    for (const what of ["全額折讓", "再折讓一次"]) await tell(what, () => inner.bill!(d, "/B2CInvoice/Allowance", less));
  },
  /** 格式對、但不存在的手機條碼，開發票會怎樣 */
  ghost: () => tell("存到不存在的手機條碼 /+++++++", () => inner.issue!(d, row({ carrier: "mobile", barcode: "/+++++++" }))),
  /** 不連線：用假的回應確認 detail 印得出下一步、停手的原因，也存得了檔 */
  fake: async () => {
    const o: Row = { trade_no: "IVST0000000000000000", amount: 2490, auth_no: "14880592", paid_at: new Date("2026-12-28T06:55:22+08:00") }, was = state.used;
    const reply = (inside: unknown) => (async () => {
      const c = createCipheriv("aes-128-cbc", config.shop.key, config.shop.iv);
      return Response.json({ MerchantID: Number(config.shop.merchant), TransCode: 1, TransMsg: "Success!", Data: Buffer.concat([c.update(encodeURIComponent(JSON.stringify(inside)), "utf8"), c.final()]).toString("base64") });
    }) as typeof fetch;
    const say = (Status: string, CloseData: unknown = {}, more: Row = {}) => reply({ RtnMsg: "", RtnValue: { TradeID: 14880592, Amount: 2490, ClsAmt: 0, AuthTime: "2026/12/28 06:55:10", Status, ...more }, CloseData });
    const shot = (Status: string, Amount = 2490) => ({ Status, Amount, DateTime: "2026/12/29 02:00:00" });
    for (const [what, via] of Object.entries({
      已授權: say("Authorized"), 已關帳: say("Captured", [shot("Captured")]), 退刷後: say("Captured", [shot("Captured"), shot("To be captured", -2490)]),
      沒看過的狀態: say("Has been settled", [shot("Has been settled")]), 別筆的單號: say("Captured", [shot("Captured")], { TradeID: 1 }), 看不懂的時間: say("Captured", [shot("Captured")], { AuthTime: "12/28/2026" }),
      查不到: reply({ RtnCode: 10000185, RtnMsg: "Cant not find the trade data" }), 解不開: (async () => new Response("<html>")) as typeof fetch
    })) await detail(what, o, via);
    assert.equal(state.used, was, "不可以連線");
  },
  /** 付款後：run <名稱或訂單編號> <動作>...；動作是 look、detail，或 C（關帳）、R（退刷）、E（取消關帳）、N（放棄）。例如 run p2 look detail R detail */
  run: async (given = "", ...todo) => {
    const name = Object.keys(state.orders).find((k) => state.orders[k]!.trade_no === given) ?? given;
    if (/^IVST[0-9A-F]{16}$/.test(name)) state.orders[name] = { trade_no: name, amount: 2490 };
    for (const x of todo) await (x === "look" ? look(name) : x === "detail" ? detail(name) : send(name, x));
  },
  /** 用公開的測試卡付一筆：pay <名稱> */
  pay: async (name = "a") => {
    const no = tradeNo();
    state.orders[name] = { trade_no: no, amount: 2490 };
    save();
    await browse(checkout(no), ACTION, async (p) => {
      p.on("dialog", (x) => { console.log("  對話框", x.message()); void x.accept(); });
      await p.locator("#CCpart4").waitFor({ timeout: 60_000 });
      await p.waitForTimeout(3_000);
      for (let i = 0; i < 4; i++) { await p.locator(`#CCpart${i + 1}`).click(); await p.locator(`#CCpart${i + 1}`).pressSequentially(CARD.no.slice(i * 4, i * 4 + 4), { delay: 60 }); }
      await p.locator("#creditMM").fill("12");
      await p.locator("#creditYY").fill("30");
      await p.locator("#CreditBackThree").fill(CARD.code);
      await p.locator("#card_rem").uncheck();
      await p.locator("#CCHolderTemp").fill(CARD.name);
      await p.locator("#CellPhoneCheck").fill("0900000000");
      await p.locator("#EmailTemp").fill("buyer@example.com");
      await p.locator("#CreditPaySubmit").click();
      // 測試環境第一次按只跳提醒，關掉再按一次才會送
      await p.getByText("付款測試環境").first().waitFor();
      await p.getByRole("button", { name: "關閉" }).click();
      await p.waitForTimeout(2_000);
      await p.locator("#CreditPaySubmit").click();
      const sure = p.getByRole("button", { name: "確定", exact: true });
      await sure.waitFor({ timeout: 8_000 }).catch(async (e) => { await snap(p, `${name}-stuck`); writeFileSync(join(DIR, `${name}-stuck.html`), await p.content()); throw e; });
      console.log("  確認", (await p.locator(".pp-container").allInnerTexts()).join(" "));
      await sure.click();
      await p.waitForTimeout(15_000);
      // 綠界自己的模擬 3D 頁，驗證碼是文件公開的固定值；其他驗證頁一律停在這裡
      if (!p.url().startsWith("https://cc-stage.ecpay.com.tw/")) return snap(p, `${name}-stuck`);
      await p.locator("#GetOTPPwd").click();
      await p.locator("#OTP").fill(CARD.sms);
      await p.locator("#OTPSend").click();
      await p.waitForTimeout(18_000);
      await snap(p, `${name}-done`);
    });
  }
};
const [step = "", ...rest] = process.argv.slice(2);
if (!steps[step]) throw new Error(`步驟：${Object.keys(steps).join("、")}`);
await steps[step]!(...rest);
console.log(`已用 ${state.used} 個要求`);
