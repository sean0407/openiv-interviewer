// IV4 的伺服器端：桌面 App 用的 /api/desk。真的資料庫規則（PGlite），直接呼叫 route.ts，不經過瀏覽器。
// 帳與句子直接看資料表。寫功能的人不能改這個檔。介面見 CONTRACT.md「桌面 App：面對面面試」。
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { DeskInterview, Line } from "../core/contract.ts";
import { as, localDb, type Db, type Query } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { open } from "../core/token.ts";
import { sha } from "./candidates-kit.ts";
import { company, line, refused, type Company } from "./quota-kit.ts";

process.env.AUTH_SECRET = "k".repeat(32);
// 變數路徑：還沒寫的時候，錯在各項測試裡，不是整個檔案開不起來
const load = (path: string) => import(path) as Promise<any>;
const live = () => load("../core/live.ts") as Promise<{ deskCode: (who: { me: string; tenant: string }, challenge: string, now?: number) => string; plan: (q: Query, who: { me: string; tenant: string }, candidate: unknown) => Promise<string> }>;
const ROUTES: [RegExp, string][] = [
  [/^\/token$/, "token"], [/^\/session$/, "session"], [/^\/interviews$/, "interviews"], [/^\/interviews\/([^/]*)$/, "interviews/[id]"],
  [/^\/interviews\/([^/]*)\/(start|lines|end)$/, "interviews/[id]/$2"], [/^\/interviews\/([^/]*)\/lines\/([^/]*)$/, "interviews/[id]/lines/[line]"]
];
type Sent = { token?: string | null; body?: unknown; raw?: string; headers?: Record<string, string> };
async function call(method: string, path: string, { token, body, raw, headers }: Sent = {}) {
  const [pattern, folder] = ROUTES.find(([p]) => p.test(path))!, m = pattern.exec(path)!;
  const handler = (await load(`../app/api/desk/${folder.replace("$2", m[2] ?? "")}/route.ts`))[method] as (r: Request, c: unknown) => Promise<Response>;
  const text = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  const request = new Request(`https://opensaid.example.com/api/desk${path}`, { method, ...(text !== undefined && { body: text }), headers: { ...(text !== undefined && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  const res = await handler(request, { params: Promise.resolve({ id: m[1], line: folder.endsWith("[line]") ? m[2] : undefined }) });
  assert.match(res.headers.get("cache-control") ?? "", /no-store/, `${method} ${path} 不能被快取`);
  // 204 沒有內容
  const said = await res.text();
  return { status: res.status, json: said ? JSON.parse(said) : null, headers: res.headers };
}
/** revoked：憑證是被作廢的，不是過期 */
async function no(p: ReturnType<typeof call>, status: number, code: string, revoked = false) {
  const r = await p;
  assert.deepEqual([r.status, r.json], [status, { error: { code, message: MESSAGES[code], ...(revoked && { revoked }) } }]);
}
const yes = async (p: ReturnType<typeof call>) => { const r = await p; assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json; };

const kept = globalThis as unknown as { ivDb?: Promise<Db> };
let on: Db, c: Company, other: Company;
before(async () => {
  on = await localDb();
  kept.ivDb = Promise.resolve(on);
  c = await company(on, 50);
  other = await company(on, 50);
});
after(() => on?.end());
/** 不經過登入流程，直接放一張裝置憑證。 */
async function device(who: { me: string; tenant: string }) {
  const token = randomBytes(32).toString("base64url");
  await c.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [who.tenant, who.me, sha(token)]);
  return token;
}
const withdraw = (candidate: string) => c.sys("insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) select tenant_id, candidate_id, item, false, notice_id from iv.consents where candidate_id = $1 and item = 'transcript' limit 1", [candidate]);
const at = (id: string, more = "") => `/interviews/${id}${more}`;
async function started(who = c.iv) {
  const token = await device(who), { id, candidate } = await c.planned([who]);
  await yes(call("POST", at(id, "/start"), { token, body: { mode: "room" } }));
  return { token, id, candidate };
}
const verifier = () => { const v = randomBytes(32).toString("base64url"); return { v, challenge: createHash("sha256").update(v).digest("base64url") }; };

test("登入：代碼加上 App 自己的祕密才換得到憑證，只能換一次，60 秒內", async () => {
  const { deskCode } = await live(), { v, challenge } = verifier();
  const code = deskCode(c.iv, challenge);
  assert.match(code, /^[\w.-]+$/, "要能放進 opensaid:// 連結");
  const devices = async () => (await c.sys("select token_hash, expires_at from iv.devices where account_id = $1", [c.iv.me])) as { token_hash: string; expires_at: Date }[];
  const had = (await devices()).length;
  await no(call("POST", "/token", { body: { code, verifier: verifier().v } }), 400, "state");
  await no(call("POST", "/token", { body: { code: `${code}x`, verifier: v } }), 400, "state");
  await no(call("POST", "/token", { body: { code: deskCode(c.iv, challenge, Date.now() - 61_000), verifier: v } }), 400, "state");
  for (const body of [{}, { code }, { code: 1, verifier: v }, { code, verifier: "" }, null, []]) await no(call("POST", "/token", { body }), 400, "state");
  assert.equal((await devices()).length, had, "被拒絕的不能留下憑證");
  const got = await yes(call("POST", "/token", { body: { code, verifier: v } }));
  assert.deepEqual(Object.keys(got).sort(), ["expires_at", "me", "tenant", "token"]);
  assert.ok(got.token.length >= 43);
  const mine = (await devices()).find((d) => d.token_hash === sha(got.token));
  assert.ok(mine, "資料庫只存雜湊，而且用得了");
  assert.equal(got.expires_at, mine.expires_at.toISOString());
  assert.ok(!JSON.stringify(await c.sys("select * from iv.devices", [])).includes(got.token));
  await no(call("POST", "/token", { body: { code, verifier: v } }), 400, "state");
  assert.equal((await devices()).length, had + 1);
  await yes(call("GET", "/interviews", { token: got.token }));
});

test("只認裝置憑證：沒帶、網頁登入、作廢、過期、停權、停用都是 401", async () => {
  const token = await device(c.iv), all = (t: string | null, headers?: Record<string, string>) => [
    call("GET", "/interviews", { token: t, headers }), call("GET", at(randomUUID()), { token: t, headers }), call("POST", "/session", { token: t, headers, body: {} }),
    call("POST", at(randomUUID(), "/start"), { token: t, headers, body: { mode: "room" } }), call("POST", at(randomUUID(), "/lines"), { token: t, headers, body: { lines: [] } }),
    call("PATCH", at(randomUUID(), `/lines/${randomUUID()}`), { token: t, headers, body: { speaker: "unknown" } }), call("POST", at(randomUUID(), "/end"), { token: t, headers, body: {} })
  ];
  // 換網頁登入的那一個（第三個）不用說是不是被作廢，結果一樣是重新登入
  const out = async (t: string | null, headers?: Record<string, string>, revoked = false) => { for (const [i, p] of all(t, headers).entries()) await no(p, 401, "signed_out", revoked && i !== 2); };
  await out(null);
  await out("not-a-token");
  const web = (await call("POST", "/session", { token, body: {} })).headers.get("set-cookie")!.split(";")[0]!;
  await out(null, { cookie: web }); // 別的網站借用瀏覽器登入也送不出去
  await out(null, { authorization: `Basic ${token}` });
  await c.sys("update iv.devices set revoked_at = now() where token_hash = $1", [sha(token)]);
  await out(token, undefined, true);
  const old = await device(c.iv);
  await c.sys("update iv.devices set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where token_hash = $1", [sha(old)]);
  await out(old);
  const x = await company(on, 1), theirs = await device(x.iv);
  await x.suspend();
  await out(theirs, undefined, true);
  const y = await company(on, 1), gone = await device(y.iv);
  await y.sys("update iv.memberships set active = false where account_id = $1", [y.iv.me]);
  await out(gone, undefined, true);
});

test("名單：只有指派給我、還沒結束的", async () => {
  const me = await c.person(), token = await device(me);
  assert.deepEqual(await yes(call("GET", "/interviews", { token })), { interviews: [] });
  const a = await c.planned([me]), b = await c.planned([me, c.iv]), done = await c.planned([me]);
  await c.planned([c.iv]);
  await yes(call("POST", at(b.id, "/start"), { token, body: { mode: "room" } }));
  await yes(call("POST", at(done.id, "/end"), { token, body: {} }));
  const { interviews } = (await yes(call("GET", "/interviews", { token }))) as { interviews: DeskInterview[] };
  assert.deepEqual(new Set(interviews.map((i) => i.id)), new Set([a.id, b.id]));
  const started_at = (await c.row(b.id)).started_at!.toISOString();
  assert.deepEqual(interviews.find((i) => i.id === b.id), { id: b.id, candidate_name: "林測試", job_title: "", mode: "room", status: "live", started_at }, "不是職缺成員的人看不到職缺名稱（資料庫規則），回空字串，不能因此漏掉這一場");
  assert.deepEqual([interviews.find((i) => i.id === a.id)!.status, interviews.find((i) => i.id === a.id)!.started_at], ["planned", null]);
  const { id } = await c.planned([c.onJob]);
  assert.deepEqual((await yes(call("GET", "/interviews", { token: await device(c.onJob) }))).interviews.map((i: DeskInterview) => [i.id, i.job_title]), [[id, "門市主管"]]);
  // 負責人看得到，但沒被指派就不能收音，不列出來
  assert.deepEqual(await yes(call("GET", "/interviews", { token: await device(c.lead) })), { interviews: [] });
  assert.deepEqual(await yes(call("GET", "/interviews", { token: await device(other.iv) })), { interviews: [] });
});

test("查一場：同意、狀態、最後時間；沒被指派、別家公司、亂填的編號都是 404", async () => {
  const { token, id, candidate } = await started();
  assert.deepEqual({ ...(await yes(call("GET", at(id), { token }))), terms: 0 }, { status: "live", transcript: true, call: false, last_ms: 0, terms: 0 }, "call：網站沒有開放線上會議（OPENSAID_CALL）就是 false");
  await yes(call("POST", at(id, "/lines"), { token, body: { lines: [line("一", { start_ms: 100, end_ms: 900 }), line("二", { start_ms: 0, end_ms: 50 })] } }));
  assert.equal((await yes(call("GET", at(id), { token }))).last_ms, 900);
  await withdraw(candidate);
  assert.equal((await yes(call("GET", at(id), { token }))).transcript, false);
  for (const who of [c.lead, c.onJob, c.admin, other.iv, other.lead]) await no(call("GET", at(id), { token: await device(who) }), 404, "not_found");
  for (const bad of [randomUUID(), "1", "%00", "' or 1=1"]) await no(call("GET", at(bad), { token }), 404, "not_found");
});

test("術語：從職缺、標準與履歷挑，不帶出個資", async () => {
  const { token, id, candidate } = await started(c.onJob);
  await c.sys("update iv.jobs set description = '熟悉 PostgreSQL 與 CI/CD，英文 fluent' where id = $1", [c.job]);
  await c.sys("update iv.candidates set name = '林測試 Wendy Featherby', email = 'lintest.w@example.com' where id = $1", [candidate]);
  await c.sys("insert into iv.resumes (tenant_id, candidate_id, body) values ($1, $2, $3)", [c.tenant, candidate, `林測試 Wendy Featherby\nLinTest.W@Example.com\n0912-345-678\nWendy Featherby 用 Kubernetes 與 TypeScript 做過後台\n${Array.from({ length: 400 }, (_, i) => `Tool${i}X`).join(" ")} ${"A".repeat(300)}`]);
  const { terms } = (await yes(call("GET", at(id), { token }))) as { terms: string[] };
  for (const t of ["PostgreSQL", "Kubernetes", "TypeScript"]) assert.ok(terms.includes(t), `少了 ${t}`);
  assert.ok(terms.length <= 200 && terms.every((t) => typeof t === "string" && t.length >= 2 && t.length <= 60), "最多 200 個，每個 2 到 60 字");
  assert.equal(new Set(terms.map((t) => t.toLowerCase())).size, terms.length, "不重複");
  // 還沒有履歷、也不是職缺成員，照樣查得到
  const b = await started();
  assert.ok(Array.isArray((await yes(call("GET", at(b.id), { token: b.token }))).terms));
  assert.doesNotMatch(terms.join(" "), /林測試|wendy|featherby|lintest|example\.com|0912|345-?678/i);
});

test("開場：重送相同；沒同意、沒場次、已結束各有代碼；不會自己改成手動", async () => {
  const token = await device(c.iv), start = (id: string, body: unknown = { mode: "room" }) => call("POST", at(id, "/start"), { token, body });
  const a = await c.planned();
  const first = await yes(start(a.id));
  assert.deepEqual(first, { started_at: (await c.row(a.id)).started_at!.toISOString() });
  assert.deepEqual(await yes(start(a.id)), first);
  await no(start(a.id, { mode: "manual" }), 409, "already_started");
  const quiet = await c.planned([c.iv], false);
  await no(start(quiet.id), 409, "no_consent");
  assert.equal((await c.row(quiet.id)).status, "planned");
  for (const body of [{ mode: "x" }, {}, null, "room"]) await no(start((await c.planned()).id, body), 400, "bad_mode");
  const end = await c.planned();
  await yes(call("POST", at(end.id, "/end"), { token, body: {} }));
  await no(start(end.id), 409, "interview_ended");
  // 負責人看得到，但沒被指派：不能替別人開場佔掉場次
  const b = await c.planned();
  await no(call("POST", at(b.id, "/start"), { token: await device(c.lead), body: { mode: "room" } }), 404, "not_found");
  assert.equal((await c.row(b.id)).status, "planned");
  await no(call("POST", at(b.id, "/start"), { token: await device(other.iv), body: { mode: "room" } }), 404, "not_found");
  const poor = await company(on, 0), x = await poor.planned();
  await no(call("POST", at(x.id, "/start"), { token: await device(poor.iv), body: { mode: "room" } }), 409, "no_interviews_left");
});

test("逐字稿：重送不重複、只扣一場；空白句不存不扣，但要說不用再送", async () => {
  const { token, id } = await started(), send = (lines: unknown) => call("POST", at(id, "/lines"), { token, body: { lines } });
  const used = async () => (await c.used()).filter((x) => x === id).length;
  const blank = [line(""), line(" \n"), line("\u200b")];
  assert.deepEqual(await yes(send(blank)), { saved: blank.map((l) => l.client_id) });
  assert.deepEqual([await c.lines(id), await used()], [[], 0], "空白句扣了場或存了進去");
  const batch = [line("第一句\0"), blank[0]!, line("第二句", { speaker: "interviewer", start_ms: 5, end_ms: 9 })];
  for (let i = 0; i < 3; i++) assert.deepEqual(await yes(send(batch)), { saved: batch.map((l) => l.client_id) });
  assert.deepEqual([(await c.lines(id)).map((l) => l.text), await used()], [["第一句", "第二句"], 1]);
  // 同一個編號、不同內容：不能改掉原本的
  await yes(send([{ ...batch[2]!, text: "被改掉" }]));
  assert.deepEqual((await c.lines(id)).map((l) => l.text), ["第一句", "第二句"]);
  const full = Array.from({ length: 50 }, (_, i) => line(`多 ${i}`));
  assert.equal((await yes(send(full))).saved.length, 50);
  assert.equal(await used(), 1);
  assert.deepEqual(await yes(send([])), { saved: [] });
});

test("逐字稿：內容不對整批不存，代碼是 refused", async () => {
  const { token, id } = await started();
  const good = line("好的一句"), send = (s: Sent) => call("POST", at(id, "/lines"), { token, ...s });
  for (const lines of [Array.from({ length: 51 }, () => line()), "x", null, undefined, [good, { ...good, client_id: "1" }], [good, line("x", { start_ms: -1 })], [good, line("x", { start_ms: 5, end_ms: 4 })], [good, line("x", { speaker: "me" as Line["speaker"] })], [good, line("字".repeat(10_001))]])
    await no(send({ body: { lines } }), 400, "refused");
  for (const raw of ["", "{", "[]", "null", "1"]) await no(send({ raw }), 400, "refused");
  assert.deepEqual(await c.lines(id), []);
});

test("撤回之後：新的句子不收，之前存過的重送照樣說存好了；結束後也一樣", async () => {
  const { token, id, candidate } = await started(), first = line("撤回前");
  const send = (lines: Line[]) => call("POST", at(id, "/lines"), { token, body: { lines } });
  await yes(send([first]));
  await withdraw(candidate);
  await no(send([line("撤回後")]), 409, "no_consent");
  await no(send([first, line("撤回後")]), 409, "no_consent");
  assert.deepEqual(await yes(send([first])), { saved: [first.client_id] });
  await no(call("PATCH", at(id, `/lines/${first.client_id}`), { token, body: { speaker: "unknown" } }), 409, "no_consent");
  assert.deepEqual((await c.lines(id)).map((l) => l.text), ["撤回前"]);
  const b = await started(), said = line("結束前");
  await yes(call("POST", at(b.id, "/lines"), { token: b.token, body: { lines: [said] } }));
  await yes(call("POST", at(b.id, "/end"), { token: b.token, body: {} }));
  await no(call("POST", at(b.id, "/lines"), { token: b.token, body: { lines: [line("結束後")] } }), 409, "not_live");
  assert.deepEqual(await yes(call("POST", at(b.id, "/lines"), { token: b.token, body: { lines: [said] } })), { saved: [said.client_id] });
});

test("改說話者：只改那一句，記下是誰改的；找不到、沒權限、亂填都擋", async () => {
  const { token, id } = await started(), a = line("甲", { speaker: "interviewer" }), b = line("乙", { speaker: "interviewer" });
  await yes(call("POST", at(id, "/lines"), { token, body: { lines: [a, b] } }));
  const fix = (l: string, body: unknown = { speaker: "candidate" }, t = token) => call("PATCH", at(id, `/lines/${l}`), { token: t, body });
  await yes(fix(a.client_id));
  await yes(fix(a.client_id));
  const rows = await c.sys("select text, speaker, edited_by from iv.lines where interview_id = $1 order by text", [id]);
  assert.deepEqual(rows.map((r) => [r.text, r.speaker, r.edited_by]).sort(), [["乙", "interviewer", null], ["甲", "candidate", c.iv.me]].sort());
  for (const body of [{ speaker: "me" }, {}, null]) await no(fix(a.client_id, body), 400, "bad_speaker");
  await no(fix(randomUUID()), 404, "not_found");
  await no(fix("x"), 404, "not_found");
  for (const who of [c.lead, other.iv]) await no(fix(a.client_id, undefined, await device(who)), 404, "not_found");
});

test("別人的場次寫不進去、結束不了", async () => {
  const { id } = await started();
  for (const who of [c.lead, c.onJob, other.iv]) {
    const token = await device(who);
    await no(call("POST", at(id, "/lines"), { token, body: { lines: [line("偷寫")] } }), 404, "not_found");
    await no(call("POST", at(id, "/lines"), { token, body: { lines: [line(" ")] } }), 404, "not_found");
    await no(call("POST", at(id, "/end"), { token, body: {} }), 404, "not_found");
  }
  assert.deepEqual([await c.lines(id), (await c.row(id)).status], [[], "live"]);
});

test("結束：重送相同；一句都沒有不扣", async () => {
  const { token, id } = await started();
  const first = await yes(call("POST", at(id, "/end"), { token }));
  assert.deepEqual(first, { ended_at: (await c.row(id)).ended_at!.toISOString() });
  assert.deepEqual(await yes(call("POST", at(id, "/end"), { token, body: {} })), first);
  assert.ok(!(await c.used()).includes(id));
});

test("網頁登入：憑證換成 12 小時內的 cookie，身分與公司相同，程式讀不到", async () => {
  const r = await call("POST", "/session", { token: await device(c.iv), body: {} });
  assert.equal(r.status, 200);
  const cookie = r.headers.get("set-cookie")!, value = /^iv_session=([^;]+)/.exec(cookie)![1]!;
  for (const need of [/;\s*httponly/i, /;\s*samesite=lax/i, /;\s*path=\/(;|$)/i, /;\s*(expires|max-age)=/i]) assert.match(cookie, need);
  const s = open(value, process.env.AUTH_SECRET!)!;
  assert.deepEqual([s.me, s.tenant], [c.iv.me, c.tenant]);
  assert.ok(s.exp > Date.now() + 11 * 3600_000 && s.exp <= Date.now() + 12 * 3600_000 + 1000);
  assert.ok(!JSON.stringify(r.json).includes(value), "cookie 不放進內容");
  const token = await device(c.iv);
  Object.assign(process.env, { NODE_ENV: "production", DATABASE_URL: "postgres://nobody@127.0.0.1/none" }); // 連線已經在 globalThis，不會真的去連
  try { assert.match((await call("POST", "/session", { token, body: {} })).headers.get("set-cookie")!, /;\s*secure/i); } finally { for (const k of ["NODE_ENV", "DATABASE_URL"]) delete (process.env as Record<string, string | undefined>)[k]; }
});

test("登出這台電腦：只作廢帶來的這一張，之後什麼都叫不動；再叫一次是 401", async () => {
  const { token, id } = await started(), mine = await device(c.iv), theirs = await device(other.iv);
  const revoked = async (t: string) => (await c.sys("select revoked_at from iv.devices where token_hash = $1", [sha(t)]))[0]!.revoked_at as Date | null;
  const out = (t: string | null, headers?: Record<string, string>) => call("DELETE", "/session", { token: t, headers });
  const web = (await call("POST", "/session", { token, body: {} })).headers.get("set-cookie")!.split(";")[0]!;
  // 沒帶憑證、只帶 cookie（別的網站借得到）都不行，也不會作廢誰的
  for (const p of [out(null), out(null, { cookie: web }), out("not-a-token"), out(null, { authorization: `Basic ${token}` })]) await no(p, 401, "signed_out");
  assert.equal(await revoked(token), null);
  const r = await out(token);
  assert.deepEqual([r.status, r.json, r.headers.get("set-cookie")], [204, null, null]);
  const when = await revoked(token);
  assert.ok(when);
  const l = line("登出之後的一句");
  for (const p of [call("POST", "/session", { token, body: {} }), out(token)]) await no(p, 401, "signed_out");
  for (const p of [call("GET", "/interviews", { token }), call("GET", at(id), { token }), call("POST", at(id, "/lines"), { token, body: { lines: [l] } })]) await no(p, 401, "signed_out", true);
  assert.equal((await c.sys("select 1 from iv.lines where client_id = $1", [l.client_id])).length, 0);
  assert.deepEqual(await revoked(token), when, "作廢的時間不能被改掉");
  // 同一個人的另一台電腦、別人的都不受影響
  assert.deepEqual([await revoked(mine), await revoked(theirs)], [null, null]);
  await yes(call("GET", "/interviews", { token: mine }));
  await yes(call("GET", "/interviews", { token: theirs }));
  // 換一台登入接著送：同一句還是收得進去
  await yes(call("POST", at(id, "/lines"), { token: mine, body: { lines: [l] } }));
});

test("登出這台電腦：同時叫兩次只有一次 204；過期的、停用的人都是 401", async () => {
  for (let i = 0; i < 5; i++) {
    const token = await device(c.iv), both = await Promise.all([1, 2].map(() => call("DELETE", "/session", { token })));
    assert.deepEqual(both.map((r) => r.status).sort(), [204, 401]);
    assert.equal(both.find((r) => r.status === 401)!.json.error.code, "signed_out");
  }
  const old = await device(c.iv);
  await c.sys("update iv.devices set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where token_hash = $1", [sha(old)]);
  await no(call("DELETE", "/session", { token: old }), 401, "signed_out");
  const y = await company(on, 1), gone = await device(y.iv);
  await y.sys("update iv.memberships set active = false where account_id = $1", [y.iv.me]);
  await no(call("DELETE", "/session", { token: gone }), 401, "signed_out");
});

test("資料庫暫時不行是 503，App 才會留著再送；紀錄裡沒有內容與憑證", async () => {
  const { token, id } = await started(), was = kept.ivDb, log = console.error, said: string[] = [];
  console.error = (...a: unknown[]) => { said.push(a.map((x) => (x instanceof Error ? `${x.stack}` : typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };
  try {
    for (const [e, code] of [[Object.assign(new Error("deadlock 祕密的一句"), { code: "40P01" }), "40P01"], [Object.assign(new Error("connection 祕密的一句"), { code: "08006" }), "unavailable"]] as const) {
      kept.ivDb = Promise.resolve({ tx: async () => { throw e; }, end: async () => {} });
      await no(call("POST", at(id, "/lines"), { token, body: { lines: [line("祕密的一句")] } }), 503, code);
      // 登出時也一樣：說成 401 的話，App 會以為已經作廢
      await no(call("DELETE", "/session", { token }), 503, code);
    }
  } finally {
    kept.ivDb = was;
    console.error = log;
  }
  assert.doesNotMatch(said.join("\n"), new RegExp(`祕密的一句|${token}`));
});

test("安排面試：用這個職缺最新的定案標準；重複按還是同一場；不是負責人不行", async () => {
  const { plan } = await live(), { candidate, id: first } = await c.planned();
  const make = (who: typeof c.lead, id: unknown) => as(who, (q) => plan(q, who, id), on);
  assert.equal(await make(c.lead, candidate), first, "已經有一場還沒開始的，就用那一場");
  await yes(call("POST", at(first, "/end"), { token: await device(c.iv), body: {} }));
  const [draft] = await c.sys("insert into iv.standards (tenant_id, job_id, version) values ($1, $2, 2) returning id", [c.tenant, c.job]);
  const id = await make(c.lead, candidate);
  assert.notEqual(id, first);
  assert.equal(await make(c.lead, candidate), id);
  const [row] = await c.sys("select i.mode, i.status, s.version from iv.interviews i join iv.standards s on s.id = i.standard_id where i.id = $1", [id]);
  assert.deepEqual(row, { mode: "room", status: "planned", version: 1 });
  await c.sys("delete from iv.standards where id = $1", [draft!.id]);
  for (const who of [c.iv, c.other, c.admin]) await refused(make(who, candidate), "not_found");
  await refused(make(c.lead, randomUUID()), "not_found");
  await refused(make(c.lead, "x"), "not_found");
  // 沒有定案的標準
  const [person] = await c.sys("insert into iv.candidates (tenant_id, job_id, name, email) values ($1, $2, '沒有標準', 'x@example.com') returning id", [c.tenant, c.job2]);
  await refused(make(c.other, person!.id), "bad_standard");
});
