// 照 tests/ops/RESTORE.md 灰底的指令，從頭到尾真的走一遍：一般毀損與誤操作各一次，還原到舊版的備份檔與 Neon 各一次，加上紀錄檔壞掉的三種。文件裡的指令改了，這裡就要失敗。
// 指令真的用另一個程序執行、連真的 Postgres、真的等那一分鐘，所以要一分多鐘。Neon 用「還原好但沒有關的資料庫」代替。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { withdrawFor } from "../core/candidates.ts";
import { closeCandidates, deleteCandidate } from "../core/closing.ts";
import { as, type Query } from "../core/db.ts";
import { install } from "../scripts/restore.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { keyOf, readJournal } from "../scripts/restore-journal.ts";
import { apply, at, FILES, shutNow, site, until, world } from "./ops-old-kit.ts";
import { act, firm, openOps, type Firm, type Pg, type World } from "./ops-kit.ts";
import { openPostgres } from "./quota-kit.ts";

const root = join(import.meta.dirname, ".."), T = { timeout: 240_000 };
/** 文件裡的每一段指令，照順序；tag 是什麼情況才打，空的是每次都打。 */
const BLOCKS = [...readFileSync(join(root, "tests/ops/RESTORE.md"), "utf8").matchAll(/^```sh ?(.*)\n([\s\S]*?)^```$/gm)].map(([, tag, body]) => ({ tag: tag!, lines: body!.trimEnd().split("\n") }));
const REDO = "node scripts/restore.ts redo --stopped <第 1 步的時間> --damaged", SETTLE = 'node scripts/ops.ts settle-refund <訂單編號> refunded <綠界交易編號> <付款時間> --reason <理由代碼>';
const WANT: [string, ...string[]][] = [
  ["沒寫完", "node scripts/restore.ts journal --resume"],
  ["中間壞", "node scripts/restore.ts journal --restart", "node scripts/restore.ts journal --restart --yes"],
  ["不見", "node scripts/restore.ts journal --new"],
  ["", "export RESTORE_DATABASE_URL='<舊資料庫的網址>'", "node scripts/restore.ts stop", "sleep 60", "node scripts/restore.ts journal"],
  ["Neon", "export RESTORE_DATABASE_URL='<新資料庫的網址>'", "node scripts/restore.ts close --yes <新資料庫的主機名>"],
  ["空的資料庫", "export MIGRATE_DATABASE_URL='<新資料庫的直接網址>'", "node scripts/migrate.ts --to <備份的版本> --yes <新資料庫的主機名>"],
  ["備份檔", "export RESTORE_DATABASE_URL='<新資料庫的網址>'", "node scripts/restore.ts load <備份資料夾>"],
  ["舊版", "export MIGRATE_DATABASE_URL='<新資料庫的直接網址>'", "node scripts/migrate.ts", "node scripts/migrate.ts --yes <新資料庫的主機名>"],
  ["毀損", `${REDO} none`, `${REDO} none --yes <新資料庫的主機名>`],
  ["誤操作", `${REDO} <第 2 步的時間>`, 'node scripts/restore.ts decide no <不要做的項目> --reason <不做的理由代碼>', 'node scripts/restore.ts decide yes <要做的項目> --reason <要做的理由代碼>', 'node scripts/restore.ts decide no <不要做的撤回> --reason <不撤回的理由代碼>', `${REDO} <第 2 步的時間> --yes <新資料庫的主機名>`],
  ["", "export OPS_DATABASE_URL='<新資料庫的營運網址>'", "node scripts/ops.ts log"],
  ["要人工退款", SETTLE, `${SETTLE} --yes`, `${REDO} <和第 4 步一樣> --yes <新資料庫的主機名>`],
  ["", "node scripts/restore.ts open --yes <新資料庫的主機名>"],
  ["", "export JOURNAL_DATABASE_URL='<新資料庫記紀錄的網址>'", "node scripts/restore.ts journal", "node scripts/ops.ts stuck", 'node scripts/ops.ts ai start --reason <理由代碼> --yes', 'node scripts/ops.ts signup start --reason <理由代碼> --yes']
];
test("文件的指令和這裡走過的一樣；多一行、少一行、順序不同都要先改這個檢查", () => {
  assert.deepEqual(BLOCKS.map((b) => [b.tag, ...b.lines]), WANT);
});

/** 一個操作的人：自己的環境變數，和看到的東西。put 是要填進 <…> 的；用到才算。 */
function person(env: Record<string, string>, put: Record<string, () => string | Promise<string>>) {
  const mine: Record<string, string | undefined> = { ...process.env, OPS_DATABASE_URL: "", RESTORE_DATABASE_URL: "", JOURNAL_DATABASE_URL: "", MIGRATE_DATABASE_URL: "", ...env }, seen: { line: string; exit: number; text: string }[] = [];
  const fill = async (line: string) => {
    let out = "";
    for (const x of line.split(/(<[^>]+>)/)) { const f = /^<(.+)>$/.exec(x)?.[1]; if (f !== undefined && !Object.hasOwn(put, f)) assert.fail(`文件要填的「${f}」不知道是什麼`); out += f === undefined ? x : await put[f]!(); }
    return out;
  };
  const one = async (line: string) => {
    const text = await fill(line), set = /^export ([A-Z_]+)=(?:'([^']*)'|([^\s'"&;|<>()$`*?#\\]+))$/.exec(text), wait = /^sleep (\d+)$/.exec(text);
    if (set) { mine[set[1]!] = set[2] ?? set[3]!; return; }
    if (wait) { await sleep(Number(wait[1]) * 1000); return; }
    const [node, ...args] = [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
    assert.equal(node, "node", `不認得的指令：${line}`);
    const p = spawn(process.execPath, args, { cwd: root, env: mine as NodeJS.ProcessEnv });
    let said = "";
    p.stdout.on("data", (x) => { said += x; }); p.stderr.on("data", (x) => { said += x; });
    const exit = await new Promise<number>((r) => { p.on("close", (c) => r(c ?? -1)); });
    seen.push({ line, exit, text: said });
  };
  /** 重複做一次可以被拒絕的，只有這些；什麼都不能變。 */
  const REFUSED = /journal_exists|journal_fine|這筆訂單現在不能退款|database is not empty|還沒有做|undecided|問題 refund_by_hand/;
  /** 每一行照打兩次，第二次之後兩邊的資料與紀錄檔都要和第一次之後一樣；補做過、還沒開放的時候，每一步之後再多補做一次也一樣。 */
  async function repeat(line: string, state: () => Promise<string>) {
    await one(line);
    if (!line.startsWith("node")) return;
    const was = await state(), first = seen.at(-1)!, same = async (what: string) => assert.equal(await state(), was, `${line}：${what}，結果變了\n${seen.at(-1)!.text}`);
    if (again && /restore\.ts open/.test(line)) again = "";
    for (const [x, what] of [[line, "再做一次"], ...(again ? [[again, "之後再補做一次"]] : [])] as [string, string][]) {
      await one(x); const r = seen.pop()!;
      assert.ok(r.exit === 0 || REFUSED.test(r.text), `${what} ${x}\n${r.text}`);
      seen.push(r); await same(what); seen.pop();
    }
    if (/restore\.ts redo .*--yes/.test(line) && !/undecided/.test(first.text)) again = line;
  }
  let again = "";
  return {
    seen, last: () => seen.at(-1)!, find: (what: RegExp) => seen.find((x) => what.test(x.line))!.text,
    /** 照文件的順序打這幾種情況的每一行，回傳結束碼。 */
    walk: async (tags: string[], state?: () => Promise<string>) => { const from = seen.length; for (const b of BLOCKS.filter((x) => tags.includes(x.tag))) for (const l of b.lines) await (state ? repeat(l, state) : one(l)); return seen.slice(from).map((x) => `${x.exit} ${x.line.replace(/^node scripts\//, "").split(" ").slice(0, 2).join(" ")}`); }
  };
}
/** Neon 給的連線字串後面有這些；沒加引號，貼進終端機會從 & 切斷。 */
const pasted = (url: string) => `${url}?sslmode=require&channel_binding=require`;
const boss = (url: string) => url.replace(/\/\/[^:]+:/, "//iv_boss:");
async function stage(run: (x: { w: World; f: Firm; to: Pg; home: string; file: string; dir: string; urls: Record<string, string>; put: Record<string, () => string | Promise<string>>; sys: Query }) => Promise<void>) {
  const w = await openOps(), home = mkdtempSync(join(tmpdir(), "iv-walk-"));
  let to: Pg | undefined;
  try {
    const next = to = await openPostgres();
    await w.owner.tx(install);
    const file = join(home, "journal"), dir = join(home, "copy"), url = (await next.login("ops_sean", "iv_ops")).url;
    const urls = { JOURNAL_FILE: file, JOURNAL_DATABASE_URL: (await w.login("journal_mac", "iv_journal")).url };
    await run({ w, f: await firm(w, 30), to: next, home, file, dir, urls, sys: (sql, params) => next.owner.tx((q) => q(sql, params)), put: {
      "舊資料庫的網址": () => pasted(boss(w.url)), "新資料庫的網址": () => pasted(boss(url)), "新資料庫的營運網址": () => pasted(url), "新資料庫的主機名": () => new URL(url).hostname, "備份資料夾": () => dir, "理由代碼": () => "restored",
      "新資料庫記紀錄的網址": async () => pasted((await next.login("journal_new", "iv_journal")).url)
    } });
  } finally { await to?.close(); await w.close(); rmSync(home, { recursive: true, force: true }); }
}
const stopTime = (me: ReturnType<typeof person>) => () => /停止時間 (\S+Z)/.exec(me.find(/restore\.ts stop$/))![1]!;
/** iv 每一張表的內容，加上紀錄檔裡算數的。操作紀錄每打一次都會多一筆，開關只看開著還是停著。 */
async function contents(q: Query) {
  const names = (await q("select tablename::text as t from pg_tables where schemaname = 'iv' and tablename <> 'ops_log' order by 1")).map((r) => r.t as string);
  assert.ok(names.length > 20);
  return Promise.all(names.map(async (t) => [t, (await q(`select coalesce(json_agg(x order by x::text), '[]')::text as x from (select ${t === "ops_switches" ? "name, stopped" : "*"} from iv.${t}) x`))[0]!.x as string]));
}
const both = (w: World, sys: Query, file: string) => async () => JSON.stringify([await contents(w.sys), await contents(sys), existsSync(file) ? readJournal(file)!.facts.map((x) => [keyOf(x), x.at]).sort() : null, existsSync(file) ? readJournal(file)!.damaged : null]);
const status = async (q: Query, t: string, id: string) => (await q(`select status from iv.${t} where id = $1`, [id]))[0]?.status as string | undefined;
/** 開放之後都好了：網站讀得到、兩個開關開著、紀錄接得下去。 */
async function back(sys: Query, to: Pick<Pg, "app">, f: Firm, file: string) {
  assert.ok((await as(f.lead, (q) => q("select 1 from iv.candidates"), to.app)).length);
  assert.deepEqual((await sys("select name, stopped from iv.ops_switches order by name")).map((r) => [r.name, r.stopped]), [["ai", false], ["signup", false]]);
  assert.equal(readJournal(file)!.damaged, false);
}

describe("照文件走一遍", { concurrency: true }, () => {
  for (const twice of [false, true]) test(`${twice ? "每一步都重複做兩次，結果不變：" : ""}一般毀損，用備份檔還原：之後的刪除、結案都補上，退過款的不會又加場次；紀錄檔的三種壞法也照文件修好`, T, () => stage(async ({ w, f, to, file, dir, urls, put, sys }) => {
    const [a, b, c] = [await f.planned(), await f.planned(), await f.planned()], no = `IV${randomUUID().replaceAll("-", "").slice(0, 18).toUpperCase()}`, paid = new Date(Date.now() - 1000), ec = `E${no}`.slice(0, 20);
    const me = person(urls, { ...put, "訂單編號": () => no, "綠界交易編號": () => ec, "付款時間": () => paid.toISOString() });
    await as(f.lead, async (q) => closeCandidates(q, [(await f.planned()).candidate], []), w.app);
    // 平常：第一次開始記，然後兩種壞法
    assert.deepEqual(await me.walk(["不見"], twice ? both(w, sys, file) : undefined), ["0 restore.ts journal"], me.last().text);
    writeFileSync(file, readFileSync(file, "utf8").slice(0, -9));
    assert.deepEqual(await me.walk(["沒寫完"], twice ? both(w, sys, file) : undefined), ["0 restore.ts journal"], me.last().text);
    writeFileSync(file, readFileSync(file, "utf8").replace(/"n":1,/, '"n":7,'));
    assert.deepEqual(await me.walk(["中間壞"], twice ? both(w, sys, file) : undefined), ["1 restore.ts journal", "0 restore.ts journal"], me.last().text);
    const id = (await w.sys("insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, created_by, created_at) values ($1, $2, 'pack20', 20, 2490, $3, '虛構買受人', 'ecpay', $4, $5) returning id", [f.tenant, no, f.tax, f.admin.me, paid]))[0]!.id as string;
    await backup(w.owner, dir);
    await as(f.lead, (q) => closeCandidates(q, [a.candidate, b.candidate], []), w.app); await as(f.lead, (q) => deleteCandidate(q, a.candidate, "林測試"), w.app);
    await w.sys("select iv.pay_paid($1, 2490, $2, '123456', $3)", [no, ec, paid]);
    await act(w.sean, "refund", no, "ops_refund($1, $2)", [no]); await w.sys("select iv.pay_refunded($1, now())", [id]);

    const walked = person({ ...urls }, { ...put, "訂單編號": () => no, "綠界交易編號": () => ec, "付款時間": () => paid.toISOString(), "第 1 步的時間": () => stopTime(walked)(), "和第 4 步一樣": () => "none" });
    const exits = await walked.walk(["", "備份檔", "毀損", "要人工退款"], twice ? both(w, sys, file) : undefined);
    // 退款要人看：補做說有問題，處理完再補做一次就沒有了
    assert.deepEqual(exits, ["0 restore.ts stop", "0 restore.ts journal", "0 restore.ts load", "1 restore.ts redo", "1 restore.ts redo", "0 ops.ts log", "0 ops.ts settle-refund", "0 ops.ts settle-refund", "0 restore.ts redo", "0 restore.ts open", "0 restore.ts journal", "0 ops.ts stuck", "0 ops.ts ai", "0 ops.ts signup"], walked.seen.map((x) => `${x.exit} ${x.line}\n${x.text}`).join("\n"));
    assert.deepEqual(walked.seen[3]!.text.match(/問題 \S+/g), ["問題 refund_by_hand"], walked.seen[3]!.text);
    assert.deepEqual([await status(sys, "candidates", a.candidate), await status(sys, "candidates", b.candidate), await status(sys, "candidates", c.candidate), await status(sys, "pay_orders", id)], [undefined, "closed", "active", "refunded"]);
    const left = async (q: Query) => (await q("select iv.balance($1)::int as n", [f.tenant]))[0]!.n;
    assert.equal(await left(sys), await left(w.sys));
    // 排程之後補查到「已付款」也不會再加場次
    await sys("select iv.pay_paid($1, 2490, $2, '123456', $3)", [no, ec, paid]);
    assert.deepEqual([await left(sys), await status(sys, "pay_orders", id)], [await left(w.sys), "refunded"]);
    await back(sys, to, f, file);
  }));

  for (const twice of [false, true]) test(`${twice ? "每一步都重複做兩次，結果不變：" : ""}誤操作，用 Neon 的時間點還原：誤刪的回來、該補的補上、說不做的撤回沒有做`, T, () => stage(async ({ w, f, to, file, dir, urls, put, sys }) => {
    const [gone, legit, quit, slip] = [await f.planned(), await f.planned(), await f.planned(), await f.planned()], { me: left } = await f.person();
    const first = person(urls, put);
    assert.deepEqual(await first.walk(["不見"]), ["0 restore.ts journal"], first.last().text);
    await backup(w.owner, dir); // 「Neon 的那一刻」：下面還原成一個開著的資料庫
    await as(f.lead, (q) => closeCandidates(q, [legit.candidate], []), w.app);
    await w.owner.tx((q) => q("grant iv_journal to current_user with inherit false, set true"));
    await (await import("../scripts/restore-journal.ts")).journal({ end: async () => {}, tx: (run) => w.owner.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) }, file);
    const damaged = new Date();
    await sleep(20);
    await as(f.lead, (q) => closeCandidates(q, [gone.candidate], []), w.app); await as(f.lead, (q) => deleteCandidate(q, gone.candidate, "林測試"), w.app);
    await as(f.admin, (q) => q("update iv.memberships set active = false where account_id = $1", [left]), w.app);
    for (const x of [quit, slip]) await as(f.lead, (q) => withdrawFor(q, x.candidate, "transcript"), w.app);
    await restore(to.owner, dir, async (q) => { await install(q); });

    const me: ReturnType<typeof person> = person(urls, { ...put, "第 1 步的時間": () => stopTime(me)(), "第 2 步的時間": () => damaged.toISOString(),
      // 要決定的從第一次 redo 印出來的抄
      "不要做的項目": () => { const items = [...me.find(/redo/).matchAll(/^要決定 (\S+?)　/gm)].map((m) => m[1]!); assert.deepEqual(items.sort(), [`deleted:${gone.candidate}`, `member:${f.tenant}:${left}`]); return items.filter((x) => x.startsWith("deleted")).join(" "); },
      "要做的項目": () => `member:${f.tenant}:${left}`, "不要做的撤回": () => `withdrawn:${slip.candidate}:transcript`, "不做的理由代碼": () => "our_error", "要做的理由代碼": () => "verified", "不撤回的理由代碼": () => "customer_request" });
    const exits = await me.walk(["", "Neon", "誤操作"], twice ? both(w, sys, file) : undefined);
    assert.deepEqual(exits, ["0 restore.ts stop", "0 restore.ts journal", "0 restore.ts close", "1 restore.ts redo", "0 restore.ts decide", "0 restore.ts decide", "0 restore.ts decide", "0 restore.ts redo", "0 ops.ts log", "0 restore.ts open", "0 restore.ts journal", "0 ops.ts stuck", "0 ops.ts ai", "0 ops.ts signup"], me.seen.map((x) => `${x.exit} ${x.line}\n${x.text}`).join("\n"));
    assert.deepEqual([await status(sys, "candidates", gone.candidate), await status(sys, "candidates", legit.candidate)], ["active", "closed"]);
    assert.equal((await sys("select active from iv.memberships where account_id = $1", [left]))[0]!.active, false);
    const agreed = async (id: string) => (await sys("select iv.consented($1, 'transcript') as x", [id]))[0]!.x;
    assert.deepEqual([await agreed(quit.candidate), await agreed(slip.candidate)], [false, true]);
    await back(sys, to, f, file);
    const kept = readJournal(file)!.facts.map(keyOf);
    assert.ok(!kept.includes(`deleted:${gone.candidate}`) && !kept.includes(`withdrawn:${slip.candidate}:transcript`) && kept.includes(`closed:${legit.candidate}`));
    assert.ok(existsSync(file));
  }));

  // 備份或那一刻是 0016，之後原本的資料庫與程式都更新過
  for (const way of ["備份檔", "Neon"] as const) test(`還原到的比程式舊，用${way === "Neon" ? " Neon 的時間點" : "備份檔"}還原：照文件${way === "Neon" ? "" : "先套用到備份的版本、"}關好、更新、補做，之後的刪除與結案都補上`, T, async () => {
    const w = await openOps(), home = mkdtempSync(join(tmpdir(), "iv-walk-"));
    try {
      const file = join(home, "journal"), dir = join(home, "copy"), was = await at(w, home, "0016"), to = await site(w), f = await firm(world(w, was), 30);
      const [gone, done, stay] = [await f.planned(), await f.planned(), await f.planned()];
      await backup(was.owner, dir);
      const up = await apply(was, ["--yes", was.host]); assert.equal(up.exit, 0, up.text);
      await was.owner.tx(install);
      for (const [name, group] of [["journal_mac", "iv_journal"], ["pay_login", "iv_pay"], ["job_login", "iv_job"]] as const) await w.login(name, group);
      const shut: string[] = [], put = {
        "舊資料庫的網址": () => pasted(was.urls("iv_boss")), "新資料庫的網址": () => pasted(to.urls("iv_boss")), "新資料庫的直接網址": () => pasted(to.urls("iv_boss")), "新資料庫的營運網址": () => pasted(to.urls("ops_sean")), "新資料庫記紀錄的網址": () => pasted(to.urls("journal_mac")), "備份資料夾": () => dir, "理由代碼": () => "restored",
        "備份的版本": () => (JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { version: string }).version, "第 1 步的時間": () => stopTime(me)(),
        // 每一次要打主機名之前，除了第一次關它，都要是關著的
        "新資料庫的主機名": async () => { if (me.seen.some((x) => x.exit === 0 && /restore\.ts (load|close)/.test(x.line))) { await shutNow(to, me.last().line); shut.push(me.last().line); } return to.host; }
      }, me: ReturnType<typeof person> = person({ JOURNAL_FILE: file, JOURNAL_DATABASE_URL: was.urls("journal_mac") }, put);
      assert.deepEqual(await me.walk(["不見"]), ["0 restore.ts journal"], me.last().text);
      await as(f.lead, (q) => closeCandidates(q, [gone.candidate, done.candidate], []), was.app); await as(f.lead, (q) => deleteCandidate(q, gone.candidate, "林測試"), was.app);
      // Neon 的那一刻：還是 0016，而且是開著的
      if (way === "Neon") { const old = await apply(to, ["--yes", to.host], until(home, "0016")); assert.equal(old.exit, 0, old.text); await restore(to.owner, dir, async () => {}); assert.equal((await as(f.lead, (q) => q("select 1 from iv.candidates"), to.app)).length, 3); }
      const exits = (await me.walk(["", ...(way === "Neon" ? ["Neon"] : ["空的資料庫", "備份檔"]), "舊版", "毀損"]));
      assert.deepEqual(exits, ["0 restore.ts stop", "0 restore.ts journal", ...(way === "Neon" ? ["0 restore.ts close"] : ["0 migrate.ts --to", "0 restore.ts load"]), "0 migrate.ts", "0 migrate.ts --yes", "0 restore.ts redo", "0 restore.ts redo", "0 ops.ts log", "0 restore.ts open", "0 restore.ts journal", "0 ops.ts stuck", "0 ops.ts ai", "0 ops.ts signup"], me.seen.map((x) => `${x.exit} ${x.line}\n${x.text}`).join("\n"));
      assert.equal(shut.length, 3, "更新、補做、開放之前都要看過是關著的");
      assert.deepEqual((await to.sys("select name from public.migrations order by 1")).map((r) => r.name), FILES);
      assert.deepEqual([await status(to.sys, "candidates", gone.candidate), await status(to.sys, "candidates", done.candidate), await status(to.sys, "candidates", stay.candidate)], [undefined, "closed", "active"]);
      await back(to.sys, to, f, file);
    } finally { await w.close(); rmSync(home, { recursive: true, force: true }); }
  });
});
