-- Tags are independent of the article's category and musical genre.
alter table public.articles
  add column if not exists tags text[] default '{}';

alter table public.articles alter column tags set default '{}';

alter table public.articles add constraint articles_tags_valid check (
  tags is null or array_ndims(tags) is null or (
    array_ndims(tags) = 1 and cardinality(tags) <= 20
    and array_position(tags, null) is null
    and array_to_string(tags, ',') ~ '^[a-z0-9][a-z0-9-]{0,39}(,[a-z0-9][a-z0-9-]{0,39})*$'
  )
);

-- The dedicated correspondent uses kpop:<sha256> generation keys.
-- INSERT only: editors can subsequently remove the tag without it returning.
create function public.tag_kpop_correspondent_article()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.generation_key ~ '^kpop:[0-9a-f]{64}$'
     and not ('kpop' = any(coalesce(new.tags, '{}'::text[]))) then
    new.tags := array_append(new.tags, 'kpop');
  end if;
  return new;
end;
$$;

revoke all on function public.tag_kpop_correspondent_article() from public;

create trigger articles_tag_kpop_correspondent
before insert on public.articles
for each row execute function public.tag_kpop_correspondent_article();

-- Classify already generated correspondent drafts/articles by provenance only.
update public.articles
set tags = array_append(tags, 'kpop')
where generation_key ~ '^kpop:[0-9a-f]{64}$'
  and not ('kpop' = any(coalesce(tags, '{}'::text[])));

comment on column public.articles.tags is
  'Independent editorial tags (e.g. kpop). Does not replace category or genre.';
