// 統編已經註冊時，請對方寄信到哪裡（CLAIM_EMAIL）。約定見 CONTRACT.md「統編被別人先註冊」。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { MESSAGES } from "../core/errors.ts";
import * as s from "../core/signup.ts";

const claimTo = (s as { claimTo?: (env?: Record<string, string | undefined>) => string | null }).claimTo;
const had = process.env.CLAIM_EMAIL;
after(() => { if (had === undefined) delete process.env.CLAIM_EMAIL; else process.env.CLAIM_EMAIL = had; });

test("CLAIM_EMAIL：只收一個信箱；沒設、空白、寫錯都當作沒有", () => {
  assert.equal(typeof claimTo, "function", "core/signup.ts 還沒有 claimTo()");
  assert.equal(claimTo!({ CLAIM_EMAIL: " claims@example.com " }), "claims@example.com");
  for (const bad of [undefined, "", "  ", "claims", "a@b", "a@example.com,b@example.com", "名字 <a@example.com>"]) assert.equal(claimTo!({ CLAIM_EMAIL: bad }), null, String(bad));
});
test("設了：統編已經註冊那一句多說寄到哪裡；沒設、寫錯：和原本一字不差，什麼都不答應。其他代碼都不提", () => {
  process.env.CLAIM_EMAIL = "claims@example.com";
  const told = s.afterEnter("tax_id_taken");
  assert.ok(told.error.startsWith(MESSAGES.tax_id_taken!), "原本那一句要在");
  assert.match(told.error, /沒有人註冊過.*寄信到 claims@example\.com/);
  assert.equal(told.data, "login");
  for (const code of ["signup_expired", "signup_unsure", "bad_code", "free_email", "unavailable"]) assert.ok(!s.afterEnter(code).error.includes("claims@"), code);
  for (const off of ["", "claims"]) {
    process.env.CLAIM_EMAIL = off;
    assert.deepEqual(s.afterEnter("tax_id_taken"), { error: MESSAGES.tax_id_taken, data: "login" });
  }
  assert.doesNotMatch(MESSAGES.tax_id_taken!, /@|寄信|申訴/);
});
test(".env.example 有這一項、是空的，上一行說明做什麼", () => {
  const env = readFileSync(join(import.meta.dirname, "../.env.example"), "utf8").split("\n"), at = env.indexOf("CLAIM_EMAIL=");
  assert.ok(at > 0, ".env.example 還沒有 CLAIM_EMAIL");
  assert.match(env[at - 1]!, /^# .*統編/);
});
