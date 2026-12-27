// 收款設定：測試環境不能連到正式收款網址；設定有問題只關掉付款、不讓網站起不來；錯誤訊息不含值。寫功能的人不能改 tests/pay*。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BILL, SHOP } from "./pay-ecpay.ts";
import { checks, clean, DAY, ENV, HOUR, openPay, payModule, type Pg } from "./pay-kit.ts";
import { taxId } from "./signup-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); }, { timeout: 40000 });
after(() => pg?.close());
const check = checks(() => pg);

type Env = Record<string, string | undefined>;
const LIVE: Env = { ...ENV, NODE_ENV: "production", ECPAY_MODE: "live", ECPAY_SELLER_NAME: "虛構收款有限公司", ECPAY_SELLER_TAX_ID: taxId() };
/** 要丟錯，訊息提到那個變數，而且沒有任何值 */
async function stops(env: Env, about: RegExp) {
  const { payConfig } = await payModule();
  assert.throws(() => payConfig(env), (e: Error) => { assert.match(e.message, about); clean("錯誤訊息", `${e.message}${e.stack}`); return true; }, String(about));
}
const KEYS = ["PUBLIC_BASE_URL", "ECPAY_MERCHANT_ID", "ECPAY_HASH_KEY", "ECPAY_HASH_IV", "ECPAY_INVOICE_MERCHANT_ID", "ECPAY_INVOICE_HASH_KEY", "ECPAY_INVOICE_HASH_IV"];

test("完全沒有設定：還沒開放購買，不是錯誤", async () => {
  const { payConfig } = await payModule();
  for (const env of [{}, { NODE_ENV: "production", PUBLIC_BASE_URL: "https://pay.example.com" }, { ECPAY_MODE: "", ECPAY_HASH_KEY: "" }] as Env[]) assert.equal(payConfig(env), null);
});
test("正式：少任何一個都不能用，收款單位的名稱與統編也是", async () => {
  const { payConfig } = await payModule(), c = payConfig(LIVE)!;
  assert.equal(c.mode, "live");
  assert.deepEqual(c.seller, { name: LIVE.ECPAY_SELLER_NAME, tax_id: LIVE.ECPAY_SELLER_TAX_ID });
  for (const k of [...KEYS, "ECPAY_SELLER_NAME", "ECPAY_SELLER_TAX_ID"]) for (const v of [undefined, "", "  "]) await stops({ ...LIVE, [k]: v }, new RegExp(k));
  await stops({ ...LIVE, ECPAY_SELLER_TAX_ID: "12345678" }, /ECPAY_SELLER_TAX_ID/);
});
test("測試：收款單位可以還沒有，其他缺了就拒絕", async () => {
  const { payConfig } = await payModule(), c = payConfig(ENV)!;
  assert.deepEqual([c.mode, c.seller, c.base], ["test", null, "https://pay.example.com"]);
  for (const k of KEYS) await stops({ ...ENV, [k]: undefined }, new RegExp(k));
});
test("不需要商家檢查碼：沒有也能用；舊的還留著、寫成什麼都不算錯", async () => {
  const { payConfig } = await payModule();
  for (const env of [ENV, LIVE]) for (const v of [undefined, "", "abc", "11223344"]) assert.deepEqual(payConfig({ ...env, ECPAY_CREDIT_CHECK: v }), payConfig(env));
});
test("模式沒寫、寫錯、只設了一部分：拒絕，不猜", async () => {
  for (const mode of [undefined, "", "production", "TEST", "live ", "stage"]) await stops({ ...ENV, ECPAY_MODE: mode }, /ECPAY_MODE/);
  await stops({ ECPAY_HASH_KEY: SHOP.key }, /ECPAY_MODE/);
});
test("本機與開發環境不能用正式收款；正式網站不能用測試收款（測試卡會變成真的場次）", async () => {
  for (const NODE_ENV of [undefined, "development", "test"]) await stops({ ...LIVE, NODE_ENV }, /ECPAY_MODE/);
  await stops({ ...LIVE, VERCEL_ENV: "preview" }, /ECPAY_MODE/);
  await stops({ ...ENV, NODE_ENV: "production", VERCEL_ENV: "production" }, /ECPAY_MODE/);
  assert.equal((await payModule()).payConfig({ ...ENV, NODE_ENV: "production", VERCEL_ENV: "preview" })!.mode, "test");
});
test("正式的網站網址一定是 https，不能帶路徑；金鑰長度要對", async () => {
  for (const url of ["http://pay.example.com", "pay.example.com", "https://localhost:3210", "https://pay.example.com/x"]) await stops({ ...LIVE, PUBLIC_BASE_URL: url }, /PUBLIC_BASE_URL/);
  for (const k of ["ECPAY_HASH_KEY", "ECPAY_INVOICE_HASH_KEY", "ECPAY_INVOICE_HASH_IV", "ECPAY_HASH_IV"]) await stops({ ...LIVE, [k]: BILL.key.slice(1) }, new RegExp(k));
});

async function setup(env: Env) {
  const m = await payModule();
  assert.equal(typeof m.paySetup, "function", "沒有 paySetup");
  return m.paySetup(env);
}
const READY: Env = { ...LIVE, PAY_DATABASE_URL: "postgres://fake", CRON_SECRET: "fake-cron-secret-0000" };
test("設定寫錯只關掉付款：不丟錯，說得出是哪個變數，不含值", async () => {
  const bad: [Env, RegExp][] = [...KEYS, "ECPAY_SELLER_NAME", "ECPAY_SELLER_TAX_ID", "PAY_DATABASE_URL", "CRON_SECRET"].map((k) => [{ ...READY, [k]: undefined }, new RegExp(k)]);
  bad.push([{ ...READY, CRON_SECRET: "too-short" }, /CRON_SECRET/], [{ ...READY, ECPAY_MODE: "Live" }, /ECPAY_MODE/], [{ ...ENV, NODE_ENV: "production", VERCEL_ENV: "production" }, /ECPAY_MODE/], [{ ...ENV, ECPAY_HASH_IV: SHOP.iv.slice(1) }, /ECPAY_HASH_IV/]);
  for (const [env, about] of bad) {
    const s = await setup(env);
    assert.deepEqual([s.config, s.sales], [null, false], String(about));
    assert.match(s.wrong ?? "", about);
    clean("錯誤訊息", s.wrong!);
    assert.ok(!s.wrong!.includes("too-short"));
  }
});
test("設定正確、完全沒設定：都不算寫錯", async () => {
  assert.deepEqual(await setup({}), { config: null, sales: true, wrong: null });
  for (const env of [READY, ENV]) { const s = await setup(env); assert.deepEqual([s.config?.base, s.sales, s.wrong], ["https://pay.example.com", true, null]); }
});
test("PAY_SALES：沒寫或 on 照賣；off 停賣；看不懂的當作停賣，也算寫錯，但其他付款功能照常", async () => {
  for (const [v, sales, wrong] of [[undefined, true, false], ["", true, false], ["on", true, false], ["off", false, false], ["OFF", false, true], ["no", false, true]] as const) {
    const s = await setup({ ...READY, PAY_SALES: v });
    assert.deepEqual([s.config?.mode, s.sales, /PAY_SALES/.test(s.wrong ?? "")], ["live", sales, wrong], String(v));
  }
});
check("網站啟動時設定寫錯：不丟錯，記一行變數名稱；拿設定也不丟", async (w) => {
  await setup({});
  const was = { ...process.env };
  Object.assign(process.env, ENV, { ECPAY_MODE: "live", NEXT_RUNTIME: "nodejs" });
  delete process.env.ECPAY_HASH_KEY;
  try {
    const { register } = await import("../instrumentation.ts");
    const lines = await w.said(() => register());
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0]!, /ECPAY_/);
    clean("啟動時的記錄", lines[0]!);
    assert.deepEqual([w.m.site().config, w.m.site().sales], [null, false]);
    assert.match(w.m.site().wrong!, /ECPAY_/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k];
    Object.assign(process.env, was);
  }
});

for (const live of [false, true])
  check(`${live ? "正式" : "測試"}設定：付款、查詢、檢核、退款、發票全部只連${live ? "正式" : "測試"}網址`, async (w) => {
    // 替身只認得那一種網址，連到別的會記成錯誤
    const a = await w.order("pack20", { carrier: "mobile", barcode: "/AB+1-.9" }), b = await w.order();
    for (const o of [a, b]) w.ec.pay(o.t);
    w.later(HOUR);
    await w.sweep();
    w.later(DAY);
    await w.sweep();
    assert.deepEqual(await w.refund(b.id), { ok: true, status: "refunded" });
    w.later(HOUR);
    await w.sweep();
    await w.books(20, [[a, "paid"], [b, "refunded"]]);
    const seen = new Set(w.ec.calls.map((c) => c.path));
    assert.ok(["/Cashier/QueryTradeInfo/V5", "/CreditDetail/DoAction", "/B2CInvoice/Issue", "/B2CInvoice/Invalid", "/B2CInvoice/CheckBarcode", "/B2CInvoice/GetCompanyNameByTaxID", "/1.0.0/CreditDetail/QueryTrade"].every((p) => seen.has(p)), [...seen].join());
  }, { live });

test("網頁的安全規則：/pay 可以把表單送到綠界，而且只有綠界", async () => {
  const load = async (mode: string) => {
    const was = process.env.ECPAY_MODE;
    process.env.ECPAY_MODE = mode;
    try { return (await import(`../next.config.mjs?pay-${mode}`)).default as { headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]> }; } finally { if (was === undefined) delete process.env.ECPAY_MODE; else process.env.ECPAY_MODE = was; }
  };
  const { getPathMatch } = await import("next/dist/shared/lib/router/utils/path-match.js");
  for (const [mode, host] of [["test", "https://payment-stage.ecpay.com.tw"], ["live", "https://payment.ecpay.com.tw"]] as const) {
    const rules = await (await load(mode)).headers();
    const csp = rules.filter((r) => getPathMatch(r.source)("/pay")).flatMap((r) => r.headers).filter((h) => h.key === "Content-Security-Policy").at(-1)!.value;
    for (const path of ["/", "/members", "/pay/notify"]) {
      const other = rules.filter((r) => getPathMatch(r.source)(path)).flatMap((r) => r.headers).filter((h) => h.key === "Content-Security-Policy").at(-1)!.value;
      assert.match(other, /form-action 'self'(;|$)/, `${path} 不用放行`);
    }
    assert.deepEqual(/form-action ([^;]*)/.exec(csp)![1]!.trim().split(/\s+/).sort(), ["'self'", host].sort(), mode);
  }
});
