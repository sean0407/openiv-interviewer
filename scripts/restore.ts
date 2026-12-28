// 還原之後：先關起來、補做備份之後的決定、確認過才開放。步驟與總表見 tests/ops/RESTORE.md。
// 只在營運人員自己的電腦執行，網站不能引用。印出來的只有代碼、編號、時間與筆數。
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { remote, type Db, type Query } from "../core/db.ts";
import { backup, restore } from "./restore-copy.ts";
import { appendRestored, journal, readJournal, type Fact, type Journal, type Mark } from "./restore-journal.ts";

const HELP = `用法：node scripts/restore.ts <指令>
平常
  install　　　　　　　裝上紀錄要用的東西（每個資料庫一次）
  journal [--new]　　　把新的決定補進紀錄檔；--new 只在第一次用
  backup <新資料夾>　　另存一份邏輯備份
出事時，照順序
  stop　　　　　　　　 停掉還連得上的舊資料庫，一分鐘後再 journal 一次
  load <備份資料夾>　　還原到空的資料庫，完成後是關著的
  close　　　　　　　　Neon 還原出來的分支，先關起來
  redo --stopped <網站停止寫入的時間，例如 2027-03-03T14:05+08:00>
  status
  open --yes　　　　　 沒有問題才開得了（stop 之後沒有還原，也用這個恢復）；有問題的要加 --confirm --reason "…"
JOURNAL_FILE 是紀錄檔；journal 用 JOURNAL_DATABASE_URL，其他用 RESTORE_DATABASE_URL（資料庫擁有者）。
理由會留在紀錄：不要寫人名、電話、Email 或統編。`;

export const SAY: Record<string, string> = {
  journal_missing: "找不到紀錄檔：不知道備份之後誰刪過資料、撤回過同意",
  journal_damaged: "紀錄檔壞了：只補做壞掉以前的，後面的不知道",
  journal_gap: "紀錄檔沒有記到網站停止的時候：中間那一段不知道",
  journal_other: "紀錄檔和這個資料庫對不起來，可能是別的網站的",
  no_admin: "這家公司補做後沒有管理員",
  refund_by_hand: "這張訂單退過款，但資料庫裡不是已付款，或場次不夠收回：要到綠界核對",
  journal_exists: "紀錄檔已經在了，不能加 --new", journal_busy: "另一個 journal 正在執行",
  site_closed: "這個資料庫正在還原、還沒開放，不能記", database_went_back: "資料庫比紀錄檔舊，可能還原過卻沒有補做。先不要記，也不要換新檔",
  journal_refused: "資料庫給的內容不像編號，不寫進紀錄檔", not_closed: "這個資料庫沒有關著，不能補做；先 close",
  no_redo: "還沒有補做，不能開放", has_problems: "還有問題沒有確認，不能開放。確認過才加 --confirm --reason",
  bad_reason: "理由要 1 到 300 個字，不能有 Email 或 8 碼以上的號碼", bad_time: "時間要含日期、時間與時區，而且不能是未來",
  not_installed: "還沒有 install", wrong_login: "連線帳號的權限不對"
};
const fail = (code: string): never => { throw new Error(code); };
const LOGINS = "iv_app, iv_pay, iv_job";
const CLOSED = "select not (has_schema_privilege('iv_app', 'iv', 'usage') or has_schema_privilege('iv_pay', 'iv', 'usage') or has_schema_privilege('iv_job', 'iv', 'usage')) as yes";

export const install = async (q: Query): Promise<void> => { await q(readFileSync(new URL("./restore.sql", import.meta.url), "utf8")); };
const note = (q: Query, action: string, detail: object = {}, reason: string | null = null) => q("insert into iv_restore.log (action, detail, reason) values ($1, $2::jsonb, $3)", [action, JSON.stringify(detail), reason]);

/** 關起來：網站、收款與排程的帳號什麼都讀不到，誰把網址換過來都一樣。兩個停止開關也一起停。營運指令照常可以用。 */
export const shut = (q: Query) => lock(q, "close");
/** 停掉出事的那一個：一樣關起來，但還可以再記最後一次。已經在還原的不能改成這一種。 */
export async function halt(q: Query): Promise<string> {
  await install(q);
  if ((await q(CLOSED))[0]!.yes && (await latest(q)) !== "stop") fail("site_closed");
  await lock(q, "stop");
  return (await q("select iv_restore.utc(clock_timestamp()) as at"))[0]!.at;
}
const latest = async (q: Query) => (await q("select action from iv_restore.log order by id desc limit 1"))[0]?.action as string | undefined;
async function lock(q: Query, action: "stop" | "close"): Promise<void> {
  await install(q);
  await q("set local role iv_owner");
  await q(`revoke usage on schema iv from ${LOGINS}`);
  await q("insert into iv.ops_switches (name, stopped, changed_at, changed_by) values ('ai', true, now(), 'restore'), ('signup', true, now(), 'restore') on conflict (name) do update set stopped = true, changed_at = now(), changed_by = 'restore'");
  await q("reset role");
  if (!(await q(CLOSED))[0]!.yes) fail("wrong_login");
  await note(q, action);
}

export type Redone = { problems: { code: string; id?: string }[]; done: Record<string, number>; covered: string | null };
/** 網站停止後要再等這麼久才記，正在做的那幾筆才都提交了。 */
const SETTLE = 60_000;

/** 補做。只會收緊，不會放寬；重複執行沒有影響。紀錄缺了一段時，能做的照做，並把所有應徵者連結作廢。 */
export async function redo(on: Db, file: string, stopped: Date): Promise<Redone> {
  const j = readJournal(file), problems: Redone["problems"] = [];
  const out = await on.tx(async (q) => {
    if (!(await q("select to_regclass('iv_restore.log') is not null as ok"))[0]!.ok) fail("not_installed");
    const { now } = (await q("select now()"))[0]!;
    if (Number.isNaN(stopped.getTime()) || stopped > now) fail("bad_time");
    await q("select pg_advisory_xact_lock(hashtext('iv_restore.redo'))");
    if (!(await q(CLOSED))[0]!.yes || (await latest(q)) === "stop") fail("not_closed");
    if (!j) problems.push({ code: "journal_missing" });
    else {
      if (j.damaged) problems.push({ code: "journal_damaged" });
      if (!j.covered || Date.parse(j.covered) < stopped.getTime() + SETTLE) problems.push({ code: "journal_gap" });
      if (!(await q("select iv_restore.known($1::jsonb) as ok", [JSON.stringify([...new Map(j.marks.map((x) => [x.audit + x.audit_at, x])).values()])]))[0]!.ok) problems.push({ code: "journal_other" });
    }
    const done = await apply(q, j?.facts ?? [], problems, problems.length > 0);
    const r: Redone = { problems, done, covered: j?.covered ?? null };
    await note(q, "redo", { ...r, stopped: stopped.toISOString() });
    return { r, mark: (await q("select audit, audit_at, now from iv_restore.mark()"))[0] as Mark & { now: string } };
  });
  // 之後的紀錄從還原好的資料庫接著記。這一步沒成功就再執行一次 redo；沒做的話 journal 會拒絕，不會默默記錯
  if (j && !j.damaged && !out.r.problems.some((x) => x.code === "journal_other")) appendRestored(file, j, out.mark);
  return out.r;
}

async function apply(q: Query, facts: Fact[], problems: Redone["problems"], unsure: boolean): Promise<Record<string, number>> {
  const done: Record<string, number> = {};
  const of = (kind: string) => JSON.stringify(facts.filter((x) => x.kind === kind).map((x) => { const [a, b, c] = x.id.split(":"); return { a, b, c, at: x.at }; }));
  const run = async (kind: string, sql: string) => { const n = (await q(sql, [of(kind)])).length; if (n) done[kind] = n; };
  const W = "jsonb_to_recordset($1::jsonb) w (a text, b text, c text, at timestamptz)";
  // 這三個觸發器擋的是「最後一位管理員／負責人」與「不是自己公司」；已經做過的決定一定要補上，缺了人再列出來。做完馬上打開
  const guards = [["memberships", "keep_admin"], ["job_members", "keep_lead"], ["job_members", "check_job_member"]];
  for (const [t, g] of guards) await q(`alter table iv.${t} disable trigger ${g}`);

  await run("deleted", `delete from iv.candidates c using ${W} where c.id::text = w.a returning 1`);
  // 結案：用原本的時間，30 天不會重新算。先寫結案紀錄，下面撤回留用時才更新得到
  await q(`update iv.interviews i set status = 'ended', ended_at = coalesce(i.ended_at, greatest(w.at, i.started_at)) from ${W}, iv.candidates c where c.id::text = w.a and c.status = 'active' and i.candidate_id = c.id and i.status <> 'ended'`, [of("closed")]);
  await q(`insert into iv.closings (tenant_id, job_id, candidate_id, closed_at, keep_at, exported_at) select c.tenant_id, c.job_id, c.id, w.at, iv.keep_time(c.id), iv.last_export(c.id) from ${W} join iv.candidates c on c.id::text = w.a where c.status = 'active'
    on conflict (candidate_id) do update set closed_at = excluded.closed_at, keep_at = excluded.keep_at, reminded_at = null, disabled_at = null`, [of("closed")]);
  await run("closed", `update iv.candidates c set status = 'closed' from ${W} where c.id::text = w.a and c.status = 'active' returning 1`);
  await q(`update iv.closings k set disabled_at = coalesce(k.disabled_at, w.at), reminded_at = coalesce(k.reminded_at, w.at) from ${W} where k.candidate_id::text = w.a`, [of("disabled")]);
  await run("disabled", `update iv.candidates c set status = 'disabled' from ${W} where c.id::text = w.a and c.status <> 'disabled' returning 1`);
  // 照上一次同意時看到的告知記；這個資料庫裡本來就不算數的不用再記
  await run("withdrawn", `insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id)
    select c.tenant_id, c.candidate_id, c.item, false, c.notice_id from (select distinct on (candidate_id, item) * from iv.consents order by candidate_id, item, seq desc) c
      join ${W} on w.a = c.candidate_id::text and w.b = c.item where c.granted returning 1`);
  await run("invite", `update iv.invites i set revoked_at = w.at from ${W} where i.id::text = w.a and i.revoked_at is null returning 1`);
  // 備份之後才提出的要求，內容沒有了：補一筆還沒處理的，讓公司去問本人。已經處理過的也補，因為處理的結果一起倒退了
  await run("request", `insert into iv.requests (id, tenant_id, candidate_id, kind, body) select w.a::uuid, c.tenant_id, c.id, w.c, '資料庫還原過，這項要求原本的內容沒有留下，請向本人確認。' from ${W} join iv.candidates c on c.id::text = w.b
    where not exists (select 1 from iv.requests r where r.id::text = w.a) on conflict do nothing returning 1`);
  await run("company", `update iv.tenants t set status = 'suspended' from ${W} where t.id::text = w.a and t.status <> 'suspended' returning 1`);
  const member = "m.tenant_id::text = w.a and m.account_id::text = w.b";
  await run("member_ops", `update iv.memberships m set ops_was_active = m.active, active = false from ${W} where ${member} and m.ops_was_active is null returning 1`);
  await run("member", `update iv.memberships m set active = false, ops_was_active = case when m.ops_was_active is not null then false end from ${W} where ${member} and (m.active or m.ops_was_active) returning 1`);
  await run("not_admin", `update iv.memberships m set is_admin = false from ${W} where ${member} and m.is_admin returning 1`);
  await run("not_hire", `update iv.memberships m set can_hire = false from ${W} where ${member} and m.can_hire returning 1`);
  await run("job", `delete from iv.job_members m using ${W} where m.job_id::text = w.a and m.account_id::text = w.b returning 1`);
  await run("not_lead", `update iv.job_members m set lead = false from ${W} where m.job_id::text = w.a and m.account_id::text = w.b and m.lead returning 1`);
  await run("assignment", `delete from iv.assignments m using ${W} where m.candidate_id::text = w.a and m.account_id::text = w.b returning 1`);
  for (const [t, g] of guards) await q(`alter table iv.${t} enable trigger ${g}`);

  // 登入的電腦一律登出，不看紀錄：重新登入一次就好，不必賭有沒有漏
  const devices = await q("update iv.devices set revoked_at = now() where revoked_at is null returning 1");
  if (devices.length) done.device = devices.length;
  if (unsure) { const links = await q("update iv.invites set revoked_at = now() where revoked_at is null returning 1"); if (links.length) done.invite = (done.invite ?? 0) + links.length; }

  await refunds(q, facts, problems, done);
  const touched = JSON.stringify(facts.filter((x) => ["member", "member_ops", "not_admin"].includes(x.kind)).map((x) => x.id.split(":")[0]));
  for (const t of await q("select t.id::text as id from iv.tenants t where t.status = 'active' and t.id::text in (select jsonb_array_elements_text($1::jsonb)) and not exists (select 1 from iv.memberships m where m.tenant_id = t.id and m.is_admin and m.active) order by 1", [touched])) problems.push({ code: "no_admin", id: t.id });
  return done;
}

/** 這裡不碰綠界。退完的直接記成退完；還在退的排回佇列，排程會先問綠界退了沒，才決定要不要送。 */
async function refunds(q: Query, facts: Fact[], problems: Redone["problems"], done: Record<string, number>) {
  for (const x of facts.filter((y) => y.kind === "refunded" || y.kind === "refunding")) {
    const [t] = await q("select tenant_id from iv.pay_orders where trade_no = $1", [x.id]);
    if (t) await q("select 1 from iv.tenants where id = $1 for no key update", [t.tenant_id]);
    const [o] = await q(`select o.*, iv.balance(o.tenant_id) - iv.pending(o.tenant_id) >= o.credits and exists (select 1 from iv.quota_ledger l where l.order_id = o.id and l.kind = 'purchase') as enough
      from iv.pay_orders o where o.trade_no = $1 for no key update of o`, [x.id]);
    if (o?.status === "refunded" || o?.status === x.kind) continue;
    if (!o || !(o.status === "refunding" || (o.status === "paid" && o.enough))) { problems.push({ code: "refund_by_hand", id: x.id }); continue; }
    if (o.status === "paid") {
      await q("update iv.pay_orders set status = 'refunding', refund_at = $2::timestamptz, auth_bad_at = null, tries = tries + 1, tried_at = null where id = $1", [o.id, x.at]);
      await q("insert into iv.quota_ledger (tenant_id, kind, amount, order_id) values ($1, 'refund', $2, $3)", [o.tenant_id, -o.credits, o.id]);
    }
    if (x.kind === "refunded") {
      await q("select iv.pay_note($1, 'refunded', '還原後照紀錄補記', now())", [o.id]);
      await q("select iv.pay_refunded($1, $2::timestamptz)", [o.id, x.at]);
    }
    done[x.kind] = (done[x.kind] ?? 0) + 1;
  }
}

export async function status(q: Query): Promise<{ closed: boolean; redo: (Redone & { stopped: string }) | null }> {
  if (!(await q("select to_regclass('iv_restore.log') is not null as ok"))[0]!.ok) fail("not_installed");
  const [r] = await q("select detail from iv_restore.log where action = 'redo' and id > (select coalesce(max(id), 0) from iv_restore.log where action in ('stop', 'close')) order by id desc limit 1");
  return { closed: (await q(CLOSED))[0]!.yes, redo: r?.detail ?? null };
}
/** 開放。沒有補做過一律不行；補做時有問題的，要有人確認並寫理由。 */
export async function open(on: Db, reason: string | null): Promise<void> {
  if (reason !== null && (!reason.trim() || reason.length > 300 || /[@＠]|(\p{Nd}[^\p{Nd}\p{Script=Han}]*){8}/u.test(reason))) fail("bad_reason");
  await on.tx(async (q) => {
    // 和 redo 排隊：不會在補做到一半時，看著上一次的結果開放
    await q("select pg_advisory_xact_lock(hashtext('iv_restore.redo'))");
    const s = await status(q);
    // 只是停掉、沒有還原的：資料沒有倒退，不必補做
    const only = (await latest(q)) === "stop";
    if (!only && !s.redo) fail("no_redo");
    if (!only && s.redo!.problems.length && reason === null) fail("has_problems");
    await q("set local role iv_owner");
    await q(`grant usage on schema iv to ${LOGINS}`);
    await q("reset role");
    await note(q, "open", { problems: s.redo?.problems ?? [] }, reason);
  });
}

async function connect(name: string, group: "iv_owner" | "iv_journal"): Promise<Db> {
  const raw = process.env[name]?.trim();
  if (!raw) throw new Error(`${name} is missing`);
  const { default: postgres } = await import("postgres"), { url, ssl } = remote(raw);
  const json = { to: 114, from: [114, 3802], serialize: (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)), parse: (v: string) => JSON.parse(v) as unknown };
  const sql = postgres(url, { ssl, prepare: false, max: 1, onnotice: () => {}, types: { json } });
  const [r] = await sql`select rolinherit, array(select g.rolname::text from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid) as groups from pg_roles r where rolname = session_user`;
  // 記紀錄的帳號會放在排程的電腦上，只能是最小的那一種
  if (!(group === "iv_journal" ? !r!.rolinherit && r!.groups.join() === group : r!.groups.includes(group))) { await sql.end(); fail("wrong_login"); }
  return {
    tx: (run) => sql.begin(async (t) => { if (group === "iv_journal") await t.unsafe("set local role iv_journal"); return run(async (text, params) => [...(await t.unsafe(text, (params ?? []) as any[]))]); }) as Promise<any>,
    end: () => sql.end()
  };
}

const spoken = (r: Redone) => [`紀錄記到：${r.covered ?? "沒有"}`, `補做：${Object.entries(r.done).map(([k, n]) => `${k} ${n}`).join("、") || "沒有要補的"}`, ...r.problems.map((p) => `問題 ${p.code}${p.id ? ` ${p.id}` : ""}：${SAY[p.code]}`)];
/** 結束碼：0 做完了，1 沒做成或還有問題，2 指令打錯（不連資料庫）。 */
export async function main(args: string[], say: (line: string) => void, link = connect): Promise<number> {
  const [what, ...rest] = args, flags = new Map<string, string | true>(), plain: string[] = [];
  const takes: Record<string, string[]> = { install: [], stop: [], journal: ["--new"], backup: [], load: [], close: [], redo: ["--stopped"], status: [], open: ["--yes", "--confirm", "--reason"] };
  const wrong = () => { say(HELP); return 2; };
  if (!what || !Object.hasOwn(takes, what)) return wrong();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("-")) { plain.push(a); continue; }
    if (!takes[what]!.includes(a) || flags.has(a)) return wrong();
    const value = a === "--stopped" || a === "--reason" ? rest[++i] : true;
    if (value === undefined || (typeof value === "string" && value.startsWith("--"))) return wrong();
    flags.set(a, value);
  }
  const when = flags.get("--stopped"), reason = flags.get("--reason"), file = process.env.JOURNAL_FILE?.trim() ?? "";
  if (plain.length !== (what === "backup" || what === "load" ? 1 : 0)) return wrong();
  if (what === "redo" && !(typeof when === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,6})?)?(Z|[+-]\d\d:\d\d)$/.test(when))) return wrong();
  if (what === "open" && (!flags.has("--yes") || flags.has("--confirm") !== (typeof reason === "string"))) return wrong();
  let on: Db | undefined;
  try {
    if ((what === "journal" || what === "redo") && !file) throw new Error("JOURNAL_FILE is missing");
    on = await link(what === "journal" ? "JOURNAL_DATABASE_URL" : "RESTORE_DATABASE_URL", what === "journal" ? "iv_journal" : "iv_owner");
    switch (what) {
      case "install": await on.tx(install); say("裝好了"); return 0;
      case "journal": { const r = await journal(on, file, flags.has("--new")); say(`記到 ${r.covered}，新增 ${r.added} 筆`); return 0; }
      case "backup": say(`備份時間 ${(await backup(on, plain[0]!)).at}`); return 0;
      case "load": say(`還原到 ${(await restore(on, plain[0]!, shut)).at}，現在是關著的，下一步 redo`); return 0;
      case "stop": say(`停止時間 ${await on.tx(halt)}。過一分鐘再執行 journal；這個時間給 redo --stopped 用`); return 0;
      case "close": await on.tx(shut); say("關起來了，下一步 redo"); return 0;
      case "redo": { const r = await redo(on, file, new Date(when as string)); spoken(r).forEach(say); return r.problems.length ? 1 : 0; }
      case "status": { const s = await on.tx(status); say(s.closed ? "關著" : "開放中"); if (s.redo) spoken(s.redo).forEach(say); return 0; }
      default: await open(on, typeof reason === "string" ? reason : null); say("開放了。AI 與登記還是停止的，用 scripts/ops.ts 恢復"); return 0;
    }
  } catch (e) {
    // 資料庫與檔案的錯誤內容可能帶到資料，只印認得的
    const text = String((e as Error)?.message), code = (e as { code?: unknown })?.code;
    say(/^(backup file is damaged|the schema |the database is not empty|restored rows differ|tables refer)/.test(text) ? text : SAY[text] ? `${text}：${SAY[text]}` : / is missing$/.test(text) && !code ? text : `沒有做成（${typeof code === "string" && /^[A-Z0-9_]{1,30}$/.test(code) ? code : "unknown"}）`);
    return 1;
  } finally { await on?.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), console.log);
