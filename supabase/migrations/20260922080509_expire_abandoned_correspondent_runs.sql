-- Preserve interrupted runs and artifacts, but do not let abandoned owners block future days.
alter table public.daily_pipeline_runs add column interruption_notified_at timestamptz;

create or replace function public.expire_abandoned_correspondent_runs()
returns setof public.daily_pipeline_runs
language plpgsql security invoker set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext('daily_pipeline_generation'));
  return query
  update public.daily_pipeline_runs r
  set status='timed_out', completed_at=now(), updated_at=now(),
      runner_lock_token=null, runner_lease_expires_at=null,
      interruption_notified_at=null,
      error_message='runner_interrupted: 특파원 실행 권한 만료 및 활성 생성 작업 없음. 기존 자료 보존, 다음 일일 실행 차단 해제.'
  where r.run_kind='correspondent'
    and r.status in ('clearing','collecting','suggesting','enqueueing','waiting')
    and r.runner_lease_expires_at < now() - interval '15 minutes'
    and not exists (
      select 1 from public.job_queue j
      where j.status in ('pending','processing')
        and (j.payload->>'dailyPipelineRunId'=r.id::text or exists (
          select 1 from public.daily_pipeline_items i where i.run_id=r.id and i.job_id=j.id
        ))
    )
  returning r.*;
end;
$$;
revoke execute on function public.expire_abandoned_correspondent_runs() from public, anon, authenticated;
grant execute on function public.expire_abandoned_correspondent_runs() to service_role;
