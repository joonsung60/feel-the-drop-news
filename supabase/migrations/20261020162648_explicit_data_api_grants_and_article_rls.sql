-- Abort instead of waiting behind a busy writer on the live API's tables.
set local lock_timeout = '3s';

-- Existing tables retain their grants after Supabase's 2026-10-30 change.
-- Record the server access needed when historical migrations are replayed.
-- These UUID/text-key tables do not require sequence privileges.
grant select, insert, update, delete on table
  public.topic_suggestion_blocklist,
  public.system_settings,
  public.text_sources,
  public.job_queue,
  public.beat_sources
to service_role;

-- Fail atomically on unexpected policy/column-grant drift rather than leaving
-- an alternate route around the published-only policy.
do $$
begin
  if exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'articles'
      and policyname not in ('allow all', 'articles_public_read')
  ) then
    raise exception 'Unexpected articles RLS policy; review before changing access';
  end if;

  if exists (
    select 1 from pg_attribute
    where attrelid = 'public.articles'::regclass
      and attnum > 0 and not attisdropped and attacl is not null
  ) then
    raise exception 'Unexpected articles column grants; review before changing access';
  end if;
end;
$$;

alter table public.articles enable row level security;

-- Admin APIs, Telegram, workers and publication RPCs use service_role.
-- Keep their CRUD access while removing all public write privileges.
grant select, insert, update, delete on table public.articles to service_role;
revoke all privileges on table public.articles from public, anon, authenticated;
grant select on table public.articles to anon, authenticated;

-- Permissive policies are ORed: the old allow-all policy must be removed.
drop policy if exists "allow all" on public.articles;
drop policy if exists articles_public_read on public.articles;
create policy articles_public_read on public.articles
  for select to anon, authenticated
  using (published is true);
