import { assigned } from "../../../../../../core/live.ts";
import { endInterview } from "../../../../../../core/quota.ts";
import { desk } from "../../../desk.ts";

export const POST = desk(async ({ q, id }) => ({ ended_at: await endInterview(q, await assigned(q, id)) }));
