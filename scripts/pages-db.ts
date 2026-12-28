// 只給頁面測試：由 pages-kit.ts 預先載入到 next dev 的程序。本機資料庫（PGlite）不能同時被兩個程序打開，
// 所以測試要查資料時，請打開它的那個程序代查；要換網站的環境變數（例如還沒開放的功能）也由它換，不用重開網站。socket 在測試自己的暫存資料夾裡，只有本人進得去；產品程式不會載入這個檔。
import { createServer } from "node:http";
import { deserialize, serialize } from "node:v8";
import type { Db } from "../core/db.ts";

const at = process.env.IV_PAGES_SOCKET;
let db: Promise<Db> | undefined, listening = false;
// core/db.ts 把連線放在 globalThis.ivDb：放進來的那個程序就是打開資料庫的那個
if (at) Object.defineProperty(globalThis, "ivDb", {
  configurable: true,
  get: () => db,
  set(v: Promise<Db> | undefined) {
    db = v;
    if (!v || listening) return;
    listening = true;
    createServer(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const p of req) parts.push(p);
      try {
        const { sql, params, env } = deserialize(Buffer.concat(parts));
        if (env) {
          if (env[1] === null) delete process.env[env[0]]; else process.env[env[0]] = env[1];
          return void res.end(serialize({ rows: [] }));
        }
        res.end(serialize({ rows: await (await db!).tx((q) => q(sql, params)) }));
      } catch (e) {
        res.end(serialize({ error: { message: (e as Error).message, code: (e as { code?: string }).code } }));
      }
    }).on("error", (e) => console.error("[pages-db]", e.message)).listen(at).unref();
  }
});
