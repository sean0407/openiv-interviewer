// 只給 tests/pay-verify.ts：預先載入到網站的程序，把送往綠界的要求全部轉到本機的替身，一個都不會真的送出去。產品程式不會載入這個檔。
const to = process.env.IV_PAY_NET, real = globalThis.fetch;
if (to) globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!/(^|\.)ecpay\.com\.tw$/.test(url.hostname)) return real(input, init);
  const r = new Request(input, init);
  return real(to, { method: "POST", body: await r.text(), headers: { "x-to": r.url, "x-method": r.method, "content-type": r.headers.get("content-type") ?? "" } });
}) as typeof fetch;
