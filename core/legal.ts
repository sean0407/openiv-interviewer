// 公司的人要先同意 OpenSaid 的說明與條款才能用（CONTRACT.md「使用者的說明與條款」）。這裡判斷文字準備好了沒有、這個人還差什麼。
// 擋的地方在 core/session.ts 的 context()、forForm() 與 app/api/desk/desk.ts。這裡不碰 next/*。
import { readFileSync } from "node:fs";
import type { Query } from "./db.ts";
import { UserError } from "./errors.ts";
import { TEXTS } from "./legal-text.ts";

export type UserText = { version: string; approved: string; privacy: string; terms: string };
export type CompanyText = { version: string; approved: string; dpa: string };
/** off：本機沒有設定假文字，不擋。missing：還不能用，why 只有欄位名稱。 */
export type Legal = { state: "ready"; user: UserText; company: CompanyText } | { state: "off" } | { state: "missing"; why: string[] };
type Env = Record<string, string | undefined>;

const day = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
/** 四欄都要有。marks：還沒定稿的字樣，有一個就不能用。 */
function whole(texts: unknown, marks: string[]): Legal {
  const why: string[] = [];
  const read = (group: "user" | "company", name: string) => {
    const v = (texts as Record<string, Record<string, unknown> | null | undefined> | null | undefined)?.[group]?.[name];
    const ok = typeof v === "string" && (name === "version" || name === "approved" ? day(v) : v.trim() !== "" && !marks.some((m) => v.includes(m)));
    if (!ok) why.push(`${group}.${name}`);
    return ok ? v : "";
  };
  const user = { version: read("user", "version"), approved: read("user", "approved"), privacy: read("user", "privacy"), terms: read("user", "terms") };
  const company = { version: read("company", "version"), approved: read("company", "approved"), dpa: read("company", "dpa") };
  return why[0] ? { state: "missing", why } : { state: "ready", user, company };
}
const DRAFT = ["【待填", "【要問律師", "草稿"], FAKE = "測試用";

/** 現在的說明與條款。正式環境或接了真的資料庫：只看 core/legal-text.ts，沒有開關可以跳過。本機每次重新讀 IV_FAKE_LEGAL。 */
export function legal(env: Env = process.env, texts: unknown = TEXTS): Legal {
  if (env.NODE_ENV === "production" || env.DATABASE_URL?.trim()) return whole(texts, [...DRAFT, FAKE]);
  const path = env.IV_FAKE_LEGAL?.trim();
  if (!path) return { state: "off" };
  let fake: unknown = null;
  try { fake = JSON.parse(readFileSync(/* turbopackIgnore: true */ path, "utf8")); } catch { /* 讀不到就是每一欄都缺 */ }
  return whole(fake, DRAFT);
}
/** 網站啟動時：缺了就記一行欄位名稱，不記內容。網站照常啟動，應徵者還要能撤回。 */
export function checkLegal(env: Env = process.env, texts: unknown = TEXTS): void {
  const now = legal(env, texts);
  if (now.state === "missing") console.error(`[legal] 說明與條款還沒準備好，公司的人都不能使用，也不能註冊：${now.why.join("、")}`);
}

/** yes：同意過現在這一版；old：只同意過別版；no：從來沒有。 */
type Seen = "yes" | "old" | "no";
export type Gate = "agree_first" | "agree_admin" | "legal_missing";
export type Standing = { now: Legal; mine: Seen; company: Seen; admin: boolean; /** 還不能用的原因；null 是可以用 */ stop: Gate | null };
/** 登入的這個人在這家公司還差什麼。要在 as() 裡叫。 */
export async function standing(q: Query): Promise<Standing> {
  const now = legal();
  if (now.state === "off") return { now, mine: "yes", company: "yes", admin: false, stop: null };
  const [row] = await q("select mine, company, iv.is_admin() as admin from iv.agreed($1, $2)", now.state === "ready" ? [now.user.version, now.company.version] : [null, null]);
  // 剛好這時被停用。說登入過期，App 才會把字留著
  if (!row) throw new UserError("signed_out");
  const { mine, company, admin } = row as { mine: Seen; company: Seen; admin: boolean };
  const stop = now.state === "missing" ? "legal_missing" : mine !== "yes" ? "agree_first" : company === "yes" ? null : admin ? "agree_first" : "agree_admin";
  return { now, mine, company, admin, stop };
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/**
 * 要不要擋，擋的話是哪個代碼。interview：這次是為了哪一場面試。換了新版時，自己和公司都同意過舊版的人，
 * 可以把指派給他、已經開始的那一場做完；結束後再留一小時，最後幾句才送得到，畫面也看得到已經結束。
 */
export async function blocked(q: Query, interview?: unknown): Promise<Gate | null> {
  const { stop, mine, company } = await standing(q);
  if (!stop || mine === "no" || company === "no" || typeof interview !== "string" || !UUID.test(interview)) return stop;
  const [on] = await q("select 1 from iv.interviews where id = $1 and iv.assigned_interview(id) and started_at is not null and (status = 'live' or ended_at > now() - interval '1 hour')", [interview]);
  return on ? null : stop;
}
