// 還原之後：先關起來、補做備份之後的決定、確認過才開放。步驟與總表見 tests/ops/RESTORE.md。
// 只在營運人員自己的電腦執行，網站不能引用。印出來的只有代碼、編號、時間與筆數。
import { readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { remote, type Db, type Query } from "../core/db.ts";
import { applied, backup, restore } from "./restore-copy.ts";
import { bookOf, GONE, journal, keyOf, LEAVE, lock as hold, money, MONEY, readJournal, SETUP, SETUP_HASH, split, writable, writeRestored, type Fact, type Gap, type How, type Journal, type Mark } from "./restore-journal.ts";

/** decide 與 open 的理由，和 restore.sql 的 log_reason_check 一樣。 */
export const REASON: Record<string, string> = { verified: "核對過", our_error: "誤操作", customer_request: "本人或客戶要求", security: "資安問題", legal: "法律要求", later: "開放後再處理", other: "其他" };
const HELP = `用法：node scripts/restore.ts <指令>
平常
  install　　　　　　　裝上紀錄要用的東西（每個資料庫一次）
  journal [--new]　　　把新的決定補進紀錄檔；--new 只在第一次用
  journal --resume　　 最後一行沒寫完：封存舊檔後接著記
  journal --restart　　中間壞了或接不上：封存舊檔、開新檔，加 --yes 才做
  backup <新資料夾>　　另存一份邏輯備份
出事時，照順序
  stop　　　　　　　　 停掉還連得上的舊資料庫，一分鐘後再 journal 一次
  load <備份資料夾>　　還原到空的資料庫，完成後是關著的
  close --yes <主機名>　　Neon 還原出來的分支，先關起來；只打 close 會說要關的是哪一個
  redo --stopped <網站停止寫入的時間> --damaged <開始壞的時間｜none>　　列出會補做什麼；加 --yes <主機名> 才做
  decide yes｜no <項目>… --reason <代碼>　　redo 列出要決定的，做或不做
  status
  open --yes <主機名>　　沒有問題才開得了（stop 之後沒有還原，也用這個恢復）；有問題的要加 --confirm --reason <代碼>
JOURNAL_FILE 是紀錄檔，journal、redo、decide、open 都要；journal 用 JOURNAL_DATABASE_URL，其他用 RESTORE_DATABASE_URL（資料庫擁有者）。
刪過公司的，redo 要有 LEAVE_MARK_KEY（和網站同一把），不然同一個統編回來會再送一次試用。
時間要含日期與時區，例如 2027-03-03T14:05+08:00。none 是資料庫毀損、沒有任何誤操作。
主機名是 RESTORE_DATABASE_URL 連到的那一個，自己打一次；有沒有 -pooler 都可以。
理由只能用代碼，不能寫文字：${Object.entries(REASON).map(([x, text]) => `${x}（${text}）`).join("、")}`;

export const SAY: Record<string, string> = {
  journal_missing: "找不到紀錄檔：不知道備份之後誰刪過資料、撤回過同意",
  journal_damaged: "紀錄檔壞了：只認得壞掉以前的，後面的不知道。要換新檔用 journal --restart", journal_torn: "紀錄檔最後一行沒寫完，前面的都還對。用 journal --resume 封存舊檔後接著記",
  journal_apart: "資料庫補做並開放過，但這個紀錄檔接不上。用 journal --restart 封存舊檔、開新檔", journal_fine: "紀錄檔不需要這樣修",
  journal_replaced: "紀錄檔在還原到的時間或開始壞之後換過：那之前被放寬掉的停用、停權、撤回，新檔裡沒有。拿封存的舊檔核對",
  journal_unread: "換檔時舊檔有一段讀不到，裡面可能還有更早換過檔的地方或別的決定。拿封存的舊檔核對",
  journal_readonly: "紀錄檔或它的資料夾不能寫，什麼都沒做。封存的舊檔是唯讀：複製一份，chmod u+w 之後再指過去",
  journal_gap: "紀錄檔沒有記到網站停止的時候：中間那一段不知道",
  journal_other: "紀錄檔和這個資料庫對不起來，可能是別的網站的",
  refund_gone: "這張訂單退過款，但資料庫裡沒有這張：到綠界確認錢退了就不用處理",
  no_admin: "這家公司補做後沒有管理員",
  refund_by_hand: "這張訂單退過款，但資料庫裡不是已付款、場次不夠收回，後來又說不退了，或看不出人說沒退的是哪一次：到綠界核對後用 scripts/ops.ts settle-refund；已經刪掉的公司沒有場次可以收回，已付款的用 settle-refund … refunded-kept；資料庫裡還在退的用 close-refund",
  leave_left: "這家公司早就刪完了，這裡卻刪不掉。沒刪完不能開放，寫理由也不行：找出原因再 redo 一次",
  leave_gap: "這家公司在等待刪除，但有一段沒有記到：那段時間可能取消了，也可能已經刪完。先問這家公司，問到之前不要重開 /leave/sweep",
  leave_mark: "沒有 LEAVE_MARK_KEY，這家公司的統編沒有留下比對值，之後同一個統編回來會再送一次試用。設好和網站同一把再從還原那一步重來，或確認過就算了",
  gone_by_hand: "公司刪除之後收到過這筆錢，但資料庫裡沒有這張訂單，或狀態對不起來：到綠界後台核對，由人決定退款或開發票",
  tax_by_hand: "備份之後對這家公司做過的統編指令，紀錄檔不記號碼與 Email：redo --yes 之後，照工單用 scripts/ops.ts tax-release（release）或 tax-set（set）原樣重做，理由 restored，照這裡列的順序一行一行做，每一次加上 stuck 列出來的 --redo 編號，再 redo 一次。做完之前不能恢復註冊，這家公司也不能刪",
  not_booked: "紀錄檔裡沒有這一次補做（可能提交後、換上紀錄檔之前斷電），或 JOURNAL_FILE 沒有設、指到別的檔。同一行 redo --yes 再執行一次，再開放",
  journal_exists: "紀錄檔已經在了，不能加 --new", journal_busy: "另一個 journal 正在執行，或紀錄檔剛剛變了，再執行一次",
  site_closed: "這個資料庫正在還原、還沒開放，不能記", database_went_back: "資料庫比紀錄檔舊，可能還原過卻沒有補做。先不要記，也不要換新檔",
  journal_refused: "資料庫給的內容不像編號，不寫進紀錄檔", not_closed: "這個資料庫沒有關著，不能補做；先 close",
  undecided: "還有沒決定的，什麼都沒做。每一項用 decide yes 或 decide no 決定，再執行一次",
  bad_item: "項目要照 redo 列出來的寫，而且紀錄檔裡要有；退款、刪除後收到的錢與統編的指令不能選，公司取消刪除一定照做，缺口只能 decide yes", separate_reason: "撤回同意與應徵者的要求要另外寫理由，不能和其他項目一起；紀錄檔的缺口一次只能確認一個",
  already_redone: "已經補做了，不能改成不做。要從還原那一步重新來", damaged_changed: "和上一次補做的 --damaged 不一樣，要從還原那一步重新來",
  bad_damaged: "開始壞的時間不能晚於網站停止的時間", restored_late: "還原到的時間晚於開始壞的時間，壞掉的也一起還原了。要還原到更早",
  stopped_far: "最後一次紀錄和 --stopped 差超過一次補記的間隔，先核對時間有沒有打錯。真的是這樣才加 --stopped-ok",
  wrong_host: "打的主機名和實際連到的不一樣，什麼都沒做。先看上面印的是不是你要的那一個",
  schema_old: "這個資料庫是舊版，還有 db/ 的檔沒有套用，什麼都沒做。先用 scripts/migrate.ts 更新（不會打開），再執行一次",
  no_redo: "還沒有補做，或決定之後還沒有再補做，不能開放", has_problems: "還有問題沒有確認，不能開放。確認過才加 --confirm --reason",
  bad_reason: "理由只能用固定的代碼，不能寫文字；有哪些看說明", bad_time: "時間要含日期、時間與時區，而且不能是未來",
  old_install: "資料庫裡裝的紀錄工具和這一版程式不一樣，可能會漏記，所以什麼都沒記。用這一版再執行一次 node scripts/restore.ts install，再 journal，漏掉的會補上", not_installed: "還沒有 install", wrong_login: "連線帳號的權限不對"
};
const fail = (code: string): never => { throw new Error(code); };
const LOGINS = "iv_app, iv_pay, iv_job";
const CLOSED = "select not (has_schema_privilege('iv_app', 'iv', 'usage') or has_schema_privilege('iv_pay', 'iv', 'usage') or has_schema_privilege('iv_job', 'iv', 'usage')) as yes";

export const install = async (q: Query): Promise<void> => { await q(SETUP); await q(`comment on schema iv_restore is '${SETUP_HASH}'`); };
/**
 * 不管資料庫多舊都裝得上（從 0011 起）：關起來不能因為它舊就失敗。函式先不檢查用到的東西，再照平常的方式裝一次；裝得成才算裝好，不然 journal 照樣說 old_install。
 * 錯要在資料庫裡接住：連線那一邊有查詢失敗過，整筆交易就會取消。
 */
async function loose(q: Query): Promise<boolean> {
  await q("set local check_function_bodies = off");
  await q(SETUP);
  await q("comment on schema iv_restore is null");
  await q("set local check_function_bodies = on");
  await q(`do $iv_loose$ begin execute $iv_setup$${SETUP}$iv_setup$; comment on schema iv_restore is '${SETUP_HASH}';
    exception when undefined_column or undefined_table or undefined_function or undefined_object then null; end $iv_loose$`);
  return (await q("select obj_description(to_regnamespace('iv_restore'), 'pg_namespace') as v"))[0]!.v === SETUP_HASH;
}
/** 補做與開放之前：資料庫要和程式同一版。db/ 有檔沒套用，或紀錄函式用到的東西不齊，都是舊的。順便把還原回來的舊紀錄函式換新。 */
async function current(q: Query): Promise<void> {
  const had = await applied(q), files = readdirSync(new URL("../db", import.meta.url)).filter((f) => f.endsWith(".sql"));
  if ((had && files.some((f) => !had.includes(f))) || !(await loose(q))) fail("schema_old");
}
const note = (q: Query, action: string, detail: object = {}, reason: string | null = null) => q("insert into iv_restore.log (action, detail, reason) values ($1, $2::jsonb, $3)", [action, JSON.stringify(detail), reason]);

/** 關起來：網站、收款與排程的帳號什麼都讀不到，誰把網址換過來都一樣。兩個停止開關也一起停。營運指令照常可以用。 */
export const shut = (q: Query) => lock(q, "close");
/** 停掉出事的那一個：一樣關起來，但還可以再記最後一次。已經在還原的不能改成這一種。 */
export async function halt(q: Query): Promise<string> {
  await loose(q);
  if ((await q(CLOSED))[0]!.yes && (await latest(q)) !== "stop") fail("site_closed");
  await lock(q, "stop");
  return (await q("select iv_restore.utc(clock_timestamp()) as at"))[0]!.at;
}
const latest = async (q: Query) => (await q("select action from iv_restore.log order by id desc limit 1"))[0]?.action as string | undefined;
async function lock(q: Query, action: "stop" | "close"): Promise<void> {
  await loose(q);
  await q("set local role iv_owner");
  await q(`revoke usage on schema iv from ${LOGINS}`);
  await q("insert into iv.ops_switches (name, stopped, changed_at, changed_by) values ('ai', true, now(), 'restore'), ('signup', true, now(), 'restore') on conflict (name) do update set stopped = true, changed_at = now(), changed_by = 'restore'");
  await q("reset role");
  if (!(await q(CLOSED))[0]!.yes) fail("wrong_login");
  await note(q, action);
}

/** 平常多久記一次。改了要一起改 RESTORE.md。 */
const EVERY = 5 * 60_000;
/** 網站停止後要再等這麼久才記，正在做的那幾筆才都提交了。 */
const SETTLE = 60_000;
/** 上一次開放之後的才算這一次的。 */
const THIS = "id > (select coalesce(max(id), 0) from iv_restore.log where action = 'open')";
/** 應徵者自己的意思：預設照做。 */
const AUTO = ["withdrawn", "request", "leave_canceled"];
/** 錢已經動了，不能選；統編的指令一定要重做，也不能選。 */
const FIXED = [...MONEY, ...GONE, "tax_op"];
/** 換過紀錄檔的地方，也要有人一個一個確認；舊檔有一段讀不到的，那一段另外確認。 */
const gapsOf = (g: Gap): Fact[] => [g.at, ...(g.unread ? [`${g.at}:unread`] : [])].map((id) => ({ kind: "gap", id, at: g.at, seen: null }));
const fine = (reason: string) => { if (!Object.hasOwn(REASON, reason)) fail("bad_reason"); };

type Item = Fact & { undone?: boolean };
export type Redone = {
  /** state：刪不掉的原因，只有資料庫的代碼；tax_by_hand 是哪一種指令 */
  problems: { code: string; id?: string; state?: string }[]; done: Record<string, number>; covered: string | null;
  /** 還要有人決定的。early：開始壞之前就決定的，不能選不做 */
  todo: (Item & { early?: boolean })[];
  /** 開始壞之後的：沒有人說不做，所以會照做的；決定不做的；放寬不採信的 */
  auto: Item[]; off: Item[]; ignored: Item[];
  /** 最後一次紀錄比 stopped 晚幾毫秒 */
  apart: number | null;
  /** 不知道發生過什麼的那一段；沒有是 null */
  window: { from: string | null; to: string } | null;
  gaps: { at: string; from: string | null; why: string }[]; applied: boolean;
};
/** key 是 LEAVE_MARK_KEY：刪過的公司要用它留下統編的比對值。 */
export type Asked = { stopped: Date; damaged: Date | null; yes?: boolean; far?: boolean; key?: string | null };

/** 要做或不做，寫進紀錄。只收紀錄檔裡真的有的項目：打錯的話，那一項會被當成沒有決定。 */
export async function decide(on: Db, file: string, how: "yes" | "no", items: string[], reason: string): Promise<void> {
  fine(reason);
  const j = readJournal(file) ?? fail("journal_missing"), has = new Set([...j.changes.filter((x) => x.on), ...j.gaps.flatMap(gapsOf)].map(keyOf)), kind = (x: string) => x.slice(0, x.indexOf(":"));
  if (!items.length || items.some((x) => !has.has(x) || FIXED.includes(kind(x)) || (how === "no" && ["gap", "leave_canceled"].includes(kind(x))))) fail("bad_item");
  if (items.length > 1 && items.some((x) => kind(x) === "gap")) fail("separate_reason");
  if (how === "no" && new Set(items.map((x) => AUTO.includes(kind(x)))).size > 1) fail("separate_reason");
  await on.tx(async (q) => {
    await ready(q);
    if (how === "no" && (await q(`select 1 from iv_restore.log where action = 'redo' and ${THIS} limit 1`)).length) fail("already_redone");
    await note(q, "decide", { how, items }, reason);
  });
}
/** 同一次刪除公司的要求只留最後的結果：取消了就是取消，刪完（或開始刪）了就不用再補等待。三種的編號一樣。 */
function leaving<T extends Fact>(mine: T[], all: Fact[]): T[] {
  const has = (kind: string, id: string) => all.some((x) => x.kind === kind && x.id === id);
  return mine.filter((x) => !(x.kind !== "leave_canceled" && LEAVE.includes(x.kind) && has("leave_canceled", x.id)) && !(x.kind === "leave_asked" && has("leave_deleted", x.id)));
}
/** 和別的補做排隊，而且要是關著的。 */
async function ready(q: Query) {
  if (!(await q("select to_regclass('iv_restore.log') is not null as ok"))[0]!.ok) fail("not_installed");
  await q("select pg_advisory_xact_lock(hashtext('iv_restore.redo'))");
  if (!(await q(CLOSED))[0]!.yes || (await latest(q)) === "stop") fail("not_closed");
}

/**
 * 補做。只會收緊，不會放寬；重複執行沒有影響。紀錄缺了一段時，能做的照做，並把所有應徵者連結作廢。
 * 沒有 yes、或還有沒決定的：在交易裡真的做一次，再全部取消，只回傳會怎樣。
 */
export async function redo(on: Db, file: string, asked: Asked): Promise<Redone> {
  if ([asked.stopped, asked.damaged].some((x) => x && Number.isNaN(x.getTime()))) fail("bad_time");
  if (asked.damaged && asked.damaged > asked.stopped) fail("bad_damaged");
  const j = readJournal(file);
  if (!asked.yes || !j || j.damaged) return again(on, file, j, asked);
  // 要寫回去的：占住紀錄檔再讀一次，換上去之後才放開
  writable(file);
  const free = hold(file);
  try { return await again(on, file, readJournal(file), asked); } finally { free(); }
}
async function again(on: Db, file: string, j: Journal | null, { stopped, damaged, yes = false, far = false, key = null }: Asked): Promise<Redone> {
  const problems: Redone["problems"] = [], told = j ? split(j, damaged) : { sure: [], ask: [], ignored: [] };
  // 錢與統編的指令另外算，見 refunds()、gone() 與 taxes()
  const [sure, ask, ignored] = [told.sure, told.ask as Item[], told.ignored].map((a) => leaving(a.filter((x) => !FIXED.includes(x.kind)), [...told.sure, ...told.ask])) as [Fact[], Item[], Fact[]];
  const UNDO = new Error("undo"), since = damaged?.toISOString() ?? null;
  let r!: Redone, kept: Fact[] = [], book: ReturnType<typeof writeRestored> | undefined;
  try {
    await on.tx(async (q) => {
      await ready(q);
      await current(q);
      const [{ now, at }] = (await q("select iv_restore.utc(now()) as now, now() as at")) as [{ now: string; at: Date }];
      if (stopped > at) fail("bad_time");
      const [was] = await q(`select detail from iv_restore.log where action = 'redo' and ${THIS} order by id desc limit 1`);
      if (was && was.detail.damaged !== since) fail("damaged_changed");
      // 關起來之前的稽核都是跟著還原回來的：有晚於開始壞的，就是還原得太晚
      if (damaged && (await q(`select 1 from iv.audit where at > $1::timestamptz and at < (select min(at) from iv_restore.log where action = 'close' and ${THIS}) limit 1`, [since])).length) fail("restored_late");
      const apart = j?.covered ? Date.parse(j.covered) - stopped.getTime() : null;
      if (yes && !far && apart !== null && Math.abs(apart) > EVERY) fail("stopped_far");
      if (!j) problems.push({ code: "journal_missing" });
      else {
        if (j.damaged) problems.push({ code: "journal_damaged" });
        if (apart === null || apart < SETTLE) problems.push({ code: "journal_gap" });
        if (!(await q("select iv_restore.known($1::jsonb) as ok", [JSON.stringify([...new Map(j.marks.map((x) => [x.audit + x.audit_at, x])).values()])]))[0]!.ok) problems.push({ code: "journal_other" });
      }
      const said = new Map<string, "yes" | "no">();
      for (const d of await q(`select detail from iv_restore.log where action = 'decide' and ${THIS} order by id`)) for (const x of d.detail.items as string[]) said.set(x, d.detail.how);
      // 換過檔的，新檔只有換的那時候的樣子。還原到的時間用最後一筆稽核算，拿不準就當成比較早；它不會晚於開始壞的時間（上面擋掉了）
      // 刪公司會連它的稽核一起刪，所以第一次補做時算的那一個留著用
      const had = was ? (was.detail.had as string | null) : ((await q(`select iv_restore.utc(max(at)) as at from iv.audit where at < (select min(at) from iv_restore.log where action = 'close' and ${THIS})`))[0]!.at as string | null);
      const holes = (j?.gaps ?? []).filter((g) => !had || g.at > had);
      const window = !j || apart === null || apart < SETTLE ? { from: j?.covered ?? had, to: stopped.toISOString() } : null;
      for (const g of holes) problems.push({ code: "journal_replaced", id: g.at }, ...(g.unread ? [{ code: "journal_unread", id: g.at }] : []));
      // 決定不結案的，到期停用也跟著不做
      const no = (x: Fact) => said.get(keyOf(x)) === "no" || (x.kind === "disabled" && said.get(`closed:${x.id}`) === "no");
      const off = ask.filter(no), chosen = ask.filter((x) => !no(x) && said.get(keyOf(x)) === "yes");
      if (j) await taxes(q, j);
      // 這三個觸發器擋的是「最後一位管理員／負責人」與「不是自己公司」；已經做過的決定一定要補上，缺了人再列出來。做完馬上打開
      const guards = [["memberships", "keep_admin"], ["job_members", "keep_lead"], ["job_members", "check_job_member"]];
      for (const [t, g] of guards) await q(`alter table iv.${t} disable trigger ${g}`);
      const early = (await would(q, sure.filter(no), key)).map((x) => ({ ...x, early: true })), done = await apply(q, [...sure, ...chosen], key);
      const left = await would(q, ask.filter((x) => !no(x) && !said.has(keyOf(x))), key), auto = left.filter((x) => AUTO.includes(x.kind)), todo = [...holes.flatMap(gapsOf).filter((x) => !said.has(keyOf(x))), ...early, ...left.filter((x) => !AUTO.includes(x.kind))];
      kept = [...sure, ...chosen, ...auto];
      // 說不刪、或不恢復等待的公司：那一次要求當作取消。不然還原回來的等待到期了，排程照樣會刪
      const spared = off.filter((x) => LEAVE.includes(x.kind)).map((x) => ({ ...x, kind: "leave_canceled", at: now }));
      kept.push(...spared);
      for (const [k, n] of Object.entries(await apply(q, [...auto, ...spared], key))) done[k] = (done[k] ?? 0) + n;
      for (const [t, g] of guards) await q(`alter table iv.${t} enable trigger ${g}`);

      // 登入的電腦一律登出，不看紀錄：重新登入一次就好，不必賭有沒有漏
      const devices = await q("update iv.devices set revoked_at = now() where revoked_at is null returning 1");
      if (devices.length) done.device = devices.length;
      // 瀏覽器的登入也一樣：還原回來的 login_key 是舊的，登出過的又對得上。只換一次，再補做不能把人又登出
      if (!was) await q("update iv.accounts set login_key = gen_random_uuid()");
      if (problems.length) { const links = await q("update iv.invites set revoked_at = now() where revoked_at is null returning 1"); if (links.length) done.invite = (done.invite ?? 0) + links.length; }
      const all = [...sure, ...ask];
      // 還原到還沒開發票的時候，那張可能早就開好了：當成送過一次，排程才會先問綠界；退款的也才不會記成沒開過
      await q("update iv.pay_invoices set tries = 1 where status = 'todo' and tries = 0");
      if (j) { await refunds(q, j, damaged, problems, done); await gone(q, j, problems, done); }
      await remains(q, kept, !!window, (key ?? "").length >= 32, (was?.detail.problems ?? []) as Redone["problems"], problems);
      for (const x of await q("select company::text as id, kind as state from iv.tax_redo where done_at is null order by at, run")) problems.push({ code: "tax_by_hand", id: x.id, state: x.state });
      // 還沒重做完，備份裡的舊 Email、陌生人都可能把統編開通走：之前恢復過的也停掉。UPDATE 就好，關起來時一定寫過這一列
      if (problems.some((x) => x.code === "tax_by_hand")) await q("update iv.ops_switches set stopped = true, changed_at = now(), changed_by = 'restore' where name = 'signup' and not stopped");
      const touched = JSON.stringify(all.filter((x) => ["member", "member_ops", "not_admin"].includes(x.kind)).map((x) => x.id.split(":")[0]));
      for (const t of await q("select t.id::text as id from iv.tenants t where t.status = 'active' and t.id::text in (select jsonb_array_elements_text($1::jsonb)) and not exists (select 1 from iv.memberships m where m.tenant_id = t.id and m.is_admin and m.active) order by 1", [touched])) problems.push({ code: "no_admin", id: t.id });

      r = { problems, done, covered: j?.covered ?? null, todo, auto, off, ignored, apart, window, gaps: j?.gaps ?? [], applied: yes && !todo.length };
      if (!r.applied) throw UNDO;
      const mark = (await q("select audit, audit_at, now from iv_restore.mark()"))[0] as Mark & { now: string };
      const writes = !!j && !j.damaged && !problems.some((x) => x.code === "journal_other");
      // book：這一次在紀錄檔裡長什麼樣子，開放前要找得到
      await note(q, "redo", { problems, done, covered: r.covered, window, had, off: off.map(keyOf), stopped: stopped.toISOString(), damaged: since, book: writes ? bookOf(mark) : null });
      if (writes) book = writeRestored(file, j, mark, kept, r.off);
    });
  } catch (e) { book?.drop(); if (e === UNDO) return r; throw e; }
  // 之後的紀錄從還原好的資料庫接著記。這一步沒成功就再執行一次 redo；沒做的話 journal 會拒絕，不會默默記錯
  book?.done();
  return r;
}

const W = "jsonb_to_recordset($1::jsonb) w (id text, a text, b text, c text, k text, at timestamptz)", member = "m.tenant_id::text = w.a and m.account_id::text = w.b";
/** 到期日從編號算回來；要求的時間一定是到期前 7 天（iv.leave_ask）。 */
const DUE = "(timestamptz 'epoch' + w.c::bigint * interval '1 microsecond')", OPEN = "l.canceled_at is null and l.done_at is null", ID = "tenant_id || ':' || id || ':' || iv_restore.tick(due_at) as id";
/** 同一家更早的要求一定已經取消了：同時只能有一個。 */
const LAST = `update iv.leavings l set canceled_at = now(), mark = null, failed_at = null, failed_code = null from ${W} where l.tenant_id::text = w.a and l.id::text <> w.b and ${OPEN} and l.due_at < ${DUE}`;
const ASK = `insert into iv.leavings (id, tenant_id, asked_at, due_at, mark) select w.b::uuid, t.id, ${DUE} - interval '7 days', ${DUE}, iv.tax_mark(t.tax_id, w.k) from ${W} join iv.tenants t on t.id::text = w.a and t.status in ('active', 'suspended')
  where not exists (select 1 from iv.leavings l where l.id::text = w.b) and not exists (select 1 from iv.leavings l where l.tenant_id = t.id and ${OPEN}) returning ${ID}`;
/** 以前失去的統編也各留一個比對值，和 iv.leave_ask 一樣：之後照工單還給它時，那裡沒有密鑰可以算。 */
const PAST = `update iv.tax_claims c set mark = coalesce(iv.tax_mark(c.tax_id, w.k), c.mark) from ${W} where c.tenant_id::text = w.a`;
/** 刪之前先留下統編的比對值與剩幾場，和 iv.leave_run 開始刪的時候一樣。 */
const MARK = `update iv.leavings l set mark = coalesce(l.mark, iv.tax_mark(t.tax_id, w.k)), credits_left = coalesce(l.credits_left, iv.balance(t.id)) from ${W}, iv.tenants t where t.id = l.tenant_id and t.status <> 'deleted' and l.id::text = w.b`;
/** 每一種怎麼補，照順序。最後一步回傳真的改到的編號。 */
const STEPS: [kind: string, ...how: string[]][] = [
  ["deleted", `delete from iv.candidates c using ${W} where c.id::text = w.a returning w.id`],
  ["ended", `update iv.interviews i set status = 'ended', ended_at = greatest(w.at, i.started_at) from ${W} where i.id::text = w.a and i.status <> 'ended' returning w.id`],
  // 結案：用原本的時間，30 天不會重新算。先寫結案紀錄，下面撤回留用時才更新得到
  ["closed", `update iv.interviews i set status = 'ended', ended_at = coalesce(i.ended_at, greatest(w.at, i.started_at)) from ${W}, iv.candidates c where c.id::text = w.a and c.status = 'active' and i.candidate_id = c.id and i.status <> 'ended'`,
    `insert into iv.closings (tenant_id, job_id, candidate_id, closed_at, keep_at, exported_at) select c.tenant_id, c.job_id, c.id, w.at, iv.keep_time(c.id), iv.last_export(c.id) from ${W} join iv.candidates c on c.id::text = w.a where c.status = 'active'
      on conflict (candidate_id) do update set closed_at = excluded.closed_at, keep_at = excluded.keep_at, reminded_at = null, disabled_at = null`,
    `update iv.candidates c set status = 'closed' from ${W} where c.id::text = w.a and c.status = 'active' returning w.id`],
  ["disabled", `update iv.closings k set disabled_at = coalesce(k.disabled_at, w.at), reminded_at = coalesce(k.reminded_at, w.at) from ${W} where k.candidate_id::text = w.a`,
    `update iv.candidates c set status = 'disabled' from ${W} where c.id::text = w.a and c.status <> 'disabled' returning w.id`],
  // 照上一次同意時看到的告知記；這個資料庫裡本來就不算數的不用再記
  ["withdrawn", `insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id)
    select c.tenant_id, c.candidate_id, c.item, false, c.notice_id from (select distinct on (candidate_id, item) * from iv.consents order by candidate_id, item, seq desc) c
      join ${W} on w.a = c.candidate_id::text and w.b = c.item where c.granted returning candidate_id || ':' || item as id`],
  ["invite", `update iv.invites i set revoked_at = w.at from ${W} where i.id::text = w.a and i.revoked_at is null returning w.id`],
  // 備份之後才提出的要求，內容沒有了：補一筆還沒處理的，讓公司去問本人。已經處理過的也補，因為處理的結果一起倒退了
  ["request", `insert into iv.requests (id, tenant_id, candidate_id, kind, body) select w.a::uuid, c.tenant_id, c.id, w.c, '資料庫還原過，這項要求原本的內容沒有留下，請向本人確認。' from ${W} join iv.candidates c on c.id::text = w.b
    where not exists (select 1 from iv.requests r where r.id::text = w.a) on conflict do nothing returning id || ':' || candidate_id || ':' || kind as id`],
  ["job_closed", `update iv.jobs j set status = 'closed' from ${W} where j.id::text = w.a and j.status <> 'closed' returning w.id`],
  ["company", `update iv.tenants t set status = 'suspended' from ${W} where t.id::text = w.a and t.status = 'active' returning w.id`],
  ["member_ops", `update iv.memberships m set ops_was_active = m.active, active = false from ${W} where ${member} and m.ops_was_active is null returning w.id`],
  ["member", `update iv.memberships m set active = false, ops_was_active = case when m.ops_was_active is not null then false end from ${W} where ${member} and (m.active or m.ops_was_active) returning w.id`],
  // 照紀錄的時間記；已經是那一次或更新的不動，因為之後可能綁好新的了。同一個人有好幾次的只做最新的
  ["unbound", `update iv.accounts a set google_sub = null, login_key = gen_random_uuid(), unbound_at = l.at from (select distinct on (w.a) w.* from ${W} order by w.a, w.at desc) l
    where a.id::text = l.a and (a.unbound_at is null or a.unbound_at < l.at) returning l.id`],
  ["not_admin", `update iv.memberships m set is_admin = false from ${W} where ${member} and m.is_admin returning w.id`],
  ["not_hire", `update iv.memberships m set can_hire = false from ${W} where ${member} and m.can_hire returning w.id`],
  ["job", `delete from iv.job_members m using ${W} where m.job_id::text = w.a and m.account_id::text = w.b returning w.id`],
  ["not_lead", `update iv.job_members m set lead = false from ${W} where m.job_id::text = w.a and m.account_id::text = w.b and m.lead returning w.id`],
  ["assignment", `delete from iv.assignments m using ${W} where m.candidate_id::text = w.a and m.account_id::text = w.b returning w.id`],
  // 取消的一定要記上，連還原後看不到的那次要求也是：之後又還原到更舊的，才不會刪掉已經反悔的公司
  ["leave_canceled", `with added as (insert into iv.leavings (id, tenant_id, asked_at, due_at, canceled_at) select w.b::uuid, t.id, ${DUE} - interval '7 days', ${DUE}, w.at from ${W} join iv.tenants t on t.id::text = w.a and t.status in ('active', 'suspended')
      where not exists (select 1 from iv.leavings l where l.id::text = w.b) returning ${ID}),
    changed as (update iv.leavings l set canceled_at = w.at, mark = null, failed_at = null, failed_code = null from ${W}, iv.tenants t where l.id::text = w.b and ${OPEN} and t.id = l.tenant_id and t.status in ('active', 'suspended') returning w.id)
    select id from added union all select id from changed`],
  ["leave_asked", LAST, PAST, ASK],
  // 最後：整家連同上面補過的一起刪掉。一家刪不掉只退回那一家，由 remains() 列出來
  ["leave_deleted", LAST, PAST, ASK, MARK, "select x as id from iv_restore.purge($1::jsonb) x"]
];
async function step(q: Query, [kind, ...how]: (typeof STEPS)[number], facts: Fact[], key: string | null): Promise<string[]> {
  const mine = facts.filter((x) => x.kind === kind);
  if (!mine.length) return [];
  const rows = JSON.stringify(mine.map((x) => { const [a, b, c] = x.id.split(":"); return { id: x.id, a, b, c, at: x.at, ...(LEAVE.includes(kind) && { k: key }) }; }));
  let ids: string[] = [];
  for (const x of how) ids = (await q(x, [rows])).map((y) => y.id as string);
  return ids;
}
async function apply(q: Query, facts: Fact[], key: string | null): Promise<Record<string, number>> {
  const done: Record<string, number> = {};
  for (const x of STEPS) { const n = (await step(q, x, facts, key)).length; if (n) done[x[0]] = n; }
  return done;
}
/** 這些裡面，做了真的會改到東西的。每一種各自試一次再取消，規則就不會有第二份。 */
async function would<T extends Fact>(q: Query, facts: T[], key: string | null): Promise<T[]> {
  const hit = new Set<string>();
  for (const x of STEPS) {
    if (!facts.some((y) => y.kind === x[0])) continue;
    await q("savepoint would");
    for (const id of await step(q, x, facts, key)) hit.add(`${x[0]}:${id}`);
    await q("rollback to savepoint would");
  }
  // 刪公司可能這裡刪不掉，看不出會改到東西。只要公司還在就算，不然會以為沒事
  const gone = facts.filter((x) => x.kind === "leave_deleted");
  if (gone.length) for (const { id } of await q("select w.id from jsonb_to_recordset($1::jsonb) w (id text, a text) join iv.tenants t on t.id::text = w.a and t.status <> 'deleted'", [JSON.stringify(gone.map((x) => ({ id: x.id, a: x.id.split(":")[0] })))])) hit.add(`leave_deleted:${id}`);
  return facts.filter((x) => hit.has(keyOf(x)));
}

/**
 * 這裡不碰綠界。退完的直接記成退完；還在退的排回佇列，排程會先問綠界退了沒，才決定要不要送。
 * 只有一個規則：人說沒有退（close-refund、settle-refund 的 not-refunded）時記下是哪一次退款；紀錄檔記的是同一次，就不再補。
 * 用退款自己的時間認，不比先後：那個時間是網站的時鐘，不是資料庫的。看不出是哪一次的（舊紀錄沒有記、還原後還沒補做就先結），不猜，列給人看。
 */
async function refunds(q: Query, j: Journal, damaged: Date | null, problems: Redone["problems"], done: Record<string, number>) {
  const NOT = "c ->> 'result' in ('not_refunded', 'settled_not_refunded')";
  // 時間先當文字送：直接當時間送會被截到毫秒，同一次就認不出來
  for (const x of money(j)) {
    const [t] = await q("select tenant_id from iv.pay_orders where trade_no = $1", [x.id]);
    if (t) await q("select 1 from iv.tenants where id = $1 for no key update", [t.tenant_id]);
    const [o] = await q(`select o.*, iv.balance(o.tenant_id) - iv.pending(o.tenant_id) >= o.credits and exists (select 1 from iv.quota_ledger l where l.order_id = o.id and l.kind = 'purchase') as enough,
        (select t.status = 'deleted' from iv.tenants t where t.id = o.tenant_id) as deleted,
        exists (select 1 from jsonb_array_elements(o.closings) c where ${NOT} and c ->> 'refund' in (select jsonb_array_elements_text($2::jsonb))) as settled,
        (select c ->> 'refund' is null or (c ->> 'db_at')::timestamptz >= (select min(at) from iv_restore.log where action = 'close' and ${THIS})
          from jsonb_array_elements(o.closings) with ordinality e (c, i) where ${NOT} order by i desc limit 1) as unsure
      from iv.pay_orders o where o.trade_no = $1 for no key update of o`, [x.id, JSON.stringify(x.refunds)]);
    if (o?.settled || o?.status === "refunded") continue;
    // 訂單上寫成紀錄檔的這一次，人接著說沒有退，才知道說的是它
    const same = () => q("update iv.pay_orders set refund_at = $2::text::timestamptz where id = $1 and refund_at is distinct from $2::text::timestamptz", [o!.id, x.at]);
    const byHand = async () => { problems.push({ code: "refund_by_hand", id: x.id }); await same(); };
    if (x.off) {
      // 後來又不退了。開始壞之前說的可以信，資料庫裡也沒有在退就沒事；不然要人看，不能自己再退一次
      if (o?.status !== "refunding" && !x.off.redone && !(damaged && Date.parse(x.off.at) > damaged.getTime())) continue;
      if (o) await byHand(); else problems.push({ code: "refund_gone", id: x.id });
      continue;
    }
    if (!o) { problems.push({ code: "refund_gone", id: x.id }); continue; }
    if (o.status === x.kind) { await same(); continue; }
    if (o.unsure && o.status !== "refunding") { await byHand(); continue; }
    // 公司已經刪了：場次帳整個沒了，沒有東西可以收回，也不會變成誰的場次
    if (!(o.status === "refunding" || (o.status === "paid" && (o.enough || o.deleted)))) { await byHand(); continue; }
    if (o.status === "paid") {
      await q("update iv.pay_orders set status = 'refunding', refund_at = $2::text::timestamptz, auth_bad_at = null, tries = tries + 1, tried_at = null where id = $1", [o.id, x.at]);
      if (!o.deleted) await q("insert into iv.quota_ledger (tenant_id, kind, amount, order_id) values ($1, 'refund', $2, $3)", [o.tenant_id, -o.credits, o.id]);
    }
    if (x.kind === "refunded") {
      await q("select iv.pay_note($1, 'refunded', 'restored', now())", [o.id]);
      await q("select iv.pay_refunded($1, $2::text::timestamptz)", [o.id, x.at]);
    }
    done[x.kind] = (done[x.kind] ?? 0) + 1;
  }
}

/** 公司開始刪之後才收到的錢：照紀錄記成收到、還沒處理，或已經處理完的樣子。不管公司現在是什麼狀態，都不給場次。 */
async function gone(q: Query, j: Journal, problems: Redone["problems"], done: Record<string, number>) {
  const mine = (kind: string) => j.facts.filter((x) => x.kind === kind), WHY = "restored";
  for (const x of mine("gone_paid")) {
    const [no, ecpay] = x.id.split(":") as [string, string];
    const read = async () => (await q("select status, gone_open, closings @> '[{\"result\": \"deleted_kept\"}]' as kept, closings @> '[{\"result\": \"deleted_refunded\"}]' as refunded from iv.pay_orders where trade_no = $1 for no key update", [no]))[0];
    let o = await read();
    if (o && ["pending", "failed", "expired"].includes(o.status)) {
      await q("update iv.pay_orders set status = 'paid', ecpay_no = $2, paid_at = $3::text::timestamptz, tried_at = null, gone_open = true where trade_no = $1", [no, ecpay, x.at]);
      done.gone_paid = (done.gone_paid ?? 0) + 1;
      o = await read();
    }
    if (o?.refunded) continue;
    if (!o?.gone_open && !o?.kept) { problems.push({ code: "gone_by_hand", id: no }); continue; }
    const back = mine("gone_refunded").find((y) => y.id === no), kept = mine("gone_kept").find((y) => y.id.startsWith(`${no}:`));
    // 收下之後才退的兩筆都要補，照發生的順序；已經有的不再記
    if (kept && !o.kept) {
      await q("select iv.pay_close_deleted($1, false, $2, timestamptz 'epoch' + $3::text::bigint * interval '1 microsecond', $4, $5::text::timestamptz)", [no, ...kept.id.split(":").slice(1), WHY, kept.at]);
      done.gone_kept = (done.gone_kept ?? 0) + 1;
    }
    if (back) {
      await q("select iv.pay_close_deleted($1, true, null, null, $2, $3::text::timestamptz)", [no, WHY, back.at]);
      done.gone_refunded = (done.gone_refunded ?? 0) + 1;
    }
  }
}
/** 公司停止使用補完之後還不對的：沒刪掉的、沒有比對值的；有一段不知道時，每一家還在等的都要先問。 */
async function remains(q: Query, kept: Fact[], unknown: boolean, able: boolean, before: Redone["problems"], problems: Redone["problems"]) {
  const mine = JSON.stringify(kept.filter((x) => x.kind === "leave_asked" || x.kind === "leave_deleted").map((x) => { const [tenant, id] = x.id.split(":"); return { tenant, id, kind: x.kind }; }));
  for (const x of await q(`select w.tenant, w.kind, t.status, t.tax_id is not null as taxed, l.canceled_at is null as there, l.id, l.mark, l.failed_code from jsonb_to_recordset($1::jsonb) w (tenant text, id text, kind text) join iv.tenants t on t.id::text = w.tenant left join iv.leavings l on l.id::text = w.id order by 1, 2`, [mine])) {
    if (x.kind === "leave_deleted" && x.status !== "deleted") problems.push({ code: "leave_left", id: x.tenant, ...(x.failed_code && { state: x.failed_code }) });
    // 有密鑰還是沒有的，是公司本來就沒有統編；刪完就看不出來了，所以上一次說過的還要再說
    else if (x.id && x.there && !x.mark && (!able || x.taxed || before.some((p) => p.code === "leave_mark" && p.id === x.tenant))) problems.push({ code: "leave_mark", id: x.tenant });
  }
  if (unknown) for (const x of await q(`select l.tenant_id::text as id from iv.leavings l where ${OPEN} order by 1`)) problems.push({ code: "leave_gap", id: x.id });
}

/** 統編的指令：紀錄檔沒有統編與 Email，所以不猜，把資料庫裡沒有的那幾次排進 iv.tax_redo，等人照工單重做。要在別的補做之前：還沒重做的公司不能刪。 */
const taxes = (q: Query, j: Journal) => q(`insert into iv.tax_redo (run, company, kind, at) select w.b::uuid, w.a::uuid, w.c, w.at from ${W} where not exists (select 1 from iv.ops_log g where g.run = w.b::uuid and g.code = 'done') on conflict (run) do nothing`,
  [JSON.stringify(j.facts.filter((x) => x.kind === "tax_op").map((x) => { const [a, b, c] = x.id.split(":"); return { a, b, c, at: x.at }; }))]);

type Told = Pick<Redone, "problems" | "done" | "covered" | "window">;
export async function status(q: Query): Promise<{ closed: boolean; redo: (Told & { book: string | null }) | null }> {
  if (!(await q("select to_regclass('iv_restore.log') is not null as ok"))[0]!.ok) fail("not_installed");
  const [r] = await q("select detail from iv_restore.log where action = 'redo' and id > (select coalesce(max(id), 0) from iv_restore.log where action in ('stop', 'close', 'decide')) order by id desc limit 1");
  return { closed: (await q(CLOSED))[0]!.yes, redo: r?.detail ?? null };
}
/** 開放。沒有補做過、公司沒刪完、紀錄檔沒有這一次，一律不行；補做時有其他問題的，要有人確認並寫理由。file 是紀錄檔，只有 stop 之後沒有還原的不用。 */
export async function open(on: Db, reason: string | null, file: string | null): Promise<void> {
  if (reason !== null) fine(reason);
  await on.tx(async (q) => {
    // 和 redo 排隊：不會在補做到一半時，看著上一次的結果開放
    await q("select pg_advisory_xact_lock(hashtext('iv_restore.redo'))");
    const s = await status(q);
    // 只是停掉、沒有還原的：資料沒有倒退，不必補做
    const only = (await latest(q)) === "stop";
    if (!only) await current(q);
    if (!only && !s.redo) fail("no_redo");
    if (!only && s.redo!.problems.some((x) => x.code === "leave_left")) fail("leave_left");
    if (!only && s.redo!.book && !(file && readJournal(file)?.restored.includes(s.redo!.book))) fail("not_booked");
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

const NAME: Record<string, string> = { deleted: "刪除應徵者", closed: "結案", disabled: "到期停用", ended: "面試結束", withdrawn: "撤回同意", invite: "連結作廢", request: "應徵者的要求", job_closed: "職缺結束", company: "停權公司", member: "停用成員", member_ops: "營運停用成員", unbound: "解除 Google 綁定",
  not_admin: "取消管理員", not_hire: "取消可招募", job: "移出職缺", not_lead: "取消負責人", assignment: "取消指派", leave_asked: "公司要求刪除，恢復等待", leave_canceled: "公司取消刪除", leave_deleted: "公司刪完了，整家再刪一次；不做就當作取消那次要求", gap: "紀錄檔換過，拿封存的舊檔核對過才 decide yes", unread: "換檔時舊檔讀不到的那一段，核對過才 decide yes" };
const spoken = (r: Told) => [`紀錄記到：${r.covered ?? "沒有"}`, ...(r.window ? [`不知道的空窗：${r.window.from ?? "一開始"} 到 ${r.window.to}。這段時間的決定，包括公司要求刪除、取消、刪完，都沒有記到`] : []), `補做：${Object.entries(r.done).map(([k, n]) => `${k} ${n}`).join("、") || "沒有要補的"}`, ...r.problems.map((p) => `問題 ${p.code}${p.id ? ` ${p.id}` : ""}${p.state ? `（${p.state}）` : ""}：${SAY[p.code]}`)];
const item = (x: Item) => `${keyOf(x)}　${NAME[x.id.endsWith(":unread") ? "unread" : x.kind] ?? x.kind}，${x.at}${x.undone ? "，後來又恢復過" : ""}`;
const long = (ms: number) => `${ms < 0 ? "早" : "晚"} ${Math.floor(Math.abs(ms) / 60_000)} 分 ${Math.floor(Math.abs(ms) / 1000) % 60} 秒`;
const listed = (r: Redone) => [
  ...(r.apart === null ? [] : [`最後一次紀錄比 --stopped ${long(r.apart)}${Math.abs(r.apart) > EVERY ? `。注意 stopped_far：${SAY.stopped_far}` : ""}`]),
  ...r.gaps.map((g) => `紀錄檔換過：${g.from ?? "一開始"} 到 ${g.at}（${g.why}）`),
  ...r.todo.map((x) => (x.early ? `不能不做 ${item(x)}。這是開始壞之前就決定的，改成 decide yes` : `要決定 ${item(x)}`)),
  ...r.auto.map((x) => `會照做 ${item(x)}`), ...r.off.map((x) => `不做 ${item(x)}`), ...r.ignored.map((x) => `之後的放寬不採信 ${item(x)}`),
  ...spoken(r)
];
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,6})?)?(Z|[+-]\d\d:\d\d)$/;
/** 連到的是哪一個。Neon 的分支和正式的資料庫名一樣，看主機才分得出來。 */
async function where(on: Db): Promise<{ host: string; line: string }> {
  const [r] = await on.tx((q) => q("select current_database()::text as db, (select to_char(max(at) at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from iv.audit) as at"));
  const url = process.env.RESTORE_DATABASE_URL?.trim() ?? "", host = URL.canParse(url) ? new URL(url).hostname : "";
  return { host, line: `主機 ${host || "不明"}｜資料庫 ${r!.db}｜最近一次稽核 ${r!.at ?? "沒有"}` };
}
/** Neon 的連線池主機只在第一段多了 -pooler，連的是同一個分支。別家的主機不去掉，要一字不差。 */
export const branch = (host: string) => host.toLowerCase().replace(/^([^.]+)-pooler(\..+\.neon\.tech)$/, "$1$2");
/** 結束碼：0 做完了（或只看了會怎樣，而且沒有要處理的），1 沒做成、還有要決定的或還有問題，2 指令打錯（不連資料庫）。 */
export async function main(args: string[], say: (line: string) => void, link = connect): Promise<number> {
  const [what, ...rest] = args, flags = new Map<string, string | true>(), plain: string[] = [];
  const takes: Record<string, string[]> = { install: [], stop: [], journal: ["--new", "--resume", "--restart", "--yes"], backup: [], load: [], close: ["--yes"], redo: ["--stopped", "--damaged", "--stopped-ok", "--yes"], decide: ["--reason"], status: [], open: ["--yes", "--confirm", "--reason"] };
  const wrong = () => { say(HELP); return 2; };
  if (!what || !Object.hasOwn(takes, what)) return wrong();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("-")) { plain.push(a); continue; }
    if (!takes[what]!.includes(a) || flags.has(a)) return wrong();
    const value = ["--stopped", "--damaged", "--reason"].includes(a) || (a === "--yes" && what !== "journal") ? rest[++i] : true;
    if (value === undefined || (typeof value === "string" && value.startsWith("--"))) return wrong();
    flags.set(a, value);
  }
  const stopped = String(flags.get("--stopped")), damaged = String(flags.get("--damaged")), reason = flags.get("--reason"), yes = flags.has("--yes"), file = process.env.JOURNAL_FILE?.trim() ?? "";
  const how = (["new", "resume", "restart"] as How[]).filter((x) => flags.has(`--${x}`));
  if (what === "decide" ? plain.length < 2 || (plain[0] !== "yes" && plain[0] !== "no") || typeof reason !== "string" : plain.length !== (what === "backup" || what === "load" ? 1 : 0)) return wrong();
  if (what === "journal" && (how.length > 1 || (yes && how[0] !== "restart"))) return wrong();
  if (what === "redo" && (!TIME.test(stopped) || (damaged !== "none" && !TIME.test(damaged)))) return wrong();
  if (what === "open" && (!yes || flags.has("--confirm") !== (typeof reason === "string"))) return wrong();
  let on: Db | undefined;
  try {
    if (["journal", "redo", "decide"].includes(what) && !file) throw new Error("JOURNAL_FILE is missing");
    if (how[0] === "restart" && !yes) { say("還沒有做。會把現在的紀錄檔封存（改名、唯讀、內容不動），再從資料庫開一個新檔，並記下缺口。先弄清楚為什麼壞；確定的話加上 --yes"); return 1; }
    on = await link(what === "journal" ? "JOURNAL_DATABASE_URL" : "RESTORE_DATABASE_URL", what === "journal" ? "iv_journal" : "iv_owner");
    const at = ["stop", "close", "redo", "open"].includes(what) ? await where(on) : null;
    if (at) say(at.line);
    // Neon 的分支和正式的資料庫名通常一樣，所以比主機
    if (at && yes && (!at.host || branch(String(flags.get("--yes"))) !== branch(at.host))) fail("wrong_host");
    switch (what) {
      case "install": await on.tx(install); say("裝好了"); return 0;
      case "journal": { const r = await journal(on, file, how[0]); say(`記到 ${r.covered}，新增 ${r.added} 筆${r.archived ? `。舊檔封存成 ${r.archived}，不要改也不要刪` : ""}`); return 0; }
      case "backup": say(`備份時間 ${(await backup(on, plain[0]!)).at}`); return 0;
      case "load": say(`還原到 ${(await restore(on, plain[0]!, shut)).at}，現在是關著的，下一步 redo`); return 0;
      case "stop": say(`停止時間 ${await on.tx(halt)}。過一分鐘再執行 journal；這個時間給 redo --stopped 用。從現在起不要再對這個資料庫下營運指令`); return 0;
      case "close":
        if (!yes) { say(`還沒有關。關掉之後，用這個資料庫的網站馬上不能用。確定上面的主機是還原出來的那一個，再打 close --yes <主機名>`); return 1; }
        await on.tx(shut); say("關起來了，下一步 redo"); return 0;
      case "decide": await decide(on, file, plain[0] as "yes" | "no", plain.slice(1), reason as string); say(`記下了 ${plain.length - 1} 項。全部決定完再執行 redo`); return 0;
      case "redo": {
        const r = await redo(on, file, { stopped: new Date(stopped), damaged: damaged === "none" ? null : new Date(damaged), yes, far: flags.has("--stopped-ok"), key: process.env.LEAVE_MARK_KEY?.trim() || null });
        for (const x of listed(r)) say(x);
        const left = r.problems.filter((x) => x.code === "tax_by_hand").length;
        if (left) say(`註冊${r.applied ? "已經停掉" : "會停掉"}：還有 ${left} 次統編指令沒有重做，做完之前不能恢復（之前恢復過也一樣）`);
        say(r.applied ? "補做完了" : yes ? `undecided：${SAY.undecided}` : `還沒有做，上面是會做的。${r.todo.length ? "先用 decide 決定，再" : "確定的話，"}同一行加上 --yes <主機名>`);
        return r.problems.length || r.todo.length ? 1 : 0;
      }
      case "status": { const s = await on.tx(status); say(s.closed ? "關著" : "開放中"); if (s.redo) for (const x of spoken(s.redo)) say(x); return 0; }
      default: await open(on, typeof reason === "string" ? reason : null, file || null); say("開放了。AI 與登記還是停止的，用 scripts/ops.ts 恢復"); return 0;
    }
  } catch (e) {
    // 資料庫與檔案的錯誤內容可能帶到資料，只印認得的
    const text = String((e as Error)?.message), { code, lock } = (e ?? {}) as { code?: unknown; lock?: string };
    say(/^(backup file is damaged|the schema |the database is not empty|restored rows differ|tables refer)/.test(text) ? text : SAY[text] ? `${text}：${SAY[text]}` : / is missing$/.test(text) && !code ? text : `沒有做成（${typeof code === "string" && /^[A-Z0-9_]{1,30}$/.test(code) ? code : "unknown"}）`);
    if (lock) say(`鎖檔 ${lock}。確認沒有別的 journal 或 redo 在跑（別台電腦也要看），把這個檔移到垃圾桶再執行一次；還在跑就等它做完`);
    return 1;
  } finally { await on?.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), console.log);
