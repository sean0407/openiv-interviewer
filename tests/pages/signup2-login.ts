// 登入頁的「公司還沒註冊？」連結。app/login/page.tsx 是共用檔，由總控加；加好之前這一項會失敗。檔名排在最後，不會擋到別的檢查。
import assert from "node:assert/strict";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";

async function link(t: Pages) {
  const p = await (await t.browser.newContext({ viewport: { width: 320, height: 700 } })).newPage();
  await p.goto(`${t.base}/login`);
  const to = p.locator('main a[href="/signup"]');
  assert.equal(await to.count(), 1, "登入頁還沒有「公司還沒註冊？」連結（等總控加在 app/login/page.tsx）");
  assert.match(await p.locator("main").innerText(), /還沒註冊/);
  await t.look(p, "signup-login");
  await to.click();
  await p.waitForURL(`${t.base}/signup`);
  await p.locator('input[name="company"]').waitFor();
}
export default strict(link);
