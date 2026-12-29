// 還原到比程式舊的資料庫：關得起來、更新之前不能補做也不能開放、更新之後一路走完。約定見 CONTRACT.md「備份與還原」。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { revokeInvite, withdrawFor } from "../core/candidates.ts";
import { closeCandidates, deleteCandidate } from "../core/closing.ts";
import { as, type Db, type Query } from "../core/db.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { keyOf, readJournal, SETUP_HASH } from "../scripts/restore-journal.ts";
import { apply, at, FILES, LATEST, openNow, restoring, shutNow, site, whole, world, type Site } from "./ops-old-kit.ts";
import { act, firm, openOps, type Firm, type World } from "./ops-kit.ts";
import { fixtures } from "./candidates-kit.ts";

const T = { timeout: 120_000 };
let w: World, home: string, file: string, n = 0;
const path = (x: string) => join(home, `${x}${++n}`);
before(async () => {
  w = await openOps(); home = mkdtempSync(join(tmpdir(), "iv-old-"));
  await w.login("pay_login", "iv_pay"); await w.login("job_login", "iv_job");
  // 一份好的紀錄檔：舊版被拒絕，不是因為沒有它
  const now = await at(w, home, LATEST);
  file = path("journal");
  await ok(now, ["install"]); await w.login("journal_mac", "iv_journal"); await ok(now, ["journal", "--new"]);
}, T);
after(async () => { await w?.close(); if (home) rmSync(home, { recursive: true, force: true }); });

/** 網站停在兩分鐘前，那時正在做的都提交了。 */
const redoing = (s?: Site) => ["redo", "--stopped", new Date(Date.now() - 120_000).toISOString(), "--damaged", "none", ...(s ? ["--yes", s.host] : [])];
const ok = async (s: Site, args: string[], book = file) => { const r = await restoring(s, book, args); assert.equal(r.exit, 0, `${args[0]}：${r.text}`); return r.text; };
const reads = async (s: Site, f: Firm) => (await as(f.lead, (q) => q("select 1 from iv.candidates"), s.app)).length;
/** 被這個代碼拒絕；資料庫與紀錄檔一點都沒變。 */
async function no(s: Site, code: RegExp, args: string[], book = file) {
  const was = [await whole(s), readFileSync(book, "utf8")], r = await restoring(s, book, args);
  assert.equal(r.exit, 1, `${args.join(" ")}：${r.text}`);
  assert.match(r.text, code, args.join(" "));
  assert.deepEqual([await whole(s), readFileSync(book, "utf8")], was, `${args.join(" ")} 被拒絕，卻有東西變了`);
  return r.text;
}
/** 還沒更新：看、做、開放都說 schema_old，要說怎麼辦，而且還是關著。 */
async function old(s: Site) {
  for (const args of [redoing(), redoing(s), ["open", "--yes", s.host], ["open", "--yes", s.host, "--confirm", "--reason", "verified"]]) assert.match(await no(s, /^schema_old：.*[一-鿿]/m, args), /migrate/);
  await shutNow(s);
}

// 寫死這幾版：紀錄函式要到 0019 才齊。之後加的檔不一定會讓 install 失敗
for (const version of ["0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018"])
  test(`${version} 的資料庫：stop、close、load 都關得起來；更新之前 redo 與 open 是 schema_old，install 失敗，紀錄不能接著記`, T, async () => {
    const s = await at(w, home, version), f = await firm(world(w, s), 3), dir = path("copy");
    await f.planned();
    await openNow(s); assert.equal(await reads(s, f), 1);
    await backup(s.owner, dir);
    // 太舊的裝不起來，不能說裝好了
    await no(s, /沒有做成（42(703|P01)）/, ["install"]);

    // 只是停掉、沒有還原的：不查新舊，直接恢復
    await ok(s, ["stop"]); await shutNow(s, "stop");
    await no(s, /^old_install：/m, ["journal"]);
    await ok(s, ["stop"]);
    await ok(s, ["open", "--yes", s.host]); await openNow(s); assert.equal(await reads(s, f), 1);

    // Neon 還原出來的
    await ok(s, ["close", "--yes", s.host]); await shutNow(s, "close");
    await old(s);
    await no(s, /沒有做成（42(703|P01)）/, ["install"]);
    await no(s, /^old_install：/m, ["journal"]);
    await no(s, /^site_closed：/m, ["stop"]);
    await ok(s, ["close", "--yes", s.host]); await shutNow(s, "再 close 一次");

    // 備份檔：提交之前就已經關好，別人在那之前什麼都看不到，沒有一刻是開著的
    const to = await at(w, home, version);
    let times = 0;
    const watched: Db = { end: async () => {}, tx: (run) => to.owner.tx(async (q) => {
      const r = await run(q);
      times++;
      assert.deepEqual(await q("select (select count(*)::int from iv.candidates) as n, has_schema_privilege('iv_app', 'iv', 'usage') or has_schema_privilege('iv_pay', 'iv', 'usage') or has_schema_privilege('iv_job', 'iv', 'usage') as open, (select bool_and(stopped) and count(*) = 2 from iv.ops_switches) as stopped"), [{ n: 1, open: false, stopped: true }], "提交的時候還開著");
      assert.equal((await as(f.lead, (q2) => q2("select 1 from iv.candidates"), to.app)).length, 0);
      return r;
    }) };
    const r = await restoring(to, file, ["load", dir], async () => watched);
    assert.deepEqual([r.exit, times], [0, 1], r.text);
    await shutNow(to, "load");
    await old(to);
  });

/** 最早那一版裝的東西：mark() 少一欄、known() 少一個參數、log 沒有限制。 */
const FIRST = `create schema iv_restore authorization iv_owner;
set local role iv_owner;
create table iv_restore.log (id bigint generated always as identity primary key, at timestamptz not null default clock_timestamp(), who text not null default session_user, action text not null, reason text, detail jsonb not null default '{}');
insert into iv_restore.log (action, reason) values ('open', 'verified');
create function iv_restore.utc(p timestamptz) returns text language sql stable as $$ select to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') $$;
create function iv_restore.facts() returns table (kind text, id text, at text) language sql stable security definer as $$ select 'closed', candidate_id::text, iv_restore.utc(closed_at) from iv.closings $$;
create function iv_restore.mark() returns table (audit text, audit_at text, now text, closed boolean) language sql stable security definer as $$ select '0', '', iv_restore.utc(now()), false $$;
create function iv_restore.known(p_marks jsonb) returns boolean language sql stable security definer as $$ select true $$;
grant usage on schema iv_restore to iv_journal;
grant execute on all functions in schema iv_restore to iv_journal;
reset role;
comment on schema iv_restore is 'an older version';`;
test("原本裝過舊版紀錄工具的：一樣關得起來；更新之後補做會換成新的，不必再 install", T, async () => {
  const s = await at(w, home, "0016"), f = await firm(world(w, s), 3), dir = path("copy");
  await f.planned(); await s.sys(FIRST);
  await backup(s.owner, dir);
  await ok(s, ["stop"]); await shutNow(s, "stop");
  await ok(s, ["open", "--yes", s.host]); await openNow(s);
  await ok(s, ["close", "--yes", s.host]); await shutNow(s, "close");
  await old(s);
  await no(s, /^old_install：/m, ["journal"]);
  const to = await at(w, home, "0016");
  await to.sys(FIRST);
  await ok(to, ["load", dir]); await shutNow(to, "load");
  const go = await apply(s, ["--yes", s.host]);
  assert.equal(go.exit, 0, go.text);
  // 別的網站的紀錄檔，所以有問題；但真的補做了
  assert.match((await restoring(s, file, redoing(s))).text, /journal_other[\s\S]*補做完了/);
  assert.equal((await s.sys("select obj_description('iv_restore'::regnamespace, 'pg_namespace') as v"))[0]!.v, SETUP_HASH);
  assert.equal((await s.sys("select count(*)::int as n from iv_restore.log where action in ('stop', 'close', 'redo', 'open')"))[0]!.n, 5, "之前的經過不見了");
});

test("有套用紀錄的只看紀錄：少任何一個檔就是舊的，就算東西都齊；補做之後才發現的也不能開放", T, async () => {
  const s = await at(w, home, LATEST), book = path("journal");
  await firm(world(w, s), 3);
  await ok(s, ["install"], book); await ok(s, ["journal", "--new"], book); await ok(s, ["close", "--yes", s.host], book);
  const without = async (name: string, f: () => Promise<void>) => {
    const [r] = await s.sys("delete from public.migrations where name = $1 returning name, hash, applied_at", [name]);
    try { await f(); } finally { await s.sys("insert into public.migrations (name, hash, applied_at) values ($1, $2, $3)", [r!.name, r!.hash, r!.applied_at]); }
  };
  for (const name of [FILES.at(-1)!, FILES[4]!]) await without(name, () => old(s));
  assert.match(await ok(s, redoing(s), book), /補做完了/);
  await without(FILES.at(-1)!, async () => { await no(s, /^schema_old：/m, ["open", "--yes", s.host], book); await shutNow(s); });
  await ok(s, ["open", "--yes", s.host], book); await openNow(s);
});

test("以前手動套用、沒有套用紀錄的：關得起來；東西不齊就是 schema_old", T, async () => {
  for (const version of ["0011", "0016", "0018"]) {
    const s = await at(w, home, version, true);
    await firm(world(w, s), 3);
    await ok(s, ["close", "--yes", s.host]); await shutNow(s, version);
    await old(s);
  }
  // 東西都齊的不算舊
  const s = await at(w, home, LATEST, true);
  await ok(s, ["close", "--yes", s.host]);
  assert.doesNotMatch((await restoring(s, file, redoing())).text, /schema_old/);
});

test("備份記下是哪一版；版本不同時說出兩邊是哪一版，什麼都不留；沒有寫版本的舊備份照樣能還原", T, async () => {
  const copy = async (s: Site) => { const dir = path("copy"); await firm(world(w, s), 3); await backup(s.owner, dir); return { dir, m: () => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown> }; };
  const noted = await copy(await at(w, home, "0016")), hand = await copy(await at(w, home, "0016", true)), latest = await copy(await at(w, home, LATEST));
  assert.deepEqual([noted.m().version, hand.m().version, latest.m().version], ["0016", null, LATEST]);
  const newer = await at(w, home, "0018"), byHand = await at(w, home, "0018", true);
  const differs = async (s: Site, dir: string, says: string[], not: string[] = []) => {
    const text = await no(s, /./, ["load", dir]);
    for (const x of says) assert.ok(text.includes(x), `沒有說 ${x}：${text}`);
    for (const x of ["undefined", "null", ...not]) assert.ok(!text.includes(x), `不該說 ${x}：${text}`);
    await openNow(s);
  };
  await differs(newer, noted.dir, ["0016", "0018"]);
  await differs(newer, latest.dir, [LATEST, "0018"]);
  // 只知道一邊的，不知道的那一邊不能亂說
  await differs(newer, hand.dir, ["0018"], ["0016"]);
  await differs(byHand, noted.dir, ["0016"], ["0018"]);
  // 沒有寫版本的舊備份
  const { version: _, ...rest } = noted.m();
  writeFileSync(join(noted.dir, "manifest.json"), JSON.stringify(rest));
  await differs(newer, noted.dir, ["0018"], ["0016"]);
  const to = await at(w, home, "0016");
  await ok(to, ["load", noted.dir]); await shutNow(to);
  // null 的也能還原到同一版，不管那邊有沒有套用紀錄
  const other = await at(w, home, "0016");
  await ok(other, ["load", hand.dir]); await shutNow(other);
});

/** 每個人用網站的身分看得到的每一列，加上每一個算數的同意。 */
async function sees(s: Site, f: Firm) {
  const KEY: Record<string, string[]> = { candidates: ["id", "status"], interviews: ["id", "status"], consents: ["id"], invites: ["id", "revoked_at is null"], jobs: ["id", "status"], job_members: ["job_id", "account_id", "lead"], assignments: ["candidate_id", "account_id"], memberships: ["account_id", "is_admin", "can_hire", "active"] };
  const out = new Set<string>();
  for (const [name, who] of Object.entries({ admin: f.admin, lead: f.lead, other: f.other, onJob: f.onJob, iv: f.iv })) for (const [t, key] of Object.entries(KEY))
    for (const r of await as(who, (q) => q(`select concat_ws(' ', ${key.map((k) => `(${k})::text`).join(", ")}) as x from iv.${t}`), s.app)) out.add(`${name} ${t} ${r.x}`);
  for (const r of await s.sys("select distinct candidate_id || ' ' || item as x from iv.consents where iv.consented(candidate_id, item)")) out.add(`同意 ${r.x}`);
  return out;
}
for (const way of ["備份檔", "Neon"] as const) test(`從頭走一次，0016 的${way === "Neon" ? "資料庫用 Neon 還原，還原出來是開著的" : "備份檔還原到 --to 0016 的新資料庫"}：關好、更新、補做、開放；之後的刪除、撤回、解除綁定都補上，讀到的不比出事前多`, T, async () => {
  const s = await site(w), here = world(w, s), book = path("journal"), dir = path("copy");
  const first = await apply(s, ["--to", "0016", "--yes", s.host]);
  assert.equal(first.exit, 0, first.text);
  assert.deepEqual((await s.sys("select name from public.migrations order by 1")).map((r) => r.name), FILES.slice(0, 16));
  // ---- 還是 0016 的時候 ----
  const f = await firm(here, 5), p: Record<string, string> = {}, kit = fixtures(s.sys), google = `google-${randomUUID()}`, { me: gone } = await f.person();
  for (const x of ["早就刪了", "早就結案", "刪除", "結案", "撤回", "撤線上", "連結作廢", "不動"]) p[x] = (await f.planned()).candidate;
  await s.sys("update iv.accounts set google_sub = $2 where id = $1", [f.iv.me, google]);
  const notice = (await s.sys("select id from iv.notices where tenant_id = $1", [f.tenant]))[0]!.id as string, { invite } = await kit.link(f.tenant, p["連結作廢"]!, notice);
  const close = (...who: string[]) => as(f.lead, (q) => closeCandidates(q, who.map((x) => p[x]!), []), s.app), remove = (x: string) => as(f.lead, (q) => deleteCandidate(q, p[x]!, "林測試"), s.app);
  await close("早就刪了", "早就結案"); await remove("早就刪了");
  await backup(s.owner, dir);
  assert.equal((await s.sys("select 1 from iv.closings")).length, 2);

  // ---- 原本的更新到最新，之後才做的決定 ----
  const up = await apply(s, ["--yes", s.host]);
  assert.equal(up.exit, 0, up.text);
  await ok(s, ["install"], book); await ok(s, ["journal", "--new"], book);
  await close("刪除", "結案"); await remove("刪除");
  await as(f.lead, (q) => withdrawFor(q, p["撤回"]!, "transcript"), s.app); await as(f.lead, (q) => withdrawFor(q, p["撤線上"]!, "call"), s.app); await as(f.lead, (q) => revokeInvite(q, invite), s.app);
  await as(f.admin, (q) => q("update iv.memberships set active = false where account_id = $1", [gone]), s.app);
  await act(s.sean, "member.unbind", `${f.tenant}/${f.iv.me}`, "ops_unbind($1, $2, $3)", [`${f.tenant}/${f.iv.me}`, false], "customer_request");
  await ok(s, ["journal"], book);
  const was = await sees(s, f), account = async (q: Query) => (await q("select google_sub, unbound_at from iv.accounts where id = $1", [f.iv.me]))[0]!, unbound = await account(s.sys);
  assert.ok(unbound.google_sub === null && unbound.unbound_at instanceof Date);
  assert.ok(readJournal(book)!.facts.some((x) => x.kind === "unbound") && readJournal(book)!.facts.some((x) => keyOf(x) === `deleted:${p["刪除"]}`), "紀錄檔沒有記到，等於沒有測到");

  // ---- 還原到 0016 ----
  const to = await site(w), made = await apply(to, ["--to", "0016", "--yes", to.host]);
  assert.equal(made.exit, 0, made.text);
  if (way === "Neon") {
    await restore(to.owner, dir, async () => {});
    await openNow(to); assert.ok((await reads(to, f)) > 0);
    await ok(to, ["close", "--yes", to.host], book);
  } else await ok(to, ["load", dir], book);
  await shutNow(to, "還原好");
  await no(to, /^schema_old：/m, redoing(to), book);
  const look = await apply(to, []);
  assert.equal(look.exit, 0, look.text);
  for (const x of FILES) assert.equal(look.text.includes(x), x.slice(0, 4) > "0016", x);
  await shutNow(to, "只是看");
  const done = await apply(to, ["--yes", to.host]);
  assert.equal(done.exit, 0, done.text);
  await shutNow(to, "更新好");
  // 沒有補做的話真的會倒退：下面的比對才有意義
  assert.deepEqual((await to.sys("select status from iv.candidates where id in ($1, $2)", [p["刪除"], p["結案"]])).map((r) => r.status), ["active", "active"]);
  assert.equal((await account(to.sys)).google_sub, google);
  await no(to, /^no_redo：/m, ["open", "--yes", to.host], book);
  const said = await ok(to, redoing(to), book);
  assert.match(said, /補做完了/); assert.doesNotMatch(said, /問題/);
  await shutNow(to, "補做好");
  await ok(to, ["open", "--yes", to.host], book);

  const now = await sees(to, f);
  assert.deepEqual([...now].filter((x) => !was.has(x) && !/ consents /.test(x)), [], "看得到的比出事前多");
  assert.deepEqual([...was].filter((x) => !now.has(x) && !/ consents /.test(x)), [], "沒事的也不見了");
  assert.deepEqual((await to.sys("select id from iv.candidates where id in ($1, $2)", [p["刪除"], p["早就刪了"]])), []);
  assert.deepEqual(await account(to.sys), unbound, "解除綁定沒有照原本那一次補上");
  assert.deepEqual(await to.sys("select candidate_id, closed_at from iv.closings where candidate_id is not null order by 1"), await s.sys("select candidate_id, closed_at from iv.closings where candidate_id is not null order by 1"), "結案的時間不一樣");
  // 不必再 install 就能接著記
  await ok(to, ["journal"], book);
  assert.equal(readJournal(book)!.damaged, false);
  await no(s, /^database_went_back：/m, ["journal"], book);
});
