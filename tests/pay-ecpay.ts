// 綠界的替身：照官方文件的欄位、檢查碼與加密自己寫一份，和被測的程式沒有共用，兩邊才對得出錯。完全不連網路。
// 商店編號、金鑰、卡號都是編的，不是綠界公開的測試商店。
// 文件（https://developers.ecpay.com.tw 底下）：檢查碼 /2902/、產生訂單 /2862/、付款結果通知 /2878/、額外回傳參數 /5675/、查詢訂單 /2890/、
//   請退款 /2885/ 與流程 /2883/、信用卡明細 /2894/、用訂單編號查明細 /9088/（加密 /9103/）、統一編號 /32089/、開立發票 /7896/、作廢 /7906/、折讓 /7901/、查發票 /7923/、手機條碼 /7886/、加密 /7958/
// 檢查碼的排序不分大小寫：官方 PHP SDK（github.com/ECPay/SDK_PHP）的 ArrayService 用 strcasecmp。
// 文件互相矛盾，兩種都做得出來（預設是比較難的那種）：查詢訂單的回覆有沒有授權單號（/2890/ 沒列、/5675/ 說有），見 extra()；明細的時間是 24 小時制還是上午、下午（/2894/ 的說明和範例不同），見 half()。
// 文件沒寫、這裡用猜的（到測試環境要核對）：退刷在 close_data 是一筆負的還是正的金額，見 plus()；沒成立的訂單查詢回 10200047；查不到發票與編號重複的代碼；
//   查詢與退款的回覆是沒有編碼的 a=b&c=d；不存在的手機條碼開立時會被拒；放棄（N）當天就能送。
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";

export const SHOP = { merchant: "9900001", key: "FakePayKey000001", iv: "FakePayIv0000002", check: "11223344" };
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
export type Trade = { no: string; ecpay: string; amount: number; at: number; paid: boolean; failed: boolean; auth: number; status: string; close: Close[]; refunded: number; fields: Fields };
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
      TradeDesc: /^[^<>&%'"]{1,200}$/, ItemName: /^[^<>&%'"]{1,400}$/, ReturnURL: /^https?:\/\/[^/]+\/.{1,190}$/, ChoosePayment: /^Credit$/, EncryptType: /^1$/,
      // 退款前要查信用卡明細，那需要通知裡的授權單號（gwsr），有這個才會給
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
    t.status = status === "已關帳" ? "已關帳" : "已授權";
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

  let twist: Fields = {}, forge = false, extra = false, positive = false, zeros = false, half = false, odd: string | null = null;
  /** 信用卡明細的時間：說明是 24 小時制，範例是「2016/5/12 下午 07:09:17」（月、日不補零） */
  const shown = (ms: number) => {
    if (!half) return taipei(ms);
    const [day, time] = taipei(ms).split(" ") as [string, string], h = Number(time.slice(0, 2));
    return `${day.split("/").map(Number).join("/")} ${h < 12 ? "上午" : "下午"} ${String(h % 12 || 12).padStart(2, "0")}${time.slice(2)}`;
  };
  /** 不存在的手機條碼、檢查碼不對的統編；財政部維護中 */
  const unknown = new Set<string>();
  let treasury: "ok" | "down" = "ok";
  function query(f: Fields, refuse: boolean) {
    needs("查詢訂單", f, { MerchantID: new RegExp(`^${SHOP.merchant}$`), MerchantTradeNo: /./, TimeStamp: /^\d{10}$/ });
    macOk("查詢訂單", f);
    if (Math.abs(Number(f.TimeStamp) * 1000 - now()) > 180_000) bad("查詢訂單：TimeStamp 超過 3 分鐘");
    const t = trades.get(f.MerchantTradeNo!);
    const own = { CustomField1: "", CustomField2: "", CustomField3: "", CustomField4: "" };
    if (!t || refuse) return plain(signed({ MerchantID: SHOP.merchant, MerchantTradeNo: f.MerchantTradeNo!, StoreID: "", TradeNo: "", TradeAmt: "0", PaymentDate: "", PaymentType: "", HandlingCharge: "0", PaymentTypeChargeFee: "0", TradeDate: "", TradeStatus: "10200047", ItemName: "", ...own }));
    const all = signed({
      // /2890/ 列出的就這些
      MerchantID: SHOP.merchant, MerchantTradeNo: t.no, StoreID: "", TradeNo: t.ecpay, TradeAmt: String(t.amount), PaymentDate: t.paid ? taipei(t.at) : "", PaymentType: t.paid ? "Credit_CreditCard" : "",
      HandlingCharge: "69", PaymentTypeChargeFee: "69", TradeDate: taipei(t.at), TradeStatus: t.paid ? "1" : t.failed ? "10200095" : "0", ItemName: t.fields.ItemName!, ...own,
      ...(extra && t.paid ? more(t) : {}), ...(forge ? {} : twist)
    });
    return plain(forge ? { ...all, ...twist } : all);
  }
  function detail(f: Fields, refuse: boolean) {
    macOk("信用卡明細", f);
    const t = [...trades.values()].find((x) => String(x.auth) === (f.CreditRefundId ?? "").replace(/^0+/, ""));
    if (f.MerchantID !== SHOP.merchant || f.CreditCheckCode !== SHOP.check) bad("信用卡明細：商店編號或檢查碼設定不對");
    const none = !t?.paid || f.CreditAmount !== String(t.amount);
    if (none) bad("信用卡明細：授權單號或金額不對");
    if (none || refuse) return text(JSON.stringify({ RtnMsg: refuse ? "error" : "error_nopay", RtnValue: "" }), "application/json");
    return text(JSON.stringify({ RtnMsg: "", RtnValue: { TradeID: `${zeros ? "00" : ""}${t.auth}`, amount: String(t.amount), clsamt: String(t.close.reduce((n, c) => n + (/關帳/.test(c.status) ? Number(c.amount) : 0), 0)), authtime: odd ?? shown(t.at), status: t.status, close_data: t.close.map((c) => ({ ...c, datetime: half ? shown(Date.parse(`${c.datetime.replaceAll("/", "-").replace(" ", "T")}+08:00`)) : c.datetime })) } }), "application/json");
  }
  /** 用訂單編號查明細（/9088/）：加密的 JSON，用付款那一組金鑰；狀態是英文，沒有 RtnCode */
  function find(body: string, refuse: boolean) {
    let o: Record<string, any> = {}, d: Record<string, any> = {};
    try { o = JSON.parse(body); d = unseal(o.Data, SHOP); } catch { bad("用訂單編號查明細：內容解不開"); }
    if (o.MerchantID !== SHOP.merchant || d.MerchantID !== SHOP.merchant || d.PlatformID) bad("用訂單編號查明細：商店編號不對");
    if (!(Math.abs(Number(o.RqHeader?.Timestamp) * 1000 - now()) <= 600_000)) bad("用訂單編號查明細：Timestamp 超過 10 分鐘");
    const say = (v: unknown) => text(JSON.stringify({ MerchantID: SHOP.merchant, RpHeader: { Timestamp: Math.floor(now() / 1000) }, TransCode: 1, TransMsg: "Success", Data: seal(v, SHOP) }), "application/json");
    const t = trades.get(d.MerchantTradeNo), english: Fields = { 已取消: "Canceled", 已授權: "Authorized", 要關帳: "To be captured", 已關帳: "Captured", 操作取消: "Operation canceled" };
    if (!t?.paid || refuse) return say({ RtnMsg: refuse ? "error" : "error_nopay" });
    const CloseData = t.close.length ? t.close.map((c) => ({ Status: english[c.status], Amount: Number(c.amount), DateTime: c.datetime })) : {};
    return say({ RtnMsg: "", RtnValue: { TradeID: t.auth, Amount: t.amount, ClsAmt: t.status === "已關帳" ? t.amount : 0, AuthTime: taipei(t.at), Status: english[t.status] ?? "" }, CloseData });
  }
  /** 自動關帳的取消要在授權隔天 06:00（台灣）之後（/2885/） */
  const nextMorning = (at: number) => Math.floor((at + 8 * HOUR) / DAY + 1) * DAY - 2 * HOUR;
  function act(f: Fields, refuse: boolean) {
    macOk("退款", f);
    const t = trades.get(f.MerchantTradeNo!), clock = taipei(now()).slice(11, 16);
    if (clock >= "20:15" && clock < "20:30") bad("退款：20:15 到 20:30 不能呼叫（文件 2885）");
    const say = (ok: boolean, RtnMsg = "") => plain({ MerchantID: SHOP.merchant, MerchantTradeNo: f.MerchantTradeNo ?? "", TradeNo: f.TradeNo ?? "", RtnCode: ok ? "1" : "0", RtnMsg });
    if (f.Action === "E" && t && now() < nextMorning(t.at)) { bad("退款：授權隔天 06:00 之前不能送 E（文件 2885）"); return say(false); }
    if (f.MerchantID !== SHOP.merchant || !t?.paid || f.TradeNo !== t.ecpay || f.TotalAmount !== String(t.amount)) { bad("退款：交易編號或金額不對"); return say(false); }
    if (refuse) return say(false, "餘額不足");
    const last = t.close.filter((c) => Number(c.amount) > 0 && !(positive && c.sno === String(t.auth + 1))).at(-1), open = !last || last.status === "操作取消";
    if (f.Action === "N" && open && t.status !== "已取消") { t.status = "已取消"; t.refunded += t.amount; return say(true); }
    if (f.Action === "E" && last?.status === "要關帳") { last.status = t.status = "操作取消"; return say(true); }
    if (f.Action === "R" && last?.status === "已關帳" && t.refunded === 0) {
      t.refunded += t.amount;
      t.close.push({ status: "要關帳", amount: String(positive ? t.amount : -t.amount), sno: String(t.auth + 1), datetime: taipei(now()) });
      return say(true);
    }
    return say(false, "狀態不符");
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
    const say = (v: Record<string, unknown>) => text(JSON.stringify({ PlatformID: "", MerchantID: BILL.merchant, RpHeader: { Timestamp: Math.floor(now() / 1000) }, TransCode: 1, TransMsg: "Success", Data: seal(v) }), "application/json");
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
      if (unknown.has(d.CarrierNum)) return say({ RtnCode: 5000006, RtnMsg: "載具有誤", InvoiceNo: "", InvoiceDate: "", RandomNumber: "" });
      if (invoices.has(key)) return say({ RtnCode: 5000001, RtnMsg: "自訂編號重複", InvoiceNo: "", InvoiceDate: "", RandomNumber: "" });
      const x: Invoice = { relate: d.RelateNumber, number: `ZZ${String(10_000_000 + ++serial)}`, at: now(), amount: Number(d.SalesAmount), void: false, allowances: [], data: d };
      invoices.set(key, x);
      return say({ RtnCode: 1, RtnMsg: "開立發票成功", InvoiceNo: x.number, InvoiceDate: taipei(x.at).replaceAll("/", "-"), RandomNumber: "4821" });
    }
    if (path === "/B2CInvoice/GetIssue") {
      const x = d.RelateNumber ? invoices.get(String(d.RelateNumber).toLowerCase()) : found();
      if (!x) return say({ RtnCode: 5000002, RtnMsg: "查無資料" });
      return say({ RtnCode: 1, RtnMsg: "查詢成功", IIS_Mer_ID: BILL.merchant, IIS_Number: x.number, IIS_Relate_Number: x.relate, IIS_Identifier: x.data.CustomerIdentifier, IIS_Carrier_Type: x.data.CarrierType, IIS_Carrier_Num: x.data.CarrierNum, IIS_Sales_Amount: x.amount, IIS_Create_Date: taipei(x.at).replaceAll("/", "-"), IIS_Issue_Status: "1", IIS_Invalid_Status: x.void ? "1" : "0", IIS_Remain_Allowance_Amt: left(x), IIS_Random_Number: "4821" });
    }
    if (path === "/B2CInvoice/Invalid") {
      const x = found();
      needs("作廢發票", d, { Reason: /^.{1,20}$/ });
      if (!x) bad("作廢發票：號碼或日期不對");
      if (!x || x.void || x.allowances.length || !canVoid(x.at)) return say({ RtnCode: 5000003, RtnMsg: "無法作廢", InvoiceNo: "" });
      x.void = true;
      return say({ RtnCode: 1, RtnMsg: "作廢成功", InvoiceNo: x.number });
    }
    if (path === "/B2CInvoice/Allowance") {
      const x = found(), items = (d.Items ?? []) as Record<string, any>[], amount = Number(d.AllowanceAmount);
      needs("開立折讓", d, { AllowanceNotify: /^[SEAN]$/, AllowanceAmount: /^[1-9]\d*$/ });
      if (d.AllowanceNotify === "E" && !d.NotifyMail) bad("開立折讓：要有通知的 Email");
      if (!x) bad("開立折讓：號碼或日期不對");
      if (!items.length || items.reduce((n, i) => n + Number(i.ItemAmount), 0) !== amount) bad("開立折讓：明細加總和總額不同");
      if (!x || x.void || amount > left(x)) return say({ RtnCode: 5000004, RtnMsg: "超過可折讓金額", IA_Allow_No: "", IA_Invoice_No: "", IA_Date: "" });
      x.allowances.push(amount);
      return say({ RtnCode: 1, RtnMsg: "成功", IA_Allow_No: `20260314${String(++serial).padStart(8, "0")}`, IA_Invoice_No: x.number, IA_Date: taipei(now()).replaceAll("/", "-"), IA_Remain_Allowance_Amt: left(x) });
    }
    if (path === "/B2CInvoice/CheckBarcode") {
      needs("驗證手機條碼", d, { BarCode: /^\/[0-9A-Z+.-]{7}$/ });
      if (treasury === "down") return say({ RtnCode: 9000001, RtnMsg: "呼叫財政部API失敗", IsExist: "" });
      return say({ RtnCode: 1, RtnMsg: "", IsExist: unknown.has(d.BarCode) ? "N" : "Y" });
    }
    if (path === "/B2CInvoice/GetCompanyNameByTaxID") {
      needs("檢核統一編號", d, { UnifiedBusinessNo: /^\d{8}$/ });
      if (unknown.has(d.UnifiedBusinessNo)) return say({ RtnCode: 1200125, RtnMsg: "統一編號檢查碼驗證失敗，請再確認", CompanyName: "" });
      if (treasury === "down") return say({ RtnCode: 9000001, RtnMsg: "呼叫財政部API失敗", CompanyName: "" });
      // 編的統編在公開資料裡本來就查不到：不代表不存在，照樣可以開
      return say({ RtnCode: 7, RtnMsg: "查無資料", CompanyName: "" });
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
    let ref = f.MerchantTradeNo ?? f.CreditRefundId ?? "";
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
    const answer = invoice ? bill(path, body, refuse) : by ? (path === "/1.0.0/CreditDetail/QueryTrade" ? find(body, refuse) : undefined)
      : path === "/Cashier/QueryTradeInfo/V5" ? query(f, refuse) : path === "/CreditDetail/QueryTrade/V2" ? detail(f, refuse) : path === "/CreditDetail/DoAction" ? act(f, refuse) : undefined;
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
    /** 查詢訂單的回覆也帶額外欄位（授權單號） */
    extra: () => { extra = true; },
    /** 退刷在明細裡是正的金額 */
    plus: () => { positive = true; },
    /** 明細的授權單號前面補零，和文件的範例一樣 */
    zeros: () => { zeros = true; },
    /** 明細的時間用上午、下午 */
    half: () => { half = true; },
    /** 明細的授權時間變成這個字 */
    authTime: (text: string) => { odd = text; },
    /** 這個手機條碼不存在，或這個統編的檢查碼不對 */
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
