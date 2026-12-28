// 還原到統編指令之前或中間（scripts/restore*、db/0019_tax.sql）：列出來、照工單原樣重做，每一種順序都要走得完。約定見 CONTRACT.md「統編被別人先註冊」的「還原」與 tests/ops/RESTORE.md。
// 真的 Postgres；紀錄檔用只屬於 iv_journal 的身分寫。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Db, Query } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { decide, install, open, redo, SAY, shut } from "../scripts/restore.ts";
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
type Ticket = { at: number; args: string[] };
type Who = { company?: string; email?: string; /** 誰都能註冊 */ free?: true };
test("每一種順序、還原到其中每一步之間：照時間列出來，照工單原樣重做就回到該有的樣子；做完之前不能恢復註冊；再還原一次不會重複", { timeout: 580_000 }, async () => {
  const tickets: Ticket[] = [], secrets: string[] = [], dirs: string[] = [], file = path("journal");
  let at = 0;
  const go = async (...args: string[]) => { await t.go(args); tickets.push({ at, args }); };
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
      const stuck = await r.run(["stuck"]), rows = stuck.text.split("\n").filter((l) => /tax-(release|set)/.test(l));
      assert.deepEqual(rows.map((l) => /tax-(release|set)\D*?([0-9a-f-]{36})/.exec(l)!.slice(1).join(" ")), lines(from), "開放之後看 stuck");
      for (const { args } of tickets.filter((x) => x.at >= from)) {
        const no = await r.run(START);
        assert.deepEqual([no.exit, no.log.at(-1)![3]], [1, "tax_by_hand"], "還沒做完就恢復了註冊");
        const see = await r.run([...args, "--reason", "restored"]);
        assert.equal(see.exit, 0, `還原到第 ${from} 步，預覽 ${args[0]}：${see.text}`);
        if (!(await r.sys("select 1 from iv.tenants where id = $1", [args[1]])).length) assert.match(see.text, /不在/, "公司不在了，預覽要說");
        const did = await r.run([...args, ...RESTORED]);
        assert.equal(did.exit, 0, `還原到第 ${from} 步，照工單重做 ${args[0]}：${did.text}`);
        clean("重做時印的", [see.text, did.text], secrets);
      }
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
  await there(dirs[0]!, recovered, async (r) => assert.deepEqual(listed(await r.redo()), lines(0)));
  await there(after, recovered, async (r) => { assert.deepEqual(listed(await r.redo()), []); await right(r, "救回來之後"); });
});

test("還沒重做完就先開放：註冊整個停著、那家的發票只查不開、列在 stuck、不能刪；在開放的資料庫照樣做得完", { timeout: 170_000 }, async () => {
  const f = await firm(w), real = mailTo(), wrong = mailTo(), a = await paid(w, f), dir = path("copy"), file = path("journal");
  await k.asks(f); await k.due(f);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await t.release(f.tenant, f.tax, wrong); await t.release(f.tenant, f.tax, real);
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
    assert.equal((await r.run(["tax-release", f.tenant, f.tax, wrong, ...RESTORED])).exit, 0);
    assert.equal((await r.run(START)).exit, 1);
    assert.equal(await signUp(wrong), "signup_stopped", "做到一半，錯的 Email 開通了");
    // 多做的不算、也不擋：動作不對的不能抵掉下一個
    assert.equal((await r.run(["tax-set", f.tenant, f.tax, ...RESTORED])).exit, 0);
    assert.equal((await r.run(START)).exit, 1);
    assert.equal((await r.run(["tax-release", f.tenant, f.tax, real, ...RESTORED])).exit, 0);
    assert.ok(!(await r.run(["stuck"])).text.includes("tax-release"));
    assert.equal((await r.run(START)).exit, 0);
    assert.deepEqual([await signUp(wrong), await signUp(real)], ["tax_id_taken", true]);
    await r.sys("update iv.leavings set failed_at = null, failed_code = null where tenant_id = $1", [f.tenant]);
    while ((await r.kit.once()).more);
    assert.equal(await r.kit.status(f), "deleted", "做完就要刪得掉");
  });
  assert.match(SAY.tax_by_hand!, /tax-release.*tax-set.*順序/);
  assert.ok(MESSAGES.tax_by_hand?.includes("stuck"), "signup start 被擋時要說去哪裡看");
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
