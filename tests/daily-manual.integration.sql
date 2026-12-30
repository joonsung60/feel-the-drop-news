-- Run on an idle test database after migrations. All rows are rolled back.
begin;
do $test$
declare
  request1 uuid := gen_random_uuid();
  request2 uuid := gen_random_uuid();
  token uuid := gen_random_uuid();
  child_id uuid;
  scheduled_id uuid;
  n integer;
begin
  select count(*) into n from public.acquire_manual_pipeline_run(request1, '2099-01-01', token, 60);
  if n <> 1 then raise exception 'manual acquire failed'; end if;
  select count(*) into n from public.acquire_manual_pipeline_run(request2, '2099-01-01', gen_random_uuid(), 60);
  if n <> 0 then raise exception 'concurrent manual not blocked'; end if;
  select count(*) into n from public.acquire_daily_pipeline_run('2099-01-01', gen_random_uuid(), 60, false);
  if n <> 0 then raise exception 'scheduled overlaps active manual'; end if;
  update public.daily_pipeline_runs set status='succeeded',completed_at=now(),
    notification_completed_at=now(),runner_lock_token=null,runner_lease_expires_at=null where id=request1;
  select count(*) into n from public.acquire_manual_pipeline_run(request1, '2099-01-01', token, 60);
  if n <> 0 then raise exception 'completed request replayed'; end if;
  select id into child_id from public.acquire_daily_correspondent_run(request1,gen_random_uuid(),60);
  if child_id is null or not exists(select 1 from public.daily_pipeline_runs where id=child_id and manual_request_id=request1)
    then raise exception 'manual child scope lost'; end if;
  update public.daily_pipeline_runs set status='succeeded',completed_at=now(),
    runner_lock_token=null,runner_lease_expires_at=null where id=child_id;
  select id into scheduled_id from public.acquire_daily_pipeline_run('2099-01-01',gen_random_uuid(),60,false);
  if scheduled_id is null or not exists(select 1 from public.daily_pipeline_runs where id=scheduled_id and manual_request_id is null)
    then raise exception 'manual consumed scheduled slot'; end if;
  update public.daily_pipeline_runs set status='succeeded',completed_at=now(),notification_completed_at=now(),
    runner_lock_token=null,runner_lease_expires_at=null where id=scheduled_id;
  select id into child_id from public.acquire_daily_correspondent_run(scheduled_id,gen_random_uuid(),60);
  if child_id is null or not exists(select 1 from public.daily_pipeline_runs where id=child_id and manual_request_id is null)
    then raise exception 'scheduled child blocked by manual child'; end if;
  update public.daily_pipeline_runs set status='succeeded',completed_at=now(),
    runner_lock_token=null,runner_lease_expires_at=null where id=child_id;
  select count(*) into n from public.acquire_manual_pipeline_run(request2,'2099-01-01',gen_random_uuid(),60);
  if n <> 1 then raise exception 'second manual request same date failed'; end if;
  if has_function_privilege('anon','public.acquire_manual_pipeline_run(uuid,date,uuid,integer)','EXECUTE')
    or has_function_privilege('authenticated','public.acquire_manual_pipeline_run(uuid,date,uuid,integer)','EXECUTE')
    then raise exception 'manual RPC exposed'; end if;
end;
$test$;
rollback;
