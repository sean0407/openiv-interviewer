// 網頁程式接手之前就打的字（CONTRACT.md「網頁程式接手之前就打的字」）。慢網路時畫面先出來，人已經開始打，過一會兒網頁程式才接手。
// 由 npm run test:pages 執行。寫功能的人不能改這個檔。
//   每一種欄位：把所有程式扣住，像人一樣用鍵盤打、勾、選，再放行。接手後字還在，網頁程式也知道（提醒、篩選、按鈕跟著變），
//   改同一塊的別格（重畫）之後還在，送出後存進資料庫的就是改過的。一次把不對的全部列出來。
//   另外：游標在字的中間、注音還沒選好字、沒動過的什麼都不觸發、重新整理與上一頁看到的是新的內容，那之後先打的字也算數。
// 「請 AI 整理」要勾的那些段落（app/candidates/[id]/parts.tsx）按過按鈕、網頁程式回應後才出現，不會有接手之前的樣子，所以不在這裡。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { BrowserContext, Locator, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import type { Staff } from "../../core/scores.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { closingKit } from "../closing-kit.ts";
import { foldedJob } from "../jobs-pages-kit.ts";
import { strict, taken } from "../pages-strict.ts";
import { openJob } from "./candidates.ts";

type Value = string | boolean;
type Open = {
  page: Page;
  /** 放行程式，等到接手，再等畫面穩下來。 */
  go: () => Promise<void>;
};
type Case = {
  what: string; at: BrowserContext; path: string;
  /** 欄位收在哪個 <details> 的標題裡：先打開（沒有網頁程式也打得開），打完收起來再放行。開著接手的話，React 開發版會說 open 和伺服器給的不一樣，算成瀏覽器錯誤；正式版不說。 */
  fold?: (p: Page) => Locator;
  field: (p: Page) => Locator;
  /** 接手前做的事；沒給就在最後面接著打 more。 */
  more?: string; act?: (p: Page) => Promise<unknown>;
  /** 還沒碰別格就看得出網頁程式知道了。 */
  knows?: [what: string, got: (p: Page) => Promise<unknown>, want: unknown];
  /** 改同一塊的別格，讓它重畫。 */
  nudge?: (p: Page) => Promise<unknown>;
  /** 送出，再看資料庫。value 是接手前畫面上的樣子。 */
  saved?: [act: (p: Page) => Promise<unknown>, got: () => Promise<unknown>, want: (value: Value) => unknown];
};

const button = (at: Page | Locator, name: string | RegExp) => at.getByRole("button", { name: typeof name === "string" ? new RegExp(`^${name}`) : name });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 勾選、單選看有沒有選，其他看字。 */
const value = (l: Locator): Promise<Value> => l.evaluate((e) => (e instanceof HTMLInputElement && /^(checkbox|radio)$/.test(e.type) ? e.checked : (e as HTMLInputElement).value));
/** 點進去，在最後面接著打。 */
const type = async (l: Locator, text: string) => { await l.click(); await l.press("End"); await l.page().keyboard.type(text); };
/** 用鍵盤選；Mac 的下拉按方向鍵是打開選單，就直接選。 */
const pick = async (l: Locator, to: string) => {
  await l.focus();
  await l.press("Home");
  for (let i = 0; i < 9 && (await l.inputValue()) !== to; i++) await l.press("ArrowDown");
  if ((await l.inputValue()) !== to) await l.selectOption(to);
};
/** 送出後網站回了話。 */
const answered = async (p: Page, b: Locator) => { await Promise.all([p.waitForResponse((r) => r.request().method() === "POST" && !!r.request().headers()["next-action"]), b.click()]); };

async function early(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} }, k = closingKit(() => site), { f } = k;
  const tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@early.test`, company = `早打測試公司 ${tag}`;
  const { tenant, ids } = await openCompany(site, company, [
    { email: mail("boss"), name: "管理員兼負責人", admin: true, hire: true }, { email: mail("other"), name: "別的負責人", hire: true }, { email: mail("peer"), name: "另一位面試官" }, { email: mail("iv"), name: "面試官" }
  ]);
  const [boss, other, onJob, iv] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff, Staff], own = { tenant_id: tenant };
  const job = await openJob(t, tenant, boss.me, "門市主管（早打）"), job2 = await openJob(t, tenant, boss.me, "會計（早打）"), draft = await openJob(t, tenant, boss.me, "店員（早打）");
  const c = await k.company({ tenant, admin: boss, lead: boss, other, onJob, iv, job, job2 });
  const DESCRIPTION = "第一段的開頭。第二段的結尾。";
  const describe = (id: string, text: string) => t.db("update iv.jobs set description = $2, version = version + 1 where id = $1", [id, text]);
  await describe(job, DESCRIPTION);
  const plan = (await f.add("standards", { ...own, job_id: draft, version: 1 })).id;
  await f.add("skills", { ...own, standard_id: plan, name: "應對", description: "說明甲", questions: ["題目甲"], levels: ["一級", "二級", "三級", "四級", "五級"], position: 1 });

  const one = await k.interview(c, { name: "早打一號", team: [iv] }), url = `/candidates/${one.candidate}`;
  await f.resume(tenant, one.candidate, "履歷第一行");
  await t.db("update iv.resumes set follow_ups = $2 where candidate_id = $1", [one.candidate, JSON.stringify([{ ask: "原本的追問", quote: null }])]);
  await k.put(one, iv, [3, null, null, null], false, "草稿理由");
  const asks = async (result: string | null) => {
    const who = await f.candidate(tenant, job, `提出要求的人${result ? "乙" : "甲"}`);
    return { path: `/candidates/${who}`, id: (await f.add("requests", { ...own, candidate_id: who, kind: "correct", body: "年資寫錯了", ...(result && { handled_by: boss.me, result }) })).id as string };
  };
  const fresh = await asks(null), done = await asks("原本的回覆");
  const shut = await f.candidate(tenant, job2, "要刪除的人"), [first, second] = [await f.candidate(tenant, job2, "要結案甲"), await f.candidate(tenant, job2, "要結案乙")];
  for (let i = 0; i < 5; i++) await f.candidate(tenant, job, `湊數${i}`);
  await t.db("select iv.close_candidates($1::uuid[], '{}') where set_config('app.me', $2, true) is not null and set_config('app.tenant', $3, true) is not null", [[shut], boss.me, tenant]);
  await t.db("update iv.jobs set status = 'closed' where id = $1", [job2]); // 職缺結案了、人還在進行中的，才會列在「還沒結案」
  const { token } = await f.link(tenant, one.candidate, c.notice);

  const lead = (await t.as(mail("boss"))).context(), judge = (await t.as(mail("iv"))).context(), visitor = await t.browser.newContext();
  const get = async (sql: string, ...p: unknown[]) => Object.values((await t.db(sql, p))[0] ?? { x: undefined })[0];

  const wrong: string[] = [];
  /** 等到一樣；一直不一樣就記下來，回傳對不對。 */
  const same = async (what: string, got: () => Promise<unknown>, want: unknown, ms = 1_000) => {
    let now: unknown;
    for (const end = Date.now() + ms; ;) {
      now = await got();
      if (JSON.stringify(now) === JSON.stringify(want)) return true;
      if (Date.now() > end) break;
      await pause(50);
    }
    wrong.push(`${what}：要 ${JSON.stringify(want)}，是 ${JSON.stringify(now)}`);
    return false;
  };
  /** 一段做不下去（例如按鈕一直按不了）也記下來，後面的照跑。 */
  const part = async (what: string, run: () => Promise<void>) => { try { await run(); } catch (e) { wrong.push(`${what}：做不下去，${(e as Error).message.split("\n")[0]}`); } };

  /** 每個分頁問過幾次「還有內容沒儲存」（一律不離開）；其他的「確定嗎？」都確定。 */
  const warned = new Map<Page, number>();
  async function tab(ctx: BrowserContext) {
    const page = await ctx.newPage();
    page.setDefaultTimeout(5_000);
    warned.set(page, 0);
    page.on("dialog", (d) => {
      if (!/還有內容沒儲存/.test(d.message())) return void d.accept();
      warned.set(page, warned.get(page)! + 1);
      void d.dismiss();
    });
    return page;
  }
  /** 由網頁程式管內容的欄位都要寫 autocomplete="off"，不然重新整理之後先改的會不算數（components/early.tsx）。新的頁面加進來就會一起看。 */
  const loose = new Set<string>();
  const managed = async (page: Page) => {
    const all = await page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>("input:not([type=hidden]), textarea, select")].filter((e) => {
      const props = (e as unknown as Record<string, Record<string, unknown>>)[Object.keys(e).find((k) => k.startsWith("__reactProps"))!]!;
      const set = (n: string) => props[n] !== undefined && props[n] !== null && props[n] !== "", free = props.type === "radio" || (props.type === "checkbox" && !set("checked") && props.checked !== false);
      // 有伺服器內容的文字與下拉，和 React 管的勾選
      return !free && !props.readOnly && ("checked" in props || set("defaultValue") || (props.type !== "checkbox" && "value" in props)) && e.getAttribute("autocomplete") !== "off";
    }).map((e) => `${e.tagName.toLowerCase()} ${e.name || e.getAttribute("aria-label") || e.labels?.[0]?.textContent}`));
    for (const x of all) loose.add(`${new URL(page.url()).pathname.replace(/[0-9a-f-]{36}/g, "…")} ${x}`);
  };
  /** 職缺內容可能收著：和人一樣先點開才打得到字，沒有網頁程式也要點得開。開著讓網頁程式接手也不能出錯（<details> 要寫 suppressHydrationWarning）。 */
  const unfold = async (page: Page) => { if (await foldedJob(page).count()) await foldedJob(page).click(); };
  /** 扣住所有程式再打開（或重新整理、上一頁），這時畫面已經出來。touch 是 false 就什麼都不碰，收著的也不點開。 */
  async function before(page: Page, load: (o: { waitUntil: "domcontentloaded" }) => Promise<unknown>, touch = true): Promise<Open> {
    let open = () => {};
    const gate = new Promise<void>((ok) => { open = ok; });
    await page.route("**/*", async (route) => {
      if (route.request().resourceType() !== "script") return route.fallback();
      await gate;
      await route.continue();
    });
    await load({ waitUntil: "domcontentloaded" });
    await page.locator("h1").waitFor();
    assert.equal(await page.evaluate(() => [...document.querySelectorAll("*")].some((e) => Object.keys(e).some((x) => x.startsWith("__react")))), false, "程式沒有扣住，看不出接手之前的樣子");
    if (touch) await unfold(page);
    return { page, go: async () => {
      open();
      await taken(page, t.base);
      await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok, 50)))));
      await managed(page);
      await page.unrouteAll({ behavior: "wait" });
    } };
  }
  const visit = async (ctx: BrowserContext, path: string, touch = true) => { const page = await tab(ctx); return before(page, (o) => page.goto(t.base + path, o), touch); };
  /** 按一個站內連結，會不會先問。連結自己不會真的走。 */
  const asksFirst = async (p: Page) => {
    const n = warned.get(p)!;
    await p.evaluate(() => {
      const a = Object.assign(document.createElement("a"), { href: "/jobs/new", onclick: (e: Event) => e.preventDefault() });
      document.body.append(a);
      a.click();
      a.remove();
    });
    return warned.get(p)! > n;
  };
  const ASKS: Case["knows"] = ["離開前要先問", asksFirst, true];
  const shows = (text: string): NonNullable<Case["knows"]> => [`要寫「${text}」`, async (p) => (await p.locator("main").innerText()).includes(text), true];

  // ---- 每一種欄位 ----
  const label = (name: string | RegExp) => (p: Page) => p.getByLabel(name).first();
  const title = label("職缺名稱"), description = label("職缺內容");
  const person = (p: Page) => p.locator("details").filter({ hasText: "修改姓名或 Email" }), answer = label(/^處理結果/);
  const find = label("找姓名或 Email"), jobs = label(/^職缺/), listed = (p: Page) => p.locator("main ul.list > li").count();
  const resume = label(/^履歷內容/), ask = (n: number) => label(new RegExp(`^追問 ${n}(?!\\d)`)), asked = async () => ((await get("select follow_ups from iv.resumes where candidate_id = $1", one.candidate)) as { ask: string }[]).map((x) => x.ask);
  const skill = (n: number) => (p: Page) => p.getByRole("group", { name: new RegExp(`^能力 ${n}(?!\\d)`) });
  const score = (n: number) => (p: Page) => skill(n)(p).getByLabel(/^分數/), reason = (n: number) => (p: Page) => skill(n)(p).getByLabel(/^理由/);
  const scored = (n: number, col: string) => () => get(`select ${col} from iv.scores where interview_id = $1 and account_id = $2 and skill_id = $3`, one.id, iv.me, c.skills[n - 1]);
  const why = label(/^理由/), decision = label(/^決定/), decided = (col: string) => () => get(`select ${col} from iv.decisions where candidate_id = $1 order by at desc limit 1`, one.candidate);
  const box = (name: string) => (p: Page) => p.getByRole("checkbox", { name });
  const part1 = (name: string | RegExp) => (p: Page) => skill(1)(p).getByLabel(name);
  const EDITED = shows("有修改還沒儲存"), sheet = `/scores/${one.id}`, choose = `/compare/${job}/${one.candidate}`, staff = (p: Page) => p.getByRole("form", { name: "別的負責人 的權限" });
  const store = (p: Page) => answered(p, button(p, "儲存草稿")), plain = (col: string) => () => get(`select ${col} from iv.skills where standard_id = $1`, plan);

  const cases: Case[] = [
    { what: "職缺名稱", at: lead, path: `/jobs/${job}`, field: title, more: "改名", knows: ASKS, nudge: (p) => type(description(p), "另"),
      saved: [(p) => answered(p, button(p, /^儲存$/)), () => get("select title from iv.jobs where id = $1", job), (v) => v] },
    { what: "職缺內容（原本有字）", at: lead, path: `/jobs/${job}`, field: description, more: "再補一段。", knows: ASKS, nudge: (p) => type(title(p), "再"),
      saved: [(p) => answered(p, button(p, /^儲存$/)), () => get("select description from iv.jobs where id = $1", job), (v) => v] },
    { what: "應徵者姓名", at: lead, path: fresh.path, fold: (p) => person(p).locator("summary"), field: (p) => person(p).getByLabel(/^姓名/), more: "改", nudge: (p) => type(person(p).getByLabel(/^Email/), ".tw"),
      saved: [(p) => answered(p, button(p, "儲存姓名與 Email")), () => get("select name from iv.candidates where id = $1", fresh.path.split("/").pop()), (v) => v] },
    { what: "應徵者 Email", at: lead, path: done.path, fold: (p) => person(p).locator("summary"), field: (p) => person(p).getByLabel(/^Email/), more: ".hk", nudge: (p) => type(person(p).getByLabel(/^姓名/), "改"),
      saved: [(p) => answered(p, button(p, "儲存姓名與 Email")), () => get("select email from iv.candidates where id = $1", done.path.split("/").pop()), (v) => v] },
    { what: "第一次回覆", at: lead, path: fresh.path, field: answer, more: "已經更正年資。", saved: [(p) => answered(p, button(p, "回覆應徵者")), () => get("select result from iv.requests where id = $1", fresh.id), (v) => v] },
    { what: "修改回覆（原本有字）", at: lead, path: done.path, fold: (p) => p.locator("summary", { hasText: "修改回覆" }), field: answer, more: "再補充。",
      saved: [(p) => answered(p, button(p, "回覆應徵者")), () => get("select result from iv.requests where id = $1", done.id), (v) => v] },
    { what: "找姓名", at: lead, path: "/candidates", field: find, more: "早打一號", knows: ["名單只剩一位", listed, 1], nudge: (p) => jobs(p).selectOption({ index: 1 }) },
    { what: "名單的職缺（下拉）", at: lead, path: "/candidates", field: jobs, act: (p) => pick(jobs(p), "會計（早打）"), knows: ["名單只剩那個職缺的", listed, 3], nudge: (p) => type(find(p), "要") },
    { what: "履歷（原本有字）", at: lead, path: url, field: resume, more: "，再補一段", knows: EDITED, nudge: (p) => type(ask(1)(p), "改"),
      saved: [(p) => answered(p, button(p, "儲存履歷")), () => get("select body from iv.resumes where candidate_id = $1", one.candidate), (v) => v] },
    { what: "追問（原本有字）", at: lead, path: url, field: ask(1), more: "，請舉例", nudge: (p) => type(resume(p), "改"), saved: [(p) => answered(p, button(p, "儲存追問")), async () => (await asked())[0], (v) => v] },
    { what: "追問（空的那一格）", at: lead, path: url, field: ask(2), more: "新的追問", knows: ["又多一格空的", (p) => p.getByLabel(/^追問 \d/).count(), 3], nudge: (p) => type(resume(p), "改"),
      saved: [(p) => answered(p, button(p, "儲存追問")), async () => (await asked())[1], (v) => v] },
    { what: "分數（下拉）", at: judge, path: sheet, field: score(1), act: (p) => pick(score(1)(p), "5"), knows: EDITED, nudge: (p) => type(reason(1)(p), "改"), saved: [(p) => answered(p, button(p, "存草稿")), async () => String(await scored(1, "score")()), (v) => v] },
    { what: "評分理由（原本有字）", at: judge, path: sheet, field: reason(1), more: "，有例子", knows: ASKS, nudge: (p) => pick(score(2)(p), "4"), saved: [(p) => answered(p, button(p, "存草稿")), scored(1, "reason"), (v) => v] },
    { what: "決定（下拉）", at: lead, path: choose, field: decision, act: (p) => pick(decision(p), "again"), knows: ASKS, nudge: (p) => type(why(p), "排班有具體做法"), saved: [(p) => answered(p, button(p, "送出決定")), decided("decision"), (v) => v] },
    { what: "決定的理由", at: lead, path: choose, field: why, more: "盤點也有具體做法", knows: ASKS, nudge: (p) => pick(decision(p), "hire"), saved: [(p) => answered(p, button(p, "送出決定")), decided("reason"), (v) => v] },
    { what: "公司名稱（匯出）", at: lead, path: "/leave", field: (p) => p.getByRole("region", { name: /^匯出整家公司/ }).getByLabel(/^輸入公司名稱/), more: company, knows: ["按得下去", (p) => button(p, "產生匯出檔").isEnabled(), true],
      saved: [(p) => answered(p, button(p, "產生匯出檔")), () => get("select count(*)::int from iv.leave_exports where tenant_id = $1", tenant), () => 1] },
    { what: "公司名稱（刪除）", at: lead, path: "/leave", field: (p) => p.getByRole("region", { name: /^刪除整家公司/ }).getByLabel(/^輸入公司名稱/), more: company, knows: ["按得下去", (p) => button(p, "要求刪除").isEnabled(), true] },
    { what: "要刪除的人的姓名", at: lead, path: `/closing/${shut}`, field: label(/^輸入姓名/), more: "要刪除的人", knows: ["按得下去", (p) => button(p, "永久刪除").isEnabled(), true],
      saved: [(p) => answered(p, button(p, "永久刪除")), () => get("select count(*)::int from iv.candidates where id = $1", shut), () => 0] },
    { what: "要結案的人（勾選）", at: lead, path: "/closing", field: box("要結案甲"), act: (p) => box("要結案甲")(p).click(), knows: ["按鈕寫出 1 位", (p) => button(p, "結案選取的人").innerText(), "結案選取的人（1）"], nudge: (p) => box("要結案乙")(p).click(),
      saved: [(p) => answered(p, button(p, "結案選取的人")), async () => (await t.db("select id from iv.candidates where id = any($1) and status = 'closed'", [[first, second]])).length, () => 2] },
    { what: "能力名稱", at: lead, path: `/jobs/${draft}`, field: part1("能力名稱"), more: "改", knows: EDITED, nudge: (p) => type(part1(/^題目 1/)(p), "乙"), saved: [store, plain("name"), (v) => v] },
    { what: "能力的說明（原本有字）", at: lead, path: `/jobs/${draft}`, field: part1(/^說明/), more: "改", knows: EDITED, nudge: (p) => type(part1("能力名稱")(p), "乙"), saved: [store, plain("description"), (v) => v] },
    { what: "題目（原本有字）", at: lead, path: `/jobs/${draft}`, field: part1(/^題目 1/), more: "改", knows: EDITED, nudge: (p) => type(part1("能力名稱")(p), "乙"), saved: [store, plain("questions[1]"), (v) => v] },
    { what: "評分標準（原本有字）", at: lead, path: `/jobs/${draft}`, field: part1(/^3 分/), more: "改", knows: EDITED, nudge: (p) => type(part1("能力名稱")(p), "乙"), saved: [store, plain("levels[3]"), (v) => v] },
    // 網頁程式不記內容的欄位
    { what: "職缺狀態（下拉，不記內容）", at: lead, path: `/jobs/${draft}`, field: label("目前狀態"), act: (p) => pick(label("目前狀態")(p), "closed"), saved: [(p) => answered(p, button(p, "更新狀態")), () => get("select status from iv.jobs where id = $1", draft), (v) => v] },
    { what: "成員權限（勾選，不記內容）", at: lead, path: "/members", field: (p) => staff(p).getByLabel("可開職缺"), act: (p) => staff(p).getByLabel("可開職缺").click(),
      saved: [(p) => answered(p, button(staff(p), /^儲存$/)), () => get("select can_hire from iv.memberships where account_id = $1", other.me), (v) => v] },
    { what: "告知內容（原本有字，不記內容）", at: lead, path: "/candidates/notice", field: label(/^告知內容/), more: "再補一句。", nudge: (p) => type(label(/^備份保留天數/)(p), "1"),
      saved: [(p) => answered(p, button(p, "發布新版本")), () => get("select body from iv.notices where tenant_id = $1 order by version desc limit 1", tenant), (v) => v] },
    { what: "備份天數（原本有字，不記內容）", at: lead, path: "/candidates/notice", field: label(/^備份保留天數/), more: "0", nudge: (p) => type(label(/^告知內容/)(p), "再一句。"),
      saved: [(p) => answered(p, button(p, "發布新版本")), async () => String(await get("select backup_days from iv.notices where tenant_id = $1 order by version desc limit 1", tenant)), (v) => v] }
  ];
  const run = (x: Case) => part(x.what, async () => {
    const { page, go } = await visit(x.at, x.path);
    await x.fold?.(page).click();
    const field = x.field(page), was = await value(field);
    await (x.act ? x.act(page) : type(field, x.more!));
    const want = await value(field);
    assert.notEqual(want, was, "接手前沒有改到");
    await x.fold?.(page).click();
    await go();
    await x.fold?.(page).click();
    const now = () => value(field);
    let ok = await same(`${x.what}：接手後畫面上的不見了`, now, want);
    if (x.knows) ok = await same(`${x.what}：接手後網頁程式不知道（${x.knows[0]}）`, () => x.knows![1](page), x.knows[2]) && ok;
    if (x.nudge) { await x.nudge(page); await pause(100); ok = await same(`${x.what}：改了別格之後不見了`, now, want) && ok; }
    // 已經不見的就不送出，後面的檢查才不會跟著錯
    if (ok && x.saved) { await x.saved[0](page); await same(`${x.what}：存進去的不是改過的`, x.saved[1], x.saved[2](want), 3_000); }
    await page.close();
  });
  // 應徵者的同意最先看：後面會發布新的告知，舊的連結就不能再同意
  await part("應徵者的同意", async () => {
    const items = { transcript: "同意記錄逐字稿", ai_score: "同意 AI 輔助", keep: "同意結束後留用資料" }, last = async () => Object.fromEntries((await t.db("select distinct on (item) item, granted from iv.consents where candidate_id = $1 and item <> 'call' order by item, seq desc", [one.candidate])).map((r) => [r.item, r.granted]));
    assert.deepEqual(await last(), { ai_score: true, transcript: true });
    const { page, go } = await visit(visitor, `/c/${token}`), ticks = async () => Object.fromEntries(await Promise.all(Object.entries(items).map(async ([k, name]) => [k, await page.getByLabel(name).isChecked()])));
    for (const k of ["ai_score", "keep"] as const) await page.getByLabel(items[k]).click(); // 一個改成不同意、一個改成同意
    const want = { ai_score: false, keep: true, transcript: true };
    assert.deepEqual(await ticks().then((x) => ({ ...want, ...x })), want);
    await go();
    const sorted = async () => { const x = await ticks(); return { ai_score: x.ai_score, keep: x.keep, transcript: x.transcript }; };
    await same("應徵者的同意：接手後勾的變了", sorted, want);
    await same("應徵者的同意：接手後網頁程式不知道", async () => (await page.locator("main").innerText()).includes("你改了選擇，還沒有送出。"), true);
    for (let i = 0; i < 2; i++) await page.getByLabel(items.transcript).click(); // 取消又勾回來：重畫兩次，選擇不變
    await same("應徵者的同意：改了別格之後變了", sorted, want);
    // 不管上面對不對，畫面上勾的一定要等於記下來的
    const screen = await sorted();
    await answered(page, button(page, "送出我的選擇"));
    await same("應徵者的同意：畫面上勾的和記下來的不一樣", last, screen, 3_000);
    await same("應徵者的同意：送出後畫面和記下來的不一樣", sorted, await last());
    await page.close();
  });
  for (const x of cases) await run(x);

  // ---- 同一塊先改了好幾格：放回一格時會重畫，不能把另一格洗掉 ----
  type Edit = [field: (p: Page) => Locator, act: (l: Locator) => Promise<unknown>];
  const write = (text: string) => (l: Locator) => type(l, text), choice = (to: string) => (l: Locator) => pick(l, to);
  const several: [what: string, at: BrowserContext, path: string, edits: Edit[]][] = [
    ["職缺", lead, `/jobs/${job}`, [[title, write("甲")], [description, write("乙")]]],
    ["應徵者", lead, url, [[resume, write("甲")], [ask(1), write("乙")], [ask(2), write("丙")]]],
    ["名單", lead, "/candidates", [[find, write("要")], [jobs, choice("會計（早打）")]]],
    ["評分", judge, sheet, [[score(1), choice("2")], [reason(1), write("甲")], [score(3), choice("4")], [reason(3), write("乙")]]],
    ["決定", lead, choose, [[decision, choice("no")], [why, write("甲")]]],
    ["評分標準", lead, `/jobs/${draft}`, [[part1("能力名稱"), write("甲")], [part1(/^說明/), write("乙")], [part1(/^題目 1/), write("丙")], [part1(/^5 分/), write("丁")]]]
  ];
  for (const [what, ctx, path, edits] of several) await part(`一次改好幾格（${what}）`, async () => {
    const { page, go } = await visit(ctx, path), all = () => Promise.all(edits.map(([field]) => value(field(page))));
    const was = await all();
    for (const [field, act] of edits) await act(field(page));
    const want = await all();
    assert.ok(want.every((x, i) => x !== was[i]), "接手前沒有改到");
    await go();
    await same(`一次改好幾格（${what}）：接手後不見了`, all, want);
    // 接著打第一格再重畫一次；那兩種的第一格是下拉
    if (!["評分", "決定"].includes(what)) { await type(edits[0]![0](page), "接"); await pause(100); await same(`一次改好幾格（${what}）：接著打之後不見了`, all, [`${want[0]}接`, ...want.slice(1)]); }
    await page.close();
  });

  // ---- 游標在字的中間：接手時不動，接著打的字落在同一個地方 ----
  for (const [what, at] of [["單行", title], ["多行", description]] as const) await part(`游標（${what}）`, async () => {
    const { page, go } = await visit(lead, `/jobs/${job}`), field = at(page), was = (await value(field)) as string;
    const caret = () => field.evaluate((e) => { const i = e as HTMLInputElement; return [document.activeElement === i, i.selectionStart, i.selectionEnd]; });
    await field.click();
    await field.press("Home");
    for (let i = 0; i < 3; i++) await field.press("ArrowRight");
    await page.keyboard.type("插隊");
    assert.deepEqual([await value(field), await caret()], [`${was.slice(0, 3)}插隊${was.slice(3)}`, [true, 5, 5]]);
    await go();
    await same(`游標（${what}）：接手後焦點或位置變了`, caret, [true, 5, 5]);
    await page.keyboard.type("接著打");
    await same(`游標（${what}）：接著打的字不在同一個地方`, () => value(field), `${was.slice(0, 3)}插隊接著打${was.slice(3)}`);
    await same(`游標（${what}）：網頁程式不知道`, () => asksFirst(page), true);
    await page.close();
  });

  // ---- 注音：接手時還沒選好字。不能打斷，選好後剛好出現一次 ----
  for (const [what, at, other] of [["單行", title, description], ["多行", description, title]] as const) await part(`注音（${what}）`, async () => {
    const { page, go } = await visit(lead, `/jobs/${job}`), field = at(page), was = (await value(field)) as string, ime = await page.context().newCDPSession(page);
    await type(field, "先打");
    for (const text of ["ㄇ", "ㄇㄣ", "ㄇㄣˊ"]) await ime.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    assert.equal(await value(field), `${was}先打ㄇㄣˊ`);
    await go();
    await same(`注音（${what}）：還沒選好字就被動到了`, () => value(field), `${was}先打ㄇㄣˊ`);
    await ime.send("Input.insertText", { text: "門" });
    await same(`注音（${what}）：選好的字不對`, () => value(field), `${was}先打門`);
    await same(`注音（${what}）：網頁程式不知道`, () => asksFirst(page), true);
    await type(other(page), "改");
    await pause(100);
    await same(`注音（${what}）：改了別格之後不對`, () => value(field), `${was}先打門`);
    await page.close();
  });

  // ---- 沒動過的：不問、不寫「還沒儲存」、不送任何東西 ----
  for (const [ctx, path] of [[lead, `/jobs/${job}`], [lead, `/jobs/${draft}`], [lead, url], [lead, choose], [lead, "/closing"], [judge, sheet], [visitor, `/c/${token}`]] as const) await part(`沒動過 ${path}`, async () => {
    const { page, go } = await visit(ctx, path, false), sent: string[] = [];
    page.on("request", (r) => { const at = new URL(r.url()).pathname; if (r.method() !== "GET" && !at.startsWith("/__next")) sent.push(`${r.method()} ${at}`); });
    const all = () => page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>("main :is(input:not([type=hidden]), select, textarea)")].map((e) => `${e.value}${e.checked ?? ""}`)), was = await all();
    await go();
    await pause(100);
    assert.deepEqual([await all(), await asksFirst(page), sent], [was, false, []], "沒動過卻有反應");
    assert.doesNotMatch(await page.locator("main").innerText(), /有修改還沒儲存|你改了選擇/);
    await page.close();
  });

  // ---- 重新整理、上一頁：瀏覽器自己填回來的舊字，不能當成使用者打的 ----
  for (const how of ["重新整理", "上一頁"]) await part(how, async () => {
    const page = await tab(lead);
    // 重新整理時瀏覽器自己會問，一律離開
    page.on("dialog", (d) => { if (d.type() === "beforeunload") void d.accept().catch(() => {}); });
    await describe(job, "舊的內容");
    await page.goto(`${t.base}/jobs/${job}`);
    await unfold(page);
    await type(description(page), "，我打到一半");
    const fresh = `別人剛改的 ${how}`;
    await describe(job, fresh);
    if (how === "上一頁") await page.goto(`${t.base}/candidates`);
    const { go } = await before(page, (o) => (how === "上一頁" ? page.goBack(o) : page.reload(o)));
    // 有內容、由網頁程式管的欄位都寫 autocomplete="off"：瀏覽器不會填回舊的字，所以這時看到的不一樣就是使用者打的
    await same(`${how}：瀏覽器填回了舊的字`, () => value(description(page)), fresh);
    const was = await value(title(page));
    await type(description(page), "，再打");
    await type(title(page), "又改");
    await go();
    await same(`${how}：這次打的字不見了`, async () => [await value(description(page)), await value(title(page))], [`${fresh}，再打`, `${was}又改`]);
    await type(title(page), "名");
    await pause(100);
    await same(`${how}：重畫後字不見了`, () => value(description(page)), `${fresh}，再打`);
    await answered(page, button(page, /^儲存$/));
    await same(`${how}：存進去的不對`, async () => [await get("select title from iv.jobs where id = $1", job), await get("select description from iv.jobs where id = $1", job)], [`${was}又改名`, `${fresh}，再打`], 3_000);
    await page.close();
  });

  // ---- 單選：付款頁。收款設定是假的，不送出 ----
  const keys = { MERCHANT_ID: "1234567", HASH_KEY: "k".repeat(16), HASH_IV: "v".repeat(16) }, env = { PUBLIC_BASE_URL: `${t.base}/`, ...Object.fromEntries(["ECPAY_", "ECPAY_INVOICE_"].flatMap((p) => Object.entries(keys).map(([n, v]) => [p + n, v]))), ECPAY_MODE: "test" };
  for (const [n, v] of Object.entries(env)) await t.set(n, v);
  await part("付款的單選", async () => {
    const { page, go } = await visit(lead, "/pay"), plan = page.locator("input[name=plan]").nth(1), mobile = page.getByRole("radio", { name: "手機條碼" }), tax = page.getByLabel(/統一編號/), code = page.locator("input[name=barcode]");
    await plan.click();
    await mobile.click();
    await type(tax, "12345678");
    const now = async () => [await plan.isChecked(), await mobile.isChecked(), await value(tax), await code.count()];
    await go();
    await same("付款的單選：接手後不對", now, [true, true, "12345678", 1]);
    await type(code, "/ABC1234");
    await same("付款的單選：改了別格之後不對", now, [true, true, "12345678", 1]);
    await page.close();
  });
  await part("付款的單選來回改", async () => {
    // 程式是一塊一塊到的：處理早打的那一塊先到，付款表單的還沒到，這時邊按邊記
    const page = await tab(lead), plans = page.locator("input[name=plan]"), carrier = (v: string) => page.locator(`input[name=carrier][value=${v}]`), tax = page.getByLabel(/統一編號/);
    let open = () => {}, held = 0;
    const gate = new Promise<void>((ok) => { open = ok; });
    await page.route("**/*", async (route) => {
      if (route.request().resourceType() !== "script") return route.fallback();
      const response = await route.fetch(), body = await response.text();
      if (body.includes("[project]/app/pay/buy.tsx")) { held++; await gate; }
      await route.fulfill({ response, body });
    });
    await page.goto(`${t.base}/pay`, { waitUntil: "domcontentloaded" });
    await type(tax, "1");
    await page.waitForFunction((e) => Object.hasOwn(e!, "value"), await tax.elementHandle());
    assert.ok(held && !(await page.evaluate(() => Object.keys(document.querySelector("input[name=plan]")!).some((x) => x.startsWith("__react")))), "付款表單沒有扣住");
    // 最後選的才算：先選過的不能又跑回來，不然會買錯方案、開錯發票
    for (const n of [0, 1, 0]) await plans.nth(n).click();
    for (const v of ["mobile", "ecpay"]) await carrier(v).click();
    open();
    await taken(page, t.base);
    await pause(100);
    await same("單選來回改：不是最後選的那個", async () => [await plans.nth(0).isChecked(), await plans.nth(1).isChecked(), await carrier("ecpay").isChecked(), await page.locator("input[name=barcode]").count(), await value(tax)], [true, false, true, 0, "1"]);
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
  });
  for (const n of Object.keys(env)) await t.set(n, undefined);

  await part("逐字稿的說話者", async () => {
    const live = await k.interview(c, { name: "早打面試中", team: [iv], status: "live" }), page = await tab(judge), at = page.locator("[data-line]").first().getByLabel("這句是誰說的");
    await page.goto(`${t.base}/interviews/${live.id}`);
    const { go } = await before(page, (o) => page.reload(o)), was = await at.inputValue(), to = was === "candidate" ? "interviewer" : "candidate";
    await pick(at, to);
    await go();
    await same("逐字稿的說話者：重新整理後先改的不算數", () => get("select speaker from iv.lines where interview_id = $1 order by start_ms limit 1", live.id), to, 3_000);
    await page.close();
  });
  await part("重新整理後先勾要結案的人", async () => {
    await f.candidate(tenant, job2, "要結案丙");
    const page = await tab(lead);
    await page.goto(`${t.base}/closing`);
    const { go } = await before(page, (o) => page.reload(o));
    await box("要結案丙")(page).click();
    await go();
    await same("重新整理後先勾的不算數", () => button(page, "結案選取的人").innerText(), "結案選取的人（1）");
    await page.close();
  });
  for (const x of loose) wrong.push(`沒寫 autocomplete="off"：${x}`);

  assert.ok(!wrong.length, `接手之前打的字，有 ${wrong.length} 處不對：\n${wrong.join("\n")}`);
}
export default strict(early);
