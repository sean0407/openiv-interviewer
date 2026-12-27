// next.config.mjs：應徵者連結 /c/<token> 的標頭，以及測試頁不會進正式版。
import assert from "node:assert/strict";
import { test } from "node:test";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match.js";

const load = async (env: string) => {
  const was = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: env });
  try {
    return (await import(`../next.config.mjs?${env}`)).default as { pageExtensions: string[]; headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]> };
  } finally {
    if (was === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
    else Object.assign(process.env, { NODE_ENV: was });
  }
};

test("/c/ 不送來源網址、不被收錄、不快取；其他頁不變", async () => {
  const rules = await (await load("production")).headers();
  // 和 Next 一樣：照順序套，後面的蓋掉前面的
  const at = (path: string) => Object.fromEntries(rules.filter((r) => getPathMatch(r.source)(path)).flatMap((r) => r.headers.map((h) => [h.key, h.value])));
  for (const path of ["/c/token", "/c/token/more"]) {
    const h = at(path);
    assert.deepEqual([h["Referrer-Policy"], h["X-Robots-Tag"], h["Cache-Control"]], ["no-referrer", "noindex, nofollow", "no-store"], path);
    assert.ok(h["Content-Security-Policy"] && h["X-Content-Type-Options"], path); // 頁面真正用的規則在 proxy.ts，見 csp.test.ts
  }
  for (const path of ["/", "/candidates", "/compare", "/jobs/c"]) {
    const h = at(path);
    assert.deepEqual([h["Referrer-Policy"], h["X-Robots-Tag"], h["Cache-Control"]], ["same-origin", undefined, undefined], path);
  }
});
test("*.dev.ts(x) 只有開發時才是頁面", async () => {
  assert.ok((await load("development")).pageExtensions.includes("dev.tsx"));
  assert.ok(!(await load("production")).pageExtensions.some((e) => e.includes("dev")));
});
