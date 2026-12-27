"use client";
import type { ReactNode } from "react";

/** 會影響別人的動作：按下後先說清楚會怎樣，確定才送出表單。 */
export const Sure = ({ ask, children, className, disabled }: { ask: string; children: ReactNode; className?: string; disabled?: boolean }) =>
  <button className={className} disabled={disabled} onClick={(e) => { if (!confirm(ask)) e.preventDefault(); }}>{children}</button>;
