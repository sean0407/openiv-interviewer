// 網站啟動時跑一次：收款設定缺值或寫錯時記一行變數名稱，只關掉付款，網站照常啟動。
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") (await import("./core/pay.ts")).checkPay();
}
