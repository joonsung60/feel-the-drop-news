-- Run on an idle test database with migrations applied. Fixtures are rolled back.
begin;
do $test$
declare
 p uuid := gen_random_uuid(); stale uuid := gen_random_uuid();
 live uuid := gen_random_uuid(); busy uuid := gen_random_uuid(); ambiguous uuid := gen_random_uuid();
 j uuid := gen_random_uuid(); n integer;
begin
 insert into public.daily_pipeline_runs(id,run_date,run_kind,manual_request_id,status)
 values(p,'2099-02-01','rss',p,'succeeded');
 insert into public.daily_pipeline_runs(id,run_date,run_kind,parent_run_id,manual_request_id,status,runner_lock_token,runner_lease_expires_at)
 values(stale,'2099-02-01','correspondent',p,p,'collecting',gen_random_uuid(),now()-interval '2 hours');
 perform public.expire_abandoned_correspondent_runs();
 if not exists(select 1 from public.daily_pipeline_runs where id=stale and status='timed_out' and runner_lock_token is null
   and interruption_notified_at is null and error_message like 'runner_interrupted:%') then raise exception 'stale not expired'; end if;
 select count(*) into n from public.expire_abandoned_correspondent_runs();
 if n<>0 then raise exception 'cleanup not idempotent'; end if;
 -- Scheduled execution must now acquire despite the real orphan and the fixture.
 select count(*) into n from public.acquire_daily_pipeline_run('2099-02-02',gen_random_uuid(),60,false);
 if n<>1 then raise exception 'scheduled still blocked'; end if;
 -- Reuse fixture parent sequentially; change only the interrupted test row.
 update public.daily_pipeline_runs set status='collecting',runner_lock_token=gen_random_uuid(),
   runner_lease_expires_at=now()+interval '1 hour' where id=stale;
 perform public.expire_abandoned_correspondent_runs();
 if not exists(select 1 from public.daily_pipeline_runs where id=stale and status='collecting') then raise exception 'live owner expired'; end if;
 update public.daily_pipeline_runs set runner_lease_expires_at=null where id=stale;
 perform public.expire_abandoned_correspondent_runs();
 if not exists(select 1 from public.daily_pipeline_runs where id=stale and status='collecting') then raise exception 'ambiguous owner expired'; end if;
 update public.daily_pipeline_runs set runner_lease_expires_at=now()-interval '2 hours' where id=stale;
 insert into public.job_queue(id,job_type,status,payload)
 values(j,'generate_from_suggestion','pending',jsonb_build_object('dailyPipelineRunId',stale));
 perform public.expire_abandoned_correspondent_runs();
 if not exists(select 1 from public.daily_pipeline_runs where id=stale and status='collecting') then raise exception 'pending job ignored'; end if;
 update public.job_queue set status='processing' where id=j;
 perform public.expire_abandoned_correspondent_runs();
 if not exists(select 1 from public.daily_pipeline_runs where id=stale and status='collecting') then raise exception 'processing job ignored'; end if;
 update public.job_queue set status='failed' where id=j;
 perform public.expire_abandoned_correspondent_runs();
 if not exists(select 1 from public.daily_pipeline_runs where id=stale and status='timed_out') then raise exception 'terminal job prevents release'; end if;
 if has_function_privilege('anon','public.expire_abandoned_correspondent_runs()','EXECUTE')
 or has_function_privilege('authenticated','public.expire_abandoned_correspondent_runs()','EXECUTE') then raise exception 'RPC public'; end if;
end;
$test$;
rollback;
