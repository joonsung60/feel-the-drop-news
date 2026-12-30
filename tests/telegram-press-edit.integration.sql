-- Runs only in the disposable press-release-db.test.py database.
begin;
set local role service_role;
do $$
declare
  snapshot jsonb;
  saved jsonb;
  sources jsonb;
  objects jsonb;
  patch jsonb := '{"field":"provider","value":"New","content":"*자료 제공 · New*",
    "content_blocks":{"version":1,"blocks":[{"type":"attribution","content":[{"type":"text","text":"자료 제공 · New"}]}]}}';
begin
  assert not has_function_privilege('anon','public.apply_telegram_press_credit(jsonb,jsonb)','execute');
  assert not has_function_privilege('authenticated','public.apply_telegram_press_credit(jsonb,jsonb)','execute');
  select jsonb_agg(t) into sources from public.text_sources t;
  reset role;
  select jsonb_agg(o order by id) into objects from storage.objects o;
  set local role service_role;
  select to_jsonb(a) into strict snapshot from public.articles a where published;
  assert public.apply_telegram_press_credit(snapshot, patch);
  assert not public.apply_telegram_press_credit(snapshot, patch);
  assert not public.apply_telegram_edit(snapshot, '{"title":"stale"}');
  select to_jsonb(a) into strict saved from public.articles a where published;
  assert saved - 'updated_at' = jsonb_set(snapshot - 'updated_at', '{press_review,provider}', '"New"')
    || (patch - 'field' - 'value');
  assert public.apply_telegram_edit(saved, '{"title":"approved title"}');
  assert not public.apply_telegram_press_credit(saved, patch);
  select to_jsonb(a) into strict snapshot from public.articles a where published;
  update public.articles set published = false;
  assert not public.apply_telegram_press_credit(snapshot, patch);
  select to_jsonb(a) into strict snapshot from public.articles a;
  assert not public.apply_telegram_press_credit(snapshot, patch);
  assert not public.apply_telegram_edit(snapshot, '{"title":"draft"}');
  assert sources = (select jsonb_agg(t) from public.text_sources t);
  reset role;
  assert objects = (select jsonb_agg(o order by id) from storage.objects o);
end;
$$;
rollback;
