// 網頁的安全規則（CSP）：proxy.ts 給的標頭、有沒有漏掉的網址、原始碼裡有沒有會被擋掉或讓 nonce 失效的寫法。真瀏覽器的部分在 tests/pages/csp.ts，正式版在 node tests/csp-verify.ts。
// 約定在 CONTRACT.md「網頁的安全規則」。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { describe, test } from "node:test";
import { nonceOf, read, wrong, ECPAY } from "./csp-kit.ts";

// Node 自己跑時，next/server 要寫完整檔名才找得到
registerHooks({ resolve: (what, ctx, next) => next(what === "next/server" ? "next/server.js" : what, ctx) });
const root = join(import.meta.dirname, "..");
type Proxy = { proxy: (r: Request) => Promise<Response> | Response; config?: { matcher?: unknown } };
const setEnv = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
const under = async <T,>(env: Record<string, string | undefined>, run: () => Promise<T>) => {
  const was = Object.keys(env).map((k) => [k, process.env[k]] as const);
  for (const [k, v] of Object.entries(env)) setEnv(k, v);
  try { return await run(); } finally { for (const [k, v] of was) setEnv(k, v); }
};
let n = 0;
const load = async () => {
  assert.ok(existsSync(join(root, "proxy.ts")), "還沒有 proxy.ts（Next 16 起 middleware 改名 proxy）");
  assert.ok(!existsSync(join(root, "middleware.ts")), "middleware.ts 是舊名字，不能兩個都有");
  return (await import(`../proxy.ts?${++n}`)) as Proxy;
};
const { NextRequest } = await import("next/server.js");
/** 正式環境打這個網址，拿到什麼標頭；seen 是交給頁面的那一份。 */
const ask = (path: string, env: Record<string, string | undefined> = {}, init: { method?: string; headers?: Record<string, string> } = {}) => under({ NODE_ENV: "production", ECPAY_MODE: undefined, ...env }, async () => {
  const r = await (await load()).proxy(new NextRequest(`https://site.example.com${path}`, init));
  return { csp: r.headers.get("content-security-policy"), seen: r.headers.get("x-middleware-request-content-security-policy"), all: r.headers };
});
const walk = (dir: string) => readdirSync(join(root, dir), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name).slice(root.length + 1));
const PATHS = walk("app").filter((f) => /\/(?:page|route)\.(?:dev\.)?tsx?$/.test(`/${f}`)).map((f) => `/${f.split("/").slice(1, -1).join("/")}`.replaceAll(/\[\w+\]/g, "x"));

describe("標頭", () => {
  test("正式環境：每一條都照約定，沒有 'unsafe-inline' 與 'unsafe-eval'；開發時只多 script 的 'unsafe-eval' 與 style 的 'unsafe-inline'", async () => {
    for (const path of ["/", "/login", "/c/token", "/nope", "/api/desk/session", "/pay", "/pay/notify"]) assert.deepEqual(wrong((await ask(path)).csp), [], path);
    assert.deepEqual(wrong((await ask("/", { NODE_ENV: "development" })).csp, { dev: true }), []);
  });
  test("付款：只有 /pay 放行綠界，照 ECPAY_MODE 只放一個；沒設定、打錯、自己填網址都不放行", async () => {
    const forms = async (path: string, mode?: string) => read((await ask(path, { ECPAY_MODE: mode })).csp!).find((d) => d[0] === "form-action")!.slice(1).sort();
    for (const mode of ["test", "live"] as const) {
      assert.deepEqual(await forms("/pay", mode), ["'self'", ECPAY[mode]].sort(), mode);
      assert.deepEqual(await forms("/pay?plan=1", mode), ["'self'", ECPAY[mode]].sort(), mode);
      for (const path of ["/", "/pay/notify", "/pay/sweep", "/payment", "/x/pay", "/members"]) assert.deepEqual(await forms(path, mode), ["'self'"], path);
    }
    for (const mode of [undefined, "", "LIVE", "https://evil.test"]) assert.deepEqual(await forms("/pay", mode), ["'self'"], String(mode));
  });
  test("nonce：每次都不同、夠長、和請求無關；瀏覽器自己帶來的不算數；交給頁面的和回給瀏覽器的是同一份", async () => {
    const { proxy } = await under({ NODE_ENV: "production" }, load), seen = new Set<string>();
    for (let i = 0; i < 300; i++) seen.add(nonceOf((await proxy(new NextRequest("https://site.example.com/"))).headers.get("content-security-policy"))!);
    assert.equal(seen.size, 300);
    // 真的隨機：每一個位置都會變，不是流水號或時間
    const all = [...seen], long = Math.min(...all.map((x) => x.replace(/=+$/, "").length));
    for (let i = 0; i < long; i++) assert.ok(new Set(all.map((x) => x[i])).size >= 4, `第 ${i + 1} 個字幾乎不變，猜得到`);
    const evil = "ZXZpbGV2aWxldmlsZXZpbGV2aWw=", r = await ask("/", {}, { headers: { "content-security-policy": `script-src 'nonce-${evil}'`, "content-security-policy-report-only": `script-src 'nonce-${evil}'` } });
    assert.equal(r.seen, r.csp, "頁面拿到的要是同一份，不然自己的程式也跑不動");
    assert.ok(!r.csp!.includes(evil));
  });
  test("nonce 不放進別的標頭；原本的 cookie 與標頭照樣交給頁面", async () => {
    const r = await ask("/", {}, { headers: { cookie: "iv_session=abc", accept: "text/html" } }), nonce = nonceOf(r.csp)!;
    const out = [...r.all].filter(([k, v]) => !k.startsWith("x-middleware-") && k !== "content-security-policy" && v.includes(nonce));
    assert.deepEqual(out, []);
    assert.equal(r.all.get("x-middleware-request-cookie"), "iv_session=abc");
  });
});

describe("沒有漏掉的網址", () => {
  test("每一頁、每一個 API、錯誤與找不到的網址都經過 proxy.ts，預先載入與送出也一樣；只有 /_next/ 底下的檔案可以不經過", async () => {
    const { config } = await load(), { unstable_doesMiddlewareMatch: match } = await import("next/experimental/testing/server.js");
    const hits = (url: string, headers = {}) => match({ config: (config ?? {}) as never, url, headers });
    assert.ok(PATHS.length > 35);
    for (const path of [...PATHS, "/nope", "/nope/a.b", "/index.php", "/pay/", "/_nextx", "/favicon.ico"]) for (const headers of [{}, { "next-router-prefetch": "1", purpose: "prefetch" }, { rsc: "1" }, { "x-middleware-subrequest": "proxy" }])
      assert.ok(hits(path, headers), `${path} ${JSON.stringify(headers)} 沒有經過`);
  });
  test("next.config.mjs：沒經過 proxy.ts 的也有規則，而且不放行任何程式；/c/ 與其他標頭都還在", async () => {
    const { getPathMatch } = await import("next/dist/shared/lib/router/utils/path-match.js");
    const rules = await under({ NODE_ENV: "production", ECPAY_MODE: "live" }, async () => ((await import(`../next.config.mjs?csp${++n}`)) as { default: { headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]> } }).default.headers());
    const at = (path: string) => Object.fromEntries(rules.filter((r) => getPathMatch(r.source)(path)).flatMap((r) => r.headers.map((h) => [h.key, h.value])));
    for (const path of ["/_next/static/a.js", "/", "/pay", "/c/token"]) {
      const h = at(path);
      assert.ok(h["Content-Security-Policy"], path);
      assert.doesNotMatch(h["Content-Security-Policy"]!, /unsafe|nonce|https?:/, path);
      assert.match(h["Content-Security-Policy"]!, /(?:default-src|script-src) 'none'/, path);
      assert.match(h["Content-Security-Policy"]!, /frame-ancestors 'none'/, path);
      assert.equal(h["X-Content-Type-Options"], "nosniff", path);
      assert.equal(h["Cross-Origin-Opener-Policy"], "same-origin", path);
    }
  });
});

describe("原始碼", () => {
  const code = (f: string) => readFileSync(join(root, f), "utf8").replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "");
  const files = [...walk("app"), ...walk("components")].filter((f) => /\.(?:tsx?|mjs)$/.test(f));
  test("沒有行內程式與行內樣式（會被擋掉）；樣式放 .css，寬高這類會變的用 className 或屬性", () => {
    const bad = /\bstyle=|<style\b|dangerouslySetInnerHTML|<script\b|next\/script|\bsrcDoc=|["'`]javascript:/i;
    assert.deepEqual(files.filter((f) => bad.test(code(f))), []);
    // 這個標頭誰都可以自己帶來，不能拿來當 nonce
    assert.deepEqual(files.filter((f) => /x-nonce/i.test(code(f))), []);
  });
  test("沒有會把頁面存起來重用的寫法：存起來的頁面帶著別人的舊 nonce", () => {
    const bad = /dynamic\s*=\s*["'](?:force-static|error)["']|export const revalidate\b|generateStaticParams|["']use cache|unstable_cache/;
    assert.deepEqual(files.filter((f) => bad.test(code(f))), []);
    assert.doesNotMatch(code("next.config.mjs"), /cacheComponents|\bppr\b|output:\s*["']export/);
    assert.match(code("app/layout.tsx"), /await cookies\(\)|await connection\(\)|await headers\(\)|force-dynamic/, "最外層要等到有人打開才產生，每一頁才都是當下產生的");
  });
  test("proxy.ts 不寫紀錄、不連線、不用猜得到的亂數", () => {
    assert.doesNotMatch(code("proxy.ts"), /console|\bfetch\(|Math\.random|Date\.now|new Date/);
  });
});
