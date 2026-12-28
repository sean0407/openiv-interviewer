import { memo, useId } from "react";
import type { Part } from "../../../core/candidates.ts";
import css from "../candidates.module.css";

/** 會送出的內容，一段一格，取消勾選就不送；null 是程式拿掉的位置，放不回來。about 是說明「勾著的會送」那句的 id。memo：履歷可能有上千段，在別的格子打字時不用重畫。 */
export const Parts = memo(function Parts({ parts, skip, about, onPick }: { parts: Part[]; skip: number[]; about: string; onPick: (at: number, send: boolean) => void }) {
  const id = useId(), off = new Set(skip);
  return (
    <div className={css.peek} role="region" aria-label="遮蔽後的內容" tabIndex={0}>
      <ul className={css.parts}>
        {parts.map((p, i) => (
          <li key={i}>
            {p === null ? <span className={css.gone}>已拿掉</span> : (
              <label>
                <input type="checkbox" autoComplete="off" aria-labelledby={`${id}${i}`} aria-describedby={about} checked={!off.has(i)} onChange={(e) => onPick(i, e.target.checked)} />
                <span><span id={`${id}${i}`} className={off.has(i) ? css.off : undefined}>{p.trim()}</span>{off.has(i) && <b> 不送</b>}</span>
              </label>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
});
