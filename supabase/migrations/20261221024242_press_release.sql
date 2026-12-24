-- Press intake uses the existing text source / article / job records.
alter table public.text_sources
  add column external_key text,
  add column press_metadata jsonb;

create unique index text_sources_external_key_idx on public.text_sources(external_key);

alter table public.articles
  add column embargo_until timestamptz,
  add column press_review jsonb,
  add column press_cleared_at timestamptz,
  add column press_publish_claim uuid,
  add column press_deploy_pending boolean not null default false,
  add column press_deploy_claimed_at timestamptz;

revoke all on public.text_sources from public, anon, authenticated;
grant select, insert, update, delete on public.text_sources to service_role;

insert into storage.buckets (id, name, public, file_size_limit)
values ('press-assets', 'press-assets', false, 52428800)
on conflict (id) do nothing;
do $$
begin
  if exists (select 1 from storage.buckets where id = 'press-assets' and public is true) then
    raise exception 'Existing press-assets bucket is public; review before migration';
  end if;
end;
$$;

-- A restrictive policy also protects against existing permissive bucket policies.
create policy press_assets_private on storage.objects as restrictive
  for all to anon, authenticated
  using (bucket_id <> 'press-assets')
  with check (bucket_id <> 'press-assets');

create or replace function public.save_press_draft(source_id uuid, draft jsonb)
returns uuid language plpgsql security invoker set search_path = public as $$
declare
  source_row public.text_sources%rowtype;
  article_id uuid;
begin
  select * into source_row from public.text_sources where id = source_id for update;
  if not found or source_row.press_metadata is null then
    raise exception 'Press source not found';
  end if;
  -- A generated source remains consumed even after its article is deleted.
  if source_row.status = 'generated' then
    return source_row.generated_article_id;
  end if;
  if source_row.press_metadata->'messageIds' is distinct from draft->'source_message_ids'
    or coalesce(jsonb_array_length(source_row.press_metadata->'errors'), 0) <> 0 then
    raise exception 'Press source changed or contains failed attachments';
  end if;
  insert into public.articles (
    title, content, content_blocks, slug, category, genre, tags, cluster_id,
    image_url, cover_image_mode, show_cover_in_article, generation_key,
    published, embargo_until, press_review
  ) values (
    draft->>'title', draft->>'content', draft->'content_blocks',
    draft->>'slug', draft->>'category', draft->>'genre',
    array(select jsonb_array_elements_text(draft->'tags')), null,
    draft->>'image_url', draft->>'cover_image_mode',
    coalesce((draft->>'show_cover_in_article')::boolean, true),
    'press:' || source_id::text, false,
    (draft->>'embargo_until')::timestamptz, draft->'press_review'
  ) returning id into article_id;
  update public.text_sources set status = 'generated', generated_article_id = article_id where id = source_id;
  return article_id;
end;
$$;

revoke all on function public.save_press_draft(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.save_press_draft(uuid, jsonb) to service_role;

create or replace function public.refresh_press_source(source_id uuid, source_text text, metadata jsonb)
returns void language plpgsql security invoker set search_path = public as $$
declare linked_id uuid;
begin
  select generated_article_id into linked_id from public.text_sources where id = source_id for update;
  perform 1 from public.articles where id = linked_id for update;
  if exists (select 1 from public.articles where id = linked_id and press_publish_claim is not null
    and press_cleared_at >= now() - interval '1 hour') then
    raise exception 'Press publication is in progress';
  end if;
  update public.text_sources set raw_text = source_text, press_metadata = metadata where id = source_id;
  update public.articles set
    press_review = press_review || '{"rightsConfirmed": false, "embargoKnown": false}'::jsonb,
    updated_at = now()
  where id = linked_id and published is false;
end;
$$;
revoke all on function public.refresh_press_source(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.refresh_press_source(uuid, text, jsonb) to service_role;

-- Guard every existing publication path, including batch RPCs.
create or replace function public.guard_press_publication()
returns trigger language plpgsql security invoker set search_path = public as $$
begin
  if new.generation_key like 'press:%' then
    if tg_op = 'UPDATE' and old.published and not new.published then
      new.press_cleared_at := null;
      new.press_deploy_pending := false;
      new.press_deploy_claimed_at := null;
    end if;
    if new.published then
      if new.press_cleared_at is null
        or new.press_publish_claim is not null
        or coalesce(new.press_review->>'embargoKnown', 'false') <> 'true'
        or coalesce(new.press_review->>'rightsConfirmed', 'false') <> 'true'
        or nullif(btrim(new.press_review->>'provider'), '') is null
        or (new.embargo_until is not null and new.embargo_until > now())
        or coalesce(new.image_url, '') like '%press.invalid/%'
        or coalesce(new.content, '') like '%press.invalid/%'
        or coalesce(new.content_blocks::text, '') like '%press.invalid/%'
      then
        raise exception 'Press release publication requirements not met';
      end if;
    end if;
  end if;
  return new;
end;
$$;

create trigger guard_press_publication
before insert or update on public.articles
for each row execute function public.guard_press_publication();

create or replace function public.claim_press_publication(requested_id uuid, expected_updated_at timestamptz, claim uuid)
returns boolean language plpgsql security invoker set search_path = public as $$
begin
  update public.articles set press_publish_claim = claim, press_cleared_at = now()
  where id = requested_id and generation_key like 'press:%' and not published
    and updated_at is not distinct from expected_updated_at
    and (press_publish_claim is null or press_cleared_at < now() - interval '1 hour');
  return found;
end;
$$;
revoke all on function public.claim_press_publication(uuid, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.claim_press_publication(uuid, timestamptz, uuid) to service_role;

create or replace function public.release_press_publication(requested_id uuid, claim uuid)
returns boolean language plpgsql security invoker set search_path = public as $$
begin
  update public.articles set press_publish_claim = null, press_cleared_at = null
  where id = requested_id and press_publish_claim = claim and not published;
  return found;
end;
$$;
revoke all on function public.release_press_publication(uuid, uuid) from public, anon, authenticated;
grant execute on function public.release_press_publication(uuid, uuid) to service_role;

-- The editor's Telegram approval publishes exactly the reviewed article revision.
-- Feature is an explicit option and the two DB writes are atomic.
create or replace function public.publish_press_article(
  requested_id uuid, expected_updated_at timestamptz, claim uuid,
  final_content text, final_blocks jsonb, final_image_url text,
  final_cover_path text, make_feature boolean
)
returns uuid language plpgsql security invoker set search_path = public as $$
declare result_id uuid;
begin
  update public.articles
  set published = true, published_at = now(), press_cleared_at = now(), press_publish_claim = null,
      press_review = press_review || '{"rightsConfirmed": true}'::jsonb,
      press_deploy_pending = true,
      press_deploy_claimed_at = null,
      content = final_content, content_blocks = final_blocks,
      image_url = final_image_url, cover_image_path = final_cover_path
  where id = requested_id and generation_key like 'press:%'
    and published is false and press_publish_claim = claim and updated_at is not distinct from expected_updated_at
  returning id into result_id;
  if result_id is null then raise exception 'Press article changed or already published'; end if;
  if make_feature then
    perform 1 from public.set_article_feature(result_id, null) where result in ('updated', 'unchanged');
    if not found then raise exception 'Feature selection failed'; end if;
  end if;
  return result_id;
end;
$$;
revoke all on function public.publish_press_article(uuid, timestamptz, uuid, text, jsonb, text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.publish_press_article(uuid, timestamptz, uuid, text, jsonb, text, text, boolean) to service_role;

create or replace function public.claim_press_deploy(requested_id uuid)
returns timestamptz language plpgsql security invoker set search_path = public as $$
declare claim_time timestamptz;
begin
  update public.articles set press_deploy_claimed_at = now()
  where id = requested_id and generation_key like 'press:%' and published and press_deploy_pending
    and (press_deploy_claimed_at is null or press_deploy_claimed_at < now() - interval '10 minutes')
  returning press_deploy_claimed_at into claim_time;
  return claim_time;
end;
$$;
revoke all on function public.claim_press_deploy(uuid) from public, anon, authenticated;
grant execute on function public.claim_press_deploy(uuid) to service_role;

-- Keep existing job priority/lease semantics for all other pipelines.
create or replace function public.claim_pending_job(
  requested_lock_token uuid, requested_lease_seconds integer default 900
)
returns setof public.job_queue language sql security invoker set search_path = public as $$
  update public.job_queue set status = 'processing', lock_token = requested_lock_token,
      lease_expires_at = now() + make_interval(secs => requested_lease_seconds),
      attempt_count = attempt_count + 1, updated_at = now()
  where id = (
    select id from public.job_queue
    where status = 'pending' or (status = 'processing' and lease_expires_at < now())
    order by coalesce(idempotency_key like 'press:%', false), created_at asc
    limit 1 for update skip locked
  ) returning *;
$$;
revoke all on function public.claim_pending_job(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_pending_job(uuid, integer) to service_role;
