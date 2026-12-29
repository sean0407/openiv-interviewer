// 還原到統編指令之前或中間（scripts/restore*、db/0019_tax.sql）：列出來、照工單原樣重做，每一種順序都要走得完。約定見 CONTRACT.md「統編被別人先註冊」的「還原」與 tests/ops/RESTORE.md。
// 真的 Postgres；紀錄檔用只屬於 iv_journal 的身分寫。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Db, Query } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { decide, install, main, open, redo, SAY, shut } from "../scripts/restore.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { journal, readJournal } from "../scripts/restore-journal.ts";
import { KEY, leaveKit } from "./leave-kit.ts";
import { asOps, clean, firm, openOps, paid, type Firm, type World } from "./ops-kit.ts";
import { openPostgres } from "./quota-kit.ts";
import { mailTo, taxId } from "./signup-kit.ts";
import { taxKit } from "./tax-kit.ts";

let w: World, home: string, reader: Db, n = 0;
const reads = async (on: Db): Promise<Db> => { await on.tx((q) => q("grant iv_journal to current_user with inherit false, set true")); return { end: async () => {}, tx: (run) => on.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) }; };
before(async () => {
  w = await openOps(); home = mkdtempSync(join(tmpdir(), "iv-tax-"));
  await w.owner.tx(install); reader = await reads(w.owner); await w.sys("grant iv_job to current_user with inherit false, set true");
}, { timeout: 60_000 });
after(async () => { await w?.close(); if (home) rmSync(home, { recursive: true, force: true }); });
const t = taxKit(() => w), k = leaveKit(() => w.owner, () => w.app), path = (x: string) => join(home, `${x}${++n}`);
const text = (file: string) => readFileSync(join(import.meta.dirname, "..", file), "utf8");
const UNDO = new Error("undo");

type There = ReturnType<typeof taxKit> & {
  owner: Db; app: Db; kit: ReturnType<typeof leaveKit>; file: string;
  redo: (more?: { damaged?: Date | null; yes?: boolean }) => ReturnType<typeof redo>;
  /** 用這個統編與 Email 開通會怎樣；做完取消。不管停止開關，只看統編給不給。 */
  probe: (tax: string, email?: string) => Promise<boolean | string>;
};
/** 還原到 dir 那一刻的另一個資料庫，紀錄檔用自己的一份。 */
async function there(dir: string, journalFile: string, look: (r: There) => Promise<void>) {
  const to = await openPostgres(), file = path("own");
  try {
    copyFileSync(journalFile, file);
    await restore(to.owner, dir, shut);
    const stopped = new Date(Date.now() - 120_000), sys: Query = (sql, params) => to.owner.tx((q) => q(sql, params)), sean = asOps((await to.login("ops_sean", "iv_ops")).db);
    const kit = taxKit(() => ({ ...to, sys, sean }) as unknown as World);
    const probe: There["probe"] = async (tax, email) => {
      const token = await kit.applied(tax, email);
      let got: boolean | string = "";
      await to.owner.tx(async (q) => { got = (await q("select iv.signup_open($1, $2) as trial", [token, KEY]))[0]!.trial as boolean; throw UNDO; }).catch((e: Error) => { if (e !== UNDO) got = e.message; });
      return got;
    };
    await look({ ...kit, owner: to.owner, app: to.app, kit: leaveKit(() => to.owner, () => to.app), file, probe, redo: (more = {}) => redo(to.owner, file, { stopped, damaged: null, yes: true, key: KEY, ...more }) });
  } finally { await to.close(); }
}
const listed = (r: Awaited<ReturnType<typeof redo>>) => r.problems.filter((p) => p.code === "tax_by_hand").map((p) => `${p.state} ${p.id}`);
const RESTORED = ["--reason", "restored", "--yes"], START = ["signup", "start", "--reason", "restored", "--yes"];

/** 一張工單：在原本的資料庫真的做過的指令，還原後要原樣再打一次。at 是第幾輪做的。 */
type Ticket = { at: number; args: string[]; /** 原本那一次的編號，stuck 列的就是它 */ run: string };
/** 剛做完的那一次是哪一次。 */
const lastRun = async () => (await w.sys("select run from iv.ops_log where code = 'done' order by id desc limit 1"))[0]!.run as string;
/** stuck 列出來還沒重做的，照順序：哪一種、公司、編號。 */
async function left(r: There) {
  const lines = (await r.run(["stuck"])).text.split("\n").filter((l) => /tax-(release|set)/.test(l));
  return lines.map((l) => [/tax-(release|set)/.exec(l)![1], ...(l.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g) ?? []), /--redo [0-9a-f]{8}-/.test(l)]);
}
const items = (list: Ticket[]) => list.map(({ args, run }) => [args[0]!.slice(4), args[1], run, true]);
/** 不能做：預覽和真的做說同一個原因、不提示加 --yes，什麼都沒變。 */
async function refused(r: There, args: string[], code: string, name = "") {
  const state = () => Promise.all(["select id, tax_id from iv.tenants order by id", "select * from iv.tax_claims order by id", "select * from iv.tax_redo order by at, run", "select tenant_id, mark from iv.leavings order by id"].map((q) => r.sys(q))), was = await state();
  for (const yes of [[], ["--yes"]]) {
    const no = await r.run([...args, "--reason", "restored", ...yes]);
    assert.deepEqual([no.exit, no.log.at(-1)?.[3]], [1, code], `${name} ${args[0]} ${yes}：${no.text}`);
    assert.ok(MESSAGES[code] && no.text.includes(MESSAGES[code]!), `${code} 沒有句子`);
    assert.doesNotMatch(no.text.replace(MESSAGES[code]!, ""), /--yes|公司不在/, "做不到就不要提示加 --yes，也不要說得像做得到");
  }
  assert.deepEqual(await state(), was, `${name} ${args[0]}：說不行卻改了東西`);
}
/** 註冊現在是不是停著。 */
const stopped = async (r: There) => (await r.sys("select stopped from iv.ops_switches where name = 'signup'"))[0]!.stopped as boolean;
/** 真的打 scripts/restore.ts 的指令，回傳印出來的。redo 有問題要處理時結束碼是 1，照樣做完。 */
async function tool(r: There, args: string[]) {
  const env = { RESTORE_DATABASE_URL: "postgres://x@new.db.test/x", JOURNAL_FILE: r.file, LEAVE_MARK_KEY: KEY }, was = Object.keys(env).map((k) => [k, process.env[k]] as const), out: string[] = [];
  Object.assign(process.env, env);
  try { const exit = await main([...args, "--yes", "new.db.test"], (l) => { out.push(l); }, async () => ({ end: async () => {}, tx: (run) => r.owner.tx(run) })); return { exit, text: out.join("\n") }; }
  finally { for (const [k, v] of was) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
const again = (r: There) => tool(r, ["redo", "--stopped", new Date(Date.now() - 120_000).toISOString(), "--damaged", "none"]);
/** 補做完：註冊停著、有說這次把它停了、恢復不了。 */
async function halted(r: There, text: string, when: string) {
  assert.equal(await stopped(r), true, `${when}：清單還沒做完，註冊卻開著`);
  assert.ok(text.split("\n").some((l) => !l.startsWith("問題 ") && /(註冊|登記).*停/.test(l)), `${when}：沒有說註冊停了\n${text}`);
  await refused(r, ["signup", "start"], "tax_by_hand", when);
  assert.equal(await stopped(r), true, when);
}
async function ok(r: There, args: string[], run: string) {
  const did = await r.run([...args, "--redo", run, ...RESTORED]);
  assert.equal(did.exit, 0, `重做 ${args.slice(0, 2).join(" ")}：${did.text}`);
  return did;
}
type Who = { company?: string; email?: string; /** 誰都能註冊 */ free?: true };
test("每一種順序、還原到其中每一步之間：照時間列出來，照工單原樣重做就回到該有的樣子；做完之前不能恢復註冊；再還原一次不會重複", { timeout: 580_000 }, async () => {
  const tickets: Ticket[] = [], secrets: string[] = [], dirs: string[] = [], file = path("journal");
  let at = 0;
  const go = async (...args: string[]) => { await t.go(args); tickets.push({ at, args, run: await lastRun() }); };
  const rel = (x: string, tax: string, email: string) => go("tax-release", x, tax, email), put = (x: string, tax: string) => go("tax-set", x, tax);
  // 到期日寫在紀錄檔的編號裡，所以要在記之前就改
  const purge = async (x: Firm) => { await k.asks(x); await k.due(x); while ((await k.once()).more); assert.equal(await k.status(x), "deleted"); };
  const f = {} as Record<"one" | "typo" | "back" | "moved" | "undo" | "fixed" | "again" | "gone" | "old" | "used" | "kept" | "never" | "late", Firm>;
  for (const name of ["one", "typo", "back", "moved", "undo", "fixed", "again", "gone", "old", "used", "kept", "never", "late"] as const) { f[name] = await firm(w); secrets.push(f[name].tax, f[name].name); }
  await w.sys("update iv.tenants set tax_id = null where id = $1", [f.old.tenant]);
  const mail = Object.fromEntries(["one", "typo", "back", "moved", "undo", "admin", "fixed", "again", "third", "gone", "used", "kept", "late", "later"].map((x) => [x, mailTo()])) as Record<string, string>;
  const num = { moved: taxId(), fixed: taxId(), old: taxId(), kept: taxId() }, real: Record<string, string> = {};
  secrets.push(...Object.values(mail), ...Object.values(num));
  const join = async (name: string, tax: string) => { assert.equal(await t.signUp(tax, mail[name]!), true); real[name] = (await t.holder(tax))!; };
  await t.go(["tax-release", f.kept.tenant, f.kept.tax, mail.kept!]); // 備份之前就保留的：之後只動別的號碼，不能變成誰都開不了
  const rounds: (() => Promise<void>)[][] = [
    [
      () => rel(f.one.tenant, f.one.tax, mail.one!), () => rel(f.typo.tenant, f.typo.tax, mailTo()), () => rel(f.back.tenant, f.back.tax, mail.back!), () => put(f.moved.tenant, num.moved),
      () => rel(f.undo.tenant, f.undo.tax, mail.undo!), () => rel(f.fixed.tenant, f.fixed.tax, mail.fixed!), () => rel(f.again.tenant, f.again.tax, mail.again!), () => rel(f.gone.tenant, f.gone.tax, mail.gone!),
      () => put(f.old.tenant, num.old), async () => { await k.asks(f.used); await k.due(f.used); await rel(f.used.tenant, f.used.tax, mail.used!); }, () => put(f.kept.tenant, num.kept), () => rel(f.late.tenant, f.late.tax, mail.late!)
    ], [
      () => join("one", f.one.tax), () => rel(f.typo.tenant, f.typo.tax, mail.typo!), () => put(f.back.tenant, f.back.tax), () => rel(f.moved.tenant, num.moved, mail.moved!),
      () => join("undo", f.undo.tax), () => put(f.fixed.tenant, num.fixed), () => join("again", f.again.tax), () => put(f.used.tenant, f.used.tax), () => purge(f.gone), () => purge(f.late), async () => assert.equal(await k.status(f.used), "deleted")
    ], [
      // 弄錯了，從已經開通的那家拿回來；和已經開通的其實也是冒名的。還原到開通之前，那兩家都不在
      () => rel(real.undo!, f.undo.tax, mail.admin!), () => rel(real.again!, f.again.tax, mail.third!), () => rel(f.late.tenant, f.late.tax, mail.later!)
    ], [() => put(f.undo.tenant, f.undo.tax)]
  ];
  await journal(reader, file, "new");
  for (const steps of rounds) {
    dirs.push(path("copy")); await backup(w.owner, dirs.at(-1)!);
    for (const s of steps) await s();
    await journal(reader, file); at++;
  }
  clean("紀錄檔", readFileSync(file, "utf8"), secrets);
  const want: [name: string, tax: string, who: Who][] = [
    ["取消一次", f.one.tax, { company: real.one, email: mail.one }], ["Email 打錯又改對", f.typo.tax, { email: mail.typo }], ["取消又還回去", f.back.tax, { company: f.back.tenant }],
    ["改號碼再取消新的", num.moved, { email: mail.moved }], ["改號碼再取消新的，舊號碼", f.moved.tax, { free: true }], ["對方開通後才還回去", f.undo.tax, { company: f.undo.tenant }],
    ["取消再改正", f.fixed.tax, { email: mail.fixed }], ["取消再改正，新號碼", num.fixed, { company: f.fixed.tenant }], ["開通的那家又被取消", f.again.tax, { email: mail.third }], ["取消之後刪掉", f.gone.tax, { email: mail.gone }],
    ["本來沒有統編", num.old, { company: f.old.tenant }], ["備份前就保留的", f.kept.tax, { email: mail.kept }], ["備份前就保留的，後來改的號碼", num.kept, { company: f.kept.tenant }], ["沒動過的", f.never.tax, { company: f.never.tenant }], ["刪完才換 Email", f.late.tax, { email: mail.later }]
  ];
  const right = async (r: There, when: string) => {
    for (const [name, tax, who] of want) {
      const say = `還原到第 ${when} 步：${name}`, holder = await r.holder(tax);
      if (who.company && (await r.sys("select 1 from iv.tenants where id = $1", [who.company])).length) { assert.equal(holder, who.company, say); assert.equal(await r.probe(tax), "tax_id_taken", say); continue; }
      assert.equal(holder, undefined, `${say}，不該有人登記著`);
      if (who.free) { assert.equal(await r.probe(tax), true, say); continue; }
      assert.deepEqual([await r.probe(tax), await r.probe(tax, who.email)], ["tax_id_taken", true], `${say}：只有對的 Email 開得了，而且有自己的試用`);
    }
    // 統編還回去之後才刪完的：同一家回來，不能再送一次
    assert.equal(await r.probe(f.used.tax), false, `還原到第 ${when} 步：試用又送了一次`);
  };
  const lines = (from: number) => tickets.filter((x) => x.at >= from).map(({ args: [cmd, company] }) => `${cmd!.slice(4)} ${company}`);
  const ops = new Set(readJournal(file)!.facts.filter((x) => x.kind === "tax_op").map((x) => x.id));
  assert.equal(ops.size, tickets.length + 1);
  let recovered = "", after = "";
  for (const [from, dir] of dirs.entries()) {
    await there(dir, file, async (r) => {
      const was = await r.sys("select id, tax_id from iv.tenants order by id"), first = await r.redo();
      assert.deepEqual(listed(first), lines(from), `還原到第 ${from} 步`);
      const still = new Set((await r.sys("select id from iv.tenants where status = 'active'")).map((x) => x.id));
      assert.deepEqual(await r.sys("select id, tax_id from iv.tenants where status = 'active' order by id"), was.filter((x) => still.has(x.id)), "補做自己不猜統編");
      assert.deepEqual(listed(await r.redo()), lines(from), "再補做一次，單子要一樣");
      const list = tickets.filter((x) => x.at >= from);
      assert.deepEqual(await left(r), items(list), "stuck 要照順序列出每一次的編號");
      for (const [i, { args, run }] of list.entries()) {
        const no = await r.run(START);
        assert.deepEqual([no.exit, no.log.at(-1)![3]], [1, "tax_by_hand"], "還沒做完就恢復了註冊");
        if (i < 3) await refused(r, args, "tax_by_hand", "沒有說是哪一項");
        if (i < 3 && list[i + 1]) await refused(r, [...list[i + 1]!.args, "--redo", list[i + 1]!.run], "tax_redo_other", "跳過一項");
        const see = await r.run([...args, "--redo", run, "--reason", "restored"]);
        assert.equal(see.exit, 0, `還原到第 ${from} 步，預覽 ${args[0]}：${see.text}`);
        if (!(await r.sys("select 1 from iv.tenants where id = $1", [args[1]])).length) {
          assert.match(see.text, /公司不在/, "公司不在了，預覽要說");
          const [c] = await r.sys("select tenant_id from iv.tax_claims where tax_id = $1 and closed_at is null", [args[2]]);
          assert.ok(c, "這個案例沒有測到別家保留著的");
          assert.ok(see.text.includes(c.tenant_id), "預覽要說會改到哪一家的保留");
        }
        clean("重做時印的", [see.text, (await ok(r, args, run)).text], secrets);
      }
      assert.deepEqual(await left(r), []);
      const last = await r.redo();
      assert.deepEqual(last.problems.filter((p) => /^(tax|leave)_/.test(p.code)), [], "做完了還有問題");
      for (const x of [f.gone, f.used, f.late]) assert.equal(await r.kit.status(x), "deleted");
      await right(r, String(from));
      await open(r.owner, last.problems.length ? "verified" : null, r.file);
      assert.equal((await r.run(START)).exit, 0);
      if (from) return;
      // 接著記：重做的那幾次算原本的，不會變成兩次
      await journal(await reads(r.owner), r.file);
      assert.deepEqual(new Set(readJournal(r.file)!.facts.filter((x) => x.kind === "tax_op").map((x) => x.id)), ops);
      const fresh = path("fresh"); await journal(await reads(r.owner), fresh, "new");
      assert.deepEqual(new Set(readJournal(fresh)!.facts.filter((x) => x.kind === "tax_op").map((x) => x.id)), ops, "換新檔也要帶著原本的");
      recovered = r.file.replace("own", "kept"); copyFileSync(r.file, recovered);
      after = path("copy"); await backup(r.owner, after);
    });
  }
  // 救回來之後又壞了：還原到更早的，列的一樣；還原到救回來之後的，不用再做
  await there(dirs[0]!, recovered, async (r) => { await r.redo(); assert.deepEqual(await left(r), items(tickets)); });
  await there(after, recovered, async (r) => { assert.deepEqual(listed(await r.redo()), []); await right(r, "救回來之後"); });
});

test("還沒重做完就先開放：註冊整個停著、那家的發票只查不開、列在 stuck、不能刪；在開放的資料庫照樣做得完", { timeout: 170_000 }, async () => {
  const f = await firm(w), real = mailTo(), wrong = mailTo(), a = await paid(w, f), dir = path("copy"), file = path("journal");
  await k.asks(f); await k.due(f);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await t.release(f.tenant, f.tax, wrong); const first = await lastRun(); await t.release(f.tenant, f.tax, real); const second = await lastRun();
  await journal(reader, file);
  await there(dir, file, async (r) => {
    // 誤操作的還原：不能選不做，也不用決定
    const [op] = readJournal(r.file)!.facts.filter((x) => x.kind === "tax_op" && x.id.startsWith(f.tenant));
    assert.ok(op, "紀錄檔沒有記到統編的指令");
    await assert.rejects(decide(r.owner, r.file, "no", [`tax_op:${op.id}`], "our_error"), /bad_item/);
    const audits = "alter table iv.audit disable trigger user; update iv.audit set at = at - interval '1 hour'; alter table iv.audit enable trigger user";
    const look = await redo({ end: async () => {}, tx: (run) => r.owner.tx(async (q) => { for (const x of audits.split("; ")) await q(x); return run(q); }) }, r.file, { stopped: new Date(Date.now() - 120_000), damaged: new Date(Date.now() - 180_000), key: KEY });
    assert.deepEqual([listed(look), look.todo.filter((x) => x.kind === "tax_op")], [[`release ${f.tenant}`, `release ${f.tenant}`], []]);
    assert.deepEqual((await r.run(["stuck"])).text.match(/tax-release/g), null, "只是看看，不能留下東西");
    assert.equal(listed(await r.redo()).length, 2);
    await assert.rejects(open(r.owner, null, r.file), /has_problems/);
    await open(r.owner, "verified", r.file);
    const signUp = async (email: string) => r.open(await r.applied(f.tax, email)).then((x) => x, (e: Error) => e.message);
    for (const email of [wrong, real, mailTo()]) assert.equal(await signUp(email), "signup_stopped");
    assert.deepEqual(await r.sys("select work, tries from iv.pay_invoice_next(now()) where order_id = $1", [a.id]), [{ work: "find", tries: 2 }], "發票開到真正公司的統編上了");
    assert.match((await r.run(["stuck"])).text.split("\n").find((l) => l.includes(a.no)) ?? "", /held/);
    await r.sys("update iv.pay_invoices set status = 'issued', number = 'AB00000001', issued_at = now() where order_id = $1", [a.id]);
    await r.sys("grant iv_job to current_user with inherit false, set true");
    for (let i = 0; i < 3; i++) await r.kit.once();
    assert.equal(await r.kit.status(f), "active", "還沒重做就刪了，之後做不了");
    await ok(r, ["tax-release", f.tenant, f.tax, wrong], first);
    assert.equal((await r.run(START)).exit, 1);
    assert.equal(await signUp(wrong), "signup_stopped", "做到一半，錯的 Email 開通了");
    await ok(r, ["tax-release", f.tenant, f.tax, real], second);
    assert.deepEqual(await left(r), []);
    assert.equal((await r.run(START)).exit, 0);
    assert.deepEqual([await signUp(wrong), await signUp(real)], ["tax_id_taken", true]);
    await r.sys("update iv.leavings set failed_at = null, failed_code = null where tenant_id = $1", [f.tenant]);
    while ((await r.kit.once()).more);
    assert.equal(await r.kit.status(f), "deleted", "做完就要刪得掉");
  });
  assert.match(SAY.tax_by_hand!, /tax-release.*tax-set.*順序/);
  assert.match(MESSAGES.tax_by_hand ?? "", /stuck.*--redo/, "被擋時要說去哪裡看、怎麼做");
  assert.match(MESSAGES.tax_redo_other ?? "", /stuck.*第一/);
});

test("重做時打錯：同一項再打一次就改對，不會吃掉下一項；沒說是哪一項的、不是這一項的都不做；再還原同一份，順序和原本一樣", { timeout: 170_000 }, async () => {
  const f = await firm(w), g = await firm(w), other = await firm(w), dir = path("copy"), file = path("journal"), [typo, real, slip] = [mailTo(), mailTo(), mailTo()], right = taxId(), list: Ticket[] = [];
  await journal(reader, file, "new"); await backup(w.owner, dir);
  for (const args of [["tax-release", f.tenant, f.tax, typo], ["tax-release", f.tenant, f.tax, real], ["tax-set", g.tenant, right], ["tax-release", g.tenant, right, real]]) { await t.go(args); list.push({ at: 0, args, run: await lastRun() }); }
  await journal(reader, file);
  const [one, two, three, four] = list as [Ticket, Ticket, Ticket, Ticket], redone = path("redone");
  await there(dir, file, async (r) => {
    await r.redo();
    // 沒說是哪一項：清單上的公司、別家都不行
    for (const args of [one.args, three.args, ["tax-release", other.tenant, other.tax, slip], ["tax-set", other.tenant, taxId()]]) await refused(r, args, "tax_by_hand");
    // 編號不對：還沒輪到、不存在、公司不對、指令不對
    await refused(r, [...two.args, "--redo", two.run], "tax_redo_other");
    await refused(r, [...one.args, "--redo", randomUUID()], "tax_redo_other");
    await refused(r, ["tax-release", g.tenant, g.tax, slip, "--redo", one.run], "tax_redo_other");
    await refused(r, ["tax-set", f.tenant, taxId(), "--redo", one.run], "tax_redo_other");
    for (const bad of [[...one.args, "--redo"], [...one.args, "--redo", "x"], [...one.args, "--redo", one.run, "--redo", one.run], ["signup", "start", "--redo", one.run]]) {
      const no = await r.run([...bad, ...RESTORED]);
      assert.deepEqual([no.exit, no.log], [2, []], bad.slice(3).join(" "));
    }
    // 打錯的 Email，再照工單打：兩次都是第一項
    assert.match((await ok(r, ["tax-release", f.tenant, f.tax, slip], one.run)).text, /--redo/, "做完要說打錯怎麼改");
    assert.deepEqual(await left(r), items([two, three, four]));
    await ok(r, one.args, one.run);
    assert.deepEqual(await left(r), items([two, three, four]), "改錯吃掉了下一項");
    assert.equal((await r.run(START)).exit, 1);
    // 先打成下一項的 Email：下一項會說已經是這樣，回頭改對就好
    await ok(r, two.args, one.run); await refused(r, [...two.args, "--redo", two.run], "ops_same"); await ok(r, one.args, one.run);
    await ok(r, two.args, two.run);
    await refused(r, [...one.args, "--redo", one.run], "tax_redo_other", "只能改最後做的那一項");
    assert.deepEqual([await r.probe(f.tax, slip), await r.probe(f.tax, typo), await r.probe(f.tax, real)], ["tax_id_taken", "tax_id_taken", true]);
    const wrong = taxId();
    await ok(r, ["tax-set", g.tenant, wrong], three.run); await ok(r, three.args, three.run);
    assert.deepEqual((await r.sys("select tax_id from iv.tax_claims where tenant_id = $1", [g.tenant])).map((x) => x.tax_id), [g.tax], "打錯的號碼算成這家用過的，之後就拿得走");
    assert.equal(await r.taxOf(g.tenant), right);
    // 最後一項做完、還沒恢復註冊之前也改得了
    await ok(r, ["tax-release", g.tenant, right, slip], four.run);
    assert.deepEqual(await left(r), []);
    await ok(r, four.args, four.run);
    assert.deepEqual([await r.probe(right, slip), await r.probe(right, real)], ["tax_id_taken", true]);
    assert.deepEqual((await r.redo()).problems.filter((p) => p.code.startsWith("tax_")), []);
    await open(r.owner, "verified", r.file);
    const fresh = path("fresh"), ops = (x: string) => readJournal(x)!.facts.filter((y) => y.kind === "tax_op" && [f.tenant, g.tenant].some((c) => y.id.startsWith(c))).map((y) => [y.id, y.at]).sort();
    await journal(await reads(r.owner), fresh, "new");
    assert.deepEqual(ops(fresh), ops(file), "換新的紀錄檔，要留原本那一次和原本的時間");
    assert.equal((await r.run(START)).exit, 0);
    // 恢復註冊之後，清單就結束了：之後的都是新的一次。之後為別的事停止註冊也一樣
    await refused(r, ["tax-release", g.tenant, right, slip, "--redo", four.run], "tax_redo_other");
    assert.equal((await r.run(["signup", "stop", "--reason", "maintenance", "--yes"])).exit, 0);
    await refused(r, ["tax-release", g.tenant, right, slip, "--redo", four.run], "tax_redo_other");
    await r.go(["tax-release", other.tenant, other.tax, slip]);
    await journal(await reads(r.owner), r.file); copyFileSync(r.file, redone);
  });
  await there(dir, redone, async (r) => {
    await r.redo();
    const again = await left(r);
    assert.deepEqual([again.slice(0, 4), again.slice(4).map((x) => x.slice(0, 2))], [items(list), [["release", other.tenant]]], "打錯與改對的那幾次混進了順序");
  });
});

test("重做時打錯，而且動到這家公司別的保留：改不回來就要說，不能悄悄丟掉那個保留", { timeout: 170_000 }, async () => {
  // 備份之前都已經把舊號碼保留給別人；h 之後改號碼，i 之後再取消新號碼；j 失去過兩個，都還保留著，之後換第二個的 Email
  const h = await firm(w), i = await firm(w), j = await firm(w), second = taxId(), kept = mailTo(), dir = path("copy"), file = path("journal"), next = taxId(), now = taxId(), mail = mailTo();
  for (const x of [h, i, j]) await t.release(x.tenant, x.tax, kept);
  await t.set(j.tenant, second); await t.release(j.tenant, second, kept);
  await t.set(i.tenant, now);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  const list: Ticket[] = [];
  for (const args of [["tax-set", h.tenant, next], ["tax-release", i.tenant, now, mail], ["tax-release", j.tenant, second, mail]]) { await t.go(args); list.push({ at: 0, args, run: await lastRun() }); }
  await journal(reader, file);
  await there(dir, file, async (r) => {
    const [set, release, again] = list as [Ticket, Ticket, Ticket];
    await r.redo();
    await ok(r, ["tax-set", h.tenant, h.tax], set.run);
    await refused(r, [...set.args, "--redo", set.run], "tax_redo_start", "把保留給別人的拿回來了");
    await ok(r, ["tax-release", i.tenant, i.tax, mail], release.run);
    await refused(r, [...release.args, "--redo", release.run], "tax_redo_start", "換到別的號碼的 Email 了");
    await ok(r, ["tax-release", j.tenant, j.tax, mail], again.run);
    await refused(r, [...again.args, "--redo", again.run], "tax_redo_start", "換到同一家另一個保留的 Email 了");
  });
  await there(dir, file, async (r) => {
    await r.redo();
    for (const x of list) await ok(r, x.args, x.run);
    assert.deepEqual([await r.probe(h.tax, kept), await r.probe(i.tax, kept), await r.probe(now, mail), await r.probe(j.tax, kept), await r.probe(second, mail), await r.taxOf(h.tenant)], [true, true, true, true, true, next]);
  });
  assert.match(MESSAGES.tax_redo_start ?? "", /還原.*重新/);
});

test("備份之後才註冊的公司：預覽說會改到哪一家的保留；號碼打錯改得回來，或說清楚；平常打錯公司代號只說找不到", { timeout: 170_000 }, async () => {
  const f = await firm(w), g = await firm(w), held = await firm(w), dir = path("copy"), file = path("journal"), [a, b, mine] = [mailTo(), mailTo(), mailTo()];
  // 平常：不能說得像還原、不能提示加 --yes
  const normal = { ...t } as There;
  for (const args of [["tax-release", randomUUID(), f.tax, a], ["tax-set", randomUUID(), taxId()]]) { await refused(normal, args, "not_found"); await refused(normal, [...args, "--redo", randomUUID()], "tax_redo_other"); }
  await t.release(f.tenant, f.tax, a); await t.release(g.tenant, g.tax, mine);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  assert.equal(await t.signUp(f.tax, a), true);
  const gone = (await t.holder(f.tax))!, args = ["tax-release", gone, f.tax, b];
  await t.go(args); const run = await lastRun();
  await journal(reader, file);
  await there(dir, file, async (r) => {
    await r.redo();
    const see = async (tax: string) => { const x = await r.run(["tax-release", gone, tax, b, "--redo", run, "--reason", "restored"]); assert.equal(x.exit, 0, x.text); clean("預覽", x.text, [f.tax, g.tax, a, b, mine]); return x.text; };
    const [good, bad, none] = [await see(f.tax), await see(g.tax), await see(taxId())];
    assert.ok(good.includes(f.tenant) && !good.includes(g.tenant), "看不出會改到哪一家");
    assert.ok(bad.includes(g.tenant) && !bad.includes(f.tenant), "號碼打錯，看不出會改到哪一家");
    assert.match(none, /沒有.*保留/, "沒有人保留的，預覽要說什麼都不會改");
    await refused(r, ["tax-release", gone, held.tax, b, "--redo", run], "tax_id_held");
    // 沒有保留的那種只記了做過，照樣改得回來
    await ok(r, ["tax-release", gone, taxId(), b], run); await ok(r, args, run);
    assert.deepEqual([await r.probe(f.tax, a), await r.probe(f.tax, b), await r.probe(g.tax, mine)], ["tax_id_taken", true, true]);
  });
  await there(dir, file, async (r) => {
    await r.redo();
    await ok(r, ["tax-release", gone, g.tax, b], run);
    await refused(r, [...args, "--redo", run], "tax_redo_start", "改到別家的保留");
    // 清單做完之後做過新的，就不能回頭改
    await r.release(held.tenant, held.tax, a);
    await refused(r, [...args, "--redo", run], "tax_redo_other", "回頭改會蓋掉後來做的");
  });
});

test("清單還沒做完，註冊一定停著：補做之前就恢復的、做完恢復之後又多出來的，補做都要停掉並說出來；做完才恢復得了，之後再補做也不會停", { timeout: 170_000 }, async () => {
  const f = await firm(w), g = await firm(w), [typo, real, late] = [mailTo(), mailTo(), mailTo()], dir = path("copy"), file = path("journal"), early = path("early");
  await t.release(f.tenant, f.tax, typo); // 備份裡是打錯的 Email：註冊開著，它就開通得了
  await journal(reader, file, "new"); await backup(w.owner, dir);
  const one = ["tax-release", f.tenant, f.tax, real], two = ["tax-release", g.tenant, g.tax, late];
  await t.go(one); const first = await lastRun(); await journal(reader, file); copyFileSync(file, early);
  await t.go(two); const second = await lastRun(); await journal(reader, file);
  const signUp = async (r: There, tax: string, email: string) => r.open(await r.applied(tax, email)).then((x) => x, (e: Error) => e.message);
  // 補做之前就恢復：那時還沒有清單。要先擋下來也可以，不管哪一種，補做之後都要停著
  await there(dir, early, async (r) => {
    await r.run(START);
    await halted(r, (await again(r)).text, "補做之前就恢復");
    await tool(r, ["open", "--confirm", "--reason", "verified"]);
    assert.equal(await signUp(r, f.tax, typo), "signup_stopped", "開放之後，打錯的 Email 把統編開通走了");
    await refused(r, ["signup", "start"], "tax_by_hand", "開放之後");
    await ok(r, one, first);
    assert.equal((await r.run(START)).exit, 0);
    assert.deepEqual([await stopped(r), await signUp(r, f.tax, typo), await signUp(r, f.tax, real)], [false, "tax_id_taken", true]);
  });
  // 做完、恢復了，再用比較新的紀錄檔補做
  await there(dir, early, async (r) => {
    await again(r); await ok(r, one, first);
    assert.equal((await r.run(START)).exit, 0);
    await again(r);
    assert.equal(await stopped(r), false, "沒有要重做的，補做不能把註冊停掉");
    copyFileSync(file, r.file);
    const more = await again(r);
    assert.deepEqual((await left(r)).map((x) => x[2]), [second]);
    await halted(r, more.text, "又多出來");
    await ok(r, two, second);
    assert.equal((await r.run(START)).exit, 0);
    assert.doesNotMatch((await again(r)).text, /tax_by_hand/);
    assert.equal((await tool(r, ["open"])).exit, 0);
    assert.deepEqual([await stopped(r), await signUp(r, g.tax, late)], [false, true], "做完、恢復了，開放之後要開著");
  });
});

test("第一項打成第二項的 Email，第二項說已經是這樣：要說怎麼走出來，照它說的走得到最後，步驟文件也要寫", { timeout: 170_000 }, async () => {
  const f = await firm(w), [typo, real] = [mailTo(), mailTo()], dir = path("copy"), file = path("journal"), one = ["tax-release", f.tenant, f.tax, typo], two = ["tax-release", f.tenant, f.tax, real];
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await t.go(one); const first = await lastRun(); await t.go(two); const second = await lastRun(); await journal(reader, file);
  await there(dir, file, async (r) => {
    await r.redo();
    await ok(r, two, first);
    for (const yes of [[], ["--yes"]]) {
      const no = await r.run([...two, "--redo", second, "--reason", "restored", ...yes]);
      assert.deepEqual([no.exit, no.log.at(-1)?.[3]], [1, "ops_same"]);
      // stuck 不再列第一項，所以編號要印出來
      assert.ok(no.text.includes(`--redo ${first}`), `沒有說要回頭改的是哪一項：${no.text}`);
      assert.match(no.text, /(上|前)一項.*(工單|Email)/s, no.text);
      clean("說怎麼走出來時", no.text, [f.tax, f.name, typo, real]);
    }
    await ok(r, one, first); await ok(r, two, second);
    assert.deepEqual(await left(r), []);
    assert.equal((await r.run(START)).exit, 0);
    assert.deepEqual([await r.probe(f.tax, typo), await r.probe(f.tax, real)], ["tax_id_taken", true]);
  });
  assert.match(text("tests/ops/RESTORE.md"), /^ *- .*(ops_same|已經是這個狀態).*(上|前)一項.*--redo/m, "RESTORE.md 沒有寫怎麼走出來");
});

test("重做時打錯，改到別家的保留，改不回來：不能就這樣恢復註冊；本來就對的，多打錯一次不能卡住", { timeout: 170_000 }, async () => {
  const f = await firm(w), g = await firm(w), h = await firm(w), dir = path("copy"), file = path("journal"), [a, b, mine] = [mailTo(), mailTo(), mailTo()];
  await t.release(f.tenant, f.tax, a); await t.release(g.tenant, g.tax, mine);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  assert.equal(await t.signUp(f.tax, a), true);
  const gone = (await t.holder(f.tax))!, args = ["tax-release", gone, f.tax, b], wrong = ["tax-release", gone, g.tax, b], next = ["tax-set", h.tenant, taxId()], only = path("only");
  await t.go(args); const run = await lastRun(); await journal(reader, file); copyFileSync(file, only);
  await t.go(next); const then = await lastRun(); await journal(reader, file);
  // 最後一項；和後面還有一項，沒理會就接著做完的
  for (const [list, more] of [[only, false], [file, true]] as const) await there(dir, list, async (r) => {
    await r.redo();
    await ok(r, wrong, run); await refused(r, [...args, "--redo", run], "tax_redo_start");
    if (more) await ok(r, next, then);
    assert.deepEqual([await left(r), await r.probe(g.tax, b), await r.probe(g.tax, mine)], [[], true, "tax_id_taken"], "這個案例沒有把別家的保留改錯");
    await refused(r, ["signup", "start"], "tax_redo_start", more ? "後面還有一項" : "最後一項");
    assert.equal(await stopped(r), true);
  });
  await there(dir, only, async (r) => {
    await r.redo();
    await ok(r, args, run); await refused(r, [...wrong, "--redo", run], "tax_redo_start"); await refused(r, [...args, "--redo", run], "ops_same");
    assert.equal((await r.run(START)).exit, 0, "本來就對，照工單再打一次也說已經是這樣，就要能恢復");
    assert.deepEqual([await r.probe(f.tax, b), await r.probe(g.tax, mine)], [true, true]);
  });
});

test("備份之後改了號碼又刪掉的公司，還占著後來那家的號碼：再補做一次把它刪掉就走得下去，步驟文件要寫", { timeout: 170_000 }, async () => {
  const f = await firm(w), dir = path("copy"), file = path("journal"), [a, b] = [mailTo(), mailTo()], tax = taxId();
  await journal(reader, file, "new"); await backup(w.owner, dir);
  const set = ["tax-set", f.tenant, tax]; await t.go(set); const first = await lastRun();
  await k.asks(f); await k.due(f); while ((await k.once()).more); assert.equal(await k.status(f), "deleted");
  assert.equal(await t.signUp(tax, a), false, "同一個統編試用過了，照樣開通"); // 不送 3 場
  const args = ["tax-release", (await t.holder(tax))!, tax, b]; await t.go(args); const second = await lastRun(); await journal(reader, file);
  await there(dir, file, async (r) => {
    assert.ok((await r.redo()).problems.some((p) => p.code === "leave_left" && p.id === f.tenant));
    await ok(r, set, first);
    await refused(r, [...args, "--redo", second], "tax_id_held");
    await r.redo();
    assert.equal(await r.kit.status(f), "deleted");
    await ok(r, args, second);
    assert.deepEqual([await left(r), (await r.redo()).problems.filter((p) => /^(tax|leave)_/.test(p.code))], [[], []]);
  });
  assert.match(text("tests/ops/RESTORE.md"), /^ *- .*(tax_id_held|另一家公司登記).*刪.*`redo/m, "RESTORE.md 沒有寫 tax_id_held 要再 redo 一次");
});

test("紀錄：預覽、失敗的不記；舊的 install 還裝著時說 old_install；紀錄檔只有公司代號、哪一次、哪一種", { timeout: 60_000 }, async () => {
  const f = await firm(w), file = path("journal"), now = text("scripts/restore.sql"), old = now.split("\n").filter((l) => !l.includes("'tax_op'")).join("\n");
  assert.notEqual(old, now, "scripts/restore.sql 還沒有 tax_op");
  try {
    await w.owner.tx((q) => q(`comment on schema iv_restore is '${createHash("sha256").update(old).digest("hex")}'`));
    await assert.rejects(journal(reader, file, "new"), /old_install/);
    assert.ok(!existsSync(file));
  } finally { await w.owner.tx(install); }
  await journal(reader, file, "new");
  await t.run(["tax-release", f.tenant, f.tax, mailTo(), ...t.WHY]);
  assert.equal((await t.run(["tax-set", f.tenant, f.tax, ...t.WHY, "--yes"])).exit, 1);
  await t.release(f.tenant, f.tax, mailTo()); await t.set(f.tenant, f.tax);
  await journal(reader, file);
  const runs = await w.sys("select run, split_part(action, '.', 2) as kind from iv.ops_log where target = $1 and code = 'done' order by id", [f.tenant]);
  assert.deepEqual(readJournal(file)!.facts.filter((x) => x.id.startsWith(f.tenant)).map((x) => `${x.kind} ${x.id}`), runs.map((r) => `tax_op ${f.tenant}:${r.run}:${r.kind}`));
  assert.deepEqual(runs.map((r) => r.kind), ["release", "set"]);
  for (const x of ["db/0019_tax.sql", "db/rollback/0019_tax.sql"]) assert.match(text(x).split("\n").filter((l) => l.startsWith("--")).join(), /restore\.ts install/, `${x} 開頭沒有說要重新 install`);
  assert.ok(text("tests/ops/RESTORE.md").includes("`tax_op`"));
});
