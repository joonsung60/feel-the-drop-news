create table public.feature_series (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (name = btrim(name) and char_length(name) between 1 and 100)
);

alter table public.articles
  add column series_id uuid references public.feature_series(id),
  add column series_episode integer,
  add column new_series_name text,
  add constraint articles_series_episode_pair check (
    (series_id is null and series_episode is null) or
    (series_id is not null and series_episode is not null and series_episode > 0)
  ),
  add constraint articles_series_episode_unique unique (series_id, series_episode),
  add constraint articles_series_feature_category check (
    series_id is null or lower(btrim(coalesce(category, ''))) in ('특집', 'features')
  ),
  add constraint articles_series_name_consumed check (new_series_name is null);

-- Resolve a newly entered series in the same transaction as its article.
create function public.resolve_article_series_name() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if new.series_id is not null then
    raise exception 'Select an existing series or enter a new name';
  end if;
  insert into public.feature_series (name) values (new.new_series_name)
    on conflict (name) do update set name = excluded.name
    returning id into new.series_id;
  new.new_series_name := null;
  return new;
end;
$$;
create trigger resolve_article_series_name
before insert or update on public.articles for each row
when (new.new_series_name is not null)
execute function public.resolve_article_series_name();

-- Older editors only send the category when moving an article out of Features.
create function public.clear_article_series() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  new.series_id := null;
  new.series_episode := null;
  return new;
end;
$$;
create trigger clear_article_series before update of category on public.articles
for each row when (
  old.series_id is not null and old.category is distinct from new.category and
  lower(btrim(coalesce(new.category, ''))) not in ('특집', 'features')
) execute function public.clear_article_series();

alter table public.feature_series enable row level security;
revoke all on public.feature_series from public, anon, authenticated;
grant select on public.feature_series to anon, authenticated;
grant select, insert, update, delete on public.feature_series to service_role;
create policy published_feature_series_read on public.feature_series
for select to anon, authenticated using (
  exists (select 1 from public.articles a where a.series_id = feature_series.id and a.published is true)
);
