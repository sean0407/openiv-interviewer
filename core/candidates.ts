// 應徵者、履歷追問點、告知與同意。能不能看、能不能改由資料庫決定；這裡檢查輸入，並把「改了 0 筆」變成錯誤。
// 錯誤一律是 UserError（core/errors.ts 要有給人看的句子）或 AiOff，不能讓使用者只看到「暫時無法使用」。
import type { Ai } from "./ai.ts";
import type { Db, Query } from "./db.ts";

const todo = (): never => { throw new Error("todo"); };

export type Staff = { me: string; tenant: string };
export const ITEMS = ["transcript", "ai_score", "keep"] as const;
export type Item = (typeof ITEMS)[number];
/** null：應徵者還沒回答過這一項（畫面不能預先打勾，也不能當成同意）。 */
export type Choice = boolean | null;

// ---- 應徵者與履歷（招募負責人；被指派的面試官只能看） ----
export type Status = "active" | "closed" | "disabled";
/** job_title：面試官可能沒有加入這個職缺，看不到職缺名稱，這時是 null。lead：我是不是這個職缺的負責人。 */
export type Listed = { id: string; name: string; email: string; status: Status; job_id: string; job_title: string | null; lead: boolean };
/** ask 是人看得懂的追問，最多 500 字。quote 是履歷現在真的有的一段原句，最多 500 字；沒有引用，或履歷改過而對不上時是 null。資料庫存的就是這個樣子。 */
export type FollowUp = { ask: string; quote: string | null };
/** mark：履歷與追問點目前內容的記號，內容一變就不同。存檔時帶著看到的那一個，對不上就是 changed。還沒有履歷時也有值。 */
export type Resume = { body: string; follow_ups: FollowUp[]; mark: string };
export type Consent = { granted: Choice; at: Date | null; notice_version: number | null };
export type Invite = { id: string; created_at: Date; expires_at: Date; state: "active" | "expired" | "revoked" };
export type Asked = { id: string; kind: Kind; body: string; created_at: Date; result: string | null; handled_by: string | null };
/** invites 與 requests 只有負責人看得到，面試官拿到空的。 */
export type Candidate = Listed & {
  resume: Resume;
  consents: Record<Item, Consent>;
  interviewers: { account_id: string; name: string | null }[];
  invites: Invite[];
  requests: Asked[];
};

/** 我看得到的應徵者；可以只看一個職缺。 */
export const candidates = async (_q: Query, _jobId?: unknown): Promise<Listed[]> => todo();
/** 看不到就是 not_found。 */
export const candidate = async (_q: Query, _id: unknown): Promise<Candidate> => todo();
/** 回傳新應徵者的 id。 */
export const addCandidate = async (_q: Query, _who: Staff, _jobId: unknown, _name: unknown, _email: unknown): Promise<string> => todo();
/** 第一次貼上與之後修改都走這裡；最多 40,000 字。回傳存好之後的新 mark，畫面要拿它才能接著存。 */
export const saveResume = async (_q: Query, _who: Staff, _id: unknown, _mark: unknown, _body: unknown): Promise<string> => todo();
/**
 * 存追問點，整份取代，最多 30 筆；還沒貼履歷也能存。沒有 AI 也走這裡。回傳存好之後的新 mark。
 * fromAi：這份草稿是不是從 AI 的結果改來的。是的話，要鎖住應徵者之後確認 ai_score 還是同意，已撤回就丟 no_consent、不存。
 */
export const saveFollowUps = async (_q: Query, _who: Staff, _id: unknown, _mark: unknown, _items: FollowUp[], _fromAi: boolean): Promise<string> => todo();
/** 重複指派不算錯。 */
export const assignInterviewer = async (_q: Query, _who: Staff, _id: unknown, _account: unknown): Promise<void> => todo();
export const unassignInterviewer = async (_q: Query, _id: unknown, _account: unknown): Promise<void> => todo();

// ---- 請 AI 從履歷整理要追問的地方 ----
/** 用途是 resume。AI 的回覆格式；IV_FAKE_AI 與 fakeAi 的劇本照這個寫。 */
export type ResumeReply = { follow_ups: { ask: string; quote: string }[] };
/** 送出前給人看的：遮蔽後的履歷，和送出時要帶回來的記號（就是 Resume.mark）。只有負責人可以。 */
export const previewResume = async (_q: Query, _id: unknown): Promise<{ text: string; mark: string }> => todo();
/**
 * 只回傳草稿，不存。confirmed 是人看過、確認過的那個 mark；履歷已經不同就丟 changed，不送出。
 * 不在交易裡等 AI，signal 要傳給 ai.ask（取消就停，不算 AiOff）。等的時候使用者手動存了追問不影響結果，草稿照樣回傳。
 * 等回來後再確認一次同意，已撤回就丟 AiOff('no_consent')，結果丟掉。
 * 原句對不上履歷的、太長存不進去的、涉及年齡、婚育、性別、宗教等的，都不回傳；最多 30 筆，回傳的一定存得起來。
 */
export const suggestFollowUps = async (_c: { who: Staff; ai: Ai; on?: Db; signal?: AbortSignal }, _id: unknown, _confirmed: unknown): Promise<FollowUp[]> => todo();

// ---- 告知頁（公司管理員發布，發布後不可改） ----
export type Notice = { version: number; body: string; backup_days: number; contact_email: string; published_at: Date };
/** 已發布的版本，新的在前。管理員與負責人可以看。 */
export const notices = async (_q: Query): Promise<Notice[]> => todo();
/** 直接發布成新的版本，回傳版本號。contact 是公司的聯絡 Email，必填，應徵者看得到。和目前最新一版完全相同就回傳那一版，不另開（連點、重送）。 */
export const publishNotice = async (_q: Query, _who: Staff, _body: unknown, _backupDays: unknown, _contact: unknown): Promise<number> => todo();

// ---- 應徵者連結與要求（負責人） ----
/** 用最新的已發布告知產生連結。token 只在這裡回傳這一次。沒發布過就丟 notice_not_published；最新一版沒有真的聯絡 Email 就丟 old_notice。 */
export const createInvite = async (_q: Query, _who: Staff, _id: unknown): Promise<{ id: string; token: string }> => todo();
export const revokeInvite = async (_q: Query, _inviteId: unknown): Promise<void> => todo();
/** 代為登記撤回；沒有代為同意的路。 */
export const withdrawFor = async (_q: Query, _id: unknown, _item: unknown): Promise<void> => todo();
/** 寫處理結果。seen 是畫面上看到的結果（還沒處理是 null），和現在不同就丟 changed，不蓋掉別人寫的。 */
export const handleRequest = async (_q: Query, _who: Staff, _requestId: unknown, _seen: string | null, _result: unknown): Promise<void> => todo();

// ---- 應徵者自己（不登入，q 的身分是空的） ----
/** delete 只是要求：由負責人處理，不會自動刪。 */
export type Kind = "correct" | "review" | "delete";
export type Visit = {
  name: string;
  /** 是誰、為了哪個職缺在蒐集資料，要找誰，連結用到什麼時候。 */
  company: string;
  job_title: string;
  expires_at: Date;
  notice: { version: number; body: string; backup_days: number; contact_email: string };
  choices: Record<Item, Choice>;
  requests: { kind: Kind; body: string; result: string | null }[];
};
/** 過期、作廢、亂打（包括奇怪的字元）一律是 null，分不出是哪一種。 */
export const visit = async (_q: Query, _token: unknown): Promise<Visit | null> => todo();
/** seen：打開頁面時看到的狀態。 */
export type Answer = { item: Item; granted: boolean; seen: Choice };
/**
 * 已經是那個狀態的不再寫（重送、連點）。撤回一律照做；要同意但現在的狀態和 seen 不同，就丟 changed，
 * 舊分頁或晚到的重送才不會把撤回的又變回同意。連結無效一律 bad_invite。
 */
export const answer = async (_q: Query, _token: unknown, _answers: Answer[]): Promise<void> => todo();
/** 回傳要求的 id。同樣的要求還沒處理時再送一次，資料庫會回傳原本那一筆。delete 可以不寫內容，也不受 20 筆上限。 */
export const submitRequest = async (_q: Query, _token: unknown, _kind: unknown, _body: unknown): Promise<string> => todo();
