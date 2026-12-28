// agree*.test.ts 與 tests/pages/agree.ts 共用。文字全是編的，每份都寫著「測試用」，正式環境不收。約定見 CONTRACT.md「使用者的說明與條款」。寫功能的人不能改這個檔。
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { Query } from "../core/db.ts";

export type User = { version: string; approved: string; privacy: string; terms: string };
export type Firm = { version: string; approved: string; dpa: string };
export type Texts = { user: User; company: Firm };
export const V1 = "2026-01-05", V2 = "2026-02-06", C1 = "2026-01-07", C2 = "2026-03-08";
/** 每段都帶著版本，才看得出畫面上是哪一版。 */
export const texts = (user = V1, company = C1): Texts => ({
  user: { version: user, approved: "2026-01-04", privacy: `測試用隱私說明 ${user}\n\n第二段：這是編的。`, terms: `測試用服務條款 ${user}\n\n第二段：這也是編的。` },
  company: { version: company, approved: "2026-01-04", dpa: `測試用資料處理約定 ${company}\n\n第二段：還是編的。` }
});
/** 一個可以隨時換內容的假文字檔。path 給 IV_FAKE_LEGAL。 */
export function legalFile() {
  const dir = mkdtempSync(join(tmpdir(), "iv-legal-")), path = join(dir, "legal.json");
  const put = (what: unknown) => { writeFileSync(`${path}.new`, typeof what === "string" ? what : JSON.stringify(what)); renameSync(`${path}.new`, path); };
  put(texts());
  return { path, put, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 不管有沒有同意都能用的頁面、動作、網址（CONTRACT.md「在伺服器擋」）。其他的一律要擋；新加的不用改這裡。 */
export const OPEN_PAGES = ["/login", "/choose", "/agree", "/legal", "/leave", "/closing", "/closing/[id]", "/devices", "/interviews/device", "/pay", "/signup", "/signup/code", "/c/[token]", "/c/dev"];
export const OPEN_ACTIONS: Record<string, string[]> = {
  "app/actions.ts": ["switchCompany", "signOut", "signInDev"],
  "app/agree/actions.ts": ["agree"],
  "app/c/[token]/actions.ts": ["choose", "request"],
  "app/c/dev/actions.ts": ["send"],
  "app/candidates/actions.ts": ["withdraw", "revoke"],
  "app/closing/actions.ts": ["close", "remove"],
  "app/devices/actions.ts": ["signOutDevice"],
  "app/interviews/actions.ts": ["allow", "choose"],
  "app/leave/actions.ts": ["ask", "cancel", "prepare"],
  "app/pay/actions.ts": ["refund"],
  "app/signup/actions.ts": ["apply", "confirm", "clear", "resend"]
};
export const OPEN_ROUTES = [
  "app/api/desk/session/route.ts", "app/api/desk/token/route.ts", "app/api/google/callback/route.ts", "app/api/google/start/route.ts", "app/closing/[id]/export/route.ts", "app/closing/sweep/route.ts",
  "app/leave/export/route.ts", "app/leave/sweep/route.ts", "app/pay/notify/route.ts", "app/pay/sweep/route.ts", "app/signup/dev/route.dev.ts", "app/signup/sweep/route.ts"
];
const root = join(import.meta.dirname, "..");
export const under = (what: RegExp) => readdirSync(join(root, "app"), { recursive: true, encoding: "utf8" }).filter((f) => what.test(f)).map((f) => `app/${f}`).sort();

/** 從不用先同意的那幾頁一路找它用到的檔案：每一個動作（「檔案 名稱」）在哪些檔案裡真的有用到。 */
export function reachable(): Map<string, string[]> {
  const out = new Map<string, string[]>(), seen = new Set<string>(), read = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    const src = readFileSync(join(root, f), "utf8"), body = src.replace(/^import\b[^;]*;$/gm, "").replace(/\/\*[^]*?\*\/|^\s*\/\/.*$/gm, "");
    for (const [, names, from] of src.matchAll(/^import\s+(?!type\b)([^;]*?)\s+from\s+"(\.[^"]+)";$/gm)) {
      const to = relative(root, join(root, dirname(f), from!));
      if (/(^|\/)actions\.ts$/.test(to)) for (const [, name, , as] of names!.matchAll(/(?<!type )\b(\w+)( as (\w+))?\s*(?=[,}])/g)) {
        if (new RegExp(`\\b${as ?? name}\\b`).test(body)) out.set(`${to} ${name}`, [...(out.get(`${to} ${name}`) ?? []), f]);
      } else if (/\.tsx?$/.test(to)) read(to);
    }
  };
  for (const p of OPEN_PAGES) for (const f of [`app${p}/page.tsx`, `app${p}/page.dev.tsx`]) if (existsSync(join(root, f))) read(f);
  return out;
}

/** 每一張表現在的樣子（列數與內容的指紋），用來確認什麼都沒寫。q 是擁有者的查詢。 */
export async function everything(q: Query): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const { t } of await q("select c.relname as t from pg_class c where c.relnamespace = 'iv'::regnamespace and c.relkind in ('r', 'p') order by 1"))
    out[t as string] = (await q(`select count(*) || ' ' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as v from iv.${t} x`))[0]!.v as string;
  return out;
}
export const hasTable = async (q: Query) => (await q("select to_regclass('iv.agreements') is not null as ok"))[0]!.ok as boolean;
