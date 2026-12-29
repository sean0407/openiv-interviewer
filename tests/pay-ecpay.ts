// 綠界的替身：照官方文件的欄位、檢查碼與加密自己寫一份，和被測的程式沒有共用，兩邊才對得出錯。完全不連網路。
// 商店編號、金鑰、卡號都是編的，不是綠界公開的測試商店。
// 文件（https://developers.ecpay.com.tw 底下）：檢查碼 /2902/、產生訂單 /2862/、付款結果通知 /2878/、額外回傳參數 /5675/、查詢訂單 /2890/、
//   請退款 /2885/ 與流程 /2883/、用訂單編號查信用卡明細 /9088/（加密 /9103/）、統一編號 /32089/、開立發票 /7896/、作廢 /7906/、折讓 /7901/、查發票 /7923/、手機條碼 /7886/、加密 /7958/
// 檢查碼的排序不分大小寫：官方 PHP SDK（github.com/ECPay/SDK_PHP）的 ArrayService 用 strcasecmp。
// 文件沒寫或和實際不同的，以綠界測試環境實測為準（2026-12-28，docs/ecpay-stage.md）：查詢訂單會回授權單號；沒到過付款頁的回 10200047；查詢與退款的回覆是沒有編碼的 a=b&c=d；
//   明細沒有關帳紀錄時是空物件，取消拼成 Cancelled，沒付款的回 10000185，退刷多一筆負的；退款做不成回 10000002，對沒付款的回 0；放棄（N）當天就能送；
//   自訂編號重複 5070357、查無發票 2、可折讓的已經是 0 回 2000035；不存在的手機條碼，檢核說沒有，開立照樣成功。
// 還沒實測、這裡用猜的：已關帳的退刷之後明細的樣子（實測的是還沒關帳就退刷）；下午的授權時間是不是 24 小時制，見 half()；刷卡失敗的查詢代碼；還有剩、但不夠折讓的代碼。
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";

export const SHOP = { merchant: "9900001", key: "FakePayKey000001", iv: "FakePayIv0000002" };
export const BILL = { merchant: "9900002", key: "FakeBillKey00003", iv: "FakeBillIv000004" };
/** 編的卡號片段。收到通知時會有，但不能存、不能記。 */
export const CARD = { card6no: "493817", card4no: "7261", auth_code: "K7Q2X9" };
const STAGE = { pay: "https://payment-stage.ecpay.com.tw", bill: "https://einvoice-stage.ecpay.com.tw", more: "https://ecpayment-stage.ecpay.com.tw" };
const LIVE = { pay: "https://payment.ecpay.com.tw", bill: "https://einvoice.ecpay.com.tw", more: "https://ecpayment.ecpay.com.tw" };

export type Fields = Record<string, string>;
const urlencode = (s: string) => encodeURIComponent(s).replace(/~/g, "%7E").replace(/'/g, "%27").replace(/%20/g, "+");
export function mac(fields: Fields, { key, iv }: { key: string; iv: string } = SHOP): string {
  const names = Object.keys(fields).filter((k) => k !== "CheckMacValue").sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  const whole = `HashKey=${key}&${names.map((k) => `${k}=${fields[k]}`).join("&")}&HashIV=${iv}`;
  return createHash("sha256").update(urlencode(whole).toLowerCase()).digest("hex").toUpperCase();
}
export const signed = (fields: Fields, shop: { key: string; iv: string } = SHOP): Fields => ({ ...fields, CheckMacValue: mac(fields, shop) });
export const form = (fields: Fields) => new URLSearchParams(fields).toString();
type Pair = { key: string; iv: string };
const seal = (v: unknown, by: Pair = BILL) => {
  const c = createCipheriv("aes-128-cbc", by.key, by.iv);
  return Buffer.concat([c.update(urlencode(JSON.stringify(v)), "utf8"), c.final()]).toString("base64");
};
const unseal = (s: string, by: Pair = BILL) => {
  const c = createDecipheriv("aes-128-cbc", by.key, by.iv);
  return JSON.parse(decodeURIComponent(Buffer.concat([c.update(Buffer.from(s, "base64")), c.final()]).toString("utf8").replace(/\+/g, "%20"))) as Record<string, any>;
};
/** 台灣時間 yyyy/MM/dd HH:mm:ss */
export const taipei = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ").replaceAll("-", "/");

type Close = { status: string; amount: string; sno: string; datetime: string };
export type Trade = { no: string; ecpay: string; amount: number; at: number; paid: boolean; failed: boolean; auth: number; /** 未授權、已授權、要關帳、已關帳、操作取消、已取消；其他的照字面回 */ status: string; close: Close[]; refunded: number; fields: Fields };
export type Invoice = { relate: string; number: string; at: number; amount: number; void: boolean; allowances: number[]; data: Record<string, any> };
/** down：還沒處理就斷線。lost：處理完才斷線。refuse：明確拒絕、沒有處理。garbage：回一頁看不懂的。hang：等 release() 才處理。403：問得太快被擋，沒有處理；要停 30 分鐘。 */
export type Trouble = "down" | "lost" | "refuse" | "garbage" | "hang" | "403";
export type Call = { path: string; ref: string; action?: string; at: number };

const HOUR = 3600_000, DAY = 24 * HOUR;
// 同一個資料庫會用到好幾個替身，編號不能重複
let serial = 0;

export function ecpay({ live = false, now = Date.now }: { live?: boolean; now?: () => number } = {}) {
  const hosts = live ? LIVE : STAGE;
  const trades = new Map<string, Trade>(), invoices = new Map<string, Invoice>();
  const calls: Call[] = [], problems: string[] = [], bad = (what: string) => { problems.push(what); };
  const troubles: { path: string; how: Trouble; left: number }[] = [];
  let release!: () => void, caught!: () => void, held!: Promise<void>, hanging!: Promise<void>;
  const rearm = () => { held = new Promise((r) => { release = r; }); hanging = new Promise((r) => { caught = r; }); };
  rearm();

  const needs = (what: string, f: Record<string, any>, rules: Record<string, RegExp>) => {
    for (const [k, rule] of Object.entries(rules)) if (!rule.test(String(f[k] ?? ""))) bad(`${what}：${k} 不對（${JSON.stringify(f[k])}）`);
  };
  const macOk = (what: string, f: Fields) => { if (f.CheckMacValue !== mac(f)) bad(`${what}：檢查碼不對`); };
  /** 額外回傳參數（/5675/），下單時要求才有 */
  const more = (t: Trade): Fields => t.fields.NeedExtraPaidInfo === "Y" ? { ...CARD, gwsr: String(t.auth), amount: String(t.amount), eci: "5", process_date: taipei(t.at), staed: "0", stage: "0", stast: "0", red_dan: "0", red_de_amt: "0", red_ok_amt: "0", red_yet: "0" } : {};

  /** 瀏覽器把表單送到綠界：檢查每一格，成立一筆交易。 */
  function checkout(action: string, f: Fields): Trade {
    if (action !== `${hosts.pay}/Cashier/AioCheckOut/V5`) bad(`付款網址不對：${action}`);
    needs("產生訂單", f, {
      MerchantID: new RegExp(`^${SHOP.merchant}$`), MerchantTradeNo: /^[A-Za-z0-9]{1,20}$/, MerchantTradeDate: /^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d$/, PaymentType: /^aio$/, TotalAmount: /^[1-9]\d*$/,
      TradeDesc: /^OpenSaid [^<>&%'"]{1,190}$/, ItemName: /^[^<>&%'"]{1,400}$/, ReturnURL: /^https?:\/\/[^/]+\/.{1,190}$/, ChoosePayment: /^Credit$/, EncryptType: /^1$/,
      // 授權單號（gwsr）要有這個才會給，退款時用來核對是不是同一筆
      NeedExtraPaidInfo: /^Y$/
    });
    macOk("產生訂單", f);
    if (Math.abs(Date.parse(`${(f.MerchantTradeDate ?? "").replaceAll("/", "-").replace(" ", "T")}+08:00`) - now()) > 600_000) bad(`產生訂單：MerchantTradeDate 不是現在的台灣時間（${f.MerchantTradeDate}）`);
    if (f.PlatformID) bad("產生訂單：一般商店不能帶 PlatformID");
    // 這個網址由瀏覽器從綠界送過來，登入的 cookie 不會跟著來，內容也不能信；結果只看 ReturnURL
    if (f.OrderResultURL) bad("產生訂單：不要用 OrderResultURL");
    if (trades.has(f.MerchantTradeNo!)) bad("產生訂單：MerchantTradeNo 重複");
    const n = ++serial;
    const t: Trade = { no: f.MerchantTradeNo!, ecpay: `26030512${String(n).padStart(8, "0")}`, amount: Number(f.TotalAmount), at: now(), paid: false, failed: false, auth: 10_000_000 + n * 10, status: "未授權", close: [], refunded: 0, fields: f };
    trades.set(t.no, t);
    return t;
  }
  /** 刷卡成功（還沒通知）。 */
  const pay = (t: Trade) => { t.paid = true; t.at = now(); t.status = "已授權"; return t; };
  /** 刷卡失敗。 */
  const decline = (t: Trade) => { t.failed = true; return t; };
  /** 綠界每天結帳前後的樣子 */
  const settle = (t: Trade, status: "已授權" | "要關帳" | "已關帳") => {
    t.status = status;
    t.close = status === "已授權" ? [] : [{ status, amount: String(t.amount), sno: String(t.auth), datetime: taipei(now()) }];
  };
  /** 付款結果通知的欄位，還沒簽。 */
  const news = (t: Trade, change: Fields = {}): Fields => ({
    MerchantID: SHOP.merchant, MerchantTradeNo: t.no, StoreID: "", RtnCode: t.paid ? "1" : "10100248", RtnMsg: t.paid ? "交易成功" : "拒絕交易", TradeNo: t.ecpay, TradeAmt: String(t.amount),
    PaymentDate: taipei(t.at), PaymentType: "Credit_CreditCard", PaymentTypeChargeFee: "69", TradeDate: taipei(t.at), SimulatePaid: "0", CustomField1: "", CustomField2: "", CustomField3: "", CustomField4: "", ...more(t), ...change
  });
  const notice = (t: Trade, change: Fields = {}) => form(signed(news(t, change)));

  const text = (body: string, type = "text/html") => new Response(body, { status: 200, headers: { "content-type": type } });
  const plain = (f: Fields) => text(Object.entries(f).map(([k, v]) => `${k}=${v}`).join("&"));

  let twist: Fields = {}, forge = false, extra = true, half = false, odd: string | null = null;
  /** 改掉加密回覆的內容：每個功能一個 */
  const edits = new Map<string, (v: Record<string, any>) => Record<string, any>>(), edit = (path: string, v: Record<string, any>) => edits.get(path)?.(v) ?? v;
  /** 信用卡明細的時間：文件與實測（早上）是 24 小時制；舊的明細（/2894/）範例是「2016/5/12 下午 07:09:17」（月、日不補零） */
  const shown = (ms: number) => {
    if (!half) return taipei(ms);
    const [day, time] = taipei(ms).split(" ") as [string, string], h = Number(time.slice(0, 2));
    return `${day.split("/").map(Number).join("/")} ${h < 12 ? "上午" : "下午"} ${String(h % 12 || 12).padStart(2, "0")}${time.slice(2)}`;
  };
  /** unknown：不存在的手機條碼、檢查碼不對的統編。spoiled：開立時會被拒的手機條碼。財政部維護中 */
  const unknown = new Set<string>(), spoiled = new Set<string>();
  let treasury: "ok" | "down" = "ok";
  function query(f: Fields, refuse: boolean) {
    needs("查詢訂單", f, { MerchantID: new RegExp(`^${SHOP.merchant}$`), MerchantTradeNo: /./, TimeStamp: /^\d{10}$/ });
    macOk("查詢訂單", f);
    if (Math.abs(Number(f.TimeStamp) * 1000 - now()) > 180_000) bad("查詢訂單：TimeStamp 超過 3 分鐘");
    const t = trades.get(f.MerchantTradeNo!);
    const own = { CustomField1: "", CustomField2: "", CustomField3: "", CustomField4: "" };
    if (!t || refuse) return plain(signed({ MerchantID: SHOP.merchant, MerchantTradeNo: f.MerchantTradeNo!, StoreID: "", TradeNo: "", TradeAmt: "0", PaymentDate: "", PaymentType: "", HandlingCharge: "0", PaymentTypeChargeFee: "0", TradeDate: "", TradeStatus: "10200047", ItemName: "", ...own }));
    const all = signed({
      MerchantID: SHOP.merchant, MerchantTradeNo: t.no, StoreID: "", TradeNo: t.ecpay, TradeAmt: String(t.amount), PaymentDate: t.paid ? taipei(t.at) : "", PaymentType: t.paid ? "Credit_CreditCard" : "",
      HandlingCharge: "69", PaymentTypeChargeFee: "69", TradeDate: taipei(t.at), TradeStatus: t.paid ? "1" : t.failed ? "10200095" : "0", ItemName: t.fields.ItemName!, ...own,
      ...(extra ? (t.paid ? more(t) : Object.fromEntries(Object.keys(more(t)).map((k) => [k, ""]))) : {}), ...(forge ? {} : twist)
    });
    return plain(forge ? { ...all, ...twist } : all);
  }
  /** 用訂單編號查信用卡明細（/9088/）：加密的 JSON，用付款那一組金鑰；狀態是英文，成功時沒有 RtnCode（實測 2026-12-28） */
  function find(path: string, body: string, refuse: boolean) {
    let o: Record<string, any> = {}, d: Record<string, any> = {};
    try { o = JSON.parse(body); d = unseal(o.Data, SHOP); } catch { bad("信用卡明細：內容解不開"); }
    if (o.MerchantID !== SHOP.merchant || d.MerchantID !== SHOP.merchant || d.PlatformID) bad("信用卡明細：商店編號不對");
    if (!(Math.abs(Number(o.RqHeader?.Timestamp) * 1000 - now()) <= 600_000)) bad("信用卡明細：Timestamp 超過 10 分鐘");
    const say = (v: Record<string, any>) => text(JSON.stringify({ MerchantID: SHOP.merchant, RpHeader: { Timestamp: Math.floor(now() / 1000) }, TransCode: 1, TransMsg: "Success", Data: seal(edit(path, v), SHOP) }), "application/json");
    const t = trades.get(d.MerchantTradeNo), english: Fields = { 已取消: "Cancelled", 未授權: "Unauthorized", 已授權: "Authorized", 要關帳: "To be captured", 已關帳: "Captured", 操作取消: "Operation canceled" };
    if (refuse) return say({ RtnMsg: "error" });
    // 沒付款與不存在的一樣。文件寫 error_nopay
    if (!t?.paid) return say({ RtnCode: 10000185, RtnMsg: "Cant not find the trade data" });
    const CloseData = t.close.length ? t.close.map((c) => ({ Status: english[c.status] ?? c.status, Amount: Number(c.amount), DateTime: c.datetime })) : {};
    return say({ RtnMsg: "", RtnValue: { TradeID: t.auth, Amount: t.amount, ClsAmt: t.status === "已關帳" ? t.amount : 0, AuthTime: odd ?? shown(t.at), Status: english[t.status] ?? t.status }, CloseData });
  }
  /** 自動關帳的取消要在授權隔天 06:00（台灣）之後（/2885/） */
  const nextMorning = (at: number) => Math.floor((at + 8 * HOUR) / DAY + 1) * DAY - 2 * HOUR;
  function act(f: Fields, refuse: boolean) {
    macOk("退款", f);
    const t = trades.get(f.MerchantTradeNo!), clock = taipei(now()).slice(11, 16);
    if (clock >= "20:15" && clock < "20:30") bad("退款：20:15 到 20:30 不能呼叫（文件 2885）");
    const say = (ok: boolean, why = "error", RtnCode = "10000002") => plain({ MerchantID: SHOP.merchant, Merchant: SHOP.merchant, MerchantTradeNo: f.MerchantTradeNo ?? "", TradeNo: f.TradeNo ?? "", ...(ok ? { RtnCode: "1", RtnMsg: "Succeeded." } : { RtnCode, RtnMsg: RtnCode === "0" ? "訂單不存在" : `更新失敗.(${why})` }) });
    if (f.Action === "E" && t && now() < nextMorning(t.at)) { bad("退款：授權隔天 06:00 之前不能送 E（文件 2885）"); return say(false); }
    if (f.MerchantID !== SHOP.merchant || !t?.paid || f.TradeNo !== t.ecpay || f.TotalAmount !== String(t.amount)) { bad("退款：交易編號或金額不對"); return say(false, "", "0"); }
    if (refuse) return say(false);
    const last = t.close.filter((c) => Number(c.amount) > 0).at(-1), open = !last || last.status === "操作取消";
    if (f.Action === "N" && open && t.status !== "已取消") { t.status = "已取消"; t.close = []; t.refunded += t.amount; return say(true); }
    if (f.Action === "E" && last?.status === "要關帳") { last.status = t.status = "操作取消"; return say(true); }
    if (f.Action === "R" && last?.status === "已關帳" && t.refunded === 0) {
      t.refunded += t.amount;
      t.close.push({ status: "要關帳", amount: String(-t.amount), sno: String(t.auth + 1), datetime: taipei(now()) });
      return say(true);
    }
    return say(false, { N: "error_nopay", E: "error_cancleclose", R: "error_amount_R" }[f.Action!]);
  }

  /** 作廢期限：單數月 13 日 23:59:59 之後，前兩個月的不能作廢（文件 7906）。 */
  const canVoid = (at: number) => {
    const [y, m] = taipei(at).split("/").map(Number) as [number, number];
    // 1、2 月的到 3 月 14 日 0 點（台灣）為止；Date.UTC 的月份從 0 算起
    return now() < Date.UTC(y, m + (m % 2), 14) - 8 * 3600_000;
  };
  function bill(path: string, body: string, refuse: boolean) {
    let o: Record<string, any> = {}, d: Record<string, any> = {};
    try { o = JSON.parse(body); d = unseal(o.Data); } catch { bad(`${path}：內容解不開`); }
    if (o.MerchantID !== BILL.merchant || o.PlatformID) bad(`${path}：商店編號不對`);
    if (!(Math.abs(Number(o.RqHeader?.Timestamp) * 1000 - now()) <= 600_000)) bad(`${path}：Timestamp 超過 10 分鐘`);
    if (d.MerchantID !== BILL.merchant) bad(`${path}：Data 裡的 MerchantID 不對`);
    const say = (v: Record<string, unknown>) => text(JSON.stringify({ PlatformID: "", MerchantID: BILL.merchant, RpHeader: { Timestamp: Math.floor(now() / 1000) }, TransCode: 1, TransMsg: "Success", Data: seal(edit(path, v)) }), "application/json");
    // 傳輸成功但沒做成：TransCode 仍是 1
    if (refuse) return say({ RtnCode: 1999999, RtnMsg: "系統忙碌" });
    const found = () => [...invoices.values()].find((x) => x.number === d.InvoiceNo && taipei(x.at).slice(0, 10) === String(d.InvoiceDate).replaceAll("-", "/"));
    const left = (x: Invoice) => x.amount - x.allowances.reduce((a, b) => a + b, 0);
    if (path === "/B2CInvoice/Issue") {
      needs("開立發票", d, { RelateNumber: /^[A-Za-z0-9]{1,50}$/, CustomerIdentifier: /^\d{8}$/, Donation: /^0$/, TaxType: /^1$/, InvType: /^07$/, SalesAmount: /^[1-9]\d*$/, CustomerEmail: /^(?=.{1,80}$)[^@\s;,]+@[^@\s;,]+$/, Print: /^[01]$/, CarrierType: /^[13]?$/ });
      // 有統編就一定要有買受人名稱，最多 60 字；沒有就不開
      const name = String(d.CustomerName ?? "");
      if (d.CustomerIdentifier && (!name.trim() || [...name].length > 60)) { bad("開立發票：有統編，CustomerName 要有 1 到 60 字"); return say({ RtnCode: 5000005, RtnMsg: "請填寫客戶名稱", InvoiceNo: "", InvoiceDate: "", RandomNumber: "" }); }
      if (d.vat !== undefined && d.vat !== "1") bad("開立發票：價格含稅，vat 要是 1");
      if (d.CarrierType === "3" ? !/^\/[0-9A-Z+.-]{7}$/.test(d.CarrierNum) : d.CarrierNum) bad("開立發票：CarrierNum 不對");
      if (d.CarrierType === "1" && d.Print !== "0") bad("開立發票：綠界載具不能列印");
      if (!d.CarrierType && (d.Print !== "1" || !d.CustomerAddr || !d.CustomerName)) bad("開立發票：有統編、沒有載具時要列印，並有名稱與地址");
      const items = (d.Items ?? []) as Record<string, any>[];
      if (!items.length || items.reduce((n, i) => n + Number(i.ItemAmount), 0) !== Number(d.SalesAmount)) bad("開立發票：明細加總和總額不同");
      for (const i of items) if (!i.ItemName || !i.ItemWord || Number(i.ItemPrice) * Number(i.ItemCount) !== Number(i.ItemAmount)) bad("開立發票：明細不對");
      const key = String(d.RelateNumber).toLowerCase();
      if (spoiled.has(d.CarrierNum)) return say({ RtnCode: 5000032, RtnMsg: "無效的手機條碼", InvoiceNo: "", InvoiceDate: "", RandomNumber: "" });
      if (invoices.has(key)) return say({ RtnCode: 5070357, RtnMsg: "B2C開立發票 自訂編號重覆，請重新設定", InvoiceNo: "", InvoiceDate: "", RandomNumber: "" });
      const x: Invoice = { relate: d.RelateNumber, number: `ZZ${String(10_000_000 + ++serial)}`, at: now(), amount: Number(d.SalesAmount), void: false, allowances: [], data: d };
      invoices.set(key, x);
      return say({ RtnCode: 1, RtnMsg: "開立發票成功", InvoiceNo: x.number, InvoiceDate: taipei(x.at).replaceAll("/", "-"), RandomNumber: "4821" });
    }
    if (path === "/B2CInvoice/GetIssue") {
      const x = d.RelateNumber ? invoices.get(String(d.RelateNumber).toLowerCase()) : found();
      if (!x) return say({ RtnCode: 2, RtnMsg: "查無發票資料，請重新確認" });
      return say({ RtnCode: 1, RtnMsg: "查詢成功", IIS_Mer_ID: BILL.merchant, IIS_Number: x.number, IIS_Relate_Number: x.relate, IIS_Identifier: x.data.CustomerIdentifier, IIS_Carrier_Type: x.data.CarrierType, IIS_Carrier_Num: x.data.CarrierNum, IIS_Sales_Amount: x.amount, IIS_Create_Date: taipei(x.at).replaceAll("/", "-"), IIS_Issue_Status: "1", IIS_Invalid_Status: x.void ? "1" : "0", IIS_Remain_Allowance_Amt: x.void ? 0 : left(x), IIS_Random_Number: "4821" });
    }
    if (path === "/B2CInvoice/Invalid") {
      const x = found();
      needs("作廢發票", d, { Reason: /^.{1,20}$/ });
      if (!x) bad("作廢發票：號碼或日期不對");
      if (!x || x.void || x.allowances.length || !canVoid(x.at)) return say({ RtnCode: 5000003, RtnMsg: "無法作廢", InvoiceNo: "" });
      x.void = true;
      return say({ RtnCode: 1, RtnMsg: "作廢發票成功", InvoiceNo: x.number });
    }
    if (path === "/B2CInvoice/Allowance") {
      const x = found(), items = (d.Items ?? []) as Record<string, any>[], amount = Number(d.AllowanceAmount);
      needs("開立折讓", d, { AllowanceNotify: /^[SEAN]$/, AllowanceAmount: /^[1-9]\d*$/ });
      if (d.AllowanceNotify === "E" && !d.NotifyMail) bad("開立折讓：要有通知的 Email");
      if (!x) bad("開立折讓：號碼或日期不對");
      if (!items.length || items.reduce((n, i) => n + Number(i.ItemAmount), 0) !== amount) bad("開立折讓：明細加總和總額不同");
      if (x && !left(x)) return say({ RtnCode: 2000035, RtnMsg: "該發票可折讓的金額已經為 0 元，無法折讓，請確認!", IA_Allow_No: null, IA_Invoice_No: null, IA_Date: null, IA_Remain_Allowance_Amt: 0 });
      if (!x || x.void || amount > left(x)) return say({ RtnCode: 5000004, RtnMsg: "超過可折讓金額", IA_Allow_No: "", IA_Invoice_No: "", IA_Date: "" });
      x.allowances.push(amount);
      return say({ RtnCode: 1, RtnMsg: "折讓單資料新增成功", IA_Allow_No: `20260314${String(++serial).padStart(8, "0")}`, IA_Invoice_No: x.number, IA_Date: taipei(now()).replaceAll("/", "-"), IA_Remain_Allowance_Amt: left(x) });
    }
    if (path === "/B2CInvoice/CheckBarcode") {
      needs("驗證手機條碼", d, { BarCode: /^\/[0-9A-Z+.-]{7}$/ });
      if (treasury === "down") return say({ RtnCode: 9000001, RtnMsg: "呼叫財政部API失敗", IsExist: "" });
      return say(unknown.has(d.BarCode) ? { RtnCode: 1, RtnMsg: "執行成功", IsExist: "N" } : { RtnCode: 1, RtnMsg: "", IsExist: "Y" });
    }
    if (path === "/B2CInvoice/GetCompanyNameByTaxID") {
      needs("檢核統一編號", d, { UnifiedBusinessNo: /^\d{8}$/ });
      if (unknown.has(d.UnifiedBusinessNo)) return say({ RtnCode: 1200125, RtnMsg: "統一編號檢查碼驗證失敗，請再確認", CompanyName: null });
      if (treasury === "down") return say({ RtnCode: 9000001, RtnMsg: "呼叫財政部API失敗", CompanyName: "" });
      // 編的統編在公開資料裡本來就查不到：不代表不存在，照樣可以開
      return say({ RtnCode: 7, RtnMsg: "查無資料", CompanyName: null });
    }
    bad(`沒有這個功能：${path}`);
    return say({ RtnCode: 0, RtnMsg: "" });
  }

  /** 給程式用的 fetch。只認得這個環境的三個網址，其他一律算錯。 */
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const r = new Request(input, init), url = new URL(r.url), body = await r.text(), path = url.pathname;
    const invoice = url.origin === hosts.bill, by = url.origin === hosts.more, json = invoice || by;
    if ((!json && url.origin !== hosts.pay) || url.search || r.method !== "POST") { bad(`連到不該連的地方：${r.method} ${r.url}`); throw new TypeError("fetch failed"); }
    if (!(r.headers.get("content-type") ?? "").startsWith(json ? "application/json" : "application/x-www-form-urlencoded")) bad(`${path}：Content-Type 不對`);
    const f = json ? {} : (Object.fromEntries(new URLSearchParams(body)) as Fields);
    let ref = f.MerchantTradeNo ?? "";
    if (json) try { const d = unseal(JSON.parse(body).Data, by ? SHOP : BILL); ref = d.RelateNumber ?? d.MerchantTradeNo ?? d.InvoiceNo ?? d.BarCode ?? d.UnifiedBusinessNo ?? ""; } catch { /* bill() 會記 */ }
    calls.push({ path, ref, at: now(), ...(f.Action && { action: f.Action }) });
    const trouble = troubles.find((x) => x.left > 0 && (x.path === path || x.path === `${path}:${f.Action}` || x.path === `${path}#${ref}`));
    if (trouble) trouble.left--;
    const how = trouble?.how;
    if (how === "down") throw new TypeError("fetch failed");
    if (how === "garbage") return new Response("<html>502</html>", { status: 502 });
    if (how === "403") return new Response("<html>403 Forbidden</html>", { status: 403 });
    if (how === "hang") { caught(); await held; }
    const refuse = how === "refuse";
    const answer = invoice ? bill(path, body, refuse) : by ? (path === "/1.0.0/CreditDetail/QueryTrade" ? find(path, body, refuse) : undefined)
      : path === "/Cashier/QueryTradeInfo/V5" ? query(f, refuse) : path === "/CreditDetail/DoAction" ? act(f, refuse) : undefined;
    if (!answer) { bad(`沒有這個功能：${path}`); return new Response("", { status: 404 }); }
    if (how === "lost") throw new TypeError("terminated");
    return answer;
  }) as typeof fetch;

  return {
    hosts, trades, invoices, calls, problems, fetch: fetcher, checkout, pay, decline, settle, news, notice,
    /** path 可以寫成「路徑:N」只對那個退款動作，或「路徑#編號」只對那一筆有效。 */
    trouble: (path: string, how: Trouble, times = 1) => { troubles.push({ path, how, left: times }); },
    calm: () => { troubles.length = 0; },
    /** 查詢訂單的回覆改掉幾格。forged：改了但沒有重簽。 */
    twist: (f: Fields, forged = false) => { twist = f; forge = forged; },
    /** 查詢訂單的回覆沒有額外欄位（授權單號）：/2890/ 沒列，/5675/ 與實測都有 */
    bare: () => { extra = false; },
    /** 改掉這個功能（明細、發票、檢核）之後的回覆內容；不給就恢復 */
    edit: (path: string, how?: (v: Record<string, any>) => Record<string, any>) => { if (how) edits.set(path, how); else edits.delete(path); },
    /** 明細的時間用上午、下午 */
    half: () => { half = true; },
    /** 明細的授權時間變成這個字 */
    authTime: (text: string) => { odd = text; },
    /** 這個手機條碼開立時會被拒，檢核也說不存在 */
    spoil: (code: string) => { unknown.add(code); spoiled.add(code); },
    /** 這個手機條碼不存在（開立照樣成功），或這個統編的檢查碼不對 */
    wrong: (code: string) => { unknown.add(code); },
    treasury: (how: "ok" | "down") => { treasury = how; },
    /** 有一個要求停在 hang 的時候才完成 */
    hanging: () => hanging,
    release: () => { release(); rearm(); },
    /** 下單時的檢核（統編、手機條碼）不算 */
    asked: () => calls.filter((c) => !/CheckBarcode|GetCompanyNameByTaxID/.test(c.path)).length,
    count: (path: string, action?: string) => calls.filter((c) => c.path === path && (!action || c.action === action)).length
  };
}
export type Ecpay = ReturnType<typeof ecpay>;
