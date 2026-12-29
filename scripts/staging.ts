// 測試環境的工具：建置、開登入帳號與虛構公司、驗。約定見 CONTRACT.md「測試環境」，步驟見 docs/STAGING.md。正式環境不能用，網站不能引用。
// 印出來的規則和 migrate.ts 一樣：網址、帳號、密碼、密鑰、Email 與錯誤的原文都不印。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import type { Query } from "../core/db.ts";
import { mailbox } from "../core/mail.ts";
import { say as signupSay } from "../core/signup.ts";
import { openCompany } from "../core/tenants.ts";
import { address, branch, check as migrated, No, read, SAY as MIGRATE, single, stateOf } from "./migrate.ts";

const HELP = `用法：node scripts/staging.ts setup --yes <主機名> <設定檔>　　開登入帳號與虛構公司，寫設定檔
　　　node scripts/staging.ts build　　　　　　　　　　　　　換上虛構條款再建置
　　　node scripts/staging.ts check <設定檔>　　　　　　　　　驗部署好的網站
只給測試環境用。步驟與要先設的環境變數在 docs/STAGING.md。`;
const SAY: Record<string, string> = {
  no_url: "沒有設 STAGING_DATABASE_URL",
  bad_url: "STAGING_DATABASE_URL 不是 Postgres 網址，或關掉了 TLS（sslmode 不能是 disable、allow、prefer）",
  pooler: MIGRATE.pooler!, connect: MIGRATE.connect!, owner: MIGRATE.owner!, wrong_host: MIGRATE.wrong_host!,
  throwaway: "這個資料庫是給測試程式用的，不能拿來當測試環境",
  busy: "另一個人正在套用或設定。等他做完再執行一次",
  not_migrated: "db/ 的檔沒有全部套用好。先執行 node scripts/migrate.ts 看差在哪裡",
  not_staging: "資料庫名稱裡沒有 staging、裡面有不是這個指令開的公司，或有別人寫的註解。測試環境要用自己的資料庫，不能用正式的",
  bad_site: "STAGING_SITE 要是 https:// 開頭的網站根，結尾沒有斜線（本機可以是 http://127.0.0.1:埠）",
  bad_emails: "STAGING_EMAILS 用逗號分開，最多四個，不能重複或寫錯",
  bad_file: "設定檔要是 .env 開頭的新檔名，它和 .ops 都不能已經存在，資料夾要寫得進去",
  bad_login: "同名的登入帳號已經在，權限比該有的多。先查是誰開的，這裡不會改它",
  failed: "整個取消，資料庫和檔案都沒有變。再執行一次",
  unsure: "提交時斷線，不知道有沒有做完，設定檔已經刪掉。再執行一次就會換新的密碼",
  not_preview: "只有平台的預覽（VERCEL_ENV=preview）或自己的電腦能這樣建置。部署時要加 --target=preview",
  not_restored: "core/legal-text.ts 還是虛構的文字：另一個建置正在跑，或上次被強制關掉。沒有別的在跑就執行 git checkout core/legal-text.ts next-env.d.ts",
  not_built: "next build 沒有做完，原因在上面。條款已經換回原來的",
  bad_settings: "設定檔打不開，或少了 setup 寫的欄位"
};
type Env = Record<string, string | undefined>;
type Deps = { env: Env; say: (line: string) => void; folder?: string };

// ---- setup ----

/** 設定的名稱、登入帳號、它唯一的群組。 */
const LOGINS = [["DATABASE_URL", "staging_site", "iv_app"], ["PAY_DATABASE_URL", "staging_pay", "iv_pay"], ["JOB_DATABASE_URL", "staging_job", "iv_job"], ["OPS_DATABASE_URL", "staging_ops", "iv_ops"]] as const;
const SWEEPS: Record<string, string> = { "/pay/sweep": "CRON_SECRET", "/closing/sweep": "JOB_CRON_SECRET", "/signup/sweep": "SIGNUP_CRON_SECRET", "/leave/sweep": "LEAVE_CRON_SECRET" };
const KEYS = ["AUTH_SECRET", ...Object.values(SWEEPS), "LEAVE_MARK_KEY"];
/** 資料庫的註解記著它開的公司編號：名稱改得掉，公司刪掉時稽核也會清掉。 */
const MARK = "iv-staging ";

/** Neon 的連線池主機；別家的不動。 */
export function pooled(url: string): string {
  const u = new URL(url), host = u.hostname, pool = host.replace(/^([^.]+)/, "$1-pooler");
  if (branch(host) === host && branch(pool) === host) u.hostname = pool;
  return u.toString();
}
const isSite = (x: string) => URL.canParse(x) && new URL(x).origin === x && (x.startsWith("https://") || /^http:\/\/127\.0\.0\.1:\d+$/.test(x));
function people(raw: string | undefined): string[] {
  const given = raw?.trim() ? raw.split(",").map((x) => mailbox(x)?.toLowerCase() ?? "") : [];
  if (given.length > 4 || given.some((x) => !x || x.length > 254) || new Set(given).size < given.length) throw new No("bad_emails");
  const fake = Array.from({ length: 8 }, (_, i) => `staging-${i + 1}@example.com`).filter((x) => !given.includes(x));
  return [...given, ...fake].slice(0, 4);
}

/** 開好或換新密碼，回傳密碼。 */
async function login(q: Query, name: string, group: string): Promise<string> {
  // pg_shdepend：直接給它的權限，或它擁有的東西
  const [had] = await q(`select rolsuper or rolinherit or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls
      or exists (select 1 from pg_shdepend d where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid and d.deptype in ('a', 'o'))
      or exists (select 1 from pg_auth_members m where m.member = r.oid and (m.roleid <> $2::regrole or m.admin_option or (to_jsonb(m) ->> 'inherit_option')::boolean))
      or (select count(*) from pg_auth_members m where m.member = r.oid) > 1 as wide from pg_roles r where rolname = $1`, [name, group]);
  if (had?.wide) throw new No("bad_login");
  // 明文送：Neon 不收雜湊過的。只有英數、底線與減號，可以直接放進去；結尾保證大小寫與數字都有
  const pass = `${randomBytes(32).toString("base64url")}Aa1`;
  await q(`${had ? "alter" : "create"} role ${name} login noinherit password '${pass}'`);
  // 明寫：以前設過不能切換身分的，省略時會照舊
  await q(`grant ${group} to ${name} with inherit false, set true`);
  return pass;
}
/** 兩家虛構公司；已經開過就不動。回傳這次有沒有開。 */
async function companies(q: Query, emails: string[]): Promise<boolean> {
  const [d] = await q("select current_database() as db, shobj_description(oid, 'pg_database') as mark from pg_database where datname = current_database()"), all = (await q("select id from iv.tenants")).map((r) => r.id as string);
  const mine: string[] = d!.mark?.startsWith(MARK) ? d!.mark.slice(MARK.length).split(" ") : [];
  if ((d!.mark && !mine[0]) || all.some((id) => !mine.includes(id))) throw new No("not_staging");
  if (mine[0]) return false;
  const [admin, lead, one, two] = emails as [string, string, string, string], ids: string[] = [];
  for (const [name, staff] of [
    ["甲虛構測試公司", [{ email: admin, name: "虛構管理員", admin: true, hire: true }, { email: lead, name: "虛構招募負責人", hire: true }, { email: one, name: "虛構面試官一" }, { email: two, name: "虛構面試官二" }]],
    ["乙虛構測試公司", [{ email: admin, name: "虛構管理員", admin: true }]]
  ] as const) {
    const { tenant } = await openCompany({ tx: (run) => run(q), end: async () => {} }, name, [...staff]);
    await q("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', 20)", [tenant]);
    ids.push(tenant);
  }
  await q(`comment on database "${d!.db.replaceAll('"', '""')}" is '${MARK}${ids.join(" ")}'`);
  return true;
}

async function setup(host: string, file: string, { env, say, folder }: Deps): Promise<void> {
  const url = env.STAGING_DATABASE_URL?.trim(), at = url ? address(url) : null, site = env.STAGING_SITE?.trim() ?? "";
  if (!url) throw new No("no_url");
  if (!at) throw new No("bad_url");
  if (at.pooler) throw new No("pooler");
  if (branch(host) !== branch(at.host)) throw new No("wrong_host");
  if (!isSite(site)) throw new No("bad_site");
  const emails = people(env.STAGING_EMAILS);
  if (!basename(file).startsWith(".env")) throw new No("bad_file");

  let lost = false, committing = false;
  const made: string[] = [], sql = single(url, at.port, () => { lost = true; });
  // 斷線後套件會換一條新的，交易已經不在，再送的會各自提交：斷過就不再送
  const q: Query = async (text, params) => { if (lost) throw new Error("lost"); return [...(await sql.unsafe(text, (params ?? []) as any[]))]; };
  try {
    let db: string;
    try { db = (await q("select current_database() as db"))[0]!.db; } catch { throw new No("connect"); }
    say(`主機 ${at.host}｜資料庫 ${db}`);
    // 還沒有人註冊的正式資料庫也是空的，只看公司分不出來
    if (!db.includes("staging")) throw new No("not_staging");
    try {
      if ((await migrated(sql, read(folder ?? join(import.meta.dirname, "../db")))).todo.length) throw new No("not_migrated");
    } catch (e) { throw e instanceof No && !["owner", "busy", "throwaway"].includes(e.message) ? new No("not_migrated") : e; }

    await q("begin");
    const conf: Record<string, string> = Object.fromEntries(KEYS.map((k) => [k, randomBytes(32).toString("base64url")])), opened = await companies(q, emails);
    for (const [name, user, group] of LOGINS) {
      const u = new URL(url);
      u.search = u.hash = "";
      u.username = user;
      u.password = await login(q, user, group);
      conf[name] = name === "OPS_DATABASE_URL" ? u.toString() : pooled(u.toString());
    }
    conf.PUBLIC_BASE_URL = site;
    const { OPS_DATABASE_URL, ...web } = conf;
    // 寫好才提交：提交了卻沒有檔案，密碼就沒有人知道
    for (const [path, values] of [[file, web], [`${file}.ops`, { OPS_DATABASE_URL }]] as const) {
      try {
        const f = openSync(path, "wx", 0o600);
        made.push(path);
        try { writeFileSync(f, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join("")); } finally { closeSync(f); }
      } catch { throw new No("bad_file"); }
    }
    committing = !lost;
    await q("commit");
    say(`四個登入帳號的密碼都是新的；${opened ? "兩家虛構公司開好了" : "公司與成員照舊"}`);
    say("設定檔與 .ops 寫好了。.ops 不能放進網站");
  } catch (e) {
    for (const path of made) try { rmSync(path, { force: true }); } catch { say(`${basename(path)} 刪不掉，請自己刪`); }
    if (e instanceof No) throw e;
    const state = stateOf(e);
    throw new No(committing && (!state || /^(08|57P)/.test(state)) ? "unsure" : "failed");
  } finally { await sql.end({ timeout: 1 }).catch(() => {}); }
}

// ---- build ----

const FAKE = "這是虛構的文字，只給測試環境使用，沒有任何法律效力。";
/** 形狀和 core/legal-text.ts 一樣。check 會拿每一段去比網頁，所以不用 <、>、&、引號。 */
export const STAGING_TEXTS = {
  user: {
    version: "2026-12-29", approved: "2026-12-29",
    privacy: `${FAKE}\n\n這個網站只放虛構的公司、職缺與應徵者。請不要輸入任何真的個人資料、履歷或面試內容。\n\n這裡的資料隨時會全部刪除，不會通知。`,
    terms: `${FAKE}\n\n按下同意，只是為了試這個步驟能不能用，不會成立任何契約。\n\n這裡的功能隨時會改變或停止，請不要用在真的招募。`
  },
  company: { version: "2026-12-29", approved: "2026-12-29", dpa: `${FAKE}\n\n這裡的公司都是虛構的，沒有真的委託處理任何個人資料。管理員按下同意，只是為了試這個步驟。` }
};
const HEAD = "// 測試環境建置時換上的虛構文字，建完會換回來，不能提交。見 scripts/staging.ts。\n";

async function build(env: Env): Promise<void> {
  if (env.VERCEL_ENV !== "preview" && (env.VERCEL !== undefined || env.VERCEL_ENV !== undefined)) throw new No("not_preview");
  const root = join(import.meta.dirname, "..");
  // next build 也會改 next-env.d.ts
  const kept = ["core/legal-text.ts", "next-env.d.ts"].map((f) => [join(root, f), readFileSync(join(root, f))] as const), [legal, was] = kept[0]!;
  // 不擋的話，假的會被當成原來的留下來。tests/csp-verify.ts 換上的也算
  if (was.toString().includes("虛構")) throw new No("not_restored");
  let pid: number | undefined, stopped = false;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  // next 會再開別的程式：自己一組，整組一起停，才不會換回來之後又被改
  const stop = () => { stopped = true; if (pid) try { process.kill(-pid, "SIGKILL"); } catch { /* 已經結束 */ } };
  for (const s of signals) process.on(s, stop);
  try {
    writeFileSync(legal, `${HEAD}export const TEXTS = ${JSON.stringify(STAGING_TEXTS, null, 2)};\n`);
    const code = await new Promise<number | null>((done) => {
      const p = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "build"], { cwd: root, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "inherit", "inherit"], detached: true });
      pid = p.pid;
      p.once("error", () => done(null)).once("exit", done);
    });
    if (code !== 0 || stopped) throw new No("not_built");
  } finally {
    for (const [f, text] of kept) writeFileSync(f, text);
    for (const s of signals) process.off(s, stop);
  }
}

// ---- check ----

async function check(file: string, { env, say }: Deps): Promise<boolean> {
  let conf: Env = {};
  try { conf = parseEnv(readFileSync(file, "utf8")); } catch { /* 下面當作每一欄都缺 */ }
  const site = conf.PUBLIC_BASE_URL ?? "", pass = env.STAGING_BYPASS?.trim();
  if (!isSite(site) || [...KEYS, ...LOGINS.map(([n]) => n).filter((n) => n !== "OPS_DATABASE_URL")].some((n) => !conf[n])) throw new No("bad_settings");
  /** 不跟轉址：密鑰與放行的標頭只給這個網站。連不上是 status 0。 */
  const get = async (path: string, key?: string) => {
    try {
      const r = await fetch(site + path, { redirect: "manual", signal: AbortSignal.timeout(210_000), headers: { ...(pass && { "x-vercel-protection-bypass": pass }), ...(key && { authorization: `Bearer ${key}` }) } });
      return { status: r.status, headers: r.headers, text: await r.text() };
    } catch { return { status: 0, headers: new Headers(), text: "" }; }
  };
  let good = true;
  const tell = (ok: boolean, what: string, status: number) => { good &&= ok; say(ok ? `對：${what}` : `不對：${what}（${status ? `回 ${status}` : "連不上"}）`); };

  const login = await get("/login"), csp = login.headers.get("content-security-policy") ?? "";
  tell(login.status === 200 && login.text.includes("用 Google 帳號登入"), "/login 登入頁打得開", login.status);
  tell(/script-src [^;]*'nonce-[^;]+'/.test(csp) && !csp.includes("'unsafe-") && csp.includes("frame-ancestors 'none'") && login.headers.get("x-content-type-options") === "nosniff"
    && login.headers.get("referrer-policy") === "same-origin" && login.headers.get("cross-origin-opener-policy") === "same-origin", "登入頁有安全規則的標頭", login.status);
  const legal = await get("/legal"), { user, company } = STAGING_TEXTS;
  tell(legal.status === 200 && [user.version, company.version, ...[user.privacy, user.terms, company.dpa].flatMap((t) => t.split("\n\n"))].every((x) => legal.text.includes(x)), "/legal 條款是虛構的那一份", legal.status);
  const signup = await get("/signup");
  tell(signup.status === 200 && signup.text.includes(signupSay("signup_off")), "/signup 註冊說還沒開放", signup.status);
  for (const [path, name] of Object.entries(SWEEPS)) {
    const right = await get(path, conf[name]);
    tell(right.status === 200, `${path} 用對的密鑰是 200`, right.status);
    for (const other of Object.values(SWEEPS).filter((n) => n !== name)) {
      const wrong = await get(path, conf[other]);
      tell(wrong.status === 401, `${path} 用 ${other} 是 401`, wrong.status);
    }
  }
  say(good ? "STAGING ok" : "沒有全過。每一項都回 302 或 401，多半是被 Deployment Protection 擋住：設 STAGING_BYPASS");
  return good;
}

/** 結束碼：0 做完，1 被拒絕或沒做成，2 指令打錯（不連線）。 */
export async function staging(args: string[], d: Deps): Promise<number> {
  const [what, ...rest] = args, plain = (...x: (string | undefined)[]) => x.every((a) => a && !a.startsWith("-"));
  try {
    if (what === "setup" && rest.length === 3 && rest[0] === "--yes" && plain(rest[1], rest[2])) await setup(rest[1]!, rest[2]!, d);
    else if (what === "build" && !rest.length) await build(d.env);
    else if (what === "check" && rest.length === 1 && plain(rest[0])) return (await check(rest[0]!, d)) ? 0 : 1;
    else { d.say(HELP); return 2; }
    return 0;
  } catch (e) {
    const code = e instanceof No ? e.message : "failed";
    d.say(`沒有做（${code}）：${SAY[code]}`);
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await staging(process.argv.slice(2), { env: process.env, say: console.log });
