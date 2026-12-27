// 應徵者的連結 /c/<token>：標頭，以及用共用的 Form 送出不會被擋、不帶登入身分。用的是只有開發時才有的測試頁 /c/dev。
import assert from "node:assert/strict";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";

async function open(t: Pages) {
  const h = (await fetch(`${t.base}/c/dev`)).headers;
  assert.deepEqual([h.get("referrer-policy"), h.get("x-robots-tag")], ["no-referrer", "noindex, nofollow"]);
  assert.match(h.get("cache-control")!, /no-store/);
  const home = (await fetch(`${t.base}/login`)).headers;
  assert.deepEqual([home.get("referrer-policy"), home.get("x-robots-tag")], ["same-origin", null]);

  const visitor = await (await t.browser.newContext()).newPage(), member = await t.as("lead@a.test");
  for (const page of [visitor, member]) {
    await page.goto(`${t.base}/c/dev`);
    const sent = page.waitForRequest((r) => r.method() === "POST");
    await page.getByRole("button", { name: "送出" }).click();
    await page.getByRole("status").filter({ hasText: "已送出，沒有身分" }).waitFor();
    const headers = await (await sent).allHeaders();
    assert.equal(headers.referer, undefined);
    assert.equal(headers.origin, t.base);
  }
}
export default strict(open);
