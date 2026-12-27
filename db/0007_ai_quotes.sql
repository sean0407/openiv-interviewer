-- AI 分數要存引用的片段：畫面只顯示片段，不顯示整句，免得同一句裡的私人事項跟著出來。
-- quotes 和 line_ids 依序一對一；升級前的分數沒有片段，是空的。0006 是付款，和這個檔互不相關，先後都可以套用。
set local role iv_owner;
alter table iv.ai_scores add column quotes text[] not null default '{}',
  add constraint ai_scores_quotes check (cardinality(quotes) in (0, cardinality(line_ids)) and array_position(quotes, null) is null);
grant insert (quotes) on iv.ai_scores to iv_app;
reset role;
