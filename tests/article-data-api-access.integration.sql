-- Run after the access migration against an isolated copy of the public schema:
-- psql -v ON_ERROR_STOP=1 -f tests/article-data-api-access.integration.sql
-- No deployment hook or external API is called. All fixtures are rolled back.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

do $$
declare
  draft_id uuid := gen_random_uuid();
  public_id uuid := gen_random_uuid();
  null_id uuid := gen_random_uuid();
  daily_id uuid := gen_random_uuid();
  run_id_value uuid := gen_random_uuid();
  role_name text;
  table_name text;
  privilege_name text;
  published_rows jsonb;
  visible_count integer;
begin
  -- Table privileges and independent column grants must both be read-only.
  foreach role_name in array array['anon', 'authenticated'] loop
    assert has_table_privilege(role_name, 'public.articles', 'SELECT');
    foreach privilege_name in array array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
      assert not has_table_privilege(role_name, 'public.articles', privilege_name),
        role_name || ' unexpectedly has ' || privilege_name;
    end loop;
    assert not exists (
      select 1 from pg_attribute
      where attrelid = 'public.articles'::regclass and attnum > 0 and not attisdropped
        and (has_column_privilege(role_name, attrelid, attnum, 'INSERT')
          or has_column_privilege(role_name, attrelid, attnum, 'UPDATE'))
    ), 'Public column writes must be denied';
    assert not has_function_privilege(role_name, 'public.publish_article_batch(jsonb)', 'EXECUTE');
    assert not has_function_privilege(role_name, 'public.publish_daily_article_batch(uuid,integer[],jsonb)', 'EXECUTE');
  end loop;

  foreach table_name in array array[
    'articles', 'topic_suggestion_blocklist', 'system_settings',
    'text_sources', 'job_queue', 'beat_sources'
  ] loop
    foreach privilege_name in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] loop
      assert has_table_privilege('service_role', 'public.' || table_name, privilege_name),
        'Missing server ' || privilege_name || ' on ' || table_name;
    end loop;
  end loop;

  set local role service_role;
  insert into public.articles (id, title, content, published)
  values
    (draft_id, 'Access test draft', 'Temporary article access fixture', false),
    (public_id, 'Access test public', 'Temporary article access fixture', true),
    (null_id, 'Access test null', 'Temporary article access fixture', null),
    (daily_id, 'Access test daily', 'Temporary article access fixture', false);

  foreach role_name in array array['anon', 'authenticated'] loop
    execute format('set local role %I', role_name);
    select count(*) into visible_count from public.articles
      where id in (draft_id, public_id, null_id, daily_id);
    assert visible_count = 1, 'Only the published fixture may be visible';
    assert exists (select 1 from public.articles where id = public_id);
    assert not exists (select 1 from public.articles where id = draft_id);
    assert not exists (select 1 from public.articles where id = null_id);

    begin
      insert into public.articles (title, content, published)
        values ('Unauthorized draft', 'Must never be written', false);
      raise exception 'Public INSERT unexpectedly succeeded';
    exception when insufficient_privilege then null;
    end;
    begin
      update public.articles set title = 'Unauthorized edit' where id = public_id;
      raise exception 'Public UPDATE unexpectedly succeeded';
    exception when insufficient_privilege then null;
    end;
    begin
      delete from public.articles where id = public_id;
      raise exception 'Public DELETE unexpectedly succeeded';
    exception when insufficient_privilege then null;
    end;
  end loop;

  -- Exercise the actual RPC used by Telegram/single-article publication.
  set local role service_role;
  update public.articles set title = 'Edited draft' where id = draft_id;
  assert (select title = 'Edited draft' from public.articles where id = draft_id);
  published_rows := public.publish_article_batch(
    jsonb_build_array(jsonb_build_object('id', draft_id, 'updated_at', null))
  );
  assert jsonb_array_length(published_rows) = 1;
  assert (select published is true and published_at is not null
    from public.articles where id = draft_id);

  set local role anon;
  assert exists (select 1 from public.articles where id = draft_id);

  -- Exercise the daily batch RPC and its item-state update too.
  set local role service_role;
  insert into public.daily_pipeline_runs (id, run_date, status, manual_request_id)
    values (run_id_value, current_date, 'succeeded', gen_random_uuid());
  insert into public.daily_pipeline_items (run_id, article_id, selection_order, display_order, status)
    values (run_id_value, daily_id, 1, 1, 'done');
  published_rows := public.publish_daily_article_batch(
    run_id_value, array[1],
    jsonb_build_array(jsonb_build_object('id', daily_id, 'updated_at', null))
  );
  assert jsonb_array_length(published_rows) = 1;
  assert (select status = 'published' from public.daily_pipeline_items where run_id = run_id_value);

  -- Unpublish invokes the existing homepage cleanup trigger under server rights.
  update public.articles set published = false where id in (draft_id, daily_id);
  set local role anon;
  assert not exists (select 1 from public.articles where id in (draft_id, daily_id));
  set local role authenticated;
  assert not exists (select 1 from public.articles where id in (draft_id, daily_id));

  set local role service_role;
  delete from public.articles where id in (draft_id, public_id, null_id, daily_id);
  assert not exists (select 1 from public.articles where id in (draft_id, public_id, null_id, daily_id));
  reset role;
end;
$$;

select 'PASS: public read isolation, denied writes, server CRUD, publish RPCs and unpublish' as result;
rollback;
