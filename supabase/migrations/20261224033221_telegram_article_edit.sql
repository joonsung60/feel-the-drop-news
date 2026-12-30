create function public.apply_telegram_edit(original jsonb, patch jsonb)
returns boolean language plpgsql security invoker
set search_path = public, pg_temp
set timezone = 'UTC'
as $$
begin
  perform 1 from public.articles a
    where a.id = (original->>'id')::uuid and a.published is true
      and to_jsonb(a) = original
    for update;
  if not found then return false; end if;

  if patch ? 'title' then
    update public.articles set title = patch->>'title', updated_at = clock_timestamp()
      where id = (original->>'id')::uuid;
  else
    update public.articles set content = patch->>'content',
      content_blocks = nullif(patch->'content_blocks', 'null'::jsonb),
      updated_at = clock_timestamp()
      where id = (original->>'id')::uuid;
  end if;
  return found;
end;
$$;
revoke all on function public.apply_telegram_edit(jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.apply_telegram_edit(jsonb,jsonb) to service_role;
