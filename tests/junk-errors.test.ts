// Next 讀動作內容時自己丟的錯是外面的人亂送，不發通知、不印 [page] page_error；其他照舊（core/junk.ts、instrumentation.ts）。
// 通知的資料庫是替身。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inspect } from "node:util";
import * as alert from "../core/alert.ts";
import type { Db } from "../core/db.ts";
import { onRequestError } from "../instrumentation.ts";

type Request = { path: string; method: string; headers: Record<string, string | string[] | undefined> };
type Junk = (error: unknown, request: Request, context?: { routeType?: string }) => boolean;
let junk: Junk | undefined;
const told: string[] = [], said: string[] = [], real = { log: console.log, warn: console.warn, error: console.error }, runtime = process.env.NEXT_RUNTIME;
before(async () => {
  const path = "../core/junk.ts";
  junk = await import(path).then((m) => m.junk as Junk, () => undefined);
  process.env.NEXT_RUNTIME = "nodejs";
});
after(() => { alert.use(null); if (runtime === undefined) delete process.env.NEXT_RUNTIME; else process.env.NEXT_RUNTIME = runtime; });
const counting: Db = { end: async () => {}, tx: (run) => run(async (sql, params) => { if (sql.includes("iv.alert_add")) told.push(...(JSON.parse(params![1] as string) as { code: string }[]).map((x) => x.code)); return [{ due: false }]; }) };

const PLAIN = "text/plain;charset=UTF-8", MULTI = "multipart/form-data; boundary=x", ACTION = { "next-action": "ab".repeat(21) };
const req = (headers: Request["headers"], method = "POST"): Request => ({ path: "/signup", method, headers });
/** Next 16 的整句（node_modules/next/dist/server/app-render/action-handler.js）。 */
const TOO_BIG = "Body exceeded 1 MB limit.\nTo configure the body size limit for Server Actions, see: https://nextjs.org/docs/app/api-reference/next-config-js/serverActions#bodysizelimit";
const INVALID = "Invalid Server Actions request.";
const READING = ["Unexpected end of form", "Multipart: Boundary not found", "Malformed part header", "Malformed content type", "Malformed urlencoded form", "Missing Content-Type", TOO_BIG, "Body exceeded 10mb limit."];
/** React 讀動作內容時丟的：只有帶 next-action 的才算。 */
const REACT = ["Connection closed.", "Invalid Map initializer.", "Invalid reference.", "Referenced Blob is not a Blob."];
const syntax = () => { try { JSON.parse("[{"); } catch (e) { return e; } throw new Error("unreachable"); };
type Case = [string, unknown, Request];
const YES: Case[] = [
  // 訊息認得的：有沒有 next-action（不用 JavaScript 的表單）、什麼 content-type 都算
  ...READING.flatMap((m): Case[] => [[m, new Error(m), req({ ...ACTION, "content-type": MULTI })], [`${m}／沒有 next-action`, new Error(m), req({ "content-type": MULTI })], [`${m}／什麼標頭都沒有`, new Error(m), req({})]]),
  ...["cross-site", "same-site", "none"].flatMap((site): Case[] => [[`${TOO_BIG}／${site}`, new Error(TOO_BIG), req({ ...ACTION, "sec-fetch-site": site })], [`${TOO_BIG}／${site}／沒有 next-action`, new Error(TOO_BIG), req({ "content-type": MULTI, "sec-fetch-site": site })]]),
  ...REACT.flatMap((m) => [PLAIN, MULTI, undefined].map((type): Case => [`${m}／${type}`, new Error(m), req({ ...ACTION, "content-type": type, "sec-fetch-site": "same-origin" })])),
  ...["cross-site", "same-site", "none", undefined].flatMap((site): Case[] => [[`${INVALID}／${site}`, new Error(INVALID), req({ ...ACTION, "sec-fetch-site": site })], [`${INVALID}／${site}／沒有 next-action`, new Error(INVALID), req({ "content-type": MULTI, "sec-fetch-site": site })]]),
  ...[PLAIN, "application/json", "application/x-www-form-urlencoded", undefined].map((type): Case => [`SyntaxError／${type}`, syntax(), req({ ...ACTION, "content-type": type })])
];
const NO: Case[] = [
  ...[...READING, INVALID, ...REACT].flatMap((m) => ["GET", "PUT", "HEAD"].map((method): Case => [`${method}／${m}`, new Error(m), req({ ...ACTION }, method)])),
  ["GET 頁面的 SyntaxError", syntax(), req({}, "GET")], ["GET 帶 next-action 的 SyntaxError", syntax(), req({ ...ACTION, "content-type": PLAIN }, "GET")],
  ["SyntaxError／沒有 next-action", syntax(), req({ "content-type": PLAIN })], ["SyntaxError／multipart", syntax(), req({ ...ACTION, "content-type": MULTI })],
  ["SyntaxError／multipart 沒有參數", syntax(), req({ ...ACTION, "content-type": "multipart/form-data" })],
  // 自己網站的表單也被說是外人：網站設定錯了，大家都送不出去
  [`${INVALID}／same-origin`, new Error(INVALID), req({ ...ACTION, "sec-fetch-site": "same-origin" })], [`${INVALID}／same-origin／沒有 next-action`, new Error(INVALID), req({ "content-type": MULTI, "sec-fetch-site": "same-origin" })],
  // 自己網站的人貼太長：不通知就沒有人知道
  [`${TOO_BIG}／same-origin`, new Error(TOO_BIG), req({ ...ACTION, "sec-fetch-site": "same-origin" })], [`${TOO_BIG}／same-origin／沒有 next-action`, new Error(TOO_BIG), req({ "content-type": MULTI, "sec-fetch-site": "same-origin" })],
  ...REACT.flatMap((m): Case[] => [[`${m}／沒有 next-action`, new Error(m), req({ "content-type": MULTI })], [`${m}／什麼標頭都沒有`, new Error(m), req({})]]),
  ["TypeError", new TypeError("a.get is not a function"), req({ ...ACTION, "content-type": PLAIN })],
  ["資料庫錯誤", Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }), req({ ...ACTION, "content-type": PLAIN })],
  ...["Invalid Server Actions request", "invalid server actions request.", "Invalid Server Actions request. ", "Unexpected end of form.", "xUnexpected end of form", "Unexpected end of file", "Unexpected end of form data from the database",
    "Multipart: Boundary not found in database", "Malformed content type header", "Malformed part", "Missing Content-Type header", "Body exceeded", "Body exceeded 1 MB", "The Body exceeded 1 MB limit.", "Connection closed", "Connection closed. ", "The Connection closed.", "Invalid Map initializer", "Invalid Set initializer.",
    "Invalid reference", "invalid reference.", "Invalid reference. ", "The Invalid reference.", "Invalid reference. Please reload.", "Invalid references.",
    "Referenced Blob is not a Blob", "referenced blob is not a blob.", "Referenced Blob is not a Blob. ", "The Referenced Blob is not a Blob.", "Referenced Blob is not a File."]
    .map((m): Case => [`相近的「${m}」`, new Error(m), req({ ...ACTION, "content-type": MULTI })])
];
const shown = (cases: Case[]) => cases.map(([what]) => what.split("\n")[0]);
const need = () => assert.equal(typeof junk, "function", "還沒有 core/junk.ts 的 junk");
/** instrumentation 收到這個錯之後，平台記錄與通知是什麼。 */
async function reported([, error, request]: Case) {
  alert.use({ to: null, sender: null, on: counting, now: Date.now });
  told.length = said.length = 0;
  console.log = console.warn = console.error = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : inspect(x))).join(" ")); };
  try {
    await (onRequestError as unknown as (...a: unknown[]) => Promise<void>)(error, request, { routerKind: "App Router", routePath: request.path, routeType: request.method === "GET" ? "render" : "action" });
    await alert.idle();
  } finally { Object.assign(console, real); }
  return { said: [...said], told: [...told] };
}
const PAGE = { said: ["[page] page_error"], told: ["page_error"] }, NOTHING = { said: [], told: [] };

test("junk：Next 讀內容時自己丟的每一種都認得", () => {
  need();
  assert.deepEqual(shown(YES.filter(([, e, r]) => junk!(e, r, { routeType: "action" }) !== true)), []);
});
test("junk：GET、相近的訊息、程式與資料庫的錯、multipart 的 SyntaxError、自己網站的來源不符都不算", () => {
  need();
  assert.deepEqual(shown(NO.filter(([, e, r]) => junk!(e, r, { routeType: "action" }) !== false)), []);
});
test("junk：錯誤與標頭是什麼怪樣子都不丟錯", () => {
  need();
  const errors = [null, undefined, "", "Unexpected end of form", 5, true, {}, [], { message: 5 }, { message: null }, Object.create(null), Symbol("x")];
  const odd = [{}, ACTION, { "next-action": ["a", "b"], "content-type": [MULTI, PLAIN], "sec-fetch-site": ["same-origin", "cross-site"] }, { "next-action": [], "content-type": [], "sec-fetch-site": [] }];
  for (const headers of odd) {
    for (const e of errors) assert.equal(junk!(e, req(headers)), false, inspect([e, headers]));
    for (const e of [syntax(), new Error(INVALID), new Error(TOO_BIG)]) assert.equal(typeof junk!(e, req(headers), undefined), "boolean", inspect(headers));
  }
});
test("onRequestError：junk 的不通知、不印", { timeout: 30_000 }, async () => {
  need();
  const wrong: string[] = [];
  for (const c of YES) { const got = await reported(c); if (inspect(got) !== inspect(NOTHING)) wrong.push(shown([c])[0]!); }
  assert.deepEqual(wrong, []);
});
test("onRequestError：其他的照舊印一行、通知 page_error", { timeout: 30_000 }, async () => {
  need();
  const wrong: string[] = [];
  for (const c of [...NO, ["null", null, req({})], ["字串", "Unexpected end of form", req(ACTION)]] as Case[]) { const got = await reported(c); if (inspect(got) !== inspect(PAGE)) wrong.push(`${shown([c])[0]} ${inspect(got)}`); }
  assert.deepEqual(wrong, []);
});
test("認得的句子和裝著的 Next 一樣：升級改了字，這裡要先知道", () => {
  need();
  const next = join(import.meta.dirname, "../node_modules/next/dist"), handler = readFileSync(join(next, "server/app-render/action-handler.js"), "utf8");
  const busboy = readdirSync(join(next, "compiled/busboy")).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(next, "compiled/busboy", f), "utf8")).join("\n");
  for (const m of [INVALID, "Body exceeded ${bodySizeLimit} limit."]) assert.ok(handler.includes(m), m);
  for (const m of READING.filter((x) => !x.startsWith("Body"))) assert.ok(busboy.includes(m), m);
  const react = readdirSync(join(next, "compiled/react-server-dom-turbopack/cjs")).filter((f) => f.startsWith("react-server-dom-turbopack-server.node")).map((f) => readFileSync(join(next, "compiled/react-server-dom-turbopack/cjs", f), "utf8")).join("\n");
  for (const m of REACT) assert.ok(react.includes(m), m);
});
