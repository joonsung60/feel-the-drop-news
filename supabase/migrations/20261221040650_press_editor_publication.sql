-- Publication is the editor's explicit decision. Source information is retained as supplied.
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
