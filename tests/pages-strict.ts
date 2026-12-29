// 打開的每一頁也順便看安全規則（CSP）：標頭照約定、nonce 不重複、沒有東西被瀏覽器擋下來。新的頁面檢查不用另外寫。
// tests/pages/ 每個檔都用 strict() 包起來匯出：過程中有伺服器錯誤或瀏覽器錯誤，這個檔就失敗，不管用什麼跑、有沒有人看最後的 problems。
import assert from "node:assert/strict";
import type { BrowserContext, Page } from "playwright";
import type { Pages } from "../scripts/pages-kit.ts";
import { ECPAY, nonceOf, wrong } from "./csp-kit.ts";

/** 刻意製造的錯誤：哪一種（看到的那一行要符合）、為什麼。沒有真的發生也算失敗，免得留著沒用的例外。 */
export type Meant = { what: RegExp; why: string };
type Run = (t: Pages) => Promise<void>;

/** 看得到的按鈕和欄位都由網頁程式接手了。檢查比人快得多，所以先等；慢網路的真人也可能那麼早動手，那時打的字會怎樣由 tests/pages/early.ts 檢查，不能當成只有測試才會遇到。site 有給時，已經離開這個網站就不用再等。 */
export const TAKEN = (site?: string | void) => (site !== undefined && location.origin !== site) || [...document.querySelectorAll("button, input:not([type=hidden]), select, textarea")].every((e) => !e.checkVisibility() || Object.keys(e).some((k) => k.startsWith("__reactFiber")));
/** 等到接手完。真的等到逾時才說沒有接手；頁面、視窗或瀏覽器中途關掉的，照原本的錯誤說。中途換到別頁就等新的那一頁。 */
export async function taken(page: Page, base: string, timeout = 15_000) {
  const site = new URL(base).origin;
  if (new URL(page.url()).origin !== site) return;
  await page.waitForFunction(TAKEN, site, { timeout }).catch((e) => {
    if ((e as Error)?.name !== "TimeoutError" || page.isClosed()) throw e;
    throw new Error(`網頁程式一直沒有接手：${new URL(page.url()).pathname}`, { cause: e });
  });
}
/** 打開或重新整理這個網站的一頁，都等到接手完才繼續。要看接手之前的樣子，就自己寫 waitUntil。 */
function patient(page: Page, base: string) {
  const goto = page.goto.bind(page), reload = page.reload.bind(page);
  page.goto = async (url, o) => { const res = await goto(url, o); if (!o?.waitUntil) await taken(page, base); return res; };
  page.reload = async (o) => { const res = await reload(o); if (!o?.waitUntil) await taken(page, base); return res; };
}

/** 看到的寫成「500 POST /closing」「瀏覽器 /closing: …」。t.browser 以外自己開的瀏覽器不在這裡，由那個檔自己看。 */
export const strict = (run: Run, meant: Meant[] = []): Run => async (t) => {
  const seen: string[] = [], nonces = new Map<string, string>();
  const path = (url: string) => { try { return new URL(url).pathname; } catch { return url; } };
  const listen = (ctx: BrowserContext) => {
    ctx.on("page", (page) => patient(page, t.base));
    ctx.on("response", (r) => {
      if (r.status() >= 500) seen.push(`${r.status()} ${r.request().method()} ${path(r.url())}`);
      if (r.request().resourceType() !== "document" || new URL(r.url()).origin !== new URL(t.base).origin) return;
      const at = path(r.url()), csp = r.headers()["content-security-policy"], nonce = nonceOf(csp);
      for (const w of wrong(csp, { dev: true, pay: at === "/pay" ? Object.values(ECPAY) : [] })) seen.push(`安全規則 ${at}: ${w}`);
      if (nonce && nonces.has(nonce)) seen.push(`安全規則 ${at}: nonce 和 ${nonces.get(nonce)} 那次一樣`);
      if (nonce) nonces.set(nonce, at);
    });
    ctx.on("weberror", (e) => seen.push(`瀏覽器 ${path(e.page()?.url() ?? "?")}: ${String((e.error() as Error)?.message ?? e.error()).slice(0, 300)}`));
    // 404 是測試故意打開的（和 scripts/pages-kit.ts 一樣）
    // 被 CSP 擋下來的訊息會印出 nonce，裡面可能剛好有 404，所以先看
    ctx.on("console", (m) => { if (/Content Security Policy/i.test(m.text()) || (m.type() === "error" && !/404/.test(m.text()))) seen.push(`瀏覽器 ${path(m.page()?.url() ?? "?")}: ${m.text().slice(0, 300)}`); });
  };
  t.browser.contexts().forEach(listen);
  t.browser.on("context", listen);
  let failed: unknown;
  // 登入後落地的那一頁不是用 goto 打開的，也要等
  const as: Pages["as"] = async (email) => { const page = await t.as(email); await taken(page, t.base); return page; };
  try { await run({ ...t, as }); } catch (e) { failed = e; } finally { t.browser.off("context", listen); }
  const bad = [...new Set(seen.filter((s) => !meant.some((m) => m.what.test(s))))];
  // 兩種都有時，錯誤往往就是檢查失敗的原因，要一起說
  if (failed) { if (bad.length && failed instanceof Error) failed.message += `\n過程中的錯誤：\n${bad.join("\n")}`; throw failed; }
  assert.deepEqual(bad, [], "頁面檢查過程中有錯誤");
  assert.deepEqual(meant.filter((m) => !seen.some((s) => m.what.test(s))).map((m) => m.why), [], "列為刻意製造、卻沒有發生的錯誤");
};
