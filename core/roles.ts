// 人員變動通知：管理員動了誰的身分，別的管理員與這個職缺的負責人都要知道。規則在 db/0023_role_notices.sql，約定見 CONTRACT.md「人員變動通知」。
import { codeOf, UserError } from "./errors.ts";
import { as, type Db, type Query } from "./db.ts";
import { id as uuid } from "./hiring.ts";
import { mailService } from "./mail.ts";

export type Role = "none" | "member" | "admin" | "interviewer" | "lead";
export type Notice = {
  id: string; at: Date; actor: string; actor_name: string; actor_email: string; account_id: string; name: string; email: string;
  job_id: string | null; job_title: string | null; was: Role; now: Role; alone: boolean; seen: boolean;
  /** 這一則一共幾步（畫面最多拿到最近 200 步）；曾經當過負責人或管理員。 */
  total?: number; topped?: boolean;
};
type Who = { id: string; name: string; email: string };
/** 同一個人對同一人、同一職缺（或公司）的連續動作。steps 由舊到新；held 是中間當過的最高身分，加了又移除也看得出來。 */
export type Group = { key: string; actor: Who; person: Who; job: { id: string; title: string } | null; steps: Notice[]; count: number; last: Role; held: "lead" | "admin" | null; alone: boolean; seen: boolean; ids: string[] };

export const list = async (q: Query): Promise<Notice[]> => (await q("select * from iv.my_role_notices()")) as Notice[];

/** 新的在前。 */
export function group(all: Notice[]): Group[] {
  const by = new Map<string, Notice[]>();
  for (const n of [...all].sort((a, b) => +a.at - +b.at || (a.id < b.id ? -1 : 1))) {
    const key = `${n.actor}:${n.account_id}:${n.job_id ?? ""}`;
    by.set(key, [...(by.get(key) ?? []), n]);
  }
  return [...by].map(([key, steps]): Group => {
    const n = steps.at(-1)!, top = n.job_id ? "lead" : "admin";
    return {
      key, actor: { id: n.actor, name: n.actor_name, email: n.actor_email }, person: { id: n.account_id, name: n.name, email: n.email },
      job: n.job_id ? { id: n.job_id, title: n.job_title ?? "" } : null, steps, count: Math.max(n.total ?? 0, steps.length), last: n.now,
      held: n.topped || steps.some((s) => s.was === top || s.now === top) ? top : null, alone: steps.some((s) => s.alone), seen: steps.every((s) => s.seen), ids: steps.map((s) => s.id)
    };
  }).sort((a, b) => +b.steps.at(-1)!.at - +a.steps.at(-1)!.at);
}

/** 記下「我看過了」。ids 是畫面上那幾件的編號，之後才發生的不算看過。 */
export async function see(q: Query, ids: unknown): Promise<void> {
  if (typeof ids !== "string" || ids.length > 40_000) throw new UserError("not_found");
  await q("select iv.see_role_notices($1)", [ids.split(",").map(uuid)]);
}
/** 接在「已更新。」後面，照實說有沒有通知到人。要在同一個交易裡問。 */
export async function told(q: Query): Promise<string> {
  const n = (await q("select iv.role_told() as n"))[0]!.n as number | null;
  return n === null ? "" : n ? `已通知 ${n} 位管理員或負責人。` : "目前沒有別人可通知，這次的紀錄會留著。";
}

export const ROLE: Record<Role, string> = { none: "不在職缺裡", member: "一般成員", admin: "公司管理員", interviewer: "面試官", lead: "負責人" };
/** 一件變動的一句話。公司的「none」是剛加入。 */
export const change = (n: Pick<Notice, "was" | "now" | "job_id">): string =>
  n.now === "none" ? `移出職缺（原本是${ROLE[n.was]}）` : n.was === "none" ? (n.job_id ? `加入職缺，擔任${ROLE[n.now]}` : "加入公司，並設為公司管理員") : `從${ROLE[n.was]}改成${ROLE[n.now]}`;

type Mail = { to: string; subject: string; text: string };
type Due = Omit<Notice, "id" | "actor" | "alone" | "seen" | "job_id" | "account_id"> & { notice_id: string; account_id: string; mail_to: string; company: string };
/** 姓名、Email、公司、職缺名稱是人填的：換行、看不見的控制字元、一長串空白都換成一個空白，信裡才不會多出一段像是系統寫的話。 */
const line = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, " ");
const time = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short", timeStyle: "short" }).format(d);
/** 只有公司、誰、什麼時候、把誰、職缺與身分。沒有應徵者或面試的內容。 */
const letter = (to: string, mine: Due[]): Mail => ({
  to, subject: `面試官：${mine.length} 件人員變動`,
  text: [`公司：${line(mine[0]!.company)}`, ...mine.map((n) => `${time(n.at)}\n${line(n.actor_name)}（${line(n.actor_email)}）把 ${line(n.name)}（${line(n.email)}）${change({ ...n, job_id: n.job_title })}${n.job_title ? `\n職缺：${line(n.job_title)}` : ""}`),
    "如果你不知道這件事，請登入後查看，並向公司的人確認。"].join("\n\n")
});
/**
 * 領出該寄的並寄出，回傳寄了幾封。一位收件人一封，寫完還沒寄的全部；寄成功才記，沒寄成的之後再領得到。不丟錯，也不影響已經成立的變動。
 * 一次領一位，寄完再領下一位：寄不成的排到最後，還沒輪到的不算試過，不會每次都卡在同幾位。領過的 5 分鐘內領不到，所以一定會停。
 * 開始後 40 秒就不再寄下一封，排程的回覆才不會超時；剩下的下次再寄。
 * mine：自己公司、自己剛通知到的那幾位（連同別人動的、還沒寄給他們的）；all：全部公司，只有每天的排程能用。還不能寄信（sender 是 null）時不領。
 */
export async function deliver(take: "mine" | "all", { who, on, sender = mailService() }: { who?: { me: string; tenant: string }; on?: Db; sender?: { send(m: Mail): Promise<void> } | null } = {}): Promise<number> {
  if (!sender) return 0;
  const run = <T>(f: (q: Query) => Promise<T>) => (take === "mine" ? as(who!, f, on) : on!.tx(f));
  const until = Date.now() + 40_000;
  let sent = 0;
  try {
    while (Date.now() < until) {
      const mine = (await run((q) => q(`select * from iv.role_mail_${take}(1)`))) as Due[];
      if (!mine.length) break;
      try {
        await sender.send(letter(mine[0]!.mail_to, mine));
        await run((q) => q("select iv.role_mail_sent($1, $2)", [mine.map((n) => n.notice_id), mine[0]!.account_id]));
        sent += 1;
      } catch { console.error("[roles] not sent"); } // 寄信服務的錯誤可能帶著整封信，不記內容
    }
  } catch (e) { console.error("[roles]", codeOf(e)); }
  return sent;
}
