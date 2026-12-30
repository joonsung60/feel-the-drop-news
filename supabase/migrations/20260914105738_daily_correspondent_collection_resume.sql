-- Explicit recovery only: reuse persisted rows from a failed collection, never recrawl.
create or replace function public.resume_daily_correspondent_collection(
  requested_run_id uuid, requested_lock_token uuid,
  requested_lease_seconds integer default 14400
)
returns setof public.daily_pipeline_runs
language plpgsql security invoker set search_path = public
as $$
declare
  candidate public.daily_pipeline_runs;
  saved_count integer;
begin
  perform pg_advisory_xact_lock(hashtext('daily_pipeline_generation'));
  if requested_lock_token is null or requested_lease_seconds <= 0 then return; end if;
  select * into candidate from public.daily_pipeline_runs
    where id = requested_run_id and run_kind = 'correspondent'
      and status = 'failed' and completed_at is not null
      and error_message like 'collect 단계 실패:%'
      and ingestion_run_id is not null and suggest_result is null
      and selected_count = 0 and success_count = 0 and failure_count = 0
      and runner_lock_token is null and runner_lease_expires_at is null
      and notification_completed_at is null
      and not exists (select 1 from public.daily_pipeline_items where run_id = requested_run_id)
    for update;
  if not found then return; end if;
  if exists (
    select 1 from public.daily_pipeline_runs
    where status in ('collecting','clearing','suggesting','enqueueing','waiting')
      and (run_kind = 'correspondent' or runner_lease_expires_at > now()
        or (runner_lock_token is not null and runner_lease_expires_at is null))
  ) or exists (select 1 from public.job_queue where status in ('pending','processing'))
  then return; end if;
  select count(*) into saved_count from public.raw_articles
    where origin = 'correspondent' and ingestion_run_id = candidate.ingestion_run_id;
  if saved_count = 0 then return; end if;
  return query update public.daily_pipeline_runs
    set status = 'suggesting', completed_at = null, error_message = null,
      runner_lock_token = requested_lock_token,
      runner_lease_expires_at = now() + make_interval(secs => requested_lease_seconds),
      collect_result = jsonb_build_object(
        'ingestionRunId', candidate.ingestion_run_id, 'inserted', saved_count,
        'errors', 1, 'beats', '{}'::jsonb, 'partial', true,
        'recovered', true, 'recoveryReason', candidate.error_message
      ), updated_at = now()
    where id = candidate.id returning *;
end;
$$;
revoke execute on function public.resume_daily_correspondent_collection(uuid,uuid,integer)
  from public, anon, authenticated;
grant execute on function public.resume_daily_correspondent_collection(uuid,uuid,integer) to service_role;
