-- Fresh projects only, AFTER the recorded migrations and before connecting
-- any clients. Historical Supabase default grants vary between projects.
alter table public.topic_suggestion_blocklist enable row level security;
revoke all privileges on public.topic_suggestion_blocklist, public.system_settings,
  public.job_queue, public.beat_sources from public, anon, authenticated;
grant select, insert, update, delete on public.topic_suggestion_blocklist,
  public.system_settings, public.job_queue, public.beat_sources to service_role;

-- The public article list and detail page load fallback images via
-- lib/articles.ts. Neither the original text nor draft links are public.
grant select (cluster_id, raw_article_id) on public.cluster_articles to anon;
create policy published_image_links on public.cluster_articles
  for select to anon using (
    exists (select 1 from public.articles a
            where a.cluster_id = cluster_articles.cluster_id and a.published is true)
  );
grant select (id, image_url) on public.raw_articles to anon;
create policy published_source_images on public.raw_articles
  for select to anon using (
    image_url is not null and exists (
      select 1 from public.cluster_articles ca where ca.raw_article_id = raw_articles.id
    )
  );
