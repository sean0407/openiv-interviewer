// 每個請求一組隨機 nonce 的內容安全設定（CSP）。約定在 CONTRACT.md「網頁的安全規則」。nonce 不寫進紀錄，也不另外放標頭：Next 從請求的 CSP 讀出來，自己加在它的程式標籤上。
import { NextResponse, type NextRequest } from "next/server";

const dev = process.env.NODE_ENV === "development";
const ECPAY = new Map([["test", "https://payment-stage.ecpay.com.tw"], ["live", "https://payment.ecpay.com.tw"]]);

export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64");
  // 付款頁要把表單送到綠界。只看模式，不能自己填網址；沒設定或打錯就不放行。整頁載入時決定，所以進 /pay 的連結要用一般的 <a>
  const pay = request.nextUrl.pathname === "/pay" ? ECPAY.get(process.env.ECPAY_MODE ?? "") : undefined;
  const csp = [
    "default-src 'self'", `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    // Next 開發時的工具列與錯誤視窗會插行內樣式，正式版沒有
    `style-src 'self'${dev ? " 'unsafe-inline'" : ""}`, "img-src 'self' data:",
    // ipc: 是桌面 App 的網頁叫外殼用的，一般瀏覽器用不到
    "connect-src 'self' ipc: http://ipc.localhost", "object-src 'none'", "base-uri 'none'", `form-action 'self'${pay ? ` ${pay}` : ""}`, "frame-ancestors 'none'"
  ].join("; ");
  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}
// 不能再排除別的：沒經過這裡的頁面，瀏覽器自己帶來的 nonce 會被 Next 拿去用
export const config = { matcher: ["/((?!_next/static/).*)"] };
