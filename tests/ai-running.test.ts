// 同時送出 AI：位子怎麼佔、什麼時候還、誰能動（db/0020_ai_running.sql、core/ai.ts）。很多個一起搶的在 ai-running-parallel.test.ts。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { as, localDb, type Db } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { generate } from "../core/standards.ts";
import { door, DOWN, EACH, model, off, openRunning, SEATS, until, UP, watched, type Running } from "./ai-running-kit.ts";
import { failing } from "./ops-kit.ts";

let w: Running;
before(async () => { w = await openRunning(); }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { w.need(); await f(); });
const forbidden = (p: Promise<unknown>, what: string) => assert.rejects(p, { code: "42501" }, what);
const quiet = async (f: () => Promise<void>) => { const log = console.error; console.error = () => {}; try { await f(); } finally { console.error = log; } };

describe("iv.ai_start 與 iv.ai_done", () => {
  check("滿 10 個是 busy，不多記一列；還一個就空一個；同事、別的用途算在一起，別家不受影響", async () => {
    const c = await w.firm(), d = await w.firm(), runs = Array.from({ length: SEATS }, () => randomUUID());
    for (const [i, r] of runs.entries()) assert.equal(await w.start(i % 2 ? c.lead : c.iv, r), "on", `第 ${i + 1} 個`);
    assert.deepEqual([await w.start(c.lead), await w.start(c.other), await c.held()], ["busy", "busy", SEATS]);
    assert.equal(await w.start(d.lead), "on");
    await w.done(c.iv, runs[0]!);
    assert.deepEqual([await w.start(c.other), await w.start(c.other), await c.held()], ["on", "busy", SEATS]);
  });
  check("快到上限：已用的加上正在跑的每個 0.2 美元，剛好到上限就是 busy，差一點還可以", async () => {
    for (const [limit, used, seats] of [[3 * EACH, 0, 3], [3 * EACH + 1, 0, 4], [3 * EACH, EACH, 2], [3 * EACH, EACH - 1, 3]] as const) {
      const c = await w.firm(limit, used), got: (string | null)[] = [];
      for (let i = 0; i < 5; i++) got.push(await w.start(c.lead));
      assert.deepEqual(got, Array.from({ length: 5 }, (_, i) => (i < seats ? "on" : "busy")), `上限 ${limit}、已用 ${used}`);
    }
  });
  check("上限很小：沒有別的在跑時照樣能送一個；用完的是 limit，不是 busy；沒送成的都不佔位子", async () => {
    const c = await w.firm(100, 99), run = randomUUID();
    assert.deepEqual([await w.start(c.lead, run), await w.start(c.iv), await c.held()], ["on", "busy", 1]);
    await c.use(1);
    assert.equal(await w.start(c.iv), "limit", "用完了就說用完，不管有沒有在跑");
    await w.done(c.lead, run);
    assert.deepEqual([await w.start(c.lead), await c.held()], ["limit", 0]);
    assert.equal(await w.start((await w.firm(0)).lead), "limit");
  });
  check("上個月用的不算；ai_state() 照舊，不佔位子，也不因為有人在跑就變", async () => {
    const c = await w.firm(EACH);
    await w.sys("insert into iv.ai_usage (tenant_id, day, purpose, micro_usd) values ($1, (date_trunc('month', now() at time zone 'Asia/Taipei') - interval '1 day')::date, 'score', 9000000)", [c.tenant]);
    const state = async () => (await as(c.iv, (q) => q("select iv.ai_state() as x"), w.app))[0]!.x;
    assert.deepEqual([await state(), await c.held()], ["on", 0]);
    assert.equal(await w.start(c.lead), "on");
    assert.deepEqual([await state(), await c.held()], ["on", 1]);
  });
  check("停止開關：開著 stopped，優先於 limit 與 busy，不佔位子；原本在跑的還得了", async () => {
    const c = await w.firm(100, 0), empty = await w.firm(0), run = randomUUID();
    assert.equal(await w.start(c.lead, run), "on");
    await w.sys("update iv.ops_switches set stopped = true where name = 'ai'");
    try {
      assert.deepEqual([await w.start(c.lead), await w.start(empty.lead), await c.held()], ["stopped", "stopped", 1]);
      await w.done(c.lead, run);
      assert.equal(await c.held(), 0);
    } finally { await w.sys("update iv.ops_switches set stopped = false where name = 'ai'"); }
    assert.equal(await w.start(c.lead), "on");
  });
  check("程式中途停掉的：不到 4 分鐘還算，過了 4 分鐘不算；遲到的歸還不會弄掉別人的", async () => {
    const c = await w.firm(EACH), lost = randomUUID(), next = randomUUID();
    assert.equal(await w.start(c.lead, lost), "on");
    await c.older("3 minutes 40 seconds");
    assert.equal(await w.start(c.iv), "busy");
    await c.older("21 seconds");
    assert.equal(await w.start(c.iv, next), "on");
    await w.done(c.lead, lost);
    assert.equal(await w.start(c.iv), "busy", "接著的那一個還在跑");
    await w.done(c.iv, next);
    assert.equal(await w.start(c.iv), "on");
  });
  check("過期的列由同一家下一次 ai_start 清掉；還沒過期的、別家的都不動", async () => {
    const c = await w.firm(), d = await w.firm();
    for (const who of [c.lead, c.iv, d.lead]) assert.equal(await w.start(who), "on");
    await c.older("4 minutes 1 second"); await d.older("4 minutes 1 second");
    assert.equal(await w.start(c.iv), "on");
    assert.deepEqual([await c.held(), await d.held()], [1, 1]);
    assert.equal(await w.start(c.lead), "on");
    assert.equal(await c.held(), 2);
  });
  check("同一個編號再叫一次是 refused：自己、同事、別家都一樣；原本那一次還在，還是他的", async () => {
    const c = await w.firm(), d = await w.firm(), run = randomUUID();
    assert.equal(await w.start(c.iv, run), "on");
    // 丟代碼 refused 或回 refused 都可以
    for (const who of [c.iv, c.lead, d.lead]) assert.equal(await w.start(who, run).catch(codeOf), "refused");
    assert.deepEqual([await c.held(), await d.held()], [1, 0]);
    await w.done(c.lead, run).catch(() => {}); await w.done(d.lead, run).catch(() => {});
    assert.equal(await c.held(), 1);
    await w.done(c.iv, run);
    assert.equal(await c.held(), 0);
  });
  check("不是啟用中的成員：停用、公司停權、別家的人、沒有身分都是 null，不佔位子", async () => {
    const c = await w.firm(), far = await w.firm(), idle = await c.person({ active: false });
    for (const [what, who] of Object.entries({ 停用的: idle, 別家的: { me: far.lead.me, tenant: c.tenant }, 沒有人: { me: null, tenant: c.tenant }, 沒有公司: { me: c.lead.me, tenant: null }, 都沒有: { me: null, tenant: null } })) assert.equal(await w.start(who), null, what);
    await far.suspend();
    assert.equal(await w.start(far.lead), null, "停權的公司");
    assert.deepEqual([await c.held(), await far.held()], [0, 0]);
  });
  check("只還得了自己公司、自己的那一次；送出後才被停用或停權的，自己的照樣還得了", async () => {
    const c = await w.firm(), d = await w.firm(), run = randomUUID();
    await w.sys("insert into iv.memberships (tenant_id, account_id, email, name) select $1, account_id, email, name from iv.memberships where tenant_id = $2 and account_id = $3", [d.tenant, c.tenant, c.iv.me]);
    assert.equal(await w.start(c.iv, run), "on");
    // 同事、管理員、別家、同一個人在另一家、沒有身分：不管丟不丟錯，都還不掉
    for (const who of [c.lead, c.admin, d.lead, { me: d.lead.me, tenant: c.tenant }, { me: c.iv.me, tenant: d.tenant }, { me: null, tenant: c.tenant }, { me: c.iv.me, tenant: null }, { me: null, tenant: null }]) await w.done(who, run).catch(() => {});
    assert.equal(await c.held(), 1);
    await w.sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [c.tenant, c.iv.me]);
    await c.suspend();
    await w.done(c.iv, run);
    assert.equal(await c.held(), 0);
    await w.done(c.iv, run); // 還兩次、還沒有的，不算錯
  });
});

describe("表與權限", () => {
  check("只有四欄；網站身分與管理員都讀寫不了；只有這兩個函式，收款、排程、營運的身分不能用", async () => {
    const columns = await w.sys("select data_type as t, is_nullable as n from information_schema.columns where table_schema = 'iv' and table_name = 'ai_running' order by 1");
    assert.deepEqual(columns.map((r) => [r.t, r.n]), [["timestamp with time zone", "NO"], ["uuid", "NO"], ["uuid", "NO"], ["uuid", "NO"]], "編號、公司、帳號、時間");
    const c = await w.firm();
    await w.start(c.iv);
    for (const who of [c.iv, c.admin, { me: null, tenant: null }])
      for (const sql of ["select 1 from iv.ai_running", "select count(*) from iv.ai_running", "insert into iv.ai_running default values", "update iv.ai_running set tenant_id = tenant_id", "delete from iv.ai_running", "truncate iv.ai_running"])
        await forbidden(as(who, (q) => q(sql), w.app), sql);
    const can = await w.sys(`select p.proname as f, p.prosecdef as definer, p.proowner::regrole::text as owner, array(select r from unnest(array['iv_app', 'iv_pay', 'iv_job', 'iv_ops', 'public']) r where has_function_privilege(r, p.oid, 'execute')) as who
      from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.proname in ('ai_start', 'ai_done') order by 1`);
    assert.deepEqual(can, ["ai_done", "ai_start"].map((f) => ({ f, definer: true, owner: "iv_owner", who: ["iv_app"] })));
    assert.equal(await c.held(), 1);
  });
  check("成員刪掉時一起刪；別人的還在", async () => {
    const c = await w.firm(), gone = await c.person();
    await w.start(gone); await w.start(c.iv);
    await w.sys("delete from iv.memberships where tenant_id = $1 and account_id = $2", [c.tenant, gone.me]);
    assert.equal(await c.held(), 1);
  });
  // ai_usage 的稽核不給管理員看，這張也一樣：不然看得出誰、什麼時候在用 AI
  check("管理員從操作紀錄看不到誰在用 AI", async () => {
    const c = await w.firm(), run = randomUUID();
    await w.start(c.iv, run); await w.done(c.iv, run);
    assert.deepEqual(await as(c.admin, (q) => q("select action, target from iv.audit where action like 'ai_running%' or target like '%' || $1 || '%'", [run]), w.app), []);
  });
  test("回復檔：回得去、不留東西，別的規則不變；再套一次和原來一樣；有人正在跑也行", { timeout: 60_000 }, async () => {
    for (const f of [UP, DOWN]) assert.ok(existsSync(f), `還沒有 ${f}`);
    const on = await localDb();
    try {
      const apply = (path: string) => on.tx((q) => q(`do $file$ begin execute $body$${readFileSync(path, "utf8")}$body$; end $file$`));
      const rules = async () => (await on.tx((q) => q(`select oid::regprocedure::text || pg_get_functiondef(oid) || coalesce(proacl::text, '') as x from pg_proc where pronamespace = 'iv'::regnamespace
        union all select conrelid::regclass || conname || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'iv'::regnamespace
        union all select tgrelid::regclass || tgname from pg_trigger where tgrelid::regclass::text like 'iv.%' and not tgisinternal
        union all select tablename || policyname || coalesce(qual, '') || coalesce(with_check, '') from pg_policies where schemaname = 'iv'
        union all select relname || relrowsecurity || coalesce(relacl::text, '') from pg_class where relnamespace = 'iv'::regnamespace order by 1`))).map((r) => r.x as string);
      const { company } = await import("./quota-kit.ts"), c = await company(on, 0), app: Db = { ...on, tx: (run) => on.tx(async (q) => { await q("set local role iv_app"); return run(q); }) };
      const start = async () => (await as(c.iv, (q) => q("select iv.ai_start(gen_random_uuid()) as x"), app))[0]!.x, full = await rules();
      assert.equal(await start(), "on");
      await apply(DOWN);
      const plain = await rules();
      assert.deepEqual(plain.filter((x) => /ai_running|ai_start|ai_done/.test(x)), []);
      assert.equal((await as(c.iv, (q) => q("select iv.ai_state() as x"), app))[0]!.x, "on", "舊版網站照樣能用");
      await apply(UP);
      assert.deepEqual(await rules(), full);
      assert.equal(await start(), "on");
      await apply(DOWN); assert.deepEqual(await rules(), plain); await apply(UP);
    } finally { await on.end(); }
  });
});

describe("core/ai.ts 的 ask", () => {
  // 上限只夠一個，所以位子沒還就會變成 busy
  const one = () => w.firm(EACH);
  check("完成後位子空出來：回傳時已經還了，接著馬上能再問", async () => {
    const c = await one(), m = model(w.app);
    for (let i = 0; i < 3; i++) { assert.equal(await m.ask(c.iv), 1); assert.equal(await c.held(), 0); }
    assert.equal(m.sent, 3);
  });
  check("busy：不送出，丟 AiOff('busy')；給人看的句子說等一下、也可以手動，不說到了上限", async () => {
    const c = await one(), m = model(w.app);
    await w.start(c.lead);
    await assert.rejects(m.ask(c.iv), off("busy"));
    assert.deepEqual([m.sent, await c.held()], [0, 1]);
    const says = MESSAGES.ai_busy ?? "";
    assert.match(says, /等一下|稍後|過一會/); assert.match(says, /再試/); assert.match(says, /手動/); assert.doesNotMatch(says, /上限|下個月|暫停使用/);
    const job = await as(c.lead, (q) => h.addJob(q, c.lead, "門市主管", "帶領門市團隊。"), w.app), r = await generate({ who: c.lead, jobId: job, on: w.app, ai: { ask: () => m.ask(c.lead) as Promise<never> } });
    assert.ok(!r.ok);
    assert.deepEqual([r.why, r.message], ["busy", says], "寫評分標準時也要說得出原因");
  });
  check("失敗要還：兩次都不合格、對方出錯；重試自己不會被自己擋住，每一次各佔一個位子", async () => {
    await quiet(async () => {
      for (const reply of [() => ({ ok: 0 }), () => Promise.reject(new Error("overloaded"))]) {
        const c = await one(), during: number[] = [], m = model(w.app, async () => { during.push(await c.held()); return reply(); });
        await assert.rejects(m.ask(c.iv), off("failed"));
        assert.deepEqual([m.sent, during, await c.held()], [2, [1, 1], 0]);
      }
    });
    const c = await one(), m = model(w.app, (n) => ({ ok: n - 1 }));
    assert.equal(await m.ask(c.iv), 1);
    assert.deepEqual([m.sent, await c.held()], [2, 0]);
  });
  check("等第一次回覆時位子被別人佔走：第二次是 busy，不送", async () => {
    // 第一次還了之後、第二次拿之前，同事先拿走
    const c = await one(), theirs = randomUUID();
    let taken = false;
    const on = watched(w.app, async (sql) => { if (/iv\.ai_done/.test(sql) && !taken) { taken = true; assert.equal(await w.start(c.lead, theirs), "on"); } }), m = model(on, () => ({ ok: 0 }));
    await assert.rejects(m.ask(c.iv), off("busy"));
    assert.deepEqual([m.sent, await c.held()], [1, 1]);
  });
  check("沒有同意、查不到同意：排在佔位子之後，沒送就馬上還", async () => {
    for (const answer of [async () => false, async () => { throw new Error("down"); }]) {
      const c = await one(), m = model(w.app), during: number[] = [];
      await assert.rejects(m.ask(c.iv, { consent: async () => { during.push(await c.held()); return answer(); } }), off("no_consent"));
      assert.deepEqual([m.sent, during, await c.held()], [0, [1], 0]);
    }
  });
  check("還沒送出就取消（正在佔位子、正在確認同意）：不送，位子還回去", async () => {
    for (const at of ["佔位子", "確認同意"]) {
      const c = await one(), stop = new AbortController(), wait = door();
      const m = model(at === "佔位子" ? watched(w.app, (sql) => { if (/iv\.ai_start/.test(sql)) stop.abort(); }) : w.app);
      await assert.rejects(m.ask(c.iv, { signal: stop.signal, consent: async () => { if (at === "確認同意") { stop.abort(); await wait.gate; } return true; } }), { name: "AbortError" }, at);
      assert.equal(m.sent, 0, at);
      await until(`${at}時取消，位子沒有還`, async () => (await c.held()) === 0);
      wait.open();
    }
  });
  check("送出後取消：馬上結束，但對方還沒回完就還佔著；回完、費用記好才空出來", async () => {
    for (const fails of [false, true]) {
      const c = await one(), stop = new AbortController(), wait = door(), order: string[] = [];
      const m = model(watched(w.app, (sql) => { const [f] = /ai_done|add_ai_usage/.exec(sql) ?? []; if (f) order.push(f); }), async () => { stop.abort(); await wait.gate; if (fails) throw new Error("cut"); return { ok: 1 }; }, 7);
      await assert.rejects(m.ask(c.iv, { signal: stop.signal }), { name: "AbortError" });
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual([await c.held(), await w.start(c.lead), order], [1, "busy", []], "取消了就空出來，會多送");
      wait.open();
      await until("對方回完了，位子沒有還", async () => (await c.held()) === 0);
      assert.deepEqual([order, await c.spent(), m.sent], [["add_ai_usage", "ai_done"], 7, 1]);
    }
  });
  check("平常也是費用記好才還；費用記不進去、還的時候斷線，都不丟掉已經拿到的結果", async () => {
    const c = await one(), order: string[] = [];
    const m = model(watched(w.app, (sql) => { const [f] = /ai_start|ai_done|add_ai_usage/.exec(sql) ?? []; if (f) order.push(f); }), undefined, 7);
    assert.equal(await m.ask(c.iv), 1);
    assert.deepEqual(order, ["ai_start", "add_ai_usage", "ai_done"]);
    await quiet(async () => {
      const a = await one(), b = await one();
      assert.equal(await model(failing(w.app, /add_ai_usage/), undefined, 7).ask(a.iv), 1);
      assert.equal(await a.held(), 0);
      assert.equal(await model(failing(w.app, /ai_done/), undefined, 7).ask(b.iv), 1);
    });
  });
  check("送出後才被停用：費用記好，位子也還了", async () => {
    const c = await one(), m = model(w.app, async () => { await w.sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [c.tenant, c.iv.me]); return { ok: 1 }; }, 7);
    await m.ask(c.iv).catch(() => {});
    assert.deepEqual([await c.spent(), await c.held()], [7, 0]);
  });
  check("資料庫問不到（佔位子那一句失敗、整個連不上）：當作停止，一次都不送；不是成員是沒有權限", async () => {
    await quiet(async () => {
      const c = await one();
      for (const broken of [failing(w.app, /iv\.ai_start/), failing(w.app, /./)]) { const m = model(broken); await assert.rejects(m.ask(c.iv), off("stopped")); assert.equal(m.sent, 0); }
      const m = model(w.app);
      await assert.rejects(m.ask({ me: (await one()).iv.me, tenant: c.tenant }), (e) => codeOf(e) === "forbidden");
      assert.deepEqual([m.sent, await c.held()], [0, 0]);
    });
  });
});
