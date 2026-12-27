// 網站啟動時跑一次：收款設定缺值或混用就不啟動，不要等到有人付款才發現。
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") (await import("./core/pay.ts")).checkPay();
}
