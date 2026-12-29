// 營運指令：查訂單、代為退款、停用、AI 費用、停止開關。約定見 CONTRACT.md「營運工具」。
// 只在營運人員自己的電腦執行，網站不能引用。每個動作三個交易：先留紀錄、做、記結果。
import { pathToFileURL } from "node:url";
import { opsDb, type Db, type Query, type Row } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";

/** 理由的代碼與句子、每個動作能用哪些：和資料庫的 iv.ops_reason_text、iv.ops_reasons 一樣（tests/ops-reason.test.ts 比對）。擋不擋由資料庫說。 */
export const REASON: Record<string, string> = {
  customer_request: "客戶要求", duplicate: "重複付款", our_error: "我們弄錯了", abuse: "濫用", security: "資安問題", maintenance: "維護", cost: "AI 費用異常", legal: "法律要求", resolved: "問題已經處理好",
  investigate: "查問題", ecpay_checked: "已經在綠界後台核對過", barcode_invalid: "手機條碼不能用", restored: "還原後照紀錄補記", other: "其他"
};
const LOOK = ["customer_request", "investigate", "security", "legal", "other"], STOP = ["customer_request", "abuse", "security", "legal", "other"], START = ["customer_request", "our_error", "resolved", "legal", "other"];
const ON = ["resolved", "maintenance", "our_error", "restored", "other"], HAND = ["ecpay_checked", "customer_request", "duplicate", "our_error", "restored", "legal", "other"];
export const REASONS: Record<string, string[]> = {
  "orders.reveal": LOOK, "company.reveal": LOOK, refund: ["customer_request", "duplicate", "our_error", "legal", "other"], "company.stop": STOP, "member.stop": STOP, "company.start": START, "member.start": START,
  "member.unbind": ["customer_request", "our_error", "security", "restored", "legal", "other"],
  "tax.release": ["customer_request", "abuse", "our_error", "restored", "legal", "other"], "tax.set": ["customer_request", "our_error", "restored", "legal", "other"],
  "ai.stop": ["maintenance", "cost", "abuse", "security", "legal", "other"], "signup.stop": ["maintenance", "abuse", "security", "legal", "other"], "ai.start": ON, "signup.start": ON,
  "invoice-ecpay": ["barcode_invalid", "ecpay_checked", "customer_request", "our_error", "other"], "close-refund": HAND, "set-auth": HAND, "invoice-hand": HAND, "settle-refund": HAND, "close-deleted": HAND
};
const codes = (list: string[]) => list.map((x) => `${x}（${REASON[x]}）`).join("、");

const HELP = `用法：node scripts/ops.ts <指令>
查詢（內容預設遮住，加 --reveal --reason <代碼> 看完整的）
  orders <訂單編號｜統編>　　company <訂單編號｜統編｜公司代號>
查詢
  ai-cost <從> <到>（YYYY-MM-DD，最多 92 天）　　status　　stuck　　log [筆數，最多 500]
會改資料的，都要 --reason <代碼>；先看會改什麼，確定後同一行加 --yes
  refund <訂單編號>
  company-stop｜company-start <訂單編號｜統編｜公司代號>
  member-stop｜member-start <訂單編號｜統編｜公司代號> <帳號代號>
  member-unbind <訂單編號｜統編｜公司代號> <帳號代號> [all]　　解除 Google 綁定；這個人也在別家公司時要加 all
  tax-release <公司代號> <統編> <真正公司的 Email>　　統編被別人先註冊：拿掉，保留給那個 Email 開通；Email 打錯，用對的再做一次
  tax-set <公司代號> <統編>　　改正填錯的統編，或把拿掉的還回去
  ai stop｜start　　signup stop｜start
處理 stuck 列出的，也要 --reason 與 --yes
  close-refund <訂單編號> refunded｜not-refunded
  set-auth <訂單編號> <授權單號>
  invoice-ecpay <訂單編號>
  invoice-hand <訂單編號> issued <發票號碼> <開立時間，例如 2027-03-03T14:05，台灣時間>
  invoice-hand <訂單編號> void｜allowance
stuck 的種類是 deleted 的：公司已經刪了才收到的錢。先到綠界查付款時間與發票：早就開過的用原本的號碼 kept；沒開過的，在後台退好，或決定收下並自己開好發票。兩種都不給場次
  close-deleted <訂單編號> refunded
  close-deleted <訂單編號> kept <發票號碼> <開立時間>
收下之後才退款的不會列在 stuck：在後台退款並作廢那張發票，再用一次 close-deleted <訂單編號> refunded
種類是 held 的：統編取消了，發票停著。先到綠界後台用訂單編號查；沒開過的自己開好，再用 invoice-hand 記。不處理的話，那家公司刪不掉
還原之後要照工單重做的統編指令列在 stuck 最後面：從第一行開始，照順序原樣再打一次，理由用 restored，加上那一行的 --redo <編號>；打錯了，用同一個編號再打一次對的。做完才能恢復註冊
還原之後，或已經在綠界後台退過而這裡對不起來的退款；先在綠界後台看到結果。只改資料庫，不會送退款
  settle-refund <訂單編號> refunded［<綠界交易編號> <付款時間>，這裡還沒付款的才要］
  settle-refund <訂單編號> refunded-kept｜not-refunded
理由只能用代碼，不能寫文字，也不能附說明；每個指令能用的不一樣，用錯時會列出來
  ${codes(Object.keys(REASON))}
要追查時加 --ticket <內部單號>：英文字母、數字與連字號，最長 32 字。理由與單號會永久留在紀錄。`;

const STATUS: Record<string, string> = { pending: "等付款", paid: "已付款", failed: "付款失敗", expired: "逾時沒付", refunding: "退款處理中", refunded: "退款完成", active: "使用中", suspended: "停用中", deleting: "正在刪除", deleted: "已刪除" };
const LABEL: Record<string, string> = {
  trade_no: "訂單", company: "公司代號", company_name: "公司", tax_id: "統編", buyer_name: "抬頭", email: "Email", plan: "方案", credits: "場次", amount: "金額", status: "狀態",
  created_at: "建立", paid_at: "付款", refund_at: "開始退款", refunded_at: "退款完成", invoice: "發票", invoice_number: "發票號碼", refund_block: "現在不能退款，因為", closings: "處理紀錄",
  name: "名稱", interviews_left: "剩餘場次", ai_limit_micro_usd: "每月 AI 上限（百萬分之一美元）", account: "帳號代號", is_admin: "管理員", can_hire: "可招募", active: "啟用", stopped: "營運停用",
  orders_paid: "已付款的訂單", orders_pending: "還沒付款的訂單", invoices_todo: "還沒開的發票", leaving: "正在等刪除",
  kind: "種類", since: "從", early: "先後", at: "時間", who: "誰", action: "動作", target: "對象", reason: "理由", ticket: "內部單號", code: "結果"
};
/** 公司刪了才收到的錢，付款在刪除的前面還是後面。 */
const GONE: Record<string, string> = {
  true: "公司刪除之前就付了，可能早就開過發票：先到綠界查，開過的用原本的號碼 kept", false: "公司刪完之後才付的", null: "付款在刪除的那段時間，分不出先後：到綠界看付款時間與發票"
};
const when = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short", timeStyle: "medium" }).format(d);
function cell(k: string, v: unknown): string {
  if (v instanceof Date) return when(v);
  if (typeof v === "boolean") return v ? "是" : "否";
  if (k === "status") return STATUS[v as string] ?? String(v);
  if (k === "refund_block") return MESSAGES[v as string] ?? String(v);
  if (k === "kind" && v === "deleted") return "deleted（公司已經刪了才收到的錢，用 close-deleted 處理）";
  if (k === "kind" && v === "held") return "held（統編取消了，發票停著。先到綠界後台用訂單編號查，沒開過的自己開好，再用 invoice-hand 記；沒處理完，這家公司刪不掉）";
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

/** 退款與處理卡住的只認訂單編號：同一個統編可能有好幾張訂單。 */
const ORDER = /^IV[0-9A-F]{18}$/;
/** 統編的指令只收公司代號：真正的公司開通之後，用統編或訂單編號會找到別家。 */
const COMPANY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, TAX = /^\d{8}$/;
/** look 有的才是會改資料的：先說會改什麼，做不做得到由 go 說；done 是做完要說的。go 在一個交易裡做，只碰資料庫，回傳查到的。 */
type Plan = { action: string; target: string | null; look?: (q: Query, run: string) => Promise<string[]>; done?: string; go: (q: Query, run: string, reason: string | null) => Promise<string[]> };

/** 看不懂就是 null。 */
function plan([what, ...a]: string[], reveal: boolean, redo: string | null): Plan | null {
  const [x = "", y = "", z = "", v = ""] = a, n = a.length;
  /** 找不到就沒有東西好說，原因由 go 說。 */
  const change = (from: string, key: string, to: string) => async (q: Query, run: string) => {
    const [r] = await q(`select * from iv.${from}($1, $2)`, [run, key]);
    return r ? [show(r), `會改成：${to}`] : [];
  };
  const order = (to: string) => change("ops_orders", x, to);
  /** 0006 的人工處理不會自己記結果，所以在同一個交易記；記不到就整個取消。 */
  const hand = (action: string, to: string, call: string, params: unknown[]): Plan => ({
    action, target: x, look: order(to), go: async (q, run, reason) => {
      await q(`select iv.${call}`, [x, ...params, reason]);
      if ((await q("select iv.ops_end($1, 'done') as ok", [run]))[0]!.ok !== true) throw new Error("already ended");
      return [];
    }
  });
  /** 還原後重做時，公司可能是備份之後才註冊的，不在這個資料庫。 */
  const away = async (q: Query, run: string) => !(await q("select 1 from iv.ops_tax($1, $2)", [run, x])).length;
  const fix = redo && `打錯的話，做下一項之前（最後一項是恢復註冊之前），用同一個 --redo ${redo} 把對的再打一次，就會改過來。`;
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
    case "stuck": return n ? null : { action: "stuck", target: null, go: async (q, run) => {
      const rows = await q("select kind, trade_no, since from iv.pay_stuck(now())"), gone = new Map((await q("select * from iv.ops_gone($1)", [run])).map((r) => [r.trade_no, r.early as boolean | null]));
      const left = await q("select * from iv.ops_tax_left($1)", [run]);
      return [...rows.map((r) => show(r.kind === "deleted" ? { ...r, early: GONE[String(gone.get(r.trade_no) ?? null)] } : r)),
        ...left.map((r) => r.doubt ? `還原後重做時打過兩種，還沒弄清楚，註冊不能恢復：${r.kind === "release" ? "取消" : "改號碼"}｜公司代號：${r.company}｜原本做的時間：${when(r.at)}｜照工單再打一次，加上 --redo ${r.run}` : `還原後照順序重做：tax-${r.kind}｜公司代號：${r.company}｜原本做的時間：${when(r.at)}｜加上 --redo ${r.run}`)];
    } };
    case "log": return n > 1 || (n === 1 && !(/^\d{1,3}$/.test(x) && Number(x) >= 1 && Number(x) <= 500)) ? null : {
      action: "log", target: null,
      go: async (q, run) => (await q("select * from iv.ops_history($1, $2)", [run, n ? Number(x) : 50])).map((r) => show({ ...r, code: r.code ?? "沒有結果，要去查有沒有做完" }))
    };
    case "refund": return n !== 1 || !ORDER.test(x) ? null : {
      action: "refund", target: x, look: order("退款處理中：先收回場次，再由排程送到綠界退款"),
      done: "場次已收回，退款排進佇列，由排程送到綠界。錢還沒有退，之後用 orders 查結果。",
      go: async (q, run) => { await q("select iv.ops_refund($1, $2)", [run, x]); return []; }
    };
    case "company-stop": case "company-start": {
      const active = what === "company-start";
      return n !== 1 ? null : {
        action: active ? "company.start" : "company.stop", target: x,
        look: change("ops_company", x, active ? "使用中" : "停用中，每位成員馬上不能用，資料不刪"),
        go: async (q, run) => { await q("select iv.ops_set_company($1, $2, $3)", [run, x, active]); return []; }
      };
    }
    case "member-stop": case "member-start": {
      const active = what === "member-start", key = `${x}/${y}`;
      return n !== 2 ? null : {
        action: active ? "member.start" : "member.stop", target: key,
        look: change("ops_people", key, active ? "回到停用前的樣子" : "停用，只停這家公司的這個人"),
        go: async (q, run) => { await q("select iv.ops_set_member($1, $2, $3)", [run, key, active]); return []; }
      };
    }
    case "member-unbind": {
      const key = `${x}/${y}`, all = z === "all";
      return n !== 2 && !(n === 3 && all) ? null : {
        action: "member.unbind", target: key,
        look: change("ops_people", key, `沒有綁定 Google 帳號，瀏覽器與電腦馬上全部登出${all ? "，他在的每一家公司都一樣" : ""}；下次用受邀的 Email 登入，就綁上那時的 Google 帳號。成員資格與權限不變`),
        go: async (q, run) => { await q("select iv.ops_unbind($1, $2, $3)", [run, key, all]); return []; }
      };
    }
    case "tax-release": return n !== 3 || !COMPANY.test(x) || !TAX.test(y) || !/^\S+@\S+$/.test(z) ? null : {
      action: "tax.release", target: x,
      look: change("ops_tax", x, "沒有統編，不能購買，其他照常；統編保留給你打的那個 Email 開通，別人都不行。已經保留的，是換成這個 Email"),
      done: fix ?? "統編已經保留。請對方用那個 Email 照一般流程註冊。",
      go: async (q, run) => {
        const gone = await away(q, run), [r] = await q("select iv.ops_tax_release($1, $2, $3, $4, $5) as holder", [run, x, y, z, redo]);
        return !gone ? [] : [`這家公司不在這個資料庫。${r!.holder ? `會改到的是公司代號 ${r!.holder} 的保留，換成你打的 Email。和工單對一下，它是不是這個統編原本的公司；不是，就是統編打錯了` : "這個統編沒有公司保留著，不會改任何資料，只記這一項做過。和工單對一下統編有沒有打錯"}`];
      }
    };
    case "tax-set": return n !== 2 || !COMPANY.test(x) || !TAX.test(y) ? null : {
      action: "tax.set", target: x, look: change("ops_tax", x, "登記你打的那個統編；原本的統編不保留，誰都能註冊"),
      ...(fix && { done: fix }),
      go: async (q, run) => {
        const gone = await away(q, run);
        await q("select iv.ops_tax_set($1, $2, $3, $4)", [run, x, y, redo]);
        return gone ? ["這家公司不在這個資料庫。不會改任何資料，只記這一項做過"] : [];
      }
    };
    case "ai": case "signup": return n !== 1 || (x !== "stop" && x !== "start") ? null : {
      action: `${what}.${x}`, target: what,
      look: async (q, run) => [...(await q("select * from iv.ops_status($1)", [run])).filter((r) => r.name === what).map((r) => `${what} 現在：${switched(r.stopped)}`), `會改成：${switched(x === "stop")}`],
      done: `${what}：${switched(x === "stop")}`,
      go: async (q, run) => { await q("select iv.ops_switch($1, $2, $3)", [run, what, x === "stop"]); return []; }
    };
    case "close-refund": return n !== 2 || !ORDER.test(x) || (y !== "refunded" && y !== "not-refunded") ? null
      : hand("close-refund", y === "refunded" ? "退款完成（你已經在綠界後台確認錢退了）" : "已付款，場次加回來（你已經在綠界後台確認錢沒有退）", "pay_close_refund($1, $2, $3, now())", [y === "refunded"]);
    case "set-auth": return n !== 2 || !ORDER.test(x) || !/^\d{1,12}$/.test(y) ? null
      : hand("set-auth", `授權單號 ${y}`, "pay_set_auth($1, $2, $3, now())", [y]);
    case "invoice-ecpay": return n !== 1 || !ORDER.test(x) ? null
      : hand("invoice-ecpay", "發票改存綠界載具，由排程開立", "pay_invoice_ecpay($1, $2, now())", []);
    case "invoice-hand": {
      const at = moment(v);
      if (!ORDER.test(x) || !(y === "issued" ? n === 4 && /^[A-Z]{2}\d{8}$/.test(z) && at : n === 2 && (y === "void" || y === "allowance"))) return null;
      return hand("invoice-hand", y === "issued" ? `發票已開立，號碼 ${z}，${when(at!)}` : y === "void" ? "發票已作廢" : "發票已開折讓",
        "pay_invoice_by_hand($1, $2, $3, $4, $5, now())", y === "issued" ? [y, z, at] : [y, null, null]);
    }
    case "close-deleted": {
      const at = moment(v), kept = y === "kept";
      if (!ORDER.test(x) || !(kept ? n === 4 && /^[A-Z]{2}\d{8}$/.test(z) && at : n === 2 && y === "refunded")) return null;
      return hand("close-deleted", `${kept ? `收下這筆錢，發票已開立，號碼 ${z}，${when(at!)}` : "退款完成（你已經在綠界後台確認錢退了；之前收下過的，那張發票也已經作廢）"}。公司已經刪了，不給場次；不會向綠界送退款`,
        "pay_close_deleted($1, $2, $3, $4, $5, now())", kept ? [false, z, at] : [true, null, null]);
    }
    case "settle-refund": {
      const at = moment(v), full = y === "refunded" && n === 4;
      if (!ORDER.test(x) || !(full ? /^[A-Za-z0-9]{1,20}$/.test(z) && at : n === 2 && ["refunded", "refunded-kept", "not-refunded"].includes(y))) return null;
      const to = y === "not-refunded" ? "狀態與場次都不變，只留紀錄（你已經在綠界後台確認錢沒有退）"
        : `退款完成（你已經在綠界後台確認錢退了）；${full ? `綠界交易編號 ${z}，${when(at!)} 付款；沒有加過場次，所以不扣` : y === "refunded" ? "收回這一包的場次" : "場次已經用掉，不收回"}。不會向綠界送退款`;
      return { action: "settle-refund", target: x, look: order(to), go: async (q, run) => { await q("select iv.ops_settle_refund($1, $2, $3, $4, $5)", [run, x, y, full ? z : null, full ? at : null]); return []; } };
    }
  }
  return null;
}

/** 打錯是 null：認不得、重複或少了值的參數，都不猜意思。 */
function read(args: string[]): { p: Plan; yes: boolean; reason: string | null; ticket: string | null; redo: string | null; typed: string[] } | null {
  const rest: string[] = [], seen = new Set<string>();
  let reason: string | null = null, ticket: string | null = null, redo: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) { rest.push(a); continue; }
    if (!["--yes", "--reveal", "--reason", "--ticket", "--redo"].includes(a) || seen.has(a)) return null;
    seen.add(a);
    if (a === "--yes" || a === "--reveal") continue;
    const next = args[++i];
    if (next === undefined || next.startsWith("--")) return null;
    if (a === "--reason") reason = next; else if (a === "--ticket") ticket = next; else redo = next;
  }
  const yes = seen.has("--yes"), reveal = seen.has("--reveal"), p = rest.includes("") ? null : plan(rest, reveal, redo);
  if (!p || (yes && !p.look) || (reveal && !p.action.endsWith(".reveal")) || (redo !== null && !(p.action.startsWith("tax.") && COMPANY.test(redo)))) return null;
  return { p, yes, reason, ticket, redo, typed: rest.slice(1) };
}

/** 只認得出自己丟的代碼；其他錯誤的內容一律不印。 */
const codeIn = (e: unknown) => ((e as { code?: unknown })?.code === "P0001" && Object.hasOwn(MESSAGES, (e as Error).message) ? (e as Error).message : null);

const UNDO = new Error("undo");
/** 做不到的原因。attempt 在一個交易裡真的做一次，再丟 UNDO 全部取消。 */
async function blocked(attempt: () => Promise<never>): Promise<string | null> {
  try { return await attempt(); } catch (e) {
    const code = codeIn(e);
    if (e !== UNDO && !code) throw e;
    return code;
  }
}

export async function ops(args: string[], { on, say: print }: { on: Db; say: (line: string) => void }): Promise<number> {
  // 公司名稱是使用者填的：控制字元會改到終端機的畫面，換成空白
  const say = (line: string) => print(line.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, " "));
  const asked = read(args);
  if (!asked) { say(HELP); return 2; }
  const { p, yes, reason, ticket, redo, typed } = asked, write = !!p.look && yes;
  let hint = "";
  const refuse = (code: string) => {
    say(`沒有做：${MESSAGES[code] ?? MESSAGES.unavailable}`);
    if (hint) say(hint);
    if (code === "reason_code") say(`這個指令用 --reason 加下面其中一個：${codes(REASONS[p.action] ?? LOOK)}`);
    return 1;
  };
  let run: string;
  try {
    const [b] = await on.tx((q) => q("select run, code from iv.ops_begin($1, $2, $3, $4)", [p.action, p.target, reason, ticket]));
    if (b!.code) return refuse(b!.code);
    run = b!.run;
  } catch (e) { return refuse(codeIn(e) ?? "unavailable"); }
  /** 記結果；false 是已經有結果了。 */
  const end = (code: string) => on.tx(async (q) => {
    const same = redo !== null && code === "ops_same";
    if (same) {
      const left = await q("select * from iv.ops_tax_left($1)", [run]), [now] = left;
      // 弄清楚要人對過工單：打的原樣印給他看，紀錄不留
      if (!write && left.some((r) => r.run === redo && r.doubt)) hint = `這只是預覽，還不算確認，註冊仍然不能恢復。要確認的是：公司代號 ${typed[0]}｜統編 ${typed[1]}${typed[2] ? `｜Email ${typed[2]}` : ""}。和這一項的工單逐字對：每一個都一樣，才正式做一次；有一個不一樣，就是打錯的那一次，不要做。`;
      // 輪到的這一項說已經是這樣：多半是上一項打成了這一項的內容
      if (now?.run === redo && !now.doubt && now.back) hint = `多半是上一項打成了這一項的統編或 Email。回到上一項：用 --redo ${now.back}，照上一項自己的工單，把對的統編和 Email 再打一次；然後再做這一項（--redo ${redo}）。`;
    }
    // 帶著編號的 ops_same 就是弄清楚了（iv.tax_doubt），所以預覽的不帶
    return (await q("select iv.ops_end($1, $2) as ok", [run, redo && (write || !same) ? `${code}:${redo}` : code]))[0]!.ok as boolean;
  });

  if (!write) {
    try {
      const lines = await on.tx((q) => (p.look ?? p.go)(q, run, reason)), more: string[] = [];
      // 試做時 go 說的，做得到才印
      const block = p.look ? await blocked(() => on.tx(async (q) => { more.push(...(await p.go(q, run, reason))); throw UNDO; })) : null;
      lines.push(...more);
      // 先記到結果才印：看過什麼一定查得到
      await end(block ?? (p.look ? "preview" : "done"));
      for (const l of lines.length || block ? lines : ["沒有資料。"]) say(l);
      if (block) return refuse(block);
      if (p.look) say("還沒有做。確定的話，同一行加上 --yes 再執行一次。");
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
