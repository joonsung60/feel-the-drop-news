-- The original RPC only writes title or body. Update the selected review key
-- and its public attribution in the same locked update, preserving all other keys.
create function public.apply_telegram_press_credit(original jsonb, patch jsonb)
returns boolean language plpgsql security invoker
set search_path = public, pg_temp
set timezone = 'UTC'
as $$
declare
  k text := patch->>'field';
  v text := patch->>'value';
begin
  if k is null or k not in ('provider', 'coverCredit')
    or nullif(btrim(v), '') is null or jsonb_typeof(patch->'value') is distinct from 'string'
    or jsonb_typeof(patch->'content') is distinct from 'string'
    or jsonb_typeof(patch->'content_blocks'->'blocks') is distinct from 'array'
  then raise exception 'Invalid press credit patch'; end if;

  update public.articles as a
    set press_review = jsonb_set(a.press_review, array[k], to_jsonb(v), false),
        content = patch->>'content', content_blocks = patch->'content_blocks',
        updated_at = clock_timestamp()
    where a.id = (original->>'id')::uuid
      and a.published is true and a.generation_key like 'press:%'
      and a.press_cleared_at is not null and a.press_publish_claim is null
      and a.press_deploy_claimed_at is null
      and jsonb_typeof(a.press_review->k) = 'string'
      and (k <> 'coverCredit' or (a.cover_image_mode = 'custom' and a.image_url is not null))
      and to_jsonb(a) = original;
  return found;
end;
$$;
revoke all on function public.apply_telegram_press_credit(jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.apply_telegram_press_credit(jsonb,jsonb) to service_role;
