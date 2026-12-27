"use client";
import type { ReactNode } from "react";
import { sure } from "../../components/sure.ts";

/** 會影響別人的動作：按下後先說清楚會怎樣，確定才送出表單。 */
export const Sure = ({ ask, children, className, disabled }: { ask: string; children: ReactNode; className?: string; disabled?: boolean }) =>
  <button className={className} disabled={disabled} onClick={(e) => { if (!sure(ask, e.currentTarget)) e.preventDefault(); }}>{children}</button>;
