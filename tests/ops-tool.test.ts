// PB8 的指令（scripts/ops.ts）：先說會改什麼、--yes 才做、每一次都留紀錄、不印出遮住的內容。約定見 CONTRACT.md「營運工具」。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, describe, test } from "node:test";
import type { Db } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { act, clean, DAY, failing, firm, hold, HOUR, log, openOps, order, paid, part, patient, type Firm, type World } from "./ops-kit.ts";

let w: World;
before(async () => { w = await openOps(); }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { w.need(); await f(); });
const WHY = ["--reason", "other"];
/** 執行一個指令：結束碼、印出來的字、這一次新增的紀錄。 */
async function run(args: string[], on: Db = w.sean) {
  const { ops } = await part<{ ops: (a: string[], d: { on: Db; say: (l: string) => void }) => Promise<number> }>("scripts/ops.ts", "ops");
  const out: string[] = [], had = (await log(w)).length, exit = await ops(args, { on, say: (l) => { out.push(l); } });
  return { exit, text: out.join("\n"), log: (await log(w)).slice(had).map((r) => [r.who, r.action, r.target, r.reason, r.code]) };
}
/** 開始與結果兩列；理由只在開始那一列。 */
const pair = (action: string, target: string | null, reason: string | null, code: string, who = "ops_sean") => [[who, action, target, reason, null], [who, action, target, null, code]];
const status = async (name: string) => (await w.sys("select stopped from iv.ops_switches where name = $1", [name]))[0]!.stopped as boolean;

describe("查詢", () => {
  check("查訂單：預設遮住；--reveal 要理由；兩種都留紀錄", async () => {
    const f = await firm(w), a = await paid(w, f);
    for (const key of [a.no, f.tax]) {
      const r = await run(["orders", key]);
      assert.equal(r.exit, 0, r.text);
      for (const x of [a.no, "2490", f.tenant]) assert.ok(r.text.includes(x), `沒有 ${x}`);
      clean("印出來的", r.text, [...f.secrets, "/AB+1-.9"]);
      assert.deepEqual(r.log, pair("orders", key === a.no ? a.no : f.tenant, null, "done"));
    }
    const no = await run(["orders", a.no, "--reveal"]);
    assert.equal(no.exit, 1);
    assert.ok(no.text.includes(MESSAGES.reason_code!));
    clean("被拒絕時", no.text, f.secrets);
    assert.deepEqual(no.log, pair("orders.reveal", a.no, null, "reason_code"));
    const yes = await run(["orders", a.no, "--reveal", ...WHY]);
    assert.equal(yes.exit, 0);
    for (const x of [f.name, f.tax, "虛構買受人"]) assert.ok(yes.text.includes(x));
    assert.deepEqual(yes.log, pair("orders.reveal", a.no, "other", "done"));
    const none = await run(["orders", "IV000000000000000000"]);
    assert.match(none.text, /沒有/);
    assert.deepEqual(none.log, pair("orders", "unknown", null, "done"));
  });
  check("公司與成員、AI 費用、開關、卡住的、紀錄：都跑得動、都遮住、都留紀錄", async () => {
    const f = await firm(w), a = await paid(w, f);
    await w.sys("insert into iv.ai_usage (tenant_id, day, purpose, micro_usd) values ($1, '2025-06-01', 'score', 1234567)", [f.tenant]);
    await act(w.sean, "refund", a.no, "ops_refund($1, $2)", [a.no]);
    await w.sys("update iv.pay_orders set refund_at = now() - interval '3 days' where id = $1", [a.id]);
    const c = await run(["company", f.tax]);
    assert.ok(c.text.includes(f.lead.me), "要看得到帳號代號，才能停用");
    const cost = await run(["ai-cost", "2025-06-01", "2025-06-30"]);
    assert.ok(cost.text.includes(f.tenant) && cost.text.includes("2025-06-01") && /1\.23|1234567/.test(cost.text), cost.text);
    const stuck = await run(["stuck"]);
    assert.ok(stuck.text.includes(a.no));
    const s = await run(["status"]), l = await run(["log", "5"]);
    assert.ok(/ai/.test(s.text) && /signup/.test(s.text));
    assert.ok(l.text.includes("ops_sean") && l.text.includes("stuck"));
    const all = [c, cost, stuck, s, l];
    assert.deepEqual(all.map((r) => r.exit), [0, 0, 0, 0, 0]);
    assert.deepEqual(all.map((r) => r.log.map((x) => [x[1], x[4]])), ["company", "ai-cost", "stuck", "status", "log"].map((x) => [[x, null], [x, "done"]]));
    clean("印出來的", all.map((r) => r.text), f.secrets);
    assert.equal((await run(["ai-cost", "2025-01-01", "2025-12-31"])).exit, 1);
  });
});

describe("會改資料的", () => {
  check("退款：沒有 --yes 只說會改什麼，什麼都沒變；加了才退", async () => {
    const f = await firm(w), a = await paid(w, f), see = await run(["refund", a.no, ...WHY]);
    assert.equal(see.exit, 0);
    assert.ok(see.text.includes(a.no) && see.text.includes("--yes") && /2490/.test(see.text), see.text);
    assert.deepEqual(see.log, pair("refund", a.no, "other", "preview"));
    assert.deepEqual([(await order(w, a.id)).status, await f.sum()], ["paid", 20]);
    const go = await run(["refund", a.no, ...WHY, "--yes"], w.amy);
    assert.equal(go.exit, 0, go.text);
    assert.match(go.text, /排程/, "要說清楚還沒退完");
    assert.deepEqual(go.log, pair("refund", a.no, "other", "done", "ops_amy"));
    const o = await order(w, a.id);
    assert.deepEqual([o.status, o.closings[0].by, await f.sum()], ["refunding", "ops_amy", 0]);
    clean("印出來的", [see.text, go.text], f.secrets);
  });
  check("不能退的：看的時候就說原因，硬做也被拒絕；都記下代碼", async () => {
    const f = await firm(w), a = await paid(w, f, 7 * DAY + HOUR);
    for (const more of [[], ["--yes"]]) {
      const r = await run(["refund", a.no, ...WHY, ...more]);
      assert.equal(r.exit, 1);
      assert.ok(r.text.includes(MESSAGES.refund_late!), r.text);
      assert.deepEqual(r.log, pair("refund", a.no, "other", "refund_late"));
    }
    assert.equal((await order(w, a.id)).status, "paid");
  });
  check("沒寫理由、理由是自由文字、單號不對：不做，不顯示內容；畫面與紀錄都沒有那段文字", async () => {
    const f = await firm(w), a = await paid(w, f);
    for (const [more, code] of [[[], "reason_code"], [["--reason", "找 ming@example.com"], "reason_code"], [["--reason", "other", "--ticket", "ming@example.com"], "bad_ticket"]] as const) {
      const r = await run(["refund", a.no, ...more, "--yes"]);
      assert.equal(r.exit, 1);
      assert.ok(r.text.includes(MESSAGES[code]!), r.text);
      assert.deepEqual(r.log, pair("refund", a.no, null, code));
      clean("印出來的", r.text, ["ming@example.com"]);
      if (code === "reason_code") assert.match(r.text, /customer_request（客戶要求）、duplicate/, "沒有說能用哪些");
    }
    assert.equal((await order(w, a.id)).status, "paid");
  });
  check("停用與恢復公司、成員：先看再做，做完馬上生效", async () => {
    const f = await firm(w), company = async () => (await w.sys("select status from iv.tenants where id = $1", [f.tenant]))[0]!.status, lead = async () => (await w.sys("select active from iv.memberships where tenant_id = $1 and account_id = $2", [f.tenant, f.lead.me]))[0]!.active;
    for (const [args, action, target, read, was, want] of [
      [["company-stop", f.tax], "company.stop", f.tenant, company, "active", "suspended"], [["company-start", f.tax], "company.start", f.tenant, company, "suspended", "active"],
      [["member-stop", f.tax, f.lead.me], "member.stop", `${f.tenant}/${f.lead.me}`, lead, true, false], [["member-start", f.tax, f.lead.me], "member.start", `${f.tenant}/${f.lead.me}`, lead, false, true]
    ] as const) {
      const see = await run([...args, ...WHY]);
      assert.deepEqual([see.exit, await read(), see.log], [0, was, pair(action, target, "other", "preview")], see.text);
      const go = await run([...args, ...WHY, "--yes"]);
      assert.deepEqual([go.exit, await read(), go.log], [0, want, pair(action, target, "other", "done")], go.text);
      const again = await run([...args, ...WHY, "--yes"]);
      assert.equal(again.exit, 1);
      assert.ok(again.text.includes(MESSAGES.ops_same!));
      clean("印出來的", [see.text, go.text, again.text], f.secrets);
    }
    const last = await run(["member-stop", f.tax, f.admin.me, ...WHY, "--yes"]);
    assert.ok(last.text.includes(MESSAGES.last_admin!));
  });
  check("停止開關：各自一個指令開或關", async () => {
    for (const name of ["ai", "signup"]) for (const to of ["stop", "start"]) {
      const was = await status(name);
      assert.equal((await run([name, to, ...WHY])).exit, 0);
      assert.equal(await status(name), was, "沒有 --yes 就改了");
      const r = await run([name, to, ...WHY, "--yes"]);
      assert.deepEqual([r.exit, await status(name), r.log], [0, to === "stop", pair(`${name}.${to}`, name, "other", "done")]);
      assert.equal(await status(name === "ai" ? "signup" : "ai"), false, "動到另一個開關");
    }
  });
  check("處理卡住的：結案、補授權單號、發票改存、手動發票；成功和紀錄一起成立，失敗也留紀錄", async () => {
    const f = await firm(w), four = [await paid(w, f), await paid(w, f, 0, "pack20", null), await paid(w, f), await paid(w, f)] as const, [a, b, c, d] = four;
    for (const x of [a, b]) await act(w.sean, "refund", x.no, "ops_refund($1, $2)", [x.no]);
    const inv = async (x: { id: string }) => (await w.sys("select v.status, v.number, o.carrier from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id where order_id = $1", [x.id]))[0]!;
    for (const [args, no, action] of [
      [["close-refund", a.no, "not-refunded"], a.no, "close-refund"], [["set-auth", b.no, "987654"], b.no, "set-auth"], [["invoice-ecpay", c.no], c.no, "invoice-ecpay"],
      [["invoice-hand", d.no, "issued", "AB12345678", new Date().toISOString()], d.no, "invoice-hand"]
    ] as const) {
      const was = JSON.stringify(await Promise.all(four.map((x) => order(w, x.id))));
      const see = await run([...args, ...WHY]);
      assert.deepEqual([see.exit, see.log], [0, pair(action, no, "other", "preview")], see.text);
      assert.equal(JSON.stringify(await Promise.all(four.map((x) => order(w, x.id)))), was, "沒有 --yes 就改了");
      const go = await run([...args, ...WHY, "--yes"]);
      assert.deepEqual([go.exit, go.log], [0, pair(action, no, "other", "done")], go.text);
    }
    assert.deepEqual([(await order(w, a.id)).status, (await order(w, b.id)).auth_no, (await inv(d)).status, (await inv(d)).number], ["paid", "987654", "issued", "AB12345678"]);
    for (const x of four) { const last = (await order(w, x.id)).closings.at(-1); assert.deepEqual([last.by, last.reason], ["ops_sean", "其他"]); }
    const bad = await run(["close-refund", d.no, "refunded", ...WHY, "--yes"]);
    assert.equal(bad.exit, 1);
    assert.equal(bad.log[0]![4], null);
    assert.ok(Object.hasOwn(MESSAGES, String(bad.log[1]![4])) && bad.log[1]![4] !== "done", String(bad.log[1]));
    // 做完但結果沒記到，就要整個取消
    const e = await paid(w, f);
    await act(w.sean, "refund", e.no, "ops_refund($1, $2)", [e.no]);
    const half = await run(["close-refund", e.no, "not-refunded", ...WHY, "--yes"], failing(w.sean, /ops_end/));
    assert.equal(half.exit, 1);
    assert.equal((await order(w, e.id)).status, "refunding", "改了資料卻沒有紀錄");
  });
});

describe("先看的時候就說做不到", () => {
  /** 載具存在綠界的訂單，不是手機條碼。 */
  const stored = async (f: Firm) => {
    const no = `IV${"E".repeat(8)}${String(Date.now()).slice(-10)}`;
    const id = (await w.sys("insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, created_by) values ($1, $2, 'pack20', 20, 2490, $3, '虛構買受人', 'ecpay', $4) returning id", [f.tenant, no, f.tax, f.admin.me]))[0]!.id as string;
    await w.sys("select iv.pay_paid($1, 2490, $2, '777001', now())", [no, `E${no}`.slice(0, 20)]);
    return { id, no };
  };
  check("唯一的管理員、剛送出的退款與發票、單號用過或不能改、不是手機條碼：預覽和真的做，說的原因一樣，什麼都沒變", async () => {
    const f = await firm(w), sent = await paid(w, f), blank = await paid(w, f, 0, "pack20", null), taken = await paid(w, f, 0, "pack20", "55501234"), own = await stored(f), busy = await paid(w, f), moved = await paid(w, f);
    for (const x of [sent, blank]) await act(w.sean, "refund", x.no, "ops_refund($1, $2)", [x.no]);
    await w.sys("update iv.pay_orders set tried_at = now() where id = $1", [sent.id]);
    await w.sys("update iv.pay_invoices set tried_at = now() where order_id = $1", [busy.id]);
    assert.equal((await run(["invoice-ecpay", moved.no, ...WHY, "--yes"])).exit, 0);
    const state = async () => JSON.stringify(await w.sys(`select (select jsonb_agg(o order by o.id) from iv.pay_orders o where tenant_id = $1) as o, (select jsonb_agg(v order by v.order_id) from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id where o.tenant_id = $1) as v,
      (select jsonb_agg(m order by m.account_id) from iv.memberships m where tenant_id = $1) as m, (select count(*) from iv.quota_ledger where tenant_id = $1) as l`, [f.tenant]));
    const was = await state(), wrong: string[] = [];
    for (const [args, code] of [
      [["member-stop", f.tax, f.admin.me], "last_admin"], [["close-refund", sent.no, "refunded"], "refund_busy"], [["close-refund", sent.no, "not-refunded"], "refund_busy"],
      [["set-auth", blank.no, "55501234"], "auth_taken"], [["set-auth", blank.no, "0055501234"], "auth_taken"], [["set-auth", taken.no, "999111"], "auth_state"], [["set-auth", blank.no, "000"], "pay_mismatch"],
      [["invoice-ecpay", own.no], "invoice_state"], [["invoice-ecpay", moved.no], "invoice_state"], [["invoice-ecpay", busy.no], "invoice_busy"],
      [["invoice-hand", busy.no, "issued", "AB12345678", new Date().toISOString()], "invoice_busy"]
    ] as const) for (const more of [[], ["--yes"]]) {
      const r = await run([...args, ...WHY, ...more]), got = r.log[1]?.[4];
      if (r.exit !== 1 || got !== code || !r.text.includes(MESSAGES[code]!) || r.text.includes("加上 --yes")) wrong.push(`${args[0]} ${more.join("")} 應該是 ${code}，得到 ${got}（${r.exit}）`);
      clean("印出來的", r.text, f.secrets);
    }
    assert.deepEqual(wrong, []);
    assert.equal(await state(), was, "什麼都不該變");
  });
});

describe("打錯與斷線", () => {
  check("退款與處理卡住的只收訂單編號：給統編、公司代號或別的，就是打錯，不會預覽另一張", async () => {
    const f = await firm(w), a = await paid(w, f), wrong: string[] = [];
    let touched = 0;
    const spy: Db = { end: async () => {}, tx: (r) => { touched++; return w.sean.tx(r); } };
    for (const key of [f.tax, f.tenant, `${a.no}0`, a.no.toLowerCase(), `${a.no.slice(0, -1)}Z`])
      for (const rest of [["refund", key], ["close-refund", key, "refunded"], ["set-auth", key, "123"], ["invoice-ecpay", key], ["invoice-hand", key, "void"], ["invoice-hand", key, "issued", "AB12345678", "2027-03-03T14:05"]])
        for (const more of [[], ["--yes"]]) { const r = await run([...rest, ...WHY, ...more], spy); if (r.exit !== 2 || !r.text) wrong.push(`${rest[0]} ${key.slice(0, 8)}：${r.exit}`); }
    assert.deepEqual([wrong, touched], [[], 0]);
  });
  check("斷線時動作還在資料庫裡等：不能說沒有做；說不確定、先查，之後查得到真的結果", async () => {
    const f = await firm(w), h = await hold(w, f.tenant);
    let doing: Promise<unknown> | undefined;
    /** 動作送出去之後，這一端斷線；資料庫那一端還在做。 */
    const cut: Db = { end: async () => {}, tx: async (r) => {
      let hit!: () => void;
      const sent = new Promise<void>((x) => { hit = x; });
      const real = patient(w.sean).tx((q) => r(async (sql, params) => { if (/ops_set_company/.test(sql)) hit(); return q(sql, params); }));
      real.catch(() => {});
      return Promise.race([real, sent.then(async () => { doing = real; await h.stuck(); throw Object.assign(new Error("connection lost"), { code: "CONNECTION_CLOSED" }); })]) as never;
    } };
    const r = await run(["company-stop", f.tenant, ...WHY, "--yes"], cut);
    await h.free();
    await doing;
    assert.equal(r.exit, 1);
    assert.match(r.text, /不確定/);
    assert.match(r.text, /先[^。]*(?:查|看)/);
    assert.doesNotMatch(r.text, /沒有做[：。]/);
    const [s] = await w.sys("select status from iv.tenants where id = $1", [f.tenant]), last = (await log(w)).filter((x) => x.target === f.tenant).map((x) => x.code);
    assert.deepEqual([s!.status, last], ["suspended", [null, "done"]]);
  });
  check("打錯的指令：結束碼 2、印出用法、不碰資料庫", async () => {
    const f = await firm(w), a = await paid(w, f);
    let touched = 0;
    const spy: Db = { end: async () => {}, tx: (r) => { touched++; return w.sean.tx(r); } };
    for (const args of [[], ["help"], ["constructor"], ["orders"], ["orders", a.no, f.tax], ["orders", a.no, "--yse"], ["orders", a.no, "--yes"], ["refund", a.no, "--yes", "--reason"], ["refund", a.no, "--reason", "--yes"], ["refund", a.no, ...WHY, "--reveal", "--yes"],
      ["refund", a.no, ...WHY, ...WHY, "--yes"], ["ai"], ["ai", "off", ...WHY, "--yes"], ["ai-cost", "2025-01-01"], ["ai-cost", "2025-02-30", "2025-03-01"], ["close-refund", a.no, "yes", ...WHY, "--yes"], ["invoice-hand", a.no, "issued", ...WHY, "--yes"], ["log", "abc"]]) {
      const r = await run(args, spy);
      assert.equal(r.exit, 2, args.join(" "));
      assert.ok(r.text, "要印出用法");
      assert.deepEqual(r.log, []);
    }
    assert.equal(touched, 0);
    assert.equal((await order(w, a.id)).status, "paid");
  });
  check("連紀錄都留不了，就什麼都不做，也不印出資料庫的錯誤", async () => {
    const f = await firm(w), a = await paid(w, f), r = await run(["refund", a.no, ...WHY, "--yes"], failing(w.sean, /ops_begin/));
    assert.deepEqual([r.exit, r.log], [1, []]);
    clean("印出來的", r.text, ["虛構秘密", "connection lost", ...f.secrets]);
    assert.equal((await order(w, a.id)).status, "paid");
  });
  check("提交時斷線：其實做完了就說做完，不會記成失敗；連問都問不到就說不確定，請先查", async () => {
    const f = await firm(w), a = await paid(w, f), b = await paid(w, f);
    const r = await run(["refund", a.no, ...WHY, "--yes"], failing(w.sean, /ops_refund/, true));
    assert.equal(r.exit, 0, r.text);
    assert.match(r.text, /做完/);
    assert.deepEqual(r.log, pair("refund", a.no, "other", "done"));
    const u = await run(["refund", b.no, ...WHY, "--yes"], failing(failing(w.sean, /ops_refund/, true), /ops_end/));
    assert.equal(u.exit, 1);
    assert.match(u.text, /不確定/);
    assert.match(u.text, /log|orders/);
    assert.equal(await f.sum(), 0);
  });
  check("中途斷線、沒有做：說沒做，紀錄是 unavailable", async () => {
    const f = await firm(w), a = await paid(w, f), r = await run(["refund", a.no, ...WHY, "--yes"], failing(w.sean, /ops_refund/));
    assert.deepEqual([r.exit, r.log], [1, pair("refund", a.no, "other", "unavailable")]);
    clean("印出來的", r.text, ["虛構秘密", "connection lost"]);
    assert.equal((await order(w, a.id)).status, "paid");
  });
});

describe("真的從命令列執行", () => {
  const cli = (args: string[], env: Record<string, string>) => new Promise<{ code: number | null; text: string }>((done) => {
    const { OPS_DATABASE_URL: _1, DATABASE_URL: _2, PAY_DATABASE_URL: _3, ...rest } = process.env, p = spawn("node", ["scripts/ops.ts", ...args], { env: { ...rest, ...env } as NodeJS.ProcessEnv });
    let text = "";
    p.stdout.on("data", (x) => { text += x; }); p.stderr.on("data", (x) => { text += x; });
    p.on("close", (code) => done({ code, text }));
  });
  check("用 OPS_DATABASE_URL 連線；沒設定就拒絕，不會改用別的資料庫；密碼與網址不會印出來", async () => {
    const ok = await cli(["status"], { OPS_DATABASE_URL: w.url });
    assert.deepEqual([ok.code, /signup/.test(ok.text)], [0, true], ok.text);
    const none = await cli(["status"], { DATABASE_URL: w.url });
    assert.notEqual(none.code, 0);
    assert.match(none.text, /OPS_DATABASE_URL/);
    const down = await cli(["status"], { OPS_DATABASE_URL: "postgres://ops_sean:hidden-pass@127.0.0.1:1/iv" });
    assert.notEqual(down.code, 0);
    clean("印出來的", [ok.text, none.text, down.text], ["hidden-pass", "test-only", "127.0.0.1"]);
  });
  check("帳號不是只屬於 iv_ops 的（網站的、擁有者的、多一個身分的）一律不給用", async () => {
    const site = w.url.replace("ops_sean", "iv_login"), boss = w.url.replace("ops_sean", "iv_boss"), wide = await w.login("ops_wide", "iv_ops");
    await w.sys("grant iv_app to ops_wide");
    for (const url of [site, boss, wide.url]) assert.notEqual((await cli(["status"], { OPS_DATABASE_URL: url })).code, 0, url.split(":")[1]);
  });
});
