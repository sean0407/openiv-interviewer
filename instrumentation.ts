import { junk } from "./core/junk.ts";

// 網站啟動時跑一次：說明與條款還沒準備好時記一行欄位名稱；收款、寄信或通知的設定缺值或寫錯時各記一行變數名稱，只關掉那一項，網站照常啟動。
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    (await import("./core/alert.ts")).checkAlert(); // 要先載入，core/errors.ts 才叫得到它
    (await import("./core/pay.ts")).checkPay();
    (await import("./core/mail.ts")).checkMail();
    (await import("./core/legal.ts")).checkLegal();
  }
}
// 有一頁打不開：只通知代碼，錯誤內容與網址都不帶。別人亂送的內容不算。
export async function onRequestError(...[error, request, context]: Parameters<typeof junk>) {
  if (process.env.NEXT_RUNTIME === "nodejs" && !junk(error, request, context)) {
    console.error("[page] page_error"); // 通知寫不進資料庫，或程序馬上被停掉時，平台的記錄裡也要有代碼
    void (await import("./core/alert.ts")).tell("page_error");
  }
}
