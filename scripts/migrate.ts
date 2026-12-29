// 把 db/*.sql 套用到真的 Postgres。約定見 CONTRACT.md「套用資料庫檔案」。只在 Sean 自己的電腦執行，網站不能引用。
// 印出來的只有主機、資料庫名、檔名與代碼：網址、帳號、密碼、資料與資料庫錯誤的原文都不印。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { remote } from "../core/db.ts";
import { branch } from "./restore.ts";

export { branch };

const HELP = `用法：node scripts/migrate.ts　　　　　　　看會套用哪些，什麼都不寫
　　　node scripts/migrate.ts --yes <主機名>　　真的套用
　　　node scripts/migrate.ts --to <NNNN> [--yes <主機名>]　　只到這個編號的檔為止，還原舊備份時用
MIGRATE_DATABASE_URL 是資料庫擁有者的直接連線（不是連線池）。主機名是它連到的那一個，自己打一次。`;
export const SAY: Record<string, string> = {
  no_url: "沒有設 MIGRATE_DATABASE_URL",
  bad_url: "MIGRATE_DATABASE_URL 不是 Postgres 網址，或關掉了 TLS（sslmode 不能是 disable、allow、prefer）",
  pooler: "這是 Neon 的連線池主機，鎖會失效。請用直接連線的主機（第一段沒有 -pooler）",
  connect: "連不上資料庫。確認主機、帳號與密碼；遠端一定要有 TLS",
  owner: "登入的不是這個資料庫的擁有者。要用擁有者的帳號，超級使用者也不行",
  wrong_host: "打的主機名和實際要連的不一樣",
  throwaway: "這個資料庫標成測試用的，不能拿來當正式的",
  not_ours: "這個資料庫已經有別人的表。請開一個新的空資料庫",
  mismatch: "資料庫的內容和套用紀錄對不起來（可能以前手動套用過），看不出是不是和檔案一樣。請開一個新的空資料庫重新套用",
  changed: "套用過的檔，內容和當時不同。套用過的不能改，要改就加新的檔",
  unknown: "紀錄裡套用過的檔，資料夾裡沒有。先確認程式是不是最新的",
  gap: "中間少一個檔，或後面的套用了、前面的沒有",
  bad_file: "檔名要是 NNNN_名稱.sql（小寫英數與底線），檔裡也不能自己有 begin、commit、rollback",
  bad_to: "--to 要是四位數的編號，資料夾裡要有這個檔，資料庫也不能已經比它新",
  busy: "另一個人正在套用。等他做完再執行一次",
  failed: "這一個檔整個取消，前面的留著，後面的沒有做。改好再執行一次",
  unsure: "提交時斷線，不知道這一個檔有沒有做完，後面的沒有做。再執行一次（不加 --yes）就看得到"
};
export class No extends Error { file: string; constructor(code: string, file = "") { super(code); this.file = file; } }

/**
 * 看懂一個網址；不能用的是 null。tests/outside.ts 也用。主機只收單一個、照字面寫的：套件看到空的會改用 PGHOST，看到逗號會輪流連好幾台，那樣印出來與比對的就不是真的連到的。
 */
export function address(raw: string): { host: string; port: number; pooler: boolean; /** 同一台主機的寫法都一樣 */ server: string } | null {
  if (!URL.canParse(raw)) return null;
  const u = new URL(raw), host = u.hostname.toLowerCase(), port = Number(u.port || 5432), name = host.replace(/\.$/, "");
  if (!["postgres:", "postgresql:"].includes(u.protocol) || !/^([a-z0-9_-]+(\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])$/.test(host) || !u.username || u.pathname.length < 2) return null;
  if (u.searchParams.getAll("sslmode").some((x) => ["disable", "allow", "prefer"].includes(x.trim().toLowerCase()))) return null;
  return { host, port, pooler: branch(name) !== name, server: `${["localhost", "127.0.0.1", "[::1]"].includes(name) ? "localhost" : branch(name)}:${port}` };
}
/** 一條連線，中途不換：鎖跟著連線走。斷線後套件會自己換一條新的，要知道就給 onclose。 */
export const single = (url: string, port: number, onclose = () => {}) => { const at = remote(url); return postgres(at.url, { ssl: at.ssl, port, max: 1, prepare: false, connect_timeout: 15, max_lifetime: null, onnotice: () => {}, onclose }); };

/** 註解、字串與 $…$ 裡面的不算。 */
const OUTSIDE = /--[^\n]*|\/\*[\s\S]*?\*\/|\be'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|(\$(?:[a-z_][a-z0-9_]*)?\$)[\s\S]*?\1/gi;
const cuts = (sql: string) => sql.replace(OUTSIDE, " ").split(";").some((x) => /^\s*(begin|start\s+transaction|commit|end|rollback|abort|prepare\s+transaction)\b/i.test(x));
type File = { name: string; text: string; hash: string };
export function read(folder: string): File[] {
  const names = readdirSync(folder, { withFileTypes: true }).filter((f) => !f.isDirectory() && /\.sql$/i.test(f.name)).map((f) => f.name).sort();
  for (const n of names) if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(n)) throw new No("bad_file", n);
  names.forEach((n, i) => { if (Number(n.slice(0, 4)) !== i + 1) throw new No("gap", n); });
  if (!names.length) throw new No("gap");
  return names.map((name) => {
    const body = readFileSync(join(folder, name)), text = body.toString("utf8");
    if (cuts(text)) throw new No("bad_file", name);
    return { name, text, hash: createHash("sha256").update(body).digest("hex") };
  });
}

type Sql = postgres.Sql<any>;
/** 只有資料庫回的才是 SQLSTATE；斷線沒有（EPIPE 也是五個字）。 */
export const stateOf = (e: unknown) => (e instanceof postgres.PostgresError && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : null);
/** 每一樣都查過、拿到鎖，回傳還沒套用的。upto：套用到第幾個檔為止；後面的檔也照樣查。 */
export async function check(sql: Sql, files: File[], upto = files.length): Promise<{ had: number; todo: File[]; pid: number }> {
  const [o] = await sql`select session_user = pg_get_userbyid(datdba) as mine, shobj_description(oid, 'pg_database') as mark, pg_backend_pid() as pid from pg_database where datname = current_database()`;
  if (!o!.mine) throw new No("owner");
  if (!(await sql`select pg_try_advisory_lock(hashtext('iv.migrate')) as ok`)[0]!.ok) throw new No("busy");
  if (o!.mark === "iv-throwaway") throw new No("throwaway");
  const [h] = await sql`select to_regnamespace('iv') is not null as iv, to_regclass('public.migrations') is not null as noted,
    (select count(*)::int from pg_attribute where attrelid = to_regclass('public.migrations') and attname in ('name', 'hash') and not attisdropped) = 2 as shaped,
    exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
      and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')) as things`;
  if (h!.iv !== h!.noted || (h!.noted && !h!.shaped)) throw new No("mismatch");
  if (!h!.noted) { if (h!.things) throw new No("not_ours"); return { had: 0, todo: files.slice(0, upto), pid: o!.pid }; }
  const had = new Map((await sql`select name, hash from public.migrations`).map((r) => [r.name as string, r.hash as string | null]));
  if ([...had.values()].some((x) => !x)) throw new No("mismatch");
  for (const name of [...had.keys()].sort()) if (!files.some((f) => f.name === name)) throw new No("unknown", name);
  for (const f of files) if (had.has(f.name) && had.get(f.name) !== f.hash) throw new No("changed", f.name);
  const left = files.filter((f) => !had.has(f.name));
  // 連號、每個紀錄都有檔，所以套用過的一定要剛好是前面那幾個
  if (left[0] && left[0] !== files[had.size]) throw new No("gap", left[0].name);
  if (had.size > upto) throw new No("bad_to");
  return { had: had.size, todo: files.slice(had.size, upto), pid: o!.pid };
}
/** 換過連線時資料庫丟的代碼。 */
const MOVED = "IV001";
/**
 * 一個檔一個交易，紀錄一起提交。丟錯之後不能再用這條連線。
 * 斷線後套件會自己換一條新的，鎖和交易都不在了，新連線上的 commit 也會「成功」。所以內容與提交各自一次送完，開頭由資料庫確認還是拿著鎖的那條連線；不是就丟錯，同一次後面的都不會執行。
 * 不用 sql.begin：斷線後它還會送 rollback，套件會讓整個程式丟錯。這裡失敗就關掉連線，資料庫自己取消。
 */
async function apply(sql: Sql, f: File, first: boolean, pid: number): Promise<void> {
  const same = `do $iv_same$ begin
  if pg_backend_pid() <> ${pid} or not exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted) then raise exception 'moved' using errcode = '${MOVED}'; end if;
end $iv_same$;\n`;
  const table = `create table public.migrations (name text primary key, hash text not null, applied_at timestamptz not null default now());\nrevoke all on public.migrations from public;\n`;
  let ending = false;
  try {
    // 檔名與雜湊只有英數、底線與點（read() 查過），可以直接放進去
    await sql.unsafe(`begin;\n${same}${first ? table : ""}${f.text}\n;\nreset role;\ninsert into public.migrations (name, hash) values ('${f.name}', '${f.hash}');`);
    ending = true;
    await sql.unsafe(`${same}commit;`);
  } catch (e) {
    const state = stateOf(e);
    // 提交送出去才斷的，可能已經提交。換過連線的不會：提交沒有送到原來那一條
    if (ending && (!state || /^(08|57P)/.test(state))) throw new No("unsure", f.name);
    throw new No("failed", `${f.name}（${!state || state === MOVED ? "斷線" : state}）`);
  }
}

/** 結束碼：0 做完了或可以做，1 被拒絕或沒做成，2 指令打錯（不連線）。 */
export async function migrate(args: string[], d: { url: string | undefined; folder?: string; say: (line: string) => void }): Promise<number> {
  const to = args[0] === "--to" ? args[1] ?? "-" : null, rest = to === null ? args : args.slice(2);
  const yes = rest.length === 2 && rest[0] === "--yes" && !rest[1]!.startsWith("-");
  if ((rest.length && !yes) || to?.startsWith("-")) { d.say(HELP); return 2; }
  let sql: Sql | undefined;
  try {
    const url = d.url?.trim(), at = url ? address(url) : null;
    if (!url) throw new No("no_url");
    if (!at) throw new No("bad_url");
    if (at.pooler) throw new No("pooler");
    const files = read(d.folder ?? join(import.meta.dirname, "../db")), upto = to === null ? files.length : files.findIndex((f) => f.name.slice(0, 4) === to) + 1;
    if (!upto) throw new No("bad_to");
    if (yes && branch(rest[1]!) !== branch(at.host)) throw new No("wrong_host");
    sql = single(url, at.port);
    let db: string;
    try { db = (await sql`select current_database() as db`)[0]!.db; } catch { throw new No("connect"); }
    d.say(`主機 ${at.host}｜資料庫 ${db}`);
    const { had, todo, pid } = await check(sql, files, upto);
    d.say(`已經套用 ${had} 個${todo.length ? `，${yes ? "要" : "會"}套用 ${todo.length} 個：` : "，沒有要套用的"}`);
    if (!yes) {
      for (const f of todo) d.say(`  ${f.name}`);
      if (todo.length) d.say("還沒有做。真的要套用，加 --yes <主機名>");
      return 0;
    }
    for (const [i, f] of todo.entries()) { await apply(sql, f, !had && !i, pid); d.say(`  ${f.name} 套用好了`); }
    return 0;
  } catch (e) {
    // 檢查到一半才出的錯（例如斷線）也只說代碼，不印原文
    const no = e instanceof No ? e : new No("connect");
    d.say(`沒有做（${no.message}）：${no.file ? `${no.file}　` : ""}${SAY[no.message]}`);
    return 1;
  } finally { await sql?.end({ timeout: 1 }).catch(() => {}); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await migrate(process.argv.slice(2), { url: process.env.MIGRATE_DATABASE_URL, say: console.log });
