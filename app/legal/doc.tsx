import css from "./legal.module.css";

/** 一份全文，直接看得到。純文字：空一行就是新的一段，不解讀任何格式。 */
export const Doc = ({ id, title, version, text }: { id: string; title: string; version: string; text: string }) => (
  <section className="card stack" aria-labelledby={id}>
    <div><h2 id={id} className={css.tight}>{title}</h2><p className={css.version}>版本 {version}</p></div>
    <div className={css.text}>{text.trim().split(/\n[^\S\n]*\n\s*/).map((p, i) => <p key={i}>{p}</p>)}</div>
  </section>
);
