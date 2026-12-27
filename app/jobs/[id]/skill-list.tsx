import type { Skill } from "../../../core/standards.ts";
import css from "./standard.module.css";

/** 只能看的能力清單：先列名稱，點開才看題目與分數。 */
export const SkillList = ({ skills }: { skills: Skill[] }) => (
  <ol className={css.list}>
    {skills.map((s, i) => (
      <li key={i}>
        <details className={css.fold}>
          <summary>{i + 1}. {s.name}</summary>
          <div className={css.read}>
            {s.description && <p className="long">{s.description}</p>}
            <h4>題目</h4>
            <ol className={css.asked}>{s.questions.map((q, k) => <li key={k} className="long">{q}</li>)}</ol>
            <h4>評分</h4>
            <ul className={css.grades}>{s.levels.map((l, k) => <li key={k}><strong>{k + 1} 分</strong><span className="long">{l}</span></li>)}</ul>
          </div>
        </details>
      </li>
    ))}
  </ol>
);
