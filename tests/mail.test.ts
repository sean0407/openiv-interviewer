// 寄信服務（core/mail.ts）與接上它的兩個地方：註冊的 site()、錯誤通知。約定見 CONTRACT.md「寄信服務」。寫功能的人不能改這個檔。
// 不寄信、不連外：fetch 是替身，最多轉到本機的伺服器；金鑰與信箱都是假的。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { inspect } from "node:util";
import * as alert from "../core/alert.ts";
import type { Db } from "../core/db.ts";
import * as s from "../core/signup.ts";
import { part } from "./ops-kit.ts";

type Env = Record<string, string | undefined>;
type Mail = { to: string; subject: string; text: string };
type Mod = {
  mailService(env?: Env, wait?: number): { send(m: Mail): Promise<void> } | null;
  mailWrong(env?: Env): string | null;
  checkMail(env?: Env): void;
};
const mod = () => part<Mod>("core/mail.ts", "mailService", "mailWrong", "checkMail");
const T = { timeout: 20_000 }, root = join(import.meta.dirname, "..");
const KEY = "re_fake_KEY_0123456789", FROM = "面試官 <no-reply@mail.example.com>", TO = "someone@corp.example.com";
const SET = { MAIL_KEY: KEY, MAIL_FROM: FROM }, PROD = { NODE_ENV: "production", VERCEL_ENV: "production" }, LIVE: Env = { ...PROD, ...SET };
const MAIL: Mail = { to: TO, subject: "OpenSaid：註冊公司的驗證碼", text: "你的驗證碼是 918273\n\n請用最新的一封。" };
/** 服務的錯誤常常把整個要求帶出來。 */
const LEAK = `provider says: ${KEY} ${TO} 918273`, SECRETS = [KEY, TO, "no-reply@mail.example.com", "918273", "provider says"];
const ok = (body: unknown = { id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" }, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const web = globalThis.fetch, was = { ...process.env }, talk = { ...console };
let calls: Request[] = [], said: string[] = [];
/** 換掉 fetch；給的函式決定怎麼回。沒叫 answer 就是正常寄成。 */
function answer(f: (r: Request, signal: AbortSignal | null) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const r = new Request(input, init);
    calls.push(r.clone());
    return f(r, init?.signal ?? (input instanceof Request ? input.signal : null));
  }) as typeof fetch;
}
beforeEach(() => {
  calls = []; said = [];
  answer(() => ok());
  for (const n of ["log", "info", "warn", "error", "debug"] as const) console[n] = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 9 }))).join(" ")); };
  for (const k of ["MAIL_KEY", "MAIL_FROM", "ALERT_TO", "VERCEL_ENV", "DATABASE_URL"]) delete process.env[k];
});
afterEach(async () => {
  await alert.idle();
  alert.use(null);
  s.forget();
  Object.assign(console, talk);
  globalThis.fetch = web;
  for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k];
  Object.assign(process.env, was);
});
const hidden = (what: string, v: unknown) => { const text = typeof v === "string" ? v : inspect(v, { depth: 9, showHidden: true }); for (const x of SECRETS) assert.ok(!text.includes(x), `${what}裡有不該有的內容`); };
/** 沒寄成：固定的錯誤，什麼都不帶，也不印任何東西。 */
async function failed(job: Promise<void>, what: string) {
  const e = await job.then(() => assert.fail(`${what}：不能算寄出`), (x: unknown) => x) as Error;
  if (e instanceof assert.AssertionError) throw e;
  assert.ok(e instanceof Error, what);
  assert.equal(e.message, "mail_failed", what);
  assert.deepEqual([e.cause, Object.keys(e)], [undefined, []], `${what}：不能帶別的東西`);
  hidden(`${what}：錯誤`, e);
  assert.deepEqual(said, [], `${what}：寄信的程式自己不印東西`);
}
/** 本機的伺服器當成寄信服務：真的 fetch 才看得出有沒有跟著轉址、有沒有真的斷線。 */
async function local(f: (req: IncomingMessage, res: ServerResponse) => void, run: () => Promise<void>) {
  const server = createServer(f);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  answer(async (r, signal) => web(base + new URL(r.url).pathname, { method: r.method, headers: r.headers, body: await r.text(), redirect: r.redirect, signal }));
  try { await run(); } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
}

describe("設定", () => {
  test("兩個都對才有；都沒設就是還沒有，不算寫錯", T, async () => {
    const m = await mod();
    for (const from of [FROM, "no-reply@mail.example.com", `  ${FROM} `]) {
      assert.ok(m.mailService({ ...LIVE, MAIL_FROM: from }), from);
      assert.equal(m.mailWrong({ ...LIVE, MAIL_FROM: from }), null);
    }
    for (const none of [{}, { MAIL_KEY: "", MAIL_FROM: " " }]) assert.deepEqual([m.mailService({ ...PROD, ...none }), m.mailWrong({ ...PROD, ...none })], [null, null]);
  });
  test("只設一半或寫錯：不寄，啟動時剛好一行，只說變數名稱", T, async () => {
    const m = await mod();
    const cases: [Env, string[]][] = [
      [{ MAIL_KEY: KEY }, ["MAIL_FROM"]], [{ MAIL_FROM: FROM }, ["MAIL_KEY"]], [{ MAIL_KEY: "bad key", MAIL_FROM: "nobody" }, ["MAIL_KEY", "MAIL_FROM"]],
      ...["has space", `${KEY}\r\nX-More: 1`, "金鑰"].map((x): [Env, string[]] => [{ ...SET, MAIL_KEY: x }, ["MAIL_KEY"]]),
      ...["nobody", "a@example.com, b@example.com", `${FROM}, b@example.com`, "面試官\r\nBcc: b@example.com <a@example.com>", "面試官\0 <a@example.com>", "面試官 <a@example.com", "a@example.com 面試官", "甲, 乙 <a@example.com>", "面試官 <a@example.com> <b@example.com>"]
        .map((x): [Env, string[]] => [{ ...SET, MAIL_FROM: x }, ["MAIL_FROM"]])
    ];
    for (const [set, names] of cases) {
      const env = { ...PROD, ...set }, what = JSON.stringify(set);
      assert.equal(m.mailService(env), null, what);
      said = [];
      m.checkMail(env);
      assert.equal(said.length, 1, what);
      assert.match(said[0]!, /^\[mail\] /);
      assert.ok(!/[\r\n\0]/.test(said[0]!), what);
      for (const n of ["MAIL_KEY", "MAIL_FROM"]) assert.equal(said[0]!.includes(n), names.includes(n), `${what}：${said[0]}`);
      for (const v of Object.values(set)) assert.ok(!said[0]!.includes(v!), `印出了值：${what}`);
      assert.doesNotMatch(said[0]!, /example\.com|re_fake/);
      assert.ok(m.mailWrong(env));
    }
    said = [];
    m.checkMail(LIVE);
    m.checkMail(PROD);
    assert.deepEqual(said, [], "設對或沒設都不說話");
  });
  test("只有正式網站才寄：開發、測試、預覽部署都當作沒設，寫錯也不說話", T, async () => {
    const m = await mod();
    for (const where of [{ NODE_ENV: "development" }, { NODE_ENV: "test" }, { NODE_ENV: undefined }, { VERCEL_ENV: "preview" }, { VERCEL_ENV: "development" }]) {
      for (const set of [SET, { MAIL_KEY: KEY }]) {
        const env = { ...PROD, ...set, ...where };
        m.checkMail(env);
        assert.deepEqual([m.mailService(env), m.mailWrong(env), said], [null, null, []], JSON.stringify(where));
      }
    }
    for (const x of ["Production", "production ", "prod"]) assert.equal(m.mailService({ ...LIVE, VERCEL_ENV: x }), null, `要剛好是 production：${x}`);
    assert.ok(m.mailService(LIVE));
  });
  test("自己電腦上的 next start、別的主機：沒有 VERCEL_ENV 就不寄；設了 MAIL_ 的，啟動時說少了它", T, async () => {
    const m = await mod();
    for (const where of [{ VERCEL_ENV: undefined }, { VERCEL_ENV: "" }, { VERCEL_ENV: " " }]) {
      for (const set of [SET, { MAIL_KEY: KEY }, { MAIL_FROM: FROM }]) {
        const env = { ...PROD, ...set, ...where }, what = JSON.stringify([where, set]);
        assert.equal(m.mailService(env), null, `還是會寄：${what}`);
        said = [];
        m.checkMail(env);
        assert.equal(said.length, 1, what);
        assert.match(said[0]!, /^\[mail\] .*VERCEL_ENV is missing/);
        hidden("啟動時的記錄", said[0]!);
      }
      said = [];
      m.checkMail({ ...PROD, ...where });
      assert.deepEqual(said, [], "什麼都沒設就不說話");
    }
  });
  test("金鑰與寄件人前後的空白去掉才送", T, async () => {
    await (await mod()).mailService({ ...LIVE, MAIL_KEY: `  ${KEY}\t\n`, MAIL_FROM: `  ${FROM} \n` })!.send(MAIL);
    assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal((await calls[0]!.json()).from, FROM);
  });
  test("信箱裡有控制字元就是寫錯：ALERT_TO、CLAIM_EMAIL、MAIL_FROM 都一樣，不會等到每次寄都失敗", T, async () => {
    const m = await mod();
    for (const c of ["\0", "\x07", "\x1b", "\x7f", "\x85"]) for (const bad of [`ops${c}@example.com`, `ops@exa${c}mple.com`, `ops@example.com${c}`]) {
      const what = JSON.stringify(bad);
      assert.deepEqual(alert.setup({ ALERT_TO: bad }), { to: null, wrong: "ALERT_TO is invalid" }, what);
      assert.equal(s.claimTo({ CLAIM_EMAIL: bad }), null, what);
      assert.equal(m.mailWrong({ ...LIVE, MAIL_FROM: bad }), "MAIL_FROM is invalid", what);
    }
  });
  test("ALERT_TO 寫錯：網站啟動時就說，剛好一行，不等到第一次通知", T, async () => {
    const { register } = await import("../instrumentation.ts");
    for (const bad of ["nobody", "ops\x07@example.com"]) {
      Object.assign(process.env, LIVE, { NEXT_RUNTIME: "nodejs", ALERT_TO: bad });
      said = [];
      await register();
      assert.deepEqual(said.filter((x) => /ALERT_TO|\[alert\]/.test(x)), ["[alert] ALERT_TO is invalid"]);
    }
    for (const fine of ["", "ops@example.com"]) {
      process.env.ALERT_TO = fine;
      said = [];
      await register();
      assert.deepEqual(said.filter((x) => /ALERT_TO|\[alert\]/.test(x)), []);
    }
  });
  test("網站啟動時檢查一次", T, async () => {
    Object.assign(process.env, PROD, { NEXT_RUNTIME: "nodejs", MAIL_KEY: KEY });
    const { register } = await import("../instrumentation.ts");
    await register();
    const mine = said.filter((x) => x.startsWith("[mail]"));
    assert.equal(mine.length, 1, `啟動時要有一行 [mail]：${said.join("|")}`);
    assert.match(mine[0]!, /MAIL_FROM/);
    hidden("啟動時的記錄", said.join("\n"));
    assert.equal(calls.length, 0);
  });
  test(".env.example 有這兩項、是空的，上一行說明做什麼", () => {
    const env = readFileSync(join(root, ".env.example"), "utf8").split("\n");
    for (const n of ["MAIL_KEY", "MAIL_FROM"]) { const at = env.indexOf(`${n}=`); assert.ok(at > 0, n); assert.match(env[at - 1]!, /^# .{8,}/); }
  });
});

describe("送出去的要求", () => {
  test("一個 POST、純文字、一個收件人、金鑰只在標頭；內容一字不差", T, async () => {
    const m = await mod();
    await m.mailService(LIVE)!.send(MAIL);
    assert.equal(calls.length, 1);
    const [r] = calls, body = await r!.json();
    assert.deepEqual([r!.method, r!.url], ["POST", "https://api.resend.com/emails"]);
    assert.equal(r!.headers.get("authorization"), `Bearer ${KEY}`);
    assert.match(r!.headers.get("content-type")!, /^application\/json/);
    assert.deepEqual(Object.keys(body).sort(), ["from", "subject", "text", "to"], "只有這四欄：沒有 HTML、副本、附件、追蹤");
    assert.deepEqual([body.from, [body.to].flat(), body.subject, body.text], [FROM, [TO], MAIL.subject, MAIL.text]);
    assert.ok(!JSON.stringify(body).includes(KEY));
    assert.deepEqual(said, []);
  });
  test("主旨有換行或控制字元、收件人不是剛好一個信箱：不送，也不自己改成能送的", T, async () => {
    const send = (await mod()).mailService(LIVE)!.send;
    for (const x of ["\r\nBcc: b@example.com", "\n", "\r", "\0", "\u0085", "\u2028"]) await failed(send({ ...MAIL, subject: `主旨${x}` }), `主旨 ${JSON.stringify(x)}`);
    for (const to of ["", "nobody", `${TO},b@example.com`, `${TO};b@example.com`, `${TO}\r\nBcc: b@example.com`, `${TO}\n`, `${TO}\0`, `名稱 <${TO}>`, [TO, "b@example.com"] as unknown as string, [TO] as unknown as string, undefined as unknown as string])
      await failed(send({ ...MAIL, to }), `收件人 ${JSON.stringify(to)}`);
    assert.equal(calls.length, 0, "還是送出去了");
  });
});

describe("什麼才算寄出", () => {
  test("只有 200 而且有 id；其他回覆一律沒寄成，只送一次，錯誤什麼都不帶", T, async () => {
    const send = (await mod()).mailService(LIVE)!.send;
    const error = (status: number, name: string) => () => ok({ statusCode: status, name, message: LEAK }, status);
    const cases: [string, () => Response][] = [
      ["金鑰不對", error(401, "missing_api_key")], ["網域不對", error(403, "validation_error")], ["欄位不對", error(422, "missing_required_field")],
      ["太快", error(429, "rate_limit_exceeded")], ["今天用完", error(429, "daily_quota_exceeded")], ["服務壞掉", error(500, "internal_server_error")], ["不是 JSON 的錯誤", () => ok(`<html>${LEAK}`, 502)],
      ["錯誤卻有 id", () => ok({ id: "x" }, 500)], ["200 沒有 id", () => ok({ message: LEAK })], ["id 是空的", () => ok({ id: "" })], ["id 不是文字", () => ok({ id: 7 })], ["id 是 null", () => ok({ id: null })],
      ["200 不是 JSON", () => ok(`<html>${LEAK}`)], ["200 空的", () => ok("")], ["null", () => ok("null")], ["陣列", () => ok([{ id: "x" }])], ["文字", () => ok('"id"')], ["204", () => new Response(null, { status: 204 })],
      ["連不上", () => { throw Object.assign(new TypeError(LEAK), { cause: new Error(LEAK) }); }]
    ];
    for (const [what, f] of cases) {
      calls = [];
      answer(f);
      await failed(send(MAIL), what);
      assert.equal(calls.length, 1, `${what}：自己又試了一次`);
    }
  });
  test("轉址不跟著走：另一個地方收不到金鑰與內容", T, async () => {
    const send = (await mod()).mailService(LIVE)!.send;
    for (const status of [301, 302, 303, 307, 308]) {
      const seen: string[] = [];
      await local((req, res) => {
        seen.push(req.url!);
        req.resume();
        if (req.url === "/emails") res.writeHead(status, { location: "/elsewhere" }).end();
        else res.writeHead(200, { "content-type": "application/json" }).end('{"id":"x"}');
      }, () => failed(send(MAIL), String(status)));
      assert.deepEqual(seen, ["/emails"], String(status));
    }
  });
  test("逾時：真的斷線，不留著要求；回到一半才卡住的也一樣", T, async () => {
    const m = await mod();
    for (const half of [false, true]) {
      let cut!: () => void;
      const closed = new Promise<void>((r) => { cut = r; });
      await local((req, res) => {
        req.resume();
        res.on("close", cut);
        if (half) res.writeHead(200, { "content-type": "application/json" }).write('{"id":');
      }, async () => {
        const from = Date.now();
        await failed(m.mailService(LIVE, 200)!.send(MAIL), half ? "回到一半" : "沒有回應");
        assert.ok(Date.now() - from < 3000, "等太久");
        let timer: NodeJS.Timeout | undefined;
        try { await Promise.race([closed, new Promise((_, no) => { timer = setTimeout(no, 3000, new Error("連線還開著")); })]); } finally { clearTimeout(timer); }
      });
    }
  });
  test("預設的時限比通知等的 5 秒短：通知放棄時，要求已經結束", T, async () => {
    const m = await mod(), from = Date.now();
    let ended = Infinity;
    answer((_, signal) => new Promise((_ok, no) => { signal?.addEventListener("abort", () => { ended = Date.now() - from; no(signal.reason); }); }));
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([m.mailService(LIVE)!.send(MAIL).catch(() => {}), new Promise((r) => { timer = setTimeout(r, 5000); })]); } finally { clearTimeout(timer); }
    assert.ok(ended < 5000, "5 秒了要求還沒結束");
  });
});

describe("註冊用它", () => {
  /** 不碰資料庫：每一句都回同一列。 */
  const on: Db = { end: async () => {}, tx: (run) => run(async () => [{ token: "token-1", code: "918273", email: TO }]) };
  // 這裡測的是寄信，不是次數
  const start = (env: Env) => s.start({ ...s.site(env), limits: { hit: () => true }, ip: null, on }, { company: "虛構公司", tax: "04595257", email: TO, name: "王測試" });
  test("正式網站設好了：開放註冊，驗證信從它寄出；沒有假信箱", T, async () => {
    const x = s.site(LIVE);
    assert.ok(x.mailer, "site() 還沒有接上寄信服務");
    assert.equal(x.box, null);
    assert.deepEqual(await start(LIVE), { ok: true, token: "token-1", email: TO, sent: true });
    assert.equal(calls.length, 1);
    const body = await calls[0]!.json();
    assert.deepEqual([body.to].flat(), [TO]);
    assert.match(body.text, /918273/);
  });
  test("額度用完：說沒寄出，記錄只有固定的字；不自己再寄", T, async () => {
    assert.ok(s.site(LIVE).mailer, "site() 還沒有接上寄信服務");
    answer(() => ok({ statusCode: 429, name: "daily_quota_exceeded", message: LEAK }, 429));
    assert.deepEqual(await start(LIVE), { ok: true, token: "token-1", email: TO, sent: false });
    assert.deepEqual([calls.length, said], [1, ["[mail] not sent"]]);
  });
  test("沒設、設一半、預覽、測試、接了資料庫的開發：還沒開放；開發的假信箱照舊", T, async () => {
    for (const env of [PROD, { ...LIVE, VERCEL_ENV: undefined }, { ...LIVE, MAIL_KEY: "" }, { ...LIVE, MAIL_FROM: "nobody" }, { ...LIVE, VERCEL_ENV: "preview" }, { ...LIVE, NODE_ENV: "test" }, { ...LIVE, NODE_ENV: "development", DATABASE_URL: "postgres://x" }]) {
      assert.deepEqual([s.site(env).mailer, s.site(env).box], [null, null], JSON.stringify(env));
      assert.deepEqual(await start(env), { ok: false, code: "signup_off" });
    }
    const dev = s.site({ ...LIVE, NODE_ENV: "development" });
    assert.ok(dev.box && dev.mailer === dev.box);
    await dev.mailer!.send(MAIL);
    assert.deepEqual([dev.box.mails, calls.length], [[MAIL], 0]);
  });
});

describe("錯誤通知用它", () => {
  // 正式環境沒有 DATABASE_URL 就是連不上資料庫，通知改從記憶體寄，所以這裡不用 Postgres
  const live = (more: Env = {}) => {
    for (const [k, v] of Object.entries({ ...LIVE, ALERT_TO: "ops@example.com", ...more })) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    alert.use(null);
  };
  test("正式網站設好了：寄到 ALERT_TO，只有代碼與次數", T, async () => {
    live();
    await alert.tell("ai_failed");
    assert.equal(calls.length, 1, "通知還沒有接上寄信服務");
    const body = await calls[0]!.json();
    assert.deepEqual([[body.to].flat(), body.from], [["ops@example.com"], FROM]);
    assert.match(body.text, /ai_failed/);
  });
  test("服務不收：不丟錯，只印固定的字；馬上又出錯也不連著寄", T, async () => {
    live();
    answer(() => ok({ statusCode: 429, name: "daily_quota_exceeded", message: LEAK }, 429));
    await alert.tell("ai_failed");
    await alert.tell("ai_failed");
    assert.equal(calls.length, 1, "通知還沒有接上寄信服務，或 5 分鐘內又寄了一次");
    assert.ok(said.includes("[alert] not sent"), said.join("|"));
    hidden("記錄", said.join("\n"));
  });
  test("沒設、設一半、預覽、測試、沒有 ALERT_TO：不寄，也不每次都說設定寫錯", T, async () => {
    for (const more of [{ MAIL_KEY: undefined, MAIL_FROM: undefined }, { MAIL_FROM: undefined }, { VERCEL_ENV: "preview" }, { VERCEL_ENV: undefined }, { NODE_ENV: "test" }, { ALERT_TO: undefined }]) {
      live(more);
      await alert.tell("ai_failed");
      await alert.flush();
      assert.deepEqual([calls.length, said.filter((x) => /MAIL_|VERCEL_ENV/.test(x))], [0, []], JSON.stringify(more));
      delete process.env.VERCEL_ENV;
    }
  });
});

test("和這家服務有關的只在 core/mail.ts；沒有多裝套件", () => {
  const files = (dir: string): string[] => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).filter((f) => /\.(ts|tsx|mjs)$/.test(f)).map((f) => join(dir, f));
  const all = [...files("app"), ...files("components"), ...files("core"), ...files("scripts"), "instrumentation.ts", "next.config.mjs", "proxy.ts"];
  assert.deepEqual(all.filter((f) => /resend\.com|\bRESEND_/.test(readFileSync(join(root, f), "utf8"))), ["core/mail.ts"]);
  const { dependencies, devDependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.deepEqual(Object.keys({ ...dependencies, ...devDependencies }).filter((n) => /resend|mail|smtp/i.test(n)), []);
});
