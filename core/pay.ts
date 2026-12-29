// 付款：綠界信用卡一次付清、查詢、全額退款、電子發票。規則在資料庫（db/0006_pay.sql），約定見 CONTRACT.md「付款」。這裡不碰 next/*。
// 等綠界的時候不能開著資料庫交易。綠界的回覆看不懂就丟 Unclear，不記成功也不記失敗，留給下一次排程。
// 記錄只寫代碼：綠界的原文可能有卡號片段，不能記，也不能存。
// 綠界文件（https://developers.ecpay.com.tw 底下）：檢查碼 /2902/、產生訂單 /2862/ 與 /2866/、付款結果通知 /2878/、額外欄位 /5675/、查詢訂單 /2890/、
//   請退款 /2885/ 與流程 /2883/、用訂單編號查信用卡明細 /9088/、統一編號 /32089/、手機條碼 /7886/、開立發票 /7896/、作廢 /7906/、折讓 /7901/、查發票 /7923/、加密 /7958/
import { createCipheriv, createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { tell as alarm } from "./alert.ts";
import { as, db, payDb, type Db, type Query, type Row } from "./db.ts";
import { codeOf, messageOf, UserError } from "./errors.ts";
import { id as uuid } from "./hiring.ts";
import type { Staff } from "./quota.ts";

export type Plan = "pack20" | "pack60";
/** 畫面用的價目。真正的價格在資料庫的 iv.pay_plan，兩邊不同就不給下單。 */
export const PLANS: Record<Plan, { credits: number; amount: number }> = { pack20: { credits: 20, amount: 2490 }, pack60: { credits: 60, amount: 5990 } };

type Keys = { merchant: string; key: string; iv: string };
/** 有金鑰，不能送到瀏覽器，也不能印出來。 */
export type Config = { mode: "test" | "live"; base: string; seller: { name: string; tax_id: string } | null; shop: Keys; bill: Keys };
/** sales 是 false：只停止下單。wrong：設定哪裡寫錯，只有變數名稱。 */
export type Setup = { config: Config | null; sales: boolean; wrong: string | null };
export type Deps = Setup & { on: Db; sys: Db; fetch: typeof fetch; now: () => number };
type Open = Deps & { config: Config };
type Fields = Record<string, string>;
type No = { ok: false; code: string };
export type Order = {
  id: string; trade_no: string; plan: Plan; credits: number; amount: number; status: "pending" | "paid" | "failed" | "expired" | "refunding" | "refunded"; created_at: Date; paid_at: Date | null;
  refund: { ok: true } | No;
  invoice: { status: "todo" | "issued" | "void" | "allowance" | "none"; number: string | null } | null;
  /** 手機條碼開不成，發票已改存綠界載具 */
  moved: boolean;
};
/** 這一筆問不出結果，等人工或下一次再看。訊息只能是這個檔案寫好的字。 */
class Unclear extends Error {}

const no = (code: string): No => ({ ok: false, code });
const SAY: Record<string, string> = {
  pay_stopped: "付款暫時不能使用，請稍後再試。這次沒有建立訂單，也沒有扣款。剩下的場次與退款不受影響。",
  refund_off: "現在沒有開放線上退款，請聯絡我們處理。"
};
/** 代碼變成給人看的一句話。 */
export const say = (code: string): string => (Object.hasOwn(SAY, code) ? SAY[code]! : messageOf(code || "unavailable")!);
/** 資料庫自己丟的代碼（raise），和這一筆的內容有關；其他的才是資料庫出錯。 */
const raised = (e: unknown) => (e as { code?: unknown })?.code === "P0001";
/** which 是我方訂單編號。外面送來、還沒和資料庫核對過的編號不能寫進來。 */
const note = (what: string, which: string, e: unknown) => {
  console.error("[pay]", what, which, e instanceof Unclear || raised(e) ? (e as Error).message : ((e as { code?: unknown })?.code ?? (e as Error)?.name));
  void alarm("pay_error", which); // 不是訂單編號的，alert.ts 會丟掉
};

// ---- 設定 ----
type Env = Record<string, string | undefined>;
/** 和資料庫的 iv.tax_id_ok 同一個規則（來源寫在 db/0005_signup.sql）。 */
function taxOk(v: string) {
  if (!/^\d{8}$/.test(v) || v === "00000000") return false;
  const sum = [...v].reduce((n, c, i) => { const x = Number(c) * [1, 2, 1, 2, 1, 2, 4, 1][i]!; return n + Math.floor(x / 10) + (x % 10); }, 0);
  return sum % 5 === 0 || (v[6] === "7" && sum % 5 === 4);
}
/** 沒有任何 ECPAY_ 設定是 null，代表還沒開放購買。缺一部分、寫錯或混用就丟錯，訊息只有變數名稱。 */
export function payConfig(env: Env): Config | null {
  if (!Object.keys(env).some((k) => k.startsWith("ECPAY_") && env[k]?.trim())) return null;
  const need = (name: string, rule: RegExp | ((v: string) => boolean) = /./) => {
    const v = env[name]?.trim() ?? "";
    if (!v || !(rule instanceof RegExp ? rule.test(v) : rule(v))) throw new Error(`${name} is missing or invalid`);
    return v;
  };
  // 不去空白、不猜
  const mode = env.ECPAY_MODE;
  if (mode !== "test" && mode !== "live") throw new Error("ECPAY_MODE must be test or live");
  const real = env.NODE_ENV === "production" && (env.VERCEL_ENV || "production") === "production";
  if (real !== (mode === "live")) throw new Error("ECPAY_MODE must be live on the real site, and test everywhere else");
  const base = need("PUBLIC_BASE_URL", (v) => {
    if (!URL.canParse(v)) return false;
    const u = new URL(v);
    if (u.href !== `${u.origin}/` || !/^https?:$/.test(u.protocol)) return false;
    // 綠界只送得到 443
    return mode === "test" || (u.protocol === "https:" && !u.port && /\.[a-z]/i.test(u.hostname));
  });
  const keys = (name: string): Keys => ({ merchant: need(`${name}MERCHANT_ID`, /^[0-9A-Za-z]{1,10}$/), key: need(`${name}HASH_KEY`, /^[\x21-\x7e]{16}$/), iv: need(`${name}HASH_IV`, /^[\x21-\x7e]{16}$/) });
  const seller = mode === "live" || env.ECPAY_SELLER_NAME?.trim() || env.ECPAY_SELLER_TAX_ID?.trim() ? { name: need("ECPAY_SELLER_NAME"), tax_id: need("ECPAY_SELLER_TAX_ID", taxOk) } : null;
  return { mode, base: new URL(base).origin, seller, shop: keys("ECPAY_"), bill: keys("ECPAY_INVOICE_") };
}
/** 不丟錯。設定寫錯或缺少只關掉付款，網站照常；PAY_SALES 寫錯先當作停賣。 */
export function paySetup(env: Env): Setup {
  let config: Config | null = null;
  const wrong: string[] = [], sales = env.PAY_SALES || "on";
  try {
    const c = payConfig(env);
    if (c?.mode === "live") {
      if (!env.PAY_DATABASE_URL?.trim()) throw new Error("PAY_DATABASE_URL is missing");
      // 沒有排程就補不回漏掉的通知，也不會開發票
      if ((env.CRON_SECRET?.trim().length ?? 0) < 32) throw new Error("CRON_SECRET is missing or too short");
    }
    config = c;
  } catch (e) {
    wrong.push((e as Error).message);
  }
  const off = wrong.length > 0;
  if (sales !== "on" && sales !== "off") wrong.push("PAY_SALES must be on or off");
  return { config, sales: !off && sales === "on", wrong: wrong.join("; ") || null };
}
const tellWrong = (wrong: string) => {
  console.error("[pay]", "config", wrong);
  void alarm("pay_config");
};
/** 網站啟動時檢查一次（instrumentation.ts）。有問題只記一行，不丟錯。 */
export function checkPay(env: Env = process.env): void {
  const { wrong } = paySetup(env);
  if (wrong) tellWrong(wrong);
}
/** 網站用的那一份。資料庫用到才連。 */
export const site = (): Deps => ({
  on: { tx: async (run) => (await db()).tx(run), end: async () => {} },
  sys: { tx: async (run) => (await payDb()).tx(run), end: async () => {} },
  ...paySetup(process.env), fetch: globalThis.fetch, now: Date.now
});

// ---- 綠界的格式 ----
const hosts = ({ mode }: Config) => (mode === "live" ? { pay: "https://payment.ecpay.com.tw", bill: "https://einvoice.ecpay.com.tw", more: "https://ecpayment.ecpay.com.tw" } : { pay: "https://payment-stage.ecpay.com.tw", bill: "https://einvoice-stage.ecpay.com.tw", more: "https://ecpayment-stage.ecpay.com.tw" });
/** 台灣時間 yyyy/MM/dd HH:mm:ss */
const taipei = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ").replaceAll("-", "/");
function fromTaipei(v: unknown): Date {
  const m = /^(\d{4})[/-](\d\d)[/-](\d\d) (\d\d:\d\d:\d\d)$/.exec(String(v)), at = new Date(m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}+08:00` : NaN);
  if (Number.isNaN(at.getTime())) throw new Unclear("bad_time");
  return at;
}
/** 信用卡明細的時間：文件 9088 寫 yyyy/MM/dd HH:mm:ss，實測早上的一樣；下午的還沒實測，舊的明細（/2894/）範例是「2016/5/12 下午 07:09:17」，兩種都認，小時一位或兩位數都收。其他的不猜。 */
function cardTime(v: unknown): number {
  const m = /^(\d{4})\/(\d\d?)\/(\d\d?) (?:(上午|下午) )?(\d\d?)(:\d\d:\d\d)$/.exec(String(v)), h = Number(m?.[5]);
  if (!m || (m[4] && (h < 1 || h > 12))) throw new Unclear("auth_time_unreadable");
  const two = (n: unknown) => String(n).padStart(2, "0"), hour = m[4] ? (h % 12) + (m[4] === "下午" ? 12 : 0) : h;
  const text = `${m[1]}/${two(m[2])}/${two(m[3])} ${two(hour)}${m[6]}`, at = Date.parse(`${text.slice(0, 10).replaceAll("/", "-")}T${text.slice(11)}+08:00`);
  // 2 月 30 日這種會被算成別天
  if (Number.isNaN(at) || taipei(at) !== text) throw new Unclear("auth_time_unreadable");
  return at;
}
/** 授權單號：前面可能補零，去掉才比得起來。沒有或看不懂是 null。 */
const authNo = (v: unknown) => /^0*([1-9]\d{0,11})$/.exec(String(v ?? ""))?.[1] ?? null;
/** 和 .NET 的 UrlEncode 一樣，差在大小寫；檢查碼會再全部轉小寫。 */
const urlencode = (s: string) => encodeURIComponent(s).replace(/~/g, "%7E").replace(/'/g, "%27").replace(/%20/g, "+");
function mac(f: Fields, { key, iv }: Keys) {
  const low = (s: string) => s.toLowerCase(), names = Object.keys(f).filter((k) => k !== "CheckMacValue").sort((a, b) => (low(a) < low(b) ? -1 : 1));
  return createHash("sha256").update(low(urlencode(`HashKey=${key}&${names.map((k) => `${k}=${f[k]}`).join("&")}&HashIV=${iv}`))).digest("hex").toUpperCase();
}
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const signed = (f: Fields, c: Config): Fields => ({ ...f, CheckMacValue: mac(f, c.shop) });
function parse(text: string): Fields {
  const all = [...new URLSearchParams(text)], f = Object.fromEntries(all);
  if (Object.keys(f).length !== all.length) throw new Unclear("repeated_field");
  return f;
}
/** 綠界簽過的內容：檢查碼與商店編號都要對。 */
function verified(text: string, { shop }: Config): Fields {
  const f = parse(text), given = f.CheckMacValue ?? "";
  if (!/^[0-9A-F]{64}$/.test(given) || !same(given, mac(f, shop))) throw new Unclear("bad_mac");
  if (f.MerchantID !== shop.merchant) throw new Unclear("other_merchant");
  return f;
}
const TAX = "/B2CInvoice/GetCompanyNameByTaxID", BARCODE = "/B2CInvoice/CheckBarcode";
async function post(d: Open, url: string, type: string, body: string): Promise<string> {
  let status: number, text: string;
  try {
    const r = await d.fetch(url, { method: "POST", headers: { "content-type": type }, body, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000) });
    status = r.status;
    text = await r.text();
  } catch { throw new Unclear("no_answer"); }
  // 問得太快，綠界要求先停 30 分鐘。檢核被擋只停檢核，退款與發票照送
  if (status === 403) await d.sys.tx((q) => q(`select iv.${url.endsWith(TAX) || url.endsWith(BARCODE) ? "pay_pause_checks" : "pay_pause"}($1)`, [new Date(d.now())]));
  if (status < 200 || status > 299) throw new Unclear(`http_${status}`);
  return text;
}
const ask = (d: Open, path: string, f: Fields) => post(d, hosts(d.config).pay + path, "application/x-www-form-urlencoded", new URLSearchParams(signed(f, d.config)).toString());
/** 內容加密的那幾支：傳輸成功而且解得開才有回覆，有沒有做成要看裡面。 */
async function sealed(d: Open, url: string, { merchant, key, iv }: Keys, data: Row): Promise<Row> {
  const c = createCipheriv("aes-128-cbc", key, iv);
  const Data = Buffer.concat([c.update(urlencode(JSON.stringify({ MerchantID: merchant, ...data })), "utf8"), c.final()]).toString("base64");
  const text = await post(d, url, "application/json", JSON.stringify({ MerchantID: merchant, RqHeader: { Timestamp: Math.floor(d.now() / 1000) }, Data }));
  try {
    const o = JSON.parse(text) as Row, back = createDecipheriv("aes-128-cbc", key, iv);
    if (Number(o.TransCode) !== 1 || String(o.MerchantID) !== merchant) throw new Error();
    const r: unknown = JSON.parse(decodeURIComponent(Buffer.concat([back.update(Buffer.from(o.Data, "base64")), back.final()]).toString("utf8").replace(/\+/g, "%20")));
    if (!r || typeof r !== "object") throw new Error();
    return r;
  } catch { throw new Unclear("sealed_unreadable"); }
}
/** 發票：有沒有做成看 RtnCode。 */
async function bill(d: Open, path: string, data: Row): Promise<Row> {
  const r = await sealed(d, hosts(d.config).bill + path, d.config.bill, data);
  if (!/^\d+$/.test(String(r.RtnCode))) throw new Unclear("invoice_unreadable");
  return r;
}
/** 檢核統編或手機條碼。暫停中、連不上、看不懂都是 null：當作問不到。which 不能是統編或條碼，會進記錄。 */
async function check(d: Open, which: string, path: string, data: Row): Promise<Row | null> {
  if ((await d.sys.tx((q) => q("select iv.pay_checks_paused($1) as yes", [new Date(d.now())])))[0]!.yes) return null;
  try { return await bill(d, path, data); } catch (e) {
    if (!(e instanceof Unclear)) throw e;
    note("check", which, e);
    return null;
  }
}
/** 手機條碼在不在；問不到是 null。 */
async function barcodeExists(d: Open, which: string, code: string): Promise<boolean | null> {
  const r = await check(d, which, BARCODE, { BarCode: code });
  if (!r) return null;
  if (Number(r.RtnCode) === 1 && (r.IsExist === "Y" || r.IsExist === "N")) return r.IsExist === "Y";
  // 只記固定的代碼：綠界的回覆可能有條碼
  note("check", which, new Unclear("barcode_unreadable"));
  return null;
}

// ---- 下單與通知 ----
const item = (credits: number) => `面試場次 ${credits} 場`;
const short = (v: unknown) => (typeof v === "string" && v.length <= 100 && !v.includes("\0") ? v : null);

/** 發票會開給誰。name 是空的就要請買的人填抬頭：沒有登記統編，或公司名稱不能當抬頭。和 iv.pay_buyer 同一個規則，最後由資料庫核對。lost：統編被取消了，不能購買。 */
export const billTo = async (q: Query) => (await q(`select tax_id, case when tax_id is not null and length(n) between 1 and 60 and n !~ '[[:cntrl:]]' then n end as name, iv.tax_lost() as lost
  from iv.tenants, lateral (select btrim(normalize(name, NFKC), E' \\t\\r\\n') as n) x`))[0] as { tax_id: string | null; name: string | null; lost: boolean };

/** 只看 plan、carrier、barcode、tax、buyer。成功後由瀏覽器把 fields 用 POST 送到 action。 */
export async function buy(d: Deps, who: Staff, input: Record<string, unknown>): Promise<{ ok: true; id: string; action: string; fields: Fields } | No> {
  const { config } = d;
  if (!config) return no("pay_off");
  if (!d.sales) return no("sales_off");
  try {
    const plan = short(input.plan), carrier = short(input.carrier);
    if (!plan || !Object.hasOwn(PLANS, plan)) throw new UserError("bad_plan");
    const barcode = short(input.barcode), given = () => [plan, carrier, barcode, short(input.tax), short(input.buyer), new Date(d.now())];
    // 先記一次、提交，再問綠界。回空的是暫停中，照格式收。次數用完時，綠界載具也照格式收，手機條碼不行；其他內容都查過了，下單時還會再查一次
    const [ask] = await as(who, (q) => q("select iv.pay_check($1, $2, $3, $4, $5, $6) as tax", given()), d.on).catch((e): Row[] => {
      if (carrier === "ecpay" && codeOf(e) === "check_limit") return [{ tax: null }];
      throw e;
    });
    if (ask!.tax) {
      const on = { ...d, config };
      // 只有檢查碼錯才擋；查不到公司名稱不代表不存在
      if (Number((await check(on, "下單前的統編", TAX, { UnifiedBusinessNo: ask!.tax }))?.RtnCode) === 1200125) return no("tax_id_unknown");
    }
    // 不存在的條碼，綠界照樣開得成發票，買的人收不到。所以要確定存在才放行；問不到就請他等一下，或改選綠界載具
    if (carrier === "mobile") {
      const exists = ask!.tax ? await barcodeExists({ ...d, config }, "下單前的手機條碼", barcode!) : null;
      if (!exists) return no(exists === false ? "barcode_unknown" : "barcode_unchecked");
    }
    const o = await as(who, async (q) => {
      const [made] = await q("select * from iv.pay_start($1, $2, $3, $4, $5, $6)", given());
      const shown = PLANS[plan as Plan];
      if (made!.amount !== shown.amount || made!.credits !== shown.credits) throw new Error("price differs from the database");
      return made!;
    }, d.on);
    return {
      ok: true, id: o.id, action: `${hosts(config).pay}/Cashier/AioCheckOut/V5`,
      fields: signed({
        MerchantID: config.shop.merchant, MerchantTradeNo: o.trade_no, MerchantTradeDate: taipei(o.created_at.getTime()), PaymentType: "aio", TotalAmount: String(o.amount),
        TradeDesc: "OpenSaid 面試場次", ItemName: item(o.credits), ReturnURL: `${config.base}/pay/notify`, ClientBackURL: `${config.base}/pay`, ChoosePayment: "Credit", EncryptType: "1",
        // 退款要用通知裡的授權單號。銀聯卡關帳前不能取消，所以不收
        NeedExtraPaidInfo: "Y", UnionPay: "2"
      }, config)
    };
  } catch (e) {
    const code = codeOf(e);
    if (code === "pay_stopped") {
      console.error("[pay]", "sweep_stopped");
      void alarm("sweep_stopped");
    }
    return no(code);
  }
}

/** 付款成立。金額、訂單、重複由資料庫核對。f 一定要先經過 verified()。 */
async function paid(d: Deps, f: Fields) {
  if (!/^[1-9]\d{0,8}$/.test(f.TradeAmt ?? "")) throw new Unclear("bad_amount");
  if (!/^[A-Za-z0-9]{1,20}$/.test(f.TradeNo ?? "")) throw new Unclear("bad_trade_no");
  await d.sys.tx((q) => q("select iv.pay_paid($1, $2, $3, $4, $5)", [f.MerchantTradeNo, Number(f.TradeAmt), f.TradeNo, authNo(f.gwsr), fromTaipei(f.PaymentDate)]));
}
const unpaid = (d: Deps, tradeNo: string, status: "failed" | "expired") => d.sys.tx((q) => q("select iv.pay_unpaid($1, $2, $3)", [tradeNo, status, new Date(d.now())]));
// 文件 2878 寫明沒付成的；其他代碼（例如 10300066 待確認）不算失敗，由排程去查
const DECLINED = ["10100248", "10100251", "10100252", "10100254", "10100255", "10100256"];

/** 綠界的付款結果通知。收下才回 1|OK，其他一律同一句，不說原因；綠界會再送。不丟錯。 */
export async function notify(d: Deps, body: string): Promise<string> {
  // 沒有檢查碼、也不是給我們商店的，不會是綠界送的：誰都能亂送，不必通知。其他不對的照樣通知，可能是金鑰設錯或綠界改了格式
  const sent = new URLSearchParams(body);
  if (!sent.has("CheckMacValue") && !(d.config && sent.get("MerchantID") === d.config.shop.merchant)) return "0|Error";
  try {
    if (!d.config || body.length > 20_000) throw new Unclear("refused");
    const f = verified(body, d.config);
    // 模擬付款沒有收到錢
    if (f.SimulatePaid !== "1") {
      if (f.RtnCode === "1") await paid(d, f);
      else if (DECLINED.includes(f.RtnCode ?? "")) await unpaid(d, f.MerchantTradeNo ?? "", "failed");
    }
    return "1|OK";
  } catch (e) {
    // 資料庫不說是哪一種；訂單真的在的話，排程去查時會記下編號
    note("notify", "沒有這張訂單，或資料對不上", e);
    return "0|Error";
  }
}

/** 自己公司的訂單，新的在前面。不是管理員丟 forbidden。 */
export const orders = (d: Deps, who: Staff): Promise<Order[]> => as(who, async (q: Query) => {
  if (!(await q("select iv.is_admin() as yes"))[0]!.yes) throw new UserError("forbidden");
  const all = await q(`select o.id, o.trade_no, o.plan, o.credits, o.amount, o.status, o.created_at, o.paid_at, iv.pay_refund_block(o.id, $1) as block, i.status as invoice, i.number, i.ecpay_at is not null as moved
    from iv.pay_orders o left join iv.pay_invoices i on i.order_id = o.id order by o.created_at desc, o.id`, [new Date(d.now())]);
  return all.map(({ block, invoice, number, ...o }) => ({
    ...o, refund: block ? no(block) : d.config ? { ok: true } : no("refund_off"), invoice: invoice ? { status: invoice, number } : null
  }) as Order);
}, d.on);

// ---- 退款 ----
const HOUR = 3600_000, DAY = 24 * HOUR;
type Step = "N" | "E" | "R";
/** 明細長這樣時的下一步：交易狀態，接著每一筆關帳紀錄的正負與狀態。done：已經放棄或已經全額退刷。文件兩種「取消」拼法都有，實測是 Cancelled。 */
const NEXT = new Map<string, Step | "done">([
  ["Authorized", "N"], ["Operation canceled|+Operation canceled", "N"], ["To be captured|+To be captured", "E"], ["Captured|+Captured", "R"],
  ["Cancelled", "done"], ["Canceled", "done"],
  ["To be captured|+Captured|-To be captured", "done"], ["Captured|+Captured|-To be captured", "done"], ["Captured|+Captured|-Captured", "done"]
]);
/** 用訂單編號查信用卡明細（文件 9088），決定下一步。沒列在 NEXT 的組合一律 Unclear。沒有授權單號的順便補上。 */
async function nextStep(d: Open, o: Row): Promise<Step | "done"> {
  const r = await sealed(d, `${hosts(d.config).more}/1.0.0/CreditDetail/QueryTrade`, d.config.shop, { MerchantTradeNo: o.trade_no }), v = r.RtnValue, list = r.CloseData;
  // 還沒付成、查無這張（實測 10000185）、檢核失敗：都不代表退了
  if (r.RtnMsg !== "" || (r.RtnCode !== undefined && Number(r.RtnCode) !== 1)) throw new Unclear("detail_missing");
  // 沒有關帳紀錄時是空物件
  const rows: Row[] | null = Array.isArray(list) ? list : list && typeof list === "object" && !Object.keys(list).length ? [] : null;
  const found = authNo(v?.TradeID);
  if (!rows || !found || ![v, ...rows].every((c) => typeof c?.Status === "string" && Number.isInteger(c.Amount))) throw new Unclear("detail_unreadable");
  // 我們只做全額，所以每一筆都是全額。任何一項和訂單對不上就是別筆的，不能看它的狀態
  const differs = o.auth_no && found !== authNo(o.auth_no) ? "auth_no_differs" : v.Amount !== o.amount || rows.some((c) => Math.abs(c.Amount) !== o.amount) ? "amount_differs"
    : Math.abs(cardTime(v.AuthTime) - o.paid_at.getTime()) > DAY ? "auth_time_differs" : null;
  if (differs) {
    await d.sys.tx((q) => q("select iv.pay_auth_bad($1, $2, $3)", [o.id, o.tries, new Date(d.now())]));
    throw new Unclear(differs);
  }
  if (!o.auth_no) {
    // 已經付款的只會補上授權單號
    await d.sys.tx((q) => q("select iv.pay_paid($1, $2, $3, $4, $5)", [o.trade_no, o.amount, o.ecpay_no, found, o.paid_at]));
    o.auth_no = found;
  }
  const step = NEXT.get([v.Status, ...rows.map((c) => (c.Amount > 0 ? "+" : "-") + c.Status)].join("|"));
  if (!step) throw new Unclear("detail_unknown_state");
  return step;
}
/** 做成是 true，綠界明確說沒做是 false；看不懂、斷線都丟錯。 */
async function act(d: Open, o: Row, Action: Step): Promise<boolean> {
  // 每天 20:15 到 20:30 綠界在結帳，不能呼叫（文件 2885）；前後各留一分鐘
  const clock = taipei(d.now()).slice(11, 16);
  if (clock >= "20:14" && clock < "20:31") throw new Unclear("closing_time");
  // 自動關帳的要等授權隔天 06:00（台灣）之後才能取消
  if (Action === "E" && d.now() < Math.floor((o.paid_at.getTime() + 8 * HOUR) / DAY + 1) * DAY - 2 * HOUR) throw new Unclear("before_next_morning");
  const f = parse(await ask(d, "/CreditDetail/DoAction", { MerchantID: d.config.shop.merchant, MerchantTradeNo: o.trade_no, TradeNo: o.ecpay_no, Action, TotalAmount: String(o.amount) }));
  if (f.MerchantTradeNo !== o.trade_no || f.TradeNo !== o.ecpay_no || !/^\d+$/.test(f.RtnCode ?? "")) throw new Unclear("refund_unreadable");
  return f.RtnCode === "1";
}
/** sent：這次送出並收到成功。seen：明細顯示已經退了。refused：沒做過任何動作、被明確拒絕、再看一次狀態也沒變。其他不確定的都丟錯，留在處理中。 */
async function giveBack(d: Open, o: Row, first: boolean): Promise<"sent" | "seen" | "refused"> {
  for (let n = 0; n < 2; n++) {
    const step = await nextStep(d, o);
    if (step === "done") return "seen";
    if (!(await act(d, o, step))) {
      if (first && n === 0 && (await nextStep(d, o)) === step) return "refused";
      throw new Unclear("refund_refused");
    }
    // E 只是取消關帳，錢還沒退，要再看一次、接著 N
    if (step !== "E") return "sent";
  }
  throw new Unclear("refund_unfinished");
}
/** o 是 iv.pay_refund 或 iv.pay_next 給的那一列。first：剛按下退款；排程接手的不知道之前送出過什麼，不能當作沒退。 */
async function settleRefund(d: Open, o: Row, first: boolean): Promise<"refunded" | "refunding" | "refund_failed"> {
  const how = await giveBack(d, o, first), now = new Date(d.now());
  if (how === "sent") {
    await d.sys.tx((q) => q("select iv.pay_refunded($1, $2)", [o.id, now]));
    return "refunded";
  }
  if (how === "seen") {
    // 人工補的單號可能是同一天、同金額的別筆，資料庫不會當成退完，要等人確認
    const [seen] = await d.sys.tx((q) => q("select iv.pay_refund_seen($1, $2, $3) as yes", [o.id, o.tries, now]));
    if (!seen!.yes) throw new Unclear("auth_by_hand");
    return "refunded";
  }
  const [row] = await d.sys.tx((q) => q("select iv.pay_refund_failed($1, $2) as yes", [o.id, o.tries]));
  return row!.yes ? "refund_failed" : "refunding";
}
/** 全額退款。先收回場次並提交，再問綠界；沒有明確結果就是 refunding，由排程接著做。 */
export async function refund(d: Deps, who: Staff, id: unknown): Promise<{ ok: true; status: "refunded" | "refunding" } | No> {
  const { config } = d;
  if (!config) return no("refund_off");
  let o: Row;
  try {
    const at = uuid(id);
    o = (await as(who, (q) => q("select * from iv.pay_refund($1, $2)", [at, new Date(d.now())]), d.on))[0]!;
  } catch (e) {
    return no(codeOf(e));
  }
  // 綠界要求暫停中：先不送，由排程接著做
  if (!o.tried_at) return { ok: true, status: "refunding" };
  try {
    const status = await settleRefund({ ...d, config }, o, true);
    return status === "refund_failed" ? no(status) : { ok: true, status };
  } catch (e) {
    note("refund", o.trade_no, e);
    return { ok: true, status: "refunding" };
  }
}

// ---- 排程 ----
/** 補查沒收到通知的訂單。 */
async function lookUp(d: Open, o: Row) {
  const f = verified(await ask(d, "/Cashier/QueryTradeInfo/V5", { MerchantID: d.config.shop.merchant, MerchantTradeNo: o.trade_no, TimeStamp: String(Math.floor(d.now() / 1000)) }), d.config);
  if (f.MerchantTradeNo !== o.trade_no) throw new Unclear("other_order");
  if (f.TradeStatus === "1") return paid(d, f);
  // 0 是還沒付；10200047 是還沒到過綠界的付款頁（文件沒寫，要核對）。滿一天才算逾時，由資料庫核對
  if (f.TradeStatus === "0" || f.TradeStatus === "10200047") return unpaid(d, o.trade_no, "expired");
  if (f.TradeStatus === "10200095") return unpaid(d, o.trade_no, "failed");
  throw new Unclear("query_unknown_state");
}

/** 用自訂編號查發票。確定沒有是 null；其他查不到的原因丟錯。 */
async function findInvoice(d: Open, i: Row): Promise<{ number: string; at: Date; voided: boolean; left: unknown } | null> {
  const r = await bill(d, "/B2CInvoice/GetIssue", { RelateNumber: i.relate_no });
  if (Number(r.RtnCode) !== 1) {
    // 文件沒有列出查無資料的代碼，只能看文字；認不得的當作不確定
    if (String(r.RtnMsg).includes("查無")) return null;
    throw new Unclear(`invoice_find_${r.RtnCode}`);
  }
  if (String(r.IIS_Relate_Number).toLowerCase() !== i.relate_no.toLowerCase() || Number(r.IIS_Sales_Amount) !== i.amount || String(r.IIS_Issue_Status) !== "1" || !/^[A-Z]{2}\d{8}$/.test(r.IIS_Number) || !["0", "1"].includes(String(r.IIS_Invalid_Status))) throw new Unclear("invoice_differs");
  return { number: r.IIS_Number, at: fromTaipei(r.IIS_Create_Date), voided: String(r.IIS_Invalid_Status) === "1", left: r.IIS_Remain_Allowance_Amt };
}
const line = (i: Row) => [{ ItemSeq: 1, ItemName: item(i.credits), ItemCount: 1, ItemWord: "式", ItemPrice: i.amount, ItemTaxType: "1", ItemAmount: i.amount }];
async function issue(d: Open, i: Row): Promise<{ number: string; at: Date }> {
  // 上次可能其實開好了。查不出結果也可以再送：自訂編號一樣，綠界不會開第二張；連不上就等下次
  if (i.tries > 1) {
    const was = await findInvoice(d, i).catch((e) => { if (e instanceof Unclear && e.message.startsWith("invoice_find_")) return null; throw e; });
    if (was?.voided) throw new Unclear("invoice_voided_elsewhere");
    if (was) return was;
  }
  const r = await bill(d, "/B2CInvoice/Issue", {
    RelateNumber: i.relate_no, CustomerIdentifier: i.tax_id, CustomerName: i.buyer_name, CustomerEmail: i.email, Print: "0", Donation: "0", CarrierType: i.carrier === "mobile" ? "3" : "1", CarrierNum: i.barcode ?? "",
    TaxType: "1", SalesAmount: i.amount, InvType: "07", vat: "1", Items: line(i)
  });
  if (Number(r.RtnCode) !== 1) {
    // 手機條碼第 3 次以後還是被拒：除非條碼確定存在（那是別的原因，等人處理），不然改存綠界載具，馬上可以再領
    if (i.carrier === "mobile" && i.tries >= 3 && !(await barcodeExists(d, i.relate_no, i.barcode))) {
      await d.sys.tx((q) => q("select iv.pay_invoice_to_ecpay($1, $2, $3)", [i.order_id, i.tries, new Date(d.now())]));
      throw new Unclear("invoice_moved_to_ecpay");
    }
    throw new Unclear(`invoice_issue_${r.RtnCode}`);
  }
  if (!/^[A-Z]{2}\d{8}$/.test(r.InvoiceNo)) throw new Unclear("invoice_unreadable");
  return { number: r.InvoiceNo, at: fromTaipei(r.InvoiceDate) };
}
/** 單數月 13 日過後，前兩個月的發票不能作廢（文件 7906）。1、2 月的到 3 月 14 日 0 點為止。 */
function canVoid(issued: Date, now: number) {
  const [y, m] = taipei(issued.getTime()).split("/").map(Number) as [number, number];
  return now < Date.UTC(y, m + (m % 2), 14) - 8 * 3600_000; // Date.UTC 的月份從 0 算起
}
/** 退款後作廢，過了期限改開全額折讓。每次先查，上次其實做成的不會再做一次。 */
async function cancelInvoice(d: Open, i: Row): Promise<"void" | "allowance"> {
  const now = await findInvoice(d, i), at = taipei(i.issued_at.getTime()).slice(0, 10).replaceAll("/", "-");
  if (now?.number !== i.number) throw new Unclear("invoice_differs");
  if (now!.voided) return "void";
  if (canVoid(i.issued_at, d.now())) {
    const r = await bill(d, "/B2CInvoice/Invalid", { InvoiceNo: i.number, InvoiceDate: at, Reason: "訂單全額退款" });
    if (Number(r.RtnCode) !== 1) throw new Unclear(`invoice_void_${r.RtnCode}`);
    return "void";
  }
  // 刪掉的公司沒有 Email，再送只會一直被拒；剩餘是 0 就是還原之前已經折讓完了
  if (!i.email && String(now!.left) === "0") return "allowance";
  const r = await bill(d, "/B2CInvoice/Allowance", { InvoiceNo: i.number, InvoiceDate: at, AllowanceNotify: "E", NotifyMail: i.email, AllowanceAmount: i.amount, Items: line(i) });
  // 2000035：可折讓的金額已經是 0，也就是上次其實做成了。先查到的剩餘也要是 0；其他代碼都不算
  if (Number(r.RtnCode) !== 1 && !(Number(r.RtnCode) === 2000035 && String(now!.left) === "0")) throw new Unclear(`invoice_allowance_${r.RtnCode}`);
  return "allowance";
}
async function handleInvoice(d: Open, i: Row) {
  const done = (status: string, number: string | null = null, at: Date | null = null) => d.sys.tx((q) => q("select iv.pay_invoice_done($1, $2, $3, $4, $5)", [i.order_id, i.tries, status, number, at]));
  if (i.work === "issue") {
    const made = await issue(d, i);
    await done("issued", made.number, made.at);
  } else if (i.work === "find") {
    // 統編被取消了：上次可能其實開好了，只查不開。沒有、或已經作廢的停著，pay_stuck 列成 held 等人處理
    const was = await findInvoice(d, i);
    if (was && !was.voided) await done("issued", was.number, was.at);
  } else if (i.number) await done(await cancelInvoice(d, i));
  else {
    // 開過就先記下號碼，下一輪再作廢
    const was = await findInvoice(d, i);
    await (was ? done("issued", was.number, was.at) : done("none"));
  }
}

export type Swept = { done: boolean; stuck: { kind: "refund" | "auth" | "invoice" | "held" | "deleted"; trade_no: string; since: Date }[] };
/** 排程：做完退款、開發票與作廢或折讓、補查付款。不丟錯。done 是有沒有跑完並記下來，沒有的話 60 分鐘後就不能下單；stuck 是要人處理的。 */
export async function sweep(d: Deps): Promise<Swept> {
  const { config, wrong } = d;
  if (wrong) tellWrong(wrong);
  if (!config) {
    // 金鑰拿掉了，但還有沒做完的：不能說做完
    try {
      return { done: !wrong && (await as({ me: null, tenant: null }, (q) => q("select iv.pay_unfinished() as yes"), d.on))[0]!.yes === false, stuck: [] };
    } catch (e) {
      note("sweep", "查不到還有沒有沒做完的", e);
      return { done: false, stuck: [] };
    }
  }
  let sent = 0;
  const on: Open = { ...d, config, fetch: (...a) => { sent++; return d.fetch(...a); } };
  /** 一筆一筆領、一筆一筆做；一筆失敗不影響其他筆。到了要求數或秒數就不再領（做到一半的做完），剩下的下次再領。回傳中間是不是都沒有資料庫錯誤。 */
  async function each(what: string, most: number, seconds: number, claim: string, work: (o: Row) => Promise<unknown>): Promise<boolean> {
    const end = d.now() + seconds * 1000, stop = sent + most;
    let fine = true;
    try {
      while (d.now() < end && sent < stop) {
        const [o] = await d.sys.tx((q) => q(`select * from ${claim}`, [new Date(d.now())]));
        if (!o) break;
        try { await work(o); } catch (e) {
          // 發票的自訂編號就是訂單編號
          note(what, o.trade_no ?? o.relate_no, e);
          if (!(e instanceof Unclear || raised(e))) fine = false;
        }
      }
    } catch (e) {
      note(what, "領不到工作", e);
      return false;
    }
    return fine;
  }
  // 各有自己的份，待付款再多也擋不到前面的。退款一筆最多 5 個要求、發票 3 個，所以一次最多 16 + 14 + 10 + 4 = 44 個；
  // 每個都拖到 10 秒時，最多 (20 + 50) + (20 + 30) + (15 + 10) + (5 + 10) = 160 秒（路由的 maxDuration 是 180）
  const fine = [
    await each("refund", 12, 20, "iv.pay_next($1, 'refund')", (o) => settleRefund(on, o, false)),
    await each("invoice", 12, 20, "iv.pay_invoice_next($1)", (i) => handleInvoice(on, i)),
    await each("pending", 10, 15, "iv.pay_next($1, 'pending')", (o) => lookUp(on, o)),
    await each("late", 4, 5, "iv.pay_next($1, 'late')", (o) => lookUp(on, o))
  ].every(Boolean);
  const tell = (name: string) => d.sys.tx((q) => q(`select * from ${name}($1)`, [new Date(d.now())]));
  let done = false, stuck: Row[] = [];
  try {
    if (fine) {
      await tell("iv.pay_swept");
      done = !wrong;
    }
    stuck = await tell("iv.pay_stuck");
  } catch (e) {
    note("sweep", "沒有記完", e);
  }
  for (const s of stuck) void alarm(s.kind === "deleted" ? "pay_deleted" : "pay_stuck", s.trade_no);
  if (stuck.length) console.error("[pay]", "stuck", stuck.length, stuck.map((s) => `${s.kind} ${s.trade_no}`).join(", "));
  return { done, stuck: stuck as Swept["stuck"] };
}
