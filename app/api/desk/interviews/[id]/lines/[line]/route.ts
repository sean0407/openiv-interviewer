import { setSpeaker } from "../../../../../../../core/live.ts";
import { desk } from "../../../../desk.ts";

export const PATCH = desk(async ({ q, id, line, body }) => { await setSpeaker(q, id, line, body.speaker); return {}; }, undefined, true);
