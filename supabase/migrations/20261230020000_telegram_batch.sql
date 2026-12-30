create function public.apply_telegram_batch(original jsonb, patch jsonb)
returns boolean language plpgsql security invoker
set search_path = public, pg_temp
set timezone = 'UTC'
as $$
declare
  r jsonb := patch->'review';
begin
  if jsonb_typeof(r) is distinct from 'object'
    or r - 'provider' - 'coverCredit' <> '{}'::jsonb
    or jsonb_typeof(patch->'title') is distinct from 'string'
    or jsonb_typeof(patch->'content') is distinct from 'string'
    or not (patch ? 'content_blocks')
    or (patch->'content_blocks' <> 'null'::jsonb and jsonb_typeof(patch#>'{content_blocks,blocks}') is distinct from 'array')
    or exists(select from jsonb_each(r) where jsonb_typeof(value) <> 'string' or btrim(value#>>'{}') = '')
  then raise exception 'Invalid batch'; end if;
  update public.articles as a set
    title = patch->>'title', content = patch->>'content',
    content_blocks = nullif(patch->'content_blocks','null'::jsonb),
    press_review = case when r = '{}'::jsonb then a.press_review else a.press_review || r end,
    updated_at = clock_timestamp()
  where a.id = (original->>'id')::uuid and a.published is true and to_jsonb(a) = original
    and ((coalesce(a.generation_key,'') not like 'press:%' and r = '{}'::jsonb)
      or (a.generation_key like 'press:%' and a.press_cleared_at is not null
        and a.press_publish_claim is null and a.press_deploy_claimed_at is null
        and jsonb_typeof(patch#>'{content_blocks,blocks}') = 'array'
        and (not (r ? 'provider') or jsonb_typeof(a.press_review->'provider') = 'string')
        and (not (r ? 'coverCredit') or (jsonb_typeof(a.press_review->'coverCredit') = 'string'
          and a.cover_image_mode = 'custom' and a.image_url is not null))));
  return found;
end;
$$;
revoke all on function public.apply_telegram_batch(jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.apply_telegram_batch(jsonb,jsonb) to service_role;
