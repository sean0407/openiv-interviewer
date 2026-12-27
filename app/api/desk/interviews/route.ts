import { mine } from "../../../../core/live.ts";
import { desk } from "../desk.ts";

export const GET = desk(async ({ q }) => ({ interviews: await mine(q) }));
