// 頁面檢查遇到伺服器錯誤要算失敗。真瀏覽器的部分由 npm run test:pages 執行；這裡查包裝本身，和每個檔都有用到。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Pages } from "../scripts/pages-kit.ts";
import { strict, type Meant } from "./pages-strict.ts";

const ORIGIN = "http://127.0.0.1:1", page = { url: () => `${ORIGIN}/closing` };
const answer = (status: number) => ["response", { status: () => status, url: () => `${ORIGIN}/jobs/1?x=1`, request: () => ({ method: () => "POST" }) }] as const;
const says = (text: string, type = "error") => ["console", { type: () => type, text: () => text, page: () => page }] as const;
const thrown = ["weberror", { page: () => page, error: () => new Error("壞了") }] as const;
type Event = readonly [string, unknown];
/** 假的瀏覽器：一個原本就開著的視窗、一個檢查中才開的。 */
async function go(events: Event[], meant?: Meant[], fail?: Error, late = true) {
  const old = new EventEmitter(), browser = Object.assign(new EventEmitter(), { contexts: () => [old] });
  await strict(async () => {
    const ctx = late ? new EventEmitter() : old;
    if (late) browser.emit("context", ctx);
    for (const [name, x] of events) ctx.emit(name, x);
    if (fail) throw fail;
  }, meant)({ browser } as unknown as Pages);
  assert.equal(browser.listenerCount("context"), 0, "做完要放開，不會算到下一個檔");
}

test("伺服器錯誤、瀏覽器錯誤都算失敗；404 與一般訊息不算；原本開著的視窗也看", async () => {
  await go([answer(200), answer(404), says("Failed to load resource: 404"), says("提醒", "warning")]);
  for (const late of [true, false]) for (const [e, has] of [[answer(500), /500 POST \/jobs\/1/], [answer(503), /503/], [says("Server Components render"), /Server Components/], [thrown, /壞了/]] as const) await assert.rejects(go([e], [], undefined, late), has);
});
test("檢查本身失敗時，兩個原因都說", async () => {
  await assert.rejects(go([answer(500)], [], new Error("等不到按鈕")), /等不到按鈕[\s\S]*500 POST/);
  await assert.rejects(go([], [], new Error("等不到按鈕")), /^Error: 等不到按鈕$/);
});
test("刻意製造的要列明：只放過那一種；沒有發生的例外也算失敗", async () => {
  const meant = [{ what: /^500 POST \/jobs\//, why: "刻意讓存檔失敗" }];
  await go([answer(500)], meant);
  await assert.rejects(go([answer(500), answer(503)], meant), /503/);
  await assert.rejects(go([], meant), /刻意讓存檔失敗/);
});
test("tests/pages/ 每個檔都用 strict 匯出", () => {
  const folder = join(import.meta.dirname, "pages"), files = readdirSync(folder).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length >= 18);
  assert.deepEqual(files.filter((f) => !/^export default strict\(/m.test(readFileSync(join(folder, f), "utf8"))), []);
});
