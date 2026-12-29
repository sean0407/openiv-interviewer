// 還原後重做時打錯，改到別的保留（tax_redo_start）：網站已經開放、不能重來時，照 tests/ops/RESTORE.md 補救；沒補好就不能恢復註冊。約定見 CONTRACT.md「統編被別人先註冊」的「還原」。
// 其他的重做在 tests/ops-restore-tax.test.ts。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { firm, openOps, type World } from "./ops-kit.ts";
import { mailTo, taxId } from "./signup-kit.ts";
import { taxKit } from "./tax-kit.ts";

const WHY = ["--reason", "restored"];
/** 重做清單整個資料庫只有一份，所以每一條檢查用自己的資料庫。 */
const check = (name: string, f: (w: World, t: ReturnType<typeof kit>) => Promise<void>) => test(name, { timeout: 60_000 }, async () => {
  const w = await openOps();
  try { await w.sys("insert into iv.ops_switches (name, stopped, changed_at, changed_by) values ('signup', true, now(), 'restore') on conflict (name) do update set stopped = true"); await f(w, kit(w)); } finally { await w.close(); }
});
function kit(w: World) {
  const t = taxKit(() => w);
  /** 照順序放進重做清單，和 scripts/restore.ts 寫的一樣。 */
  const list = async (...items: [kind: string, company: string][]) => {
    const runs = items.map(() => randomUUID());
    for (const [i, [kind, company]] of items.entries()) await w.sys("insert into iv.tax_redo (run, company, kind, at) values ($1, $2, $3, now() - interval '1 day' + $4 * interval '1 second')", [runs[i], company, kind, i]);
    return runs as [string, string];
  };
  const ok = async (args: string[], redo?: string) => { const r = await t.run([...args, ...(redo ? ["--redo", redo] : []), ...WHY, "--yes"]); assert.equal(r.exit, 0, `${args[0]}：${r.text}`); };
  /** 預覽和真的做都是同一個原因。 */
  const no = async (code: string, args: string[], redo?: string) => {
    for (const yes of [[], ["--yes"]]) { const r = await t.run([...args, ...(redo ? ["--redo", redo] : []), ...WHY, ...yes]); assert.deepEqual([r.exit, r.log.at(-1)?.[3]], [1, code], `${args[0]}：${r.text}`); }
  };
  const start = ["signup", "start"];
  const mail = async (tax: string, email: string) => (await w.sys("select email_hash = iv.hash($2) as ok from iv.tax_claims where tax_id = $1 and closed_at is null", [tax, email]))[0]?.ok as boolean | undefined;
  return { ...t, list, ok, no, start, mail };
}

check("改到別家的保留：只補這一項不夠，別家的也重新保留好才恢復得了", async (w, t) => {
  const f = await firm(w), g = await firm(w), away = randomUUID(), [a, b, mine] = [mailTo(), mailTo(), mailTo()];
  await t.release(f.tenant, f.tax, a); await t.release(g.tenant, g.tax, mine);
  const [run] = await t.list(["release", away]), right = ["tax-release", away, f.tax, b];
  await t.ok(["tax-release", away, g.tax, b], run); await t.no("tax_redo_start", right, run); await t.no("tax_redo_start", t.start);
  assert.match((await t.run(["stuck"])).text, new RegExp(`還沒弄清楚.*${away}.*--redo ${run}`), "清單做完了，還是要看得到是哪一項");
  await t.ok(["tax-release", f.tenant, f.tax, b]);
  await t.no("tax_redo_other", right, run); await t.no("tax_redo_start", t.start);
  await t.ok(["tax-set", g.tenant, g.tax]);
  await t.no("tax_redo_other", right, run); await t.no("tax_redo_start", t.start);
  await t.ok(["tax-release", g.tenant, g.tax, mine]);
  await t.no("ops_same", right, run); await t.ok(t.start);
  assert.deepEqual([await t.mail(f.tax, b), await t.mail(g.tax, mine)], [true, true]);
  assert.doesNotMatch((await t.run(["stuck"])).text, /還沒弄清楚/);
});
check("別家的補好了，這一項自己還沒有：一樣不能恢復；沒有人保留的統編不用補", async (w, t) => {
  const f = await firm(w), g = await firm(w), away = randomUUID(), [a, b, mine] = [mailTo(), mailTo(), mailTo()];
  await t.release(f.tenant, f.tax, a); await t.release(g.tenant, g.tax, mine);
  const [one, two] = await t.list(["release", away], ["release", away]), wrong = ["tax-release", away, g.tax, b], right = ["tax-release", away, f.tax, b], none = ["tax-release", away, taxId(), b];
  await t.ok(right, one); await t.ok(wrong, two); await t.no("tax_redo_start", none, two);
  await t.ok(["tax-set", g.tenant, g.tax]); await t.ok(["tax-release", g.tenant, g.tax, mine]);
  await t.no("tax_redo_other", ["tax-release", away, f.tax, a], two); await t.no("tax_redo_start", t.start);
  await t.no("ops_same", none, two); await t.ok(t.start);
});
check("改到同一家的另一個保留", async (w, t) => {
  const i = await firm(w), now = taxId(), [kept, mail] = [mailTo(), mailTo()];
  await t.release(i.tenant, i.tax, kept); await t.set(i.tenant, now);
  const [run] = await t.list(["release", i.tenant]), right = ["tax-release", i.tenant, now, mail];
  await t.ok(["tax-release", i.tenant, i.tax, mail], run); await t.no("tax_redo_start", right, run);
  // 只做工單那一行：另一個保留的 Email 還是錯的
  await t.ok(right); await t.no("tax_redo_other", right, run); await t.no("tax_redo_start", t.start);
  await t.ok(["tax-set", i.tenant, i.tax]); await t.ok(["tax-release", i.tenant, i.tax, kept]);
  await t.no("ops_same", right, run); await t.ok(t.start);
  assert.deepEqual([await t.mail(i.tax, kept), await t.mail(now, mail)], [true, true]);
});
check("改號碼時把保留給別人的拿了回來", async (w, t) => {
  const h = await firm(w), next = taxId(), kept = mailTo();
  await t.release(h.tenant, h.tax, kept);
  const [run] = await t.list(["set", h.tenant]), right = ["tax-set", h.tenant, next];
  await t.ok(["tax-set", h.tenant, h.tax], run); await t.no("tax_redo_start", right, run);
  await t.ok(right); await t.no("tax_redo_other", right, run); await t.no("tax_redo_start", t.start);
  await t.ok(["tax-set", h.tenant, h.tax]); await t.ok(["tax-release", h.tenant, h.tax, kept]); await t.ok(right);
  await t.no("ops_same", right, run); await t.ok(t.start);
  assert.deepEqual([await t.mail(h.tax, kept), await t.taxOf(h.tenant)], [true, next]);
});
check("本來就對、多打錯一次，沒理會就做了下一項：之後照工單再打一次還是弄得清楚，但不能再改", async (w, t) => {
  const f = await firm(w), g = await firm(w), h = await firm(w), away = randomUUID(), [a, b, mine] = [mailTo(), mailTo(), mailTo()];
  await t.release(f.tenant, f.tax, a); await t.release(g.tenant, g.tax, mine);
  const [one, two] = await t.list(["release", away], ["set", h.tenant]), right = ["tax-release", away, f.tax, b];
  await t.ok(right, one); await t.no("tax_redo_start", ["tax-release", away, g.tax, b], one);
  await t.ok(["tax-set", h.tenant, taxId()], two); await t.no("tax_redo_start", t.start);
  await t.no("tax_redo_other", ["tax-release", away, f.tax, mailTo()], one);
  await t.no("tax_redo_other", ["tax-release", away, g.tax, b], one); await t.no("tax_redo_start", t.start);
  await t.no("ops_same", right, one); await t.ok(t.start);
  assert.deepEqual([await t.mail(f.tax, b), await t.mail(g.tax, mine)], [true, true]);
});
check("兩項本來就一樣：先用別的 Email 做、再改對，走得到最後", async (w, t) => {
  const f = await firm(w), mail = mailTo(), args = ["tax-release", f.tenant, f.tax, mail], [one, two] = await t.list(["release", f.tenant], ["release", f.tenant]);
  await t.ok(args, one); await t.no("ops_same", args, two); await t.no("ops_same", args, one);
  await t.ok(["tax-release", f.tenant, f.tax, mailTo()], two); await t.ok(args, two); await t.ok(t.start);
  assert.equal(await t.mail(f.tax, mail), true);
});
check("預覽說已經是這個狀態不算弄清楚，正式做才算；預覽要說清楚是哪一家、哪個統編、哪個 Email", async (w, t) => {
  const f = await firm(w), g = await firm(w), h = await firm(w), away = randomUUID(), [a, b, mine, kept] = [mailTo(), mailTo(), mailTo(), mailTo()], next = taxId();
  await t.release(f.tenant, f.tax, a); await t.release(g.tenant, g.tax, mine); await t.release(h.tenant, h.tax, kept);
  const preview = async (args: string[], redo: string) => {
    const r = await t.run([...args, "--redo", redo, ...WHY]);
    assert.deepEqual([r.exit, r.log.at(-1)?.[3]], [1, "ops_same"], r.text);
    for (const x of args.slice(1)) assert.ok(r.text.includes(x), `預覽沒有說 ${x}：${r.text}`);
    assert.match(r.text, /工單/);
    assert.ok(!JSON.stringify(r.log).includes(args[2]!), "統編寫進紀錄了");
    await t.no("tax_redo_start", t.start);
  };
  const [one, two] = await t.list(["release", away], ["set", h.tenant]), right = ["tax-release", away, f.tax, b];
  // 打錯的是第一次：預覽打錯的那一行，不能就這樣放行
  await t.ok(["tax-release", away, g.tax, b], one); await t.no("tax_redo_start", right, one);
  await t.ok(["tax-set", h.tenant, next], two); await t.no("tax_redo_start", t.start);
  await preview(["tax-release", away, g.tax, b], one);
  // 正式做才清掉；改號碼的那一種也一樣
  await t.no("ops_same", ["tax-release", away, g.tax, b], one);
  await t.ok(["tax-set", h.tenant, h.tax], two); await t.no("tax_redo_start", ["tax-set", h.tenant, next], two);
  await preview(["tax-set", h.tenant, h.tax], two);
});
check("補救會蓋掉後來做的：照步驟文件，恢復註冊之前要把同一個統編後來的工單照順序再做一次", async (w, t) => {
  const f = await firm(w), d = await firm(w), away = randomUUID(), [a, e1, mine] = [mailTo(), mailTo(), mailTo()], x = f.tax;
  await t.release(f.tenant, x, a); await t.release(d.tenant, d.tax, mine);
  const [one, two] = await t.list(["release", away], ["set", f.tenant]), right = ["tax-release", away, x, e1], later = ["tax-set", f.tenant, x];
  await t.ok(["tax-release", away, d.tax, e1], one); await t.no("tax_redo_start", right, one); await t.ok(later, two);
  await t.ok(["tax-set", d.tenant, d.tax]); await t.ok(["tax-release", d.tenant, d.tax, mine]); // 第 2 步
  await t.ok(["tax-release", f.tenant, x, e1]); // 第 3 步
  await t.no("ops_same", right, one); // 第 4 步
  await t.ok(later); await t.no("ops_same", later); // 第 5 步：再做一次，再看一次
  await t.ok(t.start);
  assert.equal(await t.taxOf(f.tenant), x);
  assert.deepEqual([await t.signUp(x, e1), await t.mail(d.tax, mine)], ["tax_id_taken", true]);
  const steps = readFileSync(new URL("./ops/RESTORE.md", import.meta.url), "utf8").split("\n").filter((l) => /^ {6}\d\. /.test(l)), last = steps.findIndex((l) => /後來/.test(l) && /順序/.test(l) && /不加 `--redo`/.test(l) && /已經是這個狀態/.test(l)), begin = steps.findIndex((l) => l.includes("signup start"));
  assert.ok(last >= 0 && begin >= last, "RESTORE.md 沒有寫恢復註冊之前要把後來的再做一次");
});
