// 並行與隔離測試共用的連線層，有兩種走法：
// - 平常（本機與 CI，用內建的 Postgres）：被驗的動作和 core/db.ts 的正式連線一模一樣，一句等一句。每一條測試都這樣跑過，才證明正式的路是對的。
// - 有設 TEST_DATABASE_URL（資料庫在別的地方）：每一趟來回幾十毫秒，所以把不必等的一起送。同樣的句子、順序、交易與提交，只少掉「等上一句的回覆，再送下一句」；這時驗的是那一台資料庫守不守得住規則。
// 兩種走法裡，搶的兩邊每一句的趟數都一樣。不用套件的「記住問過的句子」：記過的連線一趟、沒記過的兩趟，會變成一邊先做完，鎖壞了也測不出來。
// 帶參數的查詢，套件會先問一趟型別再執行。準備、核對與遠端的走法，把文字、數字、真假、時間、空值直接寫進句子，這種句子固定一趟；帶陣列或物件的還是兩趟。
import type postgres from "postgres";
import type { Db, Query, Row } from "../core/db.ts";
import type { NewPerson } from "../core/tenants.ts";

type Wire = Db & { /** 只有一句的準備或核對：這一句自己就是一個交易，一趟就好。 */ one: Query; /** 好幾句一次送完，同一個交易。只給準備用。 */ all: (list: [sql: string, params: unknown[]][]) => Promise<Row[][]> };
type Sent = [text: string, params: any[]];
/**
 * 值寫進句子。陣列與物件要先知道欄位的型別才會寫，整句照原本的參數送（多一趟）；沒有參數的一個字都不動（函式本文裡也有 $1）。
 * 真假、時間、大整數指定型別，其他的不指定，和套件送參數時一樣。個數對不上就丟錯：資料庫看不到參數，不會替我們擋。
 */
export function put(text: string, params: unknown[] = []): Sent {
  if (!params.length || params.some((x) => x !== null && typeof x === "object" && !(x instanceof Date))) return [text, params];
  let most = 0;
  const of = (i: number) => {
    const x = params[i - 1];
    most = Math.max(most, i);
    if (x === undefined) throw new Error(`沒有第 ${i} 個參數`);
    if (x === null) return "null";
    const type = typeof x === "boolean" ? "::boolean" : x instanceof Date ? "::timestamptz" : typeof x === "bigint" ? "::int8" : "";
    return `'${(x instanceof Date ? x.toISOString() : String(x)).replaceAll("'", "''")}'${type}`;
  };
  const full = text.replace(/\$(\d+)/g, (_, i) => of(Number(i)));
  if (most !== params.length) throw new Error(`給了 ${params.length} 個參數，句子只用到 ${most} 個`);
  return [full, []];
}
/** as() 切身分的那兩句：結果沒有人用，所以送出去就往下走，和第一個查詢同一趟。不是這兩句就是 null。 */
const early = (text: string, params?: unknown[]): string | null =>
  /^set local role [a-z_]+$/.test(text) || text === "select set_config('app.me', $1, true), set_config('app.tenant', $2, true)" ? put(text, params)[0] : null;

/** 資料庫在別的地方嗎 */
export const far = () => !!process.env.TEST_DATABASE_URL?.trim();
/** 和 core/db.ts 的正式連線同一種寫法。 */
const plain = (sql: postgres.Sql<any>): Db["tx"] => (run) => sql.begin((t) => run(async (text, params) => [...(await t.unsafe(text, (params ?? []) as any[]))] as Row[])) as Promise<any>;
export const wire = (sql: postgres.Sql<any>, away = far()): Db => ({
  tx: !away ? plain(sql) : async (run) => {
    let first: { error: unknown } | undefined;
    const sent: Promise<unknown>[] = [];
    try {
      return await (sql.begin(async (t) => {
        const r = await run(async (text, params) => {
          const soon = early(text, params);
          if (soon === null) return [...(await t.unsafe(...put(text, params)))] as Row[];
          // 沒切成的話，後面每一句都會被資料庫擋下；丟出去的要是這一個，不是後面跟著錯的
          sent.push(t.unsafe(soon).catch((error) => { first ??= { error }; }));
          return [];
        });
        // 後面沒有別的查詢時，沒切成也要丟出去，不能當作成功
        await Promise.all(sent);
        if (first) throw first.error;
        return r;
      }) as Promise<any>);
    } catch (e) { throw first ? first.error : e; }
  },
  one: async (text, params) => [...(await sql.unsafe(...put(text, params)))] as Row[],
  all: (list) => sql.begin((t) => Promise.all(list.map(async ([text, params]) => [...(await t.unsafe(...put(text, params)))] as Row[]))) as Promise<Row[][]>,
  end: () => sql.end()
} satisfies Wire as Wire);
/**
 * 切身分加一句查詢，整個交易一趟送完：鎖不會在等來回的時候還拿著，和資料庫就在旁邊時一樣。只給「切身分後只做一句」的程式用，做第二句就丟錯。
 * 好幾句一次送，資料庫自己當成一個交易，有一句不行就全部不算。
 */
export const shot = (sql: postgres.Sql<any>): Db => ({
  tx: async (run) => {
    const all: string[] = [];
    let done = false;
    return run(async (text, params) => {
      if (done) throw new Error("shot() 只能有一句");
      const soon = early(text, params);
      if (soon !== null) { all.push(soon); return []; }
      done = true;
      const [last, rest] = put(text, params);
      if (rest.length) throw new Error("shot() 不收陣列與物件");
      all.push(last);
      const got = (await sql.unsafe(all.join(";\n"))) as unknown as Row[][];
      return [...(all.length > 1 ? got.at(-1)! : (got as unknown as Row[]))];
    });
  },
  end: () => sql.end()
});
/** 資料庫擁有者的查詢，一句一個交易。不是這裡開的（例如本機的 PGlite）就照舊開一個交易。 */
export const one = (on: Db | (() => Db)): Query => (sql, params) => {
  const db = typeof on === "function" ? on() : on;
  return "one" in db ? (db as Wire).one(sql, params) : db.tx((q) => q(sql, params));
};
/** 好幾句準備一次送完，照順序做、同一個交易；後面的要用到前面的編號，就自己先編好。有一句不行，全部不算。 */
export const batch = (on: Db | (() => Db), all: [sql: string, params: unknown[]][]): Promise<Row[][]> => {
  const db = typeof on === "function" ? on() : on;
  if ("all" in db) return (db as Wire).all(all);
  return db.tx(async (q) => {
    const out: Row[][] = [];
    for (const [sql, params] of all) out.push(await q(sql, params));
    return out;
  });
};
/** 和 core/tenants.ts 的 openCompany 寫進一樣的東西，但兩趟就好。只當準備用；要測開通公司本身就用 openCompany。 */
export async function firm(on: Db, name: string, staff: NewPerson[]): Promise<{ tenant: string; ids: string[] }> {
  const q = one(on), people = staff.map((p, i) => ({ i, email: p.email.trim().toLowerCase(), name: p.name, admin: !!p.admin, hire: !!p.hire }));
  const [r] = await q(`with t as (insert into iv.tenants (name) values ($1) returning id), a as (insert into iv.accounts (email) select distinct jsonb_array_elements($2::text::jsonb) ->> 'email' on conflict (email) do nothing)
    select id from t`, [name, JSON.stringify(people)]);
  const made = await q(`insert into iv.memberships (tenant_id, account_id, email, name, is_admin, can_hire)
    select $1, a.id, p.email, p.name, p.admin, p.hire from jsonb_to_recordset($2::text::jsonb) as p (i int, email text, name text, admin boolean, hire boolean) join iv.accounts a on a.email = p.email order by p.i returning account_id, email`, [r!.id, JSON.stringify(people)]);
  return { tenant: r!.id as string, ids: people.map((p) => made.find((m) => m.email === p.email)!.account_id as string) };
}
