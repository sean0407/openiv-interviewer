import { look, terms } from "../../../../../core/live.ts";
import { desk } from "../../desk.ts";

export const GET = desk(({ q, id }) => look(q, id), ({ from, ...rest }) => ({ ...rest, terms: terms(from) }));
