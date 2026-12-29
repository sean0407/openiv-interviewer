// 面對面面試的伺服器規則：安排一場、名單、查一場、術語、改說話者，以及桌面 App 的登入代碼與裝置憑證。約定見 CONTRACT.md「桌面 App：面對面面試」。
// 能不能做由資料庫決定；桌面 App 只認「被指派的人」，負責人看得到但不能收音，所以這裡多查一次指派。
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { callOpen } from "./call.ts";
import type { DeskInterview, Line, LookReply, Mode, Speaker } from "./contract.ts";
import { as, type Query } from "./db.ts";
import { UserError } from "./errors.ts";
import { id as uuid } from "./hiring.ts";
import { redact, type Person } from "./redact.ts";
import { loginKey } from "./token.ts";

export type Staff = { me: string; tenant: string };

// ---- 安排與查看 ----
/** 安排一場，回傳那一場的 id。已經有還沒開始的就用那一場。會丟：not_found（不是這個職缺的負責人）、candidate_closed、bad_standard。 */
export async function plan(q: Query, who: Staff, candidate: unknown): Promise<string> {
  const at = [uuid(candidate)];
  // 先鎖應徵者：連按兩次不會變成兩場。資料列規則只讓負責人鎖得到
  const [c] = await q("select status, job_id from iv.candidates where id = $1 for no key update", at);
  if (!c) throw new UserError("not_found");
  if (c.status !== "active") throw new UserError("candidate_closed");
  const [had] = await q("select id from iv.interviews where candidate_id = $1 and status = 'planned' order by created_at, id limit 1", at);
  if (had) return had.id as string;
  const [standard] = await q("select id from iv.standards where job_id = $1 and status = 'final' order by version desc limit 1", [c.job_id]);
  if (!standard) throw new UserError("bad_standard");
  const made = randomUUID();
  await q("insert into iv.interviews (id, tenant_id, candidate_id, standard_id, mode) values ($1, $2, $3, $4, 'room')", [made, who.tenant, at[0], standard.id]);
  return made;
}

/** 桌面 App 的名單：指派給我、還沒結束的。看不到職缺名稱（不是職缺成員）時是空字串。 */
export async function mine(q: Query): Promise<DeskInterview[]> {
  const rows = await q(`select i.id, c.name, j.title, i.mode, i.status, i.started_at from iv.interviews i
    join iv.candidates c on c.id = i.candidate_id left join iv.jobs j on j.id = c.job_id
    where i.status <> 'ended' and iv.assigned(c.id) order by i.status, i.created_at desc, i.id`);
  return rows.map((r) => ({ id: r.id, candidate_name: r.name, job_title: r.title ?? "", mode: r.mode, status: r.status, started_at: r.started_at?.toISOString() ?? null }));
}

/** 被指派的人才能收音、寫逐字稿、結束；其他人（包括負責人）一律當作找不到。 */
export async function assigned(q: Query, interview: unknown): Promise<string> {
  const at = uuid(interview);
  if (!(await q("select iv.assigned_interview($1) as yes", [at]))[0]!.yes) throw new UserError("not_found");
  return at;
}

/** 能不能用線上會議收音：網站開放了，而且逐字稿與線上會議都同意。查詢裡接在 iv.candidates c 後面用。 */
const CALL = "iv.consented(c.id, 'transcript') and iv.consented(c.id, 'call') as call";

export type Looked = Omit<LookReply, "terms"> & { from: Source };
/** 桌面 App 查一場。術語要另外用 terms(from) 算，不要在交易裡算。 */
export async function look(q: Query, interview: unknown): Promise<Looked> {
  const at = await assigned(q, interview);
  const [r] = await q(`select i.status, iv.consented(c.id, 'transcript') as transcript, ${CALL}, c.name, c.email, j.title, j.description, s.body,
      (select coalesce(max(l.end_ms), 0) from iv.lines l where l.interview_id = i.id) as last_ms,
      (select string_agg(concat_ws(E'\\n', k.name, k.description, array_to_string(k.questions, E'\\n'), array_to_string(k.levels, E'\\n')), E'\\n' order by k.position) from iv.skills k where k.standard_id = i.standard_id) as skills
    from iv.interviews i join iv.candidates c on c.id = i.candidate_id left join iv.jobs j on j.id = c.job_id left join iv.resumes s on s.candidate_id = c.id
    where i.id = $1`, [at]);
  if (!r) throw new UserError("not_found");
  return { status: r.status, transcript: r.transcript, call: callOpen() && r.call, last_ms: Number(r.last_ms), from: { who: { name: r.name, email: r.email }, company: [r.title, r.description, r.skills].filter(Boolean).join("\n"), resume: r.body ?? "" } };
}

const SPEAKERS: unknown[] = ["candidate", "interviewer", "unknown"] satisfies Speaker[];
/** 改說話者，記下是誰改的。會丟：not_found、bad_speaker、no_consent、no_call_consent（線上會議收的句子）、candidate_closed。 */
export async function setSpeaker(q: Query, interview: unknown, line: unknown, speaker: unknown) {
  if (!SPEAKERS.includes(speaker)) throw new UserError("bad_speaker");
  const at = [await assigned(q, interview), uuid(line)];
  await q("select iv.set_speaker($1, $2, $3)", [...at, speaker]);
  // 網站沒開放線上會議就和撤回一樣；丟了就連改的一起取消
  if (!callOpen() && (await q("select 1 from iv.lines where interview_id = $1 and client_id = $2 and way = 'call'", at))[0]) throw new UserError("no_call_consent");
}

/** 網頁的名單。mine：指派給我。ended 只列最近的 ENDED 場。 */
export type Listed = { id: string; name: string; job: string | null; status: LookReply["status"]; mode: Mode; mine: boolean };
export const ENDED = 50;
export const interviews = async (q: Query): Promise<Listed[]> =>
  (await q(`select id, name, job, status, mode, mine from (
      select i.id, c.name, j.title as job, i.status, i.mode, i.created_at, iv.assigned(c.id) as mine, row_number() over (partition by i.status order by i.ended_at desc nulls last, i.created_at desc, i.id) as n
      from iv.interviews i join iv.candidates c on c.id = i.candidate_id left join iv.jobs j on j.id = c.job_id) x
    where status <> 'ended' or n <= $1 order by case status when 'live' then 0 when 'planned' then 1 else 2 end, n`, [ENDED])) as Listed[];

/** 可以安排面試的應徵者：我負責的職缺裡、還在進行中的。 */
export type Ready = { id: string; name: string; email: string; job: string };
export const ready = async (q: Query): Promise<Ready[]> =>
  (await q("select c.id, c.name, c.email, j.title as job from iv.candidates c join iv.jobs j on j.id = c.job_id where c.status = 'active' and iv.leads(c.job_id) order by c.created_at desc, c.id")) as Ready[];

/** 面試頁要的全部；負責人與被指派的人看得到，其他人丟 not_found。started：開始過；沒開始就取消的也是 ended。transcript：現在能不能記錄逐字稿。call：能不能用線上會議收音。 */
export type Page = { id: string; candidate: string; name: string; job: string | null; status: LookReply["status"]; mode: Mode; mine: boolean; lead: boolean; started: boolean; active: boolean; transcript: boolean; call: boolean; lines: Line[] };
export async function page(q: Query, interview: unknown): Promise<Page> {
  const at = [uuid(interview)];
  const [r] = await q(`select i.id, c.id as candidate, c.name, j.title as job, i.status, i.mode, iv.assigned(c.id) as mine, iv.leads_candidate(c.id) as lead, i.started_at is not null as started, c.status = 'active' as active, iv.consented(c.id, 'transcript') as transcript, ${CALL}
    from iv.interviews i join iv.candidates c on c.id = i.candidate_id left join iv.jobs j on j.id = c.job_id where i.id = $1`, at);
  if (!r) throw new UserError("not_found");
  return { ...(r as Omit<Page, "lines">), call: callOpen() && r.call, lines: (await q("select client_id, speaker, text, start_ms, end_ms from iv.lines where interview_id = $1 order by start_ms, client_id", at)) as Line[] };
}

// ---- 術語 ----
/** company：職缺與標準，公司自己寫的。resume：應徵者寫的，裡面的人名認不完，所以挑得比較嚴。 */
export type Source = { who: Person; company: string; resume: string };
const MOST = 200;
const WORD = /(?<![\w@.])[a-z][a-z\d]*(?:[./&'-][a-z\d]+)*[+#]{0,2}(?![\w@])/gi;
// 履歷裡「大寫開頭」和「全大寫」的字可能是人名（Wendy、CHEN），只收認得的；見 tool()
const KNOWN = new Set(`acrobat agile airflow airtable ajax akamai angular ansible apache api asana aws azure babel bash bigquery bitbucket blender bootstrap canva cassandra cisco clickhouse cloudflare cobol confluence crm css databricks datadog dbt delphi django docker dreamweaver drupal elasticsearch electron elixir erlang erp etl excel express facebook figma firebase flask flink flutter fortran gcp git github gitlab go golang google grafana gradle graphql groovy grpc hadoop haskell helm heroku hibernate hive html http hubspot illustrator indesign instagram istio java javascript jenkins jest jira jquery json kafka keras kibana kotlin kpi kubernetes lambda laravel latex linkedin linux looker lua magento mariadb marketo matlab maven memcached microsoft mongodb mqtt mysql netsuite nginx nlp node notion numpy nuxt oauth okr oracle outlook pandas perl photoshop php playwright postgres postgresql postman powerpoint premiere prometheus puppet python pytorch qlik rabbitmq rails react redis redshift redux ros ruby rust salesforce sap sas sass scala scrum selenium seo sem shopify sketch slack snowflake spark splunk spring spss sql sqlite sqlserver stata storybook svelte swift tableau tailwind tcp tensorflow terraform toeic toefl typescript ubuntu ui unity unix unreal ux vercel vim vite vue webpack windows wordpress xcode xml yarn zabbix zapier zendesk zoom`.split(/\s+/));
const PLAIN = new Set(`a about after all also an and any are as at be been before both but by can contact course date degree department description do duties each education email english experience for from gender graduate had has have he her his how i if in including into is it its job languages may me mobile more most mr mrs ms my name nationality no not objective of ok on or other our out over personal phone position present professional profile project projects qualifications references requirements responsibilities resume school she skill skills so some such summary tel than that the their them then there these they this to up us was we were what when where which while who will with work would yes you your jan feb mar apr may jun jul aug sep sept oct nov dec january february march april june july august september october november december mon tue wed thu fri sat sun monday tuesday wednesday thursday friday saturday sunday`.split(/\s+/));
/** 大小寫混用。McDonald、DeSouza 是人名的寫法，不算。 */
const mixed = (w: string) => /[a-z][A-Z]|[A-Z]{2}[a-z]/.test(w) && !/^(?:Ma?c|D[aeiou]|L[aeiou]|Van|O')'?[A-Z]/.test(w);
/** 看得出是工具或縮寫，不會是人名：認得的、大小寫混用的，或 K8s、CI/CD、C++ 這種由短縮寫組成的。Wendy、CHEN、Mei-Ling、Amy/Lin、amy2020 都不算。 */
function tool(w: string) {
  const parts = w.split(/[^A-Za-z]+/).filter(Boolean), sure = (x: string) => KNOWN.has(x.toLowerCase()) || mixed(x);
  return parts.length === 1 && parts[0] === w ? sure(w) : !w.includes("'") && parts.every((x) => sure(x) || (x.length < 4 && (x === x.toUpperCase() || (x === x.toLowerCase() && w.replace(/\D/g, "").length < 3))));
}
/** 英文句子的第一個字（Manage a team）本來就大寫，看不出是不是名稱 */
const opens = (text: string, from: number, to: number) => /(?:^|[\n.,;!?:()•*-])\s*$/.test(text.slice(Math.max(0, from - 5), from)) && /^ [a-z]/.test(text.slice(to, to + 2));
const kept = new Map<string, string[]>();

/** 給語音辨識修正用的字：英文的工具、產品、縮寫。姓名、Email、電話先遮掉，再逐字核對一次。中文不挑：切不準的詞會把對的字改錯。 */
export function terms({ who, company, resume }: Source): string[] {
  // 收音中 App 每 5 秒查一次，履歷沒變就不用重算。只記雜湊與算好的術語
  const key = createHash("sha256").update(JSON.stringify([who.name, who.email, company, resume])).digest("base64");
  const had = kept.get(key);
  if (had) return had;
  const clean = (s: string) => redact(s, who).replace(/\[[^\][\n]{1,6}\]/g, "\n").normalize("NFKC");
  const pieces = (s: string) => s.toLowerCase().split(/[^\p{L}\d]+/u).filter((x) => /[a-z]/.test(x) && x.length > 1);
  const names = [...pieces(who.name), ...pieces(who.email.split("@")[0]!)], host = who.email.split("@")[1]?.toLowerCase();
  const personal = (w: string) => { const l = w.toLowerCase(), own = pieces(w); return l === host || names.some((n) => own.includes(n) || (n.length > 3 && l.includes(n))) || w.replace(/\D/g, "").length > 4; };
  const out = new Map<string, string>();
  const take = (text: string, strict: boolean) => {
    for (const { 0: w, index } of text.matchAll(WORD)) {
      const l = w.toLowerCase();
      if (w.length < 2 || w.length > 60 || out.has(l) || !/[A-Z\d+#]/.test(w) || PLAIN.has(l) || personal(w)) continue;
      if (tool(w) || !(strict || opens(text, index, index + w.length))) out.set(l, w);
    }
  };
  take(clean(company), false);
  take(clean(resume), true);
  const made = [...out.values()].slice(0, MOST);
  if (kept.size >= 200) kept.delete(kept.keys().next().value!);
  kept.set(key, made);
  return made;
}

// ---- 桌面 App 登入 ----
/** 和 core/session.ts 的 secret() 一樣；那個檔要在 Next 裡才載入得了。 */
export function key() {
  const s = process.env.AUTH_SECRET ?? "";
  if (s.length < 32) throw new Error("AUTH_SECRET is missing or too short");
  return s;
}
// 前面加用途：代碼不能拿去當登入 cookie，反過來也不行
const sign = (use: string, body: string) => createHmac("sha256", key()).update(`${use}\0${body}`).digest();
const SECONDS = 60;

export type Request = { challenge: string; state: string };
/** 網址或 cookie 帶來的登入請求。格式完全對才算：challenge 是 SHA-256 的 base64url，state 只有英數、- 與 _。 */
export function request(challenge: unknown, state: unknown): Request | null {
  return typeof challenge === "string" && /^[\w-]{43}$/.test(challenge) && typeof state === "string" && /^[\w-]{1,128}$/.test(state) ? { challenge, state } : null;
}

/** 核對碼：App 等登入時也顯示同一組，讓本人比對是不是自己那台。只給人看，不是憑證。 */
export const checkCode = (challenge: string) =>
  String(createHash("sha256").update(challenge).digest().readUInt32BE(0) % 1_000_000).padStart(6, "0").replace(/^.../, "$& ");

/** 本人按「允許」之後給的代碼：60 秒，要配上 App 自己的 verifier 才換得到憑證。key 是瀏覽器登入帶著的（core/token.ts）。 */
export function deskCode(who: Staff & { key?: string }, challenge: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify([who.me, who.tenant, challenge, now + SECONDS * 1000, randomBytes(12).toString("base64url"), who.key ?? null])).toString("base64url");
  return `${body}.${sign("desk-code", body).toString("base64url")}`;
}

/** 用代碼換裝置憑證；資料庫只存雜湊。任何不對都丟 state。me、tenant 讓 App 知道留在電腦裡的字是誰的。
 * system 是 App 說的系統種類，只認得 mac 與 windows，其他一律記成 unknown，不留原文。 */
export async function deskToken(code: unknown, verifier: unknown, system?: unknown): Promise<{ token: string; expires_at: Date } & Staff> {
  const bad = () => new UserError("state");
  if (typeof code !== "string" || code.length > 1000 || typeof verifier !== "string" || !/^[\w.~-]{43,128}$/.test(verifier)) throw bad();
  const [body, given, more] = code.split(".");
  if (!body || !given || more !== undefined) throw bad();
  const want = sign("desk-code", body), got = Buffer.from(given, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw bad();
  const [me, tenant, challenge, exp, , key] = JSON.parse(Buffer.from(body, "base64url").toString()) as [string, string, string, number, string, string | null | undefined];
  if (exp <= Date.now() || createHash("sha256").update(verifier).digest("base64url") !== challenge) throw bad();
  // 憑證由代碼算出來，雜湊在資料庫是唯一的：同一個代碼再換一次會撞到，所以只能用一次，好幾台伺服器也一樣
  const token = sign("desk-token", `${body}\0${verifier}`).toString("base64url");
  try {
    const row = await as({ me, tenant }, async (q) => {
      const [made] = await q("insert into iv.devices (tenant_id, account_id, token_hash, system) values ($1, $2, $3, $4) returning expires_at", [tenant, me, hashed(token), system === "mac" || system === "windows" ? system : "unknown"]);
      // 寫入之後才比：寫入會等正在解除 Google 綁定的人（同一把公司的鎖）；先比的話，等的時候解除的看不到。丟錯，剛寫的也取消
      if ((await loginKey(q, me)) !== (key ?? undefined)) throw bad();
      return made;
    });
    return { token, expires_at: row!.expires_at as Date, me, tenant };
  } catch (e) {
    // 用過了，或這段時間裡被停用（資料列規則不准，或排在停用後面的 iv.check_device 丟 state）；其他照原樣丟，App 才會說暫時不行
    const { code: why, message } = e as { code?: string; message?: string };
    if (why === "23505" || message === "state" || (why === "42501" && message?.includes("row-level security"))) throw bad();
    throw e;
  }
}

const hashed = (token: string) => createHash("sha256").update(token).digest("hex");
const bearer = (authorization: string | null) => /^Bearer ([\w-]{43,200})$/i.exec(authorization ?? "")?.[1];
/** 裝置憑證是誰的。作廢、過期、停用、停權都丟 signed_out。 */
export async function deviceOwner(authorization: string | null): Promise<Staff> {
  const token = bearer(authorization);
  const [row] = token ? await as({ me: null, tenant: null }, async (q) => {
    // 先記再看：剛好有人正在登出這一台，會等他做完，下面看到的就是已經作廢
    await q("select iv.device_seen($1)", [hashed(token)]);
    return q("select account_id, tenant_id from iv.device($1)", [token]);
  }) : [];
  if (!row) throw new UserError("signed_out");
  return { me: row.account_id as string, tenant: row.tenant_id as string };
}
/** 這張憑證是不是被登出（作廢）的，過期不算。App 看到才會停止收音。 */
export async function deviceRevoked(authorization: string | null): Promise<boolean> {
  const token = bearer(authorization);
  return !!token && !!(await as({ me: null, tenant: null }, (q) => q("select iv.device_revoked($1) as yes", [token])))[0]!.yes;
}
/** 這張憑證的雜湊，放進 App 的網頁登入（core/token.ts 的 device）。先用 deviceOwner 確認有效。 */
export const deviceMark = (authorization: string | null) => hashed(bearer(authorization)!);
/** 同一場只能一台電腦收音，規則在 db/0010_recorder.sql。claim：沒有別台佔著就由這台佔住（自己的過期了也算）；不是就只看，還沒過期的那台順便延長。會丟：other_device、not_found、signed_out。 */
export const hold = async (q: Query, interview: string, authorization: string | null, claim: boolean) =>
  void (await q("select iv.hold_interview($1, $2, $3)", [interview, bearer(authorization), claim]).catch((e) => {
    // 查的同時負責人正好刪掉這位應徵者：就是沒有這一場了，不是系統忙
    throw (e as { code?: string }).code === "23503" ? new UserError("not_found") : e;
  }));
/** 收音中的查詢：最後佔位的還是這台就延長，斷線多久都可以；只延長，不搶。規則在 db/0012_renew.sql。會丟：other_device（別台正在收）、taken_over（別台接手過，現在沒在收）、not_found、signed_out。 */
export const renew = async (q: Query, interview: string, authorization: string | null) =>
  void (await q("select iv.renew_interview($1, $2)", [interview, bearer(authorization)]));
/** 登出這台電腦：只作廢帶來的這一張。已經無效的都丟 signed_out；同時叫兩次，只有一次成功。 */
export async function revokeDevice(authorization: string | null): Promise<void> {
  const who = await deviceOwner(authorization), hash = deviceMark(authorization);
  const done = await as(who, (q) => q("update iv.devices set revoked_at = now() where token_hash = $1 and revoked_at is null and expires_at > now() returning id", [hash]));
  if (!done.length) throw new UserError("signed_out");
}
