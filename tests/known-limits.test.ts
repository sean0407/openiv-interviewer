// 已知限制要照實寫在客戶看得到的地方，而且寫的每一項都和程式真的做到的一樣：寫了會遮就真的遮，寫了會漏就不能悄悄改成別的說法。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { personal, publicOnly } from "../core/private.ts";
import { redact } from "../core/redact.ts";

const page = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");
const who = { name: "王小明", email: "ming@example.com" };

test("評分頁：會遮的四種、會拿掉的三種、會漏的兩種、按下就送，都寫了，也都是真的", () => {
  const text = page("app/scores/[id]/ask.tsx");
  for (const x of ["姓名、電話、Email、地址", "年齡、婚育、健康", "羅馬拼音的姓名、說得含蓄的私事，可能照樣送出", "按下後會直接送出，不會先讓你看過"]) assert.ok(text.includes(x), x);
  for (const [say, gone] of [["我是王小明", "王小明"], ["電話是 0912-345-678", "0912"], ["信箱是 ming@example.com", "ming@"], ["我住台北市信義區松仁路一百號三樓", "松仁路"]] as const) assert.ok(!redact(say, who).includes(gone), say);
  for (const say of ["我今年三十五歲。", "我結婚了，有兩個小孩。", "我有糖尿病，要定期回診。"]) { assert.ok(personal(say), say); assert.equal(publicOnly(say).removed, 1, say); }
  assert.ok(redact("我叫 Wang Xiao-Ming。", who).includes("Wang Xiao-Ming"), "遮得掉了：畫面要一起改");
  assert.equal(personal("上班前我得先把老人家安頓好。"), false, "認得出來了：這個例子要換");
});
test("履歷送 AI 之前、填姓名的兩個地方，都說羅馬拼音的姓名可能遮不掉", () => {
  assert.match(page("app/candidates/[id]/work.tsx"), /也可能漏掉，例如羅馬拼音的姓名/);
  for (const path of ["app/candidates/new/page.tsx", "app/candidates/[id]/person.tsx"]) assert.match(page(path), /羅馬拼音的姓名可能遮不掉/, path);
});
test("追問與評分標準：自己寫的不檢查、提醒只抓得到一部分，都說了", () => {
  assert.match(page("app/candidates/[id]/work.tsx"), /自己寫的追問，系統不會檢查有沒有問到私事，請自己留意。AI 整理的草稿會先拿掉認得出來的，但只抓得到一部分/);
  assert.match(page("app/jobs/[id]/standard.tsx"), /提醒只抓得到一部分，沒有提醒不代表沒問題/);
});
