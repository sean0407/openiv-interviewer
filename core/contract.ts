// 桌面 App 與網站共用的型別，照 CONTRACT.md 的 HTTP 表。只放型別與常數，桌面 App 才能直接引用。
export type Mode = "room" | "call" | "manual";
export type Speaker = "candidate" | "interviewer" | "unknown";
/** 時間一律是 ISO 8601 字串。 */
export type Time = string;

/** POST /api/desk/token */
export type TokenRequest = { code: string; verifier: string };
export type TokenReply = { token: string; expires_at: Time };

/** GET /api/desk/interviews：指派給我、還沒結束的面試 */
export type DeskInterview = { id: string; candidate_name: string; job_title: string; mode: Mode; status: "planned" | "live"; started_at: Time | null };
export type InterviewsReply = { interviews: DeskInterview[] };

/** GET /api/desk/interviews/<id>：transcript 是現在有沒有同意逐字稿；call 是能不能用線上會議收音，舊網站沒有這一項就當成不能；last_ms 是已存最後一句結束的時間，沒有就是 0 */
export type LookReply = { status: "planned" | "live" | "ended"; transcript: boolean; call: boolean; terms: string[]; last_ms: number };

/** POST /api/desk/interviews/<id>/start：重送相同 */
export type StartRequest = { mode: Mode };
export type StartReply = { started_at: Time };

/** POST /api/desk/interviews/<id>/lines：沒收到回覆就整批再送，client_id 相同不會重複 */
export const MAX_LINES = 50;
/** way：這一句是怎麼收的；舊版 App 沒有這一項，就照那一場的方式。 */
export type Line = { client_id: string; speaker: Speaker; text: string; start_ms: number; end_ms: number; way?: "room" | "call" };
export type LinesRequest = { lines: Line[] };
export type LinesReply = { saved: string[] };

/** PATCH /api/desk/interviews/<id>/lines/<client_id> */
export type SpeakerRequest = { speaker: Speaker };

/** POST /api/desk/interviews/<id>/end：重送相同 */
export type EndReply = { ended_at: Time };

/** 沒有權限和不存在都是 404；沒同意是 409 no_consent。 */
export type ErrorReply = { error: { code: string; message: string } };
