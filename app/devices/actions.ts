"use server";
import { actInBrowser } from "../../core/act.ts";
import { signOut } from "../../core/devices.ts";

export const signOutDevice = async (f: FormData) => actInBrowser("已經登出那台電腦。", f, (q) => signOut(q, f.get("device")), true);
