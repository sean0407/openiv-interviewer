// 營運指令：查訂單、代為退款、停用、AI 費用、停止開關。約定見 CONTRACT.md「營運工具」。
// 只在營運人員自己的電腦執行，網站不能引用。每個動作三個交易：先留紀錄、做、記結果。
import { pathToFileURL } from "node:url";
import { opsDb, type Db, type Query, type Row } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";

const HELP = `用法：node scripts/ops.ts <指令>
查詢（內容預設遮住，加 --reveal --reason "…" 看完整的）
  orders <訂單編號｜統編>　　company <訂單編號｜統編｜公司代號>
查詢
  ai-cost <從> <到>（YYYY-MM-DD，最多 92 天）　　status　　stuck　　log [筆數，最多 500]
會改資料的，都要 --reason "…"；先看會改什麼，確定後同一行加 --yes
  refund <訂單編號>
  company-stop｜company-start <訂單編號｜統編｜公司代號>
  member-stop｜member-start <訂單編號｜統編｜公司代號> <帳號代號>
  ai stop｜start　　signup stop｜start
處理 stuck 列出的，也要 --reason 與 --yes
  close-refund <訂單編號> refunded｜not-refunded
  set-auth <訂單編號> <授權單號>
  invoice-ecpay <訂單編號>
  invoice-hand <訂單編號> issued <發票號碼> <開立時間，例如 2027-03-03T14:05，台灣時間>
  invoice-hand <訂單編號> void｜allowance
理由會永久留在紀錄：不要寫人名、電話、Email 或統編。`;

const STATUS: Record<string, string> = { pending: "等付款", paid: "已付款", failed: "付款失敗", expired: "逾時沒付", refunding: "退款處理中", refunded: "退款完成", active: "使用中", suspended: "停用中" };
const LABEL: Record<string, string> = {
  trade_no: "訂單", company: "公司代號", company_name: "公司", tax_id: "統編", buyer_name: "抬頭", email: "Email", plan: "方案", credits: "場次", amount: "金額", status: "狀態",
  created_at: "建立", paid_at: "付款", refund_at: "開始退款", refunded_at: "退款完成", invoice: "發票", invoice_number: "發票號碼", refund_block: "現在不能退款，因為", closings: "處理紀錄",
  name: "名稱", interviews_left: "剩餘場次", ai_limit_micro_usd: "每月 AI 上限（百萬分之一美元）", account: "帳號代號", is_admin: "管理員", can_hire: "可招募", active: "啟用", stopped: "營運停用",
  kind: "種類", since: "從", at: "時間", who: "誰", action: "動作", target: "對象", reason: "理由", code: "結果"
};
const when = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short", timeStyle: "medium" }).format(d);
function cell(k: string, v: unknown): string {
  if (v instanceof Date) return when(v);
  if (typeof v === "boolean") return v ? "是" : "否";
  if (k === "status") return STATUS[v as string] ?? String(v);
  if (k === "refund_block") return MESSAGES[v as string] ?? String(v);
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}
const show = (r: Row) => Object.entries(r).filter(([, v]) => v !== null).map(([k, v]) => `${LABEL[k] ?? k}：${cell(k, v)}`).join("｜").replaceAll("\n", " ");
const switched = (stopped: unknown) => (stopped ? "停止" : "開著");

/** 真的有這一天才算。 */
const day = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
/** 開立時間；沒寫時區就是台灣時間。寫錯是 null。 */
function moment(s: string): Date | null {
  const [, date, clock, zone] = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:\d{2})?$/.exec(s) ?? [];
  const at = new Date(`${date}T${clock}${zone ?? "+08:00"}`);
  return date && day(date) && !Number.isNaN(at.getTime()) ? at : null;
}

type Look = { lines: string[]; /** 看得出做不到的原因 */ block?: string | null };
/** look 有的才是會改資料的：先說會改什麼；done 是做完要說的。go 在一個交易裡做，回傳查到的。 */
type Plan = { action: string; target: string | null; look?: (q: Query, run: string) => Promise<Look>; done?: string; go: (q: Query, run: string, reason: string | null) => Promise<string[]> };

/** 看不懂就是 null。 */
function plan([what, ...a]: string[], reveal: boolean): Plan | null {
  const [x = "", y = "", z = "", v = ""] = a, n = a.length;
  const order = (block: (o: Row) => string | null | false, to: string) => async (q: Query, run: string): Promise<Look> => {
    const [o] = await q("select * from iv.ops_orders($1, $2)", [run, x]);
    return o ? { lines: [show(o), `會改成：${to}`], block: block(o) || null } : { lines: [], block: "not_found" };
  };
  /** 0006 的人工處理不會自己記結果，所以在同一個交易記；記不到就整個取消。 */
  const hand = (action: string, look: Plan["look"], call: string, params: unknown[]): Plan => ({
    action, target: x, look, go: async (q, run, reason) => {
      await q(`select iv.${call}`, [x, ...params, reason]);
      if ((await q("select iv.ops_end($1, 'done') as ok", [run]))[0]!.ok !== true) throw new Error("already ended");
      return [];
    }
  });
  switch (what) {
    case "orders": return n !== 1 ? null : { action: reveal ? "orders.reveal" : "orders", target: x, go: async (q, run) => (await q("select * from iv.ops_orders($1, $2)", [run, x])).map(show) };
    case "company": return n !== 1 ? null : {
      action: reveal ? "company.reveal" : "company", target: x,
      go: async (q, run) => [...(await q("select * from iv.ops_company($1, $2)", [run, x])), ...(await q("select * from iv.ops_people($1, $2)", [run, x]))].map(show)
    };
    case "ai-cost": return n !== 2 || !day(x) || !day(y) ? null : {
      action: "ai-cost", target: `${x}..${y}`,
      go: async (q, run) => (await q("select to_char(day, 'YYYY-MM-DD') as day, company, micro_usd, calls from iv.ops_ai_cost($1, $2, $3)", [run, x, y]))
        .map((r) => `${r.day}｜公司代號：${r.company}｜US$${(Number(r.micro_usd) / 1e6).toFixed(6)}｜${r.calls} 次`)
    };
    case "status": return n ? null : {
      action: "status", target: null,
      go: async (q, run) => (await q("select * from iv.ops_status($1)", [run])).map((r) => `${r.name}：${switched(r.stopped)}${r.changed_at ? `（${when(r.changed_at)}，${r.changed_by}）` : ""}`)
    };
    case "stuck": return n ? null : { action: "stuck", target: null, go: async (q) => (await q("select kind, trade_no, since from iv.pay_stuck(now())")).map(show) };
    case "log": return n > 1 || (n === 1 && !(/^\d{1,3}$/.test(x) && Number(x) >= 1 && Number(x) <= 500)) ? null : {
      action: "log", target: null,
      go: async (q, run) => (await q("select * from iv.ops_history($1, $2)", [run, n ? Number(x) : 50])).map((r) => show({ ...r, code: r.code ?? "沒有結果，要去查有沒有做完" }))
    };
    case "refund": return n !== 1 ? null : {
      action: "refund", target: x, look: order((o) => o.refund_block, "退款處理中：先收回場次，再由排程送到綠界退款"),
      done: "場次已收回，退款排進佇列，由排程送到綠界。錢還沒有退，之後用 orders 查結果。",
      go: async (q, run) => { await q("select iv.ops_refund($1, $2)", [run, x]); return []; }
    };
    case "company-stop": case "company-start": {
      const active = what === "company-start";
      return n !== 1 ? null : {
        action: active ? "company.start" : "company.stop", target: x,
        look: async (q, run) => {
          const [c] = await q("select * from iv.ops_company($1, $2)", [run, x]);
          return c ? { lines: [show(c), `會改成：${active ? "使用中" : "停用中，每位成員馬上不能用，資料不刪"}`], block: (c.status === "active") === active ? "ops_same" : null } : { lines: [], block: "not_found" };
        },
        go: async (q, run) => { await q("select iv.ops_set_company($1, $2, $3)", [run, x, active]); return []; }
      };
    }
    case "member-stop": case "member-start": {
      const active = what === "member-start", key = `${x}/${y}`;
      return n !== 2 ? null : {
        action: active ? "member.start" : "member.stop", target: key,
        look: async (q, run) => {
          const [m] = await q("select * from iv.ops_people($1, $2)", [run, key]);
          return m ? { lines: [show(m), `會改成：${active ? "回到停用前的樣子" : "停用，只停這家公司的這個人"}`], block: m.stopped !== active ? "ops_same" : null } : { lines: [], block: "not_found" };
        },
        go: async (q, run) => { await q("select iv.ops_set_member($1, $2, $3)", [run, key, active]); return []; }
      };
    }
    case "ai": case "signup": return n !== 1 || (x !== "stop" && x !== "start") ? null : {
      action: `${what}.${x}`, target: what,
      look: async (q, run) => ({ lines: [...(await q("select * from iv.ops_status($1)", [run])).filter((r) => r.name === what).map((r) => `${what} 現在：${switched(r.stopped)}`), `會改成：${switched(x === "stop")}`] }),
      done: `${what}：${switched(x === "stop")}`,
      go: async (q, run) => { await q("select iv.ops_switch($1, $2, $3)", [run, what, x === "stop"]); return []; }
    };
    case "close-refund": return n !== 2 || (y !== "refunded" && y !== "not-refunded") ? null
      : hand("close-refund", order((o) => o.status !== "refunding" && "refund_state", y === "refunded" ? "退款完成（你已經在綠界後台確認錢退了）" : "已付款，場次加回來（你已經在綠界後台確認錢沒有退）"), "pay_close_refund($1, $2, $3, now())", [y === "refunded"]);
    case "set-auth": return n !== 2 || !/^\d{1,12}$/.test(y) ? null
      : hand("set-auth", order((o) => !["paid", "refunding"].includes(o.status) && "auth_state", `授權單號 ${y}`), "pay_set_auth($1, $2, $3, now())", [y]);
    case "invoice-ecpay": return n !== 1 ? null
      : hand("invoice-ecpay", order((o) => (o.status !== "paid" || o.invoice !== "todo") && "invoice_state", "發票改存綠界載具，由排程開立"), "pay_invoice_ecpay($1, $2, now())", []);
    case "invoice-hand": {
      const at = moment(v);
      if (!(y === "issued" ? n === 4 && /^[A-Z]{2}\d{8}$/.test(z) && at : n === 2 && (y === "void" || y === "allowance"))) return null;
      return hand("invoice-hand", order((o) => (y === "issued" ? o.invoice !== "todo" : o.invoice !== "issued" || o.status !== "refunded") && "invoice_state",
        y === "issued" ? `發票已開立，號碼 ${z}，${when(at!)}` : y === "void" ? "發票已作廢" : "發票已開折讓"), "pay_invoice_by_hand($1, $2, $3, $4, $5, now())", y === "issued" ? [y, z, at] : [y, null, null]);
    }
  }
  return null;
}

/** 打錯是 null：認不得、重複或少了值的參數，都不猜意思。 */
function read(args: string[]): { p: Plan; yes: boolean; reason: string | null } | null {
  const rest: string[] = [], seen = new Set<string>();
  let reason: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) { rest.push(a); continue; }
    if (!["--yes", "--reveal", "--reason"].includes(a) || seen.has(a)) return null;
    seen.add(a);
    if (a !== "--reason") continue;
    const next = args[++i];
    if (next === undefined || next.startsWith("--")) return null;
    reason = next;
  }
  const yes = seen.has("--yes"), reveal = seen.has("--reveal"), p = rest.includes("") ? null : plan(rest, reveal);
  if (!p || (yes && !p.look) || (reveal && !p.action.endsWith(".reveal"))) return null;
  return { p, yes, reason };
}

/** 只認得出自己丟的代碼；其他錯誤的內容一律不印。 */
const codeIn = (e: unknown) => ((e as { code?: unknown })?.code === "P0001" && Object.hasOwn(MESSAGES, (e as Error).message) ? (e as Error).message : null);

export async function ops(args: string[], { on, say: print }: { on: Db; say: (line: string) => void }): Promise<number> {
  // 公司名稱是使用者填的：控制字元會改到終端機的畫面，換成空白
  const say = (line: string) => print(line.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, " "));
  const asked = read(args);
  if (!asked) { say(HELP); return 2; }
  const { p, yes, reason } = asked, write = !!p.look && yes;
  const refuse = (code: string) => {
    say(`沒有做：${MESSAGES[code] ?? MESSAGES.unavailable}`);
    if (code === "bad_reason") say("營運指令的理由用 --reason \"…\" 寫，最多 500 字，不能空白。");
    if (code === "bad_reason" || code === "reason_private") say("理由會永久留在紀錄，也不要寫人名。");
    return 1;
  };
  let run: string;
  try {
    const [b] = await on.tx((q) => q("select run, code from iv.ops_begin($1, $2, $3)", [p.action, p.target, reason]));
    if (b!.code) return refuse(b!.code);
    run = b!.run;
  } catch (e) { return refuse(codeIn(e) ?? "unavailable"); }
  /** 記結果；false 是已經有結果了。 */
  const end = (code: string) => on.tx(async (q) => (await q("select iv.ops_end($1, $2) as ok", [run, code]))[0]!.ok as boolean);

  if (!write) {
    try {
      const { lines, block } = p.look ? await on.tx((q) => p.look!(q, run)) : { lines: await on.tx((q) => p.go(q, run, reason)), block: null };
      // 先記到結果才印：看過什麼一定查得到
      await end(block ?? (p.look ? "preview" : "done"));
      for (const l of lines.length || block ? lines : ["沒有資料。"]) say(l);
      if (block) return refuse(block);
      if (p.look) say("還沒有做。確定的話，同一行加上 --yes 再執行一次。理由會永久留在紀錄，不要寫人名。");
      return 0;
    } catch (e) {
      const code = codeIn(e) ?? "unavailable";
      await end(code).catch(() => {}); // 記不到也沒關係：什麼都沒改，開始那一列還在
      return refuse(code);
    }
  }
  const finished = (line: string) => {
    say(line);
    if (p.done) say(p.done);
    return 0;
  };
  try {
    await on.tx((q) => p.go(q, run, reason));
    return finished("這個指令做完了。");
  } catch (e) {
    const code = codeIn(e);
    try {
      // 沒有代碼就是斷線或資料庫出錯，可能已經提交了：已經有結果，就是做完了
      if (!(await end(code ?? "unavailable")) && !code) {
        return finished("這個指令做完了。中間斷線過，已經向資料庫確認。");
      }
    } catch {
      if (!code) {
        say("不確定有沒有做完：連線中斷，也問不到結果。先不要重做，請先用 log 看這一次的結果，再用 orders、company 或 status 看現在的狀態。");
        return 1;
      }
    }
    return refuse(code ?? "unavailable");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let opening: Promise<Db> | undefined;
  /** 用到才連線：打錯的指令不碰資料庫。 */
  const open = () => (opening ??= (async () => {
    const url = process.env.OPS_DATABASE_URL?.trim();
    if (!url) { console.error("沒有設定 OPS_DATABASE_URL，所以沒有連線。不會改用別的資料庫。"); throw new Error("no url"); }
    try { return await opsDb(url); } catch (e) { console.error("連不上資料庫，或這個帳號不是只屬於 iv_ops。"); throw e; }
  })());
  const code = await ops(process.argv.slice(2), { on: { tx: async (f) => (await open()).tx(f), end: async () => {} }, say: (l) => console.log(l) });
  await opening?.then((d) => d.end()).catch(() => {});
  process.exitCode = code;
}
