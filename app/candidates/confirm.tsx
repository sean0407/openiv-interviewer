"use client";
import type { ReactNode } from "react";

/** 會影響別人的動作：按下後先說清楚會怎樣，確定才送出表單。 */
export const Sure = ({ ask, children, className }: { ask: string; children: ReactNode; className?: string }) =>
  <button className={className} onClick={(e) => { if (!confirm(ask)) e.preventDefault(); }}>{children}</button>;
