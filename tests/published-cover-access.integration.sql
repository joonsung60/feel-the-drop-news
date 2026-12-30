-- Only for the fresh, offline replay. This test uses service-role writes
-- followed by the exact column projection of lib/articles.ts.
begin;
do $$
declare
  public_cluster uuid := gen_random_uuid();
  draft_cluster uuid := gen_random_uuid();
  public_source uuid := gen_random_uuid();
  draft_source uuid := gen_random_uuid();
begin
  set local role service_role;
  insert into public.article_clusters(id, topic)
    values (public_cluster, 'published'), (draft_cluster, 'draft');
  insert into public.articles(title, content, cluster_id, published, generation_key)
    values ('published', 'fixture', public_cluster, true, null),
           ('draft', 'fixture', draft_cluster, false, 'kpop:' || repeat('a', 64));
  assert (select tags = array['kpop'] and not published from public.articles
          where cluster_id = draft_cluster);
  insert into public.raw_articles(id, title, content, url, image_url)
    values (public_source, 'source', 'private text', 'https://example.invalid/1', 'public.jpg'),
           (draft_source, 'source', 'private text', 'https://example.invalid/2', 'private.jpg');
  insert into public.cluster_articles(cluster_id, raw_article_id)
    values (public_cluster, public_source), (draft_cluster, draft_source);
  set local role anon;
  assert (select array_agg(raw_article_id) = array[public_source]
          from public.cluster_articles where cluster_id in (public_cluster, draft_cluster));
  assert (select array_agg(image_url) = array['public.jpg']
          from public.raw_articles where id in (public_source, draft_source) and image_url is not null);
  assert not has_column_privilege('anon', 'public.raw_articles', 'content', 'select');
  assert not has_column_privilege('anon', 'public.raw_articles', 'url', 'select');
  assert not has_table_privilege('anon', 'public.raw_articles', 'update');
  set local role service_role;
  update public.articles set published = false where cluster_id = public_cluster;
  set local role anon;
  assert not exists (select id from public.raw_articles where id = public_source);
  assert not exists (select raw_article_id from public.cluster_articles where cluster_id = public_cluster);
  reset role;
end $$;
rollback;
