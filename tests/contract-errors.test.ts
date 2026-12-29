// CONTRACT.md：資料庫丟出的每一個代碼，core/errors.ts 都要有給人看的句子。直接掃 db/*.sql 的原始碼比對。
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MESSAGES, codeOf, messageOf } from "../core/errors.ts";

const folder = join(import.meta.dirname, "..", "db");
const source = readdirSync(folder).filter((f) => f.endsWith(".sql")).map((f) => readFileSync(join(folder, f), "utf8")).join("\n").replace(/--.*$/gm, "");
const codes = [...new Set([...source.matchAll(/\braise\s+(?:exception\s+)?'([^']*)'/gi)].map((m) => m[1]!))].sort();

test("掃得到資料庫丟出的代碼，而且沒有掃不到的寫法", () => {
  for (const need of ["forbidden", "no_consent", "no_interviews_left", "already_started", "audit_is_append_only"]) assert.ok(codes.includes(need), need);
  // 每一個 raise 都要是「raise exception '固定代碼'」，不然上面的比對會漏掉
  assert.equal([...source.matchAll(/\braise\b/gi)].length, [...source.matchAll(/\braise\s+(?:exception\s+)?'/gi)].length);
  for (const code of codes) assert.match(code, /^[a-z][a-z0-9_]*$/);
});

test("佔位值的告知頁發不了連結：old_notice 有給人看的句子", () => {
  assert.ok(codes.includes("old_notice"));
  assert.match(MESSAGES.old_notice ?? "", /[一-鿿]/);
});

test("每一個代碼在 core/errors.ts 都有中文句子", () => {
  const missing = codes.filter((c) => !Object.hasOwn(MESSAGES, c) || !/[一-鿿]/.test(MESSAGES[c]!) || (c !== "unavailable" && MESSAGES[c] === MESSAGES.unavailable));
  assert.deepEqual(missing, []);
  for (const code of codes) {
    assert.equal(codeOf({ code: "P0001", message: code }), code);
    assert.equal(messageOf(code), MESSAGES[code]);
  }
  assert.equal(MESSAGES.already_started, "面試已經開始，不能再改進行方式，也不能再加入負責人。");
  assert.match(MESSAGES.not_started ?? "", /還沒開始.*評分/);
});

test("畫面檢查用的代碼也有句子，上限寫得出來", () => {
  const want: Record<string, RegExp> = {
    resume_too_long: /40,000/, no_resume: /履歷/, bad_notice: /告知/, bad_email: /Email/, empty_request: /要求/, empty_result: /結果/, follow_up_too_long: /30 筆.*500 字/,
    notice_not_published: /還沒有.*告知.*公司管理員.*發布/, bad_name: /^[^\d]*姓名[^\d]*$/, ask_too_long: /太長/, ai_limit: /本月.*上限.*手動/, ai_failed: /手動/, ai_no_consent: /同意/,
    ai_busy: /再試.*手動|手動.*再試/, candidate_exists: /Email/, signed_out: /登入已過期.*分頁/
  };
  for (const [code, says] of Object.entries(want)) assert.match(messageOf(code)!, says, code);
});
