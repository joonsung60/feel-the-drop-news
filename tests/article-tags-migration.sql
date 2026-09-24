-- Run only against an isolated database after the article_tags migration.
do $$
declare item public.articles%rowtype;
begin
  select * into item from public.articles where id = 'existing-kpop';
  assert item.tags = array['kpop'], 'Existing correspondent article must be tagged';
  assert item.published = false, 'Backfill must preserve draft status';
  assert item.category = '릴리즈' and item.genre = 'house', 'Preserve category and genre';

  insert into public.articles (id, generation_key, category, genre, published)
  values ('new-kpop', 'kpop:' || repeat('b', 64), '뉴스', 'edm', false);
  select * into item from public.articles where id = 'new-kpop';
  assert item.tags = array['kpop'], 'New correspondent article must be tagged';
  assert item.published = false, 'Trigger must not publish';

  update public.articles set tags = '{}' where id = 'new-kpop';
  update public.articles set category = '인터뷰' where id = 'new-kpop';
  select * into item from public.articles where id = 'new-kpop';
  assert item.tags = '{}'::text[], 'Editors can remove tags permanently';

  insert into public.articles (id, generation_key, tags)
  values ('explicit-null', 'kpop:' || repeat('c', 64), null);
  select * into item from public.articles where id = 'explicit-null';
  assert item.tags = array['kpop'], 'Nullable legacy inserts must also get tagged';

  insert into public.articles (id, generation_key, tags)
  values ('other-tags', 'kpop:' || repeat('d', 64), array['archive']);
  select * into item from public.articles where id = 'other-tags';
  assert item.tags = array['archive', 'kpop'], 'Preserve independent tags';

  insert into public.articles (id, generation_key, tags)
  values ('no-duplicate', 'kpop:' || repeat('e', 64), array['kpop']);
  select * into item from public.articles where id = 'no-duplicate';
  assert item.tags = array['kpop'], 'Do not duplicate tag';

  insert into public.articles (id, generation_key) values ('not-kpop', 'cluster:123');
  select * into item from public.articles where id = 'not-kpop';
  assert item.tags = '{}'::text[], 'Unrelated generation is not tagged';
end;
$$;
