// 公司註冊審查後補的檢查：開通了但沒收到回覆、次數限制的記憶體、句子。其他在 signup.test.ts；畫面在 tests/pages/signup3-after.ts。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import * as s from "../core/signup.ts";
import { codeIn, mailTo, taxId } from "./signup-kit.ts";

const HOUR = 3600_000;
let db: Db;
before(async () => { db = await localDb(); });
after(() => db?.end());

/** 按下確認之後，畫面上會說的話。沒有 afterEnter 的舊版只看 say()，才會因為句子不對而失敗，不是因為少了函式。 */
const told = (code: string): { error: string; data?: "login" } => (typeof s.afterEnter === "function" ? s.afterEnter(code) : { error: s.say(code) });
const opened = async (tax: string) => (await db.tx((q) => q("select (select coalesce(sum(amount), 0)::int from iv.quota_ledger l where l.tenant_id = t.id) as credits from iv.tenants t where tax_id = $1", [tax]))).map((r) => r.credits as number);

test("開通已經提交、回覆沒收到：每一步的句子都帶他去登入，不會說成別人註冊的", async () => {
  const mails: s.Mail[] = [], d: s.Deps = { mailer: { send: async (m) => { mails.push(m); } }, limits: { hit: () => true }, ip: null, on: db };
  const form = { company: "虛構公司", tax: taxId(), email: mailTo(), name: "王測試" }, last = () => codeIn(mails.at(-1)!.text);
  const lossy: Db = {
    end: async () => {},
    tx: async (run) => {
      let opened = false;
      const r = await db.tx((q) => run((sql, params) => { opened ||= sql.includes("signup_open"); return q(sql, params); }));
      if (opened) throw Object.assign(new Error("lost"), { code: "CONNECTION_CLOSED" });
      return r;
    }
  };
  const a = await s.start(d, form);
  assert.ok(a.ok);
  const lost = await s.enter({ ...d, on: lossy }, a.token, last());
  assert.deepEqual(await opened(form.tax), [3], "前提：公司真的開好了，只是沒收到回覆");
  const again = await s.enter(d, a.token, last());
  const b = await s.start(d, form);
  assert.ok(b.ok);
  const resent = await s.enter(d, b.token, last());
  for (const [r, need] of [[lost, /可能已經開好/], [again, /可能已經開好/], [resent, /剛剛開通的，直接登入/]] as const) {
    assert.ok(!r.ok);
    const { error, data } = told(r.code);
    assert.match(error, need, r.code);
    assert.match(error, /登入/);
    assert.equal(data, "login", "要給登入的連結");
  }
  assert.deepEqual(await opened(form.tax), [3], "再按、重寄都不會多開或多送");
});

test("還沒開通就斷線（連不上資料庫、開通那一步沒跑完）：照原本的句子，不說公司可能開好了", async () => {
  const mails: s.Mail[] = [], d: s.Deps = { mailer: { send: async (m) => { mails.push(m); } }, limits: { hit: () => true }, ip: null, on: db };
  const tax = taxId(), a = await s.start(d, { company: "虛構公司", tax, email: mailTo(), name: "王測試" });
  assert.ok(a.ok);
  const cut = (at: string): Db => ({ end: async () => {}, tx: (run) => db.tx((q) => run((sql, params) => { if (sql.includes(at)) throw Object.assign(new Error("lost"), { code: "ECONNREFUSED" }); return q(sql, params); })) });
  for (const at of ["set_config", "signup_check", "signup_open"]) {
    const r = await s.enter({ ...d, on: cut(at) }, a.token, codeIn(mails[0]!.text));
    assert.deepEqual(r, { ok: false, code: "unavailable" }, at);
    assert.deepEqual(told("unavailable"), { error: MESSAGES.unavailable }, at);
  }
  // 第幾個交易壞掉：1 是核對驗證碼，2 是開通。連不上，或核對那一步已經提交才斷線，都一定還沒開通
  for (const [nth, when] of [[1, "連不上"], [1, "提交後斷線"], [2, "連不上"]] as const) {
    let n = 0;
    const lost = () => Object.assign(new Error("lost"), { code: "CONNECTION_CLOSED" });
    const on: Db = { end: async () => {}, tx: async (run) => {
      const here = ++n === nth;
      if (here && when === "連不上") throw lost();
      const r = await db.tx(run);
      if (here) throw lost();
      return r;
    } };
    assert.deepEqual(await s.enter({ ...d, on }, a.token, "12 34"), { ok: false, code: nth === 1 && when === "連不上" ? "unavailable" : "bad_code" });
    n = 0;
    assert.deepEqual(await s.enter({ ...d, on }, a.token, codeIn(mails[0]!.text)), { ok: false, code: "unavailable" }, `第 ${nth} 個交易${when}`);
  }
  assert.deepEqual(await opened(tax), []);
  assert.deepEqual(await s.enter(d, a.token, codeIn(mails[0]!.text)), { ok: true });
});

test("驗證碼失效：先說重寄，再說可能已經開好", () => {
  assert.equal(s.say("signup_expired"), "這組驗證碼已失效，請按「重寄驗證碼」。如果之前按確認後沒看到結果，公司可能已經開好了，請先試著登入。");
});

test("和開通無關的錯誤：照原本的句子，不叫人去登入", () => {
  for (const code of ["bad_code", "signup_tries", "signup_ip", "signup_lost", "unavailable"]) assert.deepEqual(told(code), { error: s.say(code) });
  assert.equal(s.say("unavailable"), MESSAGES.unavailable, "申請時連不上，不能說公司可能開好了");
});

test("沒有公開的聯絡方式，就不能叫人聯絡我們", () => {
  assert.doesNotMatch(s.say("signup_busy"), /聯絡我們/);
});

test("次數限制：一分鐘才清掃一次；沒掃到的過期紀錄也不算數", async () => {
  let now = 0;
  const store = new Map<string, number[]>(), l = s.memoryLimits({ store, now: () => now });
  for (let i = 0; i < 10; i++) await l.hit("start", "203.0.113.1");
  now = HOUR - 30_000;
  await l.hit("start", "203.0.113.2");
  now = HOUR + 1000;
  await l.hit("start", "203.0.113.3");
  assert.equal(store.size, 3, "離上次清掃不到一分鐘，不該再掃");
  assert.equal(await l.hit("start", "203.0.113.1"), true);
  now = 2 * HOUR;
  await l.hit("start", "203.0.113.3");
  assert.equal(store.size, 2);
});

test("次數限制：同一分鐘內不管來多少次，最多整個看過一遍；滿一分鐘就要掃", async () => {
  let now = 0, scans = 0;
  class Watched extends Map<string, number[]> {
    override [Symbol.iterator]() { scans += 1; return super[Symbol.iterator](); }
    override entries() { scans += 1; return super.entries(); }
    override keys() { scans += 1; return super.keys(); }
    override values() { scans += 1; return super.values(); }
    override forEach(f: (v: number[], k: string, m: Map<string, number[]>) => void) { scans += 1; super.forEach(f); }
  }
  const store = new Watched(), l = s.memoryLimits({ store, now: () => now });
  for (let i = 0; i < 300; i++) { now = i * 199; await l.hit(i % 2 ? "start" : "code", `198.51.100.${i % 250}`); }
  assert.ok(scans <= 1, `不到一分鐘看了 ${scans} 遍`);
  // 每分鐘都有人來：過期的最多多留一分鐘
  for (now = 60_000; now <= HOUR + 120_000; now += 60_000) await l.hit("code", null);
  assert.equal(store.size, 1);
  assert.ok(scans <= 64, `${scans} 遍`);
});

test("次數限制：來源太多時記憶體有上限；新來源共用一份次數，原本的不受影響，過期後恢復", async () => {
  let now = 0;
  const store = new Map<string, number[]>(), l = s.memoryLimits({ store, now: () => now, most: 3 });
  for (const i of [1, 2, 3]) assert.equal(await l.hit("start", `203.0.113.${i}`), true);
  let n = 0;
  for (let i = 0; i < 40; i++) n += Number(await l.hit("start", `198.51.100.${i}`));
  assert.equal(n, 10, "併成一份，不是不擋");
  assert.equal(await l.hit("start", null), false, "和認不出 IP 的是同一份");
  assert.equal(await l.hit("start", "203.0.113.1"), true);
  assert.equal(await l.hit("code", "198.51.100.1"), true, "輸入碼另外算");
  assert.ok(store.size <= 5);
  now = HOUR + 1;
  for (let i = 0; i < 3; i++) assert.equal(await l.hit("start", `192.0.2.${i}`), true);
  assert.equal(store.size, 3);

  // 別人灌進大量來源，不能把已經用完次數的人洗掉
  const full = new Map<string, number[]>(), f = s.memoryLimits({ store: full, now: () => 0, most: 3 });
  for (let i = 0; i < 10; i++) assert.equal(await f.hit("start", "203.0.113.1"), true);
  for (let i = 0; i < 50; i++) await f.hit("code", `198.51.100.${i}`);
  assert.equal(await f.hit("start", "203.0.113.1"), false);
  assert.ok(full.size <= 5, `${full.size} 筆`);

  const many = new Map<string, number[]>(), big = s.memoryLimits({ store: many, now: () => 0 });
  for (let i = 0; i < 12_000; i++) await big.hit(i % 2 ? "start" : "code", `10.0.${i >> 8}.${i & 255}`);
  assert.ok(many.size <= 10_002, `${many.size} 筆`);
});
