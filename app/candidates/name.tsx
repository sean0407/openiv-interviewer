"use client";
import { useState } from "react";
import css from "./candidates.module.css";
import { ONE_LETTER, oneLetter } from "./words.ts";

/** 姓名欄位。離開欄位才提醒，打第一個字的時候不吵人；value 不給就由欄位自己記。 */
export function NameField({ value, onEdit }: { value?: string; onEdit?: (name: string) => void }) {
  const [short, setShort] = useState(oneLetter(value ?? ""));
  return (
    <div className={css.field}>
      <label>姓名<input name="name" required maxLength={120} autoComplete="off" value={value} aria-describedby={short ? "name-short" : undefined}
        onChange={(e) => { if (!oneLetter(e.target.value)) setShort(false); onEdit?.(e.target.value); }} onBlur={(e) => setShort(oneLetter(e.target.value))} /></label>
      {short && <p id="name-short" role="status" className="note bad">{ONE_LETTER}</p>}
    </div>
  );
}
