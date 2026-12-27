// 網頁的安全規則（CSP）共用的檢查：標頭對不對，以及在真瀏覽器裡塞程式進頁面，看擋不擋得住。約定在 CONTRACT.md「網頁的安全規則」。
// 用在 tests/pages-strict.ts（所有頁面檢查）、tests/pages/csp.ts（每一頁）、tests/csp.test.ts、tests/csp-verify.ts（正式版）。
import type { Browser, BrowserContextOptions } from "playwright";

export const ECPAY = { test: "https://payment-stage.ecpay.com.tw", live: "https://payment.ecpay.com.tw" } as const;
const NONCE = /^'nonce-([A-Za-z0-9+/_-]{22,}={0,2})'$/; // 至少 128 位元
const FIXED: Record<string, string[]> = {
  "default-src": ["'self'"], "img-src": ["'self'", "data:"], "connect-src": ["'self'", "ipc:", "http://ipc.localhost"],
  "object-src": ["'none'"], "base-uri": ["'none'"], "frame-ancestors": ["'none'"]
};
export const read = (csp: string) => csp.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]);
export const nonceOf = (csp: string | null | undefined) => read(csp ?? "").find((d) => d[0] === "script-src")?.map((s) => NONCE.exec(s)?.[1]).find(Boolean) ?? null;

/** 一份規則哪裡不對；空的就是全對。pay 是 /pay 這一頁可以多放行的網址，沒有就只能送回自己的網站。dev 才可以有 script 的 'unsafe-eval'（React 要用）與 style 的 'unsafe-inline'（Next 的工具列要用）。 */
export function wrong(csp: string | null | undefined, { dev = false, pay = [] as string[] } = {}): string[] {
  if (!csp) return ["沒有 Content-Security-Policy"];
  if (csp.includes(",")) return ["有兩份以上的規則"];
  const all = read(csp), out: string[] = [], names = all.map((d) => d[0]!), same = (a: string[], b: string[]) => [...a].sort().join(" ") === [...b].sort().join(" ");
  // 一條都不能少，也不能多：script-src-elem、style-src-attr 這類會蓋過前面的
  if (!same(names, [...Object.keys(FIXED), "script-src", "style-src", "form-action"])) out.push(`規則的項目不對：${names.join("、")}`);
  for (const [name, ...list] of all) {
    if (name === "script-src") {
      const nonces = list.filter((s) => NONCE.test(s)), rest = list.filter((s) => !NONCE.test(s) && s !== "'self'" && !(dev && s === "'unsafe-eval'"));
      if (nonces.length !== 1) out.push(`script-src 要剛好一個夠長的 nonce：${list.join(" ")}`);
      if (!same(rest, ["'strict-dynamic'"])) out.push(`script-src 不對：${list.join(" ")}`);
    } else if (name === "style-src") {
      if (!same(list, ["'self'"]) && !(dev && same(list, ["'self'", "'unsafe-inline'"]))) out.push(`style-src 不對：${list.join(" ")}`);
    } else if (name === "form-action") {
      if (!same(list, ["'self'"]) && !pay.some((p) => same(list, ["'self'", p]))) out.push(`form-action 不對：${list.join(" ")}`);
    } else if (!same(list, FIXED[name!] ?? [])) out.push(`${name} 不對：${list.join(" ")}`);
  }
  return out;
}

/** 塞進網頁原始碼的程式，每一種都會叫 hit(名稱)。 */
const INSERTED: Record<string, string> = {
  行內程式: `<script>hit("行內程式")</script>`,
  亂猜的nonce: `<script nonce="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA">hit("亂猜的nonce")</script>`,
  空的nonce: `<script nonce="">hit("空的nonce")</script>`,
  圖片載入失敗: `<img src="/attack.png" alt="" onerror="hit('圖片載入失敗')">`,
  svg: `<svg onload="hit('svg')"></svg>`,
  內嵌頁: `<iframe srcdoc="<script>parent.hit('內嵌頁')</script>"></iframe>`,
  自己網站的檔案: `<script src="/attack.js"></script>`,
  別的網站的檔案: `<script src="https://evil.test/attack.js"></script>`
};
/** 頁面打開之後才放進去的，都是當成 HTML 放（innerHTML）。已經在跑的程式自己用 createElement("script") 建的不算：'strict-dynamic' 本來就相信它。 */
const LATER = ["後來塞的圖片", "後來塞的內嵌頁", "javascript 連結", "換掉網址的開頭"];
export const ATTACKS = [...Object.keys(INSERTED), ...LATER];

/** 瀏覽器在頁面任何程式之前先跑的：記下叫了誰、擋了什麼。不受 CSP 限制。 */
export const LISTEN = `window.hits = []; window.hit = (x) => { hits.push(x); }; window.refused = [];
  document.addEventListener("securitypolicyviolation", (e) => refused.push(e.effectiveDirective + " " + e.blockedURI));`;
export type Page = { hits: string[]; refused: string[] };

/** 打開 url，在回來的網頁裡塞 ATTACKS。strip：拿掉規則再試，證明這些攻擊真的跑得起來。right：另外塞一個帶著正確 nonce 的，證明是 nonce 決定的。 */
export async function attack(browser: Browser, url: string, { strip = false, right = false, state }: { strip?: boolean; right?: boolean; state?: BrowserContextOptions["storageState"] } = {}) {
  const ctx = await browser.newContext({ storageState: state }), page = await ctx.newPage();
  try {
    await ctx.addInitScript(LISTEN);
    await ctx.route(/\/attack\.(?:js|png)$/, (r) => (r.request().url().endsWith("js") ? r.fulfill({ contentType: "text/javascript", body: `hit(${JSON.stringify(r.request().url().includes("evil.test") ? "別的網站的檔案" : "自己網站的檔案")})` }) : r.fulfill({ status: 404, body: "" })));
    let served = "";
    await page.route(url, async (r) => {
      if (r.request().resourceType() !== "document" || served) return r.fallback();
      const got = await r.fetch(), headers = got.headers(), html = await got.text(), nonce = nonceOf(headers["content-security-policy"]);
      served = html.includes("</body>") ? "yes" : "no";
      if (strip) delete headers["content-security-policy"];
      const body = html.replace("</body>", () => `${Object.values(INSERTED).join("")}${right ? `<script nonce="${nonce}">hit("正確的nonce")</script>` : ""}</body>`);
      delete headers["content-length"]; delete headers["content-encoding"];
      await r.fulfill({ status: got.status(), headers, body });
    });
    await page.goto(url, { waitUntil: "load" });
    if (served !== "yes") throw new Error(`${url} 沒有塞進去，檢查不算數`);
    await page.evaluate(() => {
      const put = (html: string) => { const d = document.createElement("div"); d.innerHTML = html; document.body.append(d); return d; };
      put(`<img src="/attack.png" alt="" onerror="hit('後來塞的圖片')">`);
      put(`<iframe srcdoc="<script>parent.hit('後來塞的內嵌頁')</script>"></iframe>`);
      put(`<a href="javascript:hit('javascript 連結')">x</a>`).querySelector("a")!.click();
      const b = document.createElement("base"); b.href = "https://evil.test/"; document.head.prepend(b);
      if (document.baseURI.startsWith("https://evil.test")) (window as unknown as { hit: (x: string) => void }).hit("換掉網址的開頭");
      b.remove();
    });
    // 等內嵌頁、圖片失敗與連結都有機會跑
    await page.waitForTimeout(400);
    return await page.evaluate(() => { const w = window as unknown as Page; return { hits: [...new Set(w.hits)], refused: w.refused }; });
  } finally { await ctx.close(); }
}
/** 頁面自己的程式有沒有跑起來（React 接手了）。 */
export const ALIVE = () => [...document.querySelectorAll("body *")].some((e) => Object.keys(e).some((k) => k.startsWith("__reactFiber")));
