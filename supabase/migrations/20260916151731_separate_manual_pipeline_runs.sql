-- A NULL request ID is a scheduled run; each manual invocation has its own UUID.
alter table public.daily_pipeline_runs add column manual_request_id uuid;
alter table public.daily_pipeline_runs drop constraint daily_pipeline_runs_run_date_run_kind_key;
create unique index daily_scheduled_date_kind_uidx on public.daily_pipeline_runs(run_date, run_kind)
  where manual_request_id is null;
create unique index daily_manual_request_kind_uidx on public.daily_pipeline_runs(manual_request_id, run_kind)
  where manual_request_id is not null;

create or replace function public.acquire_daily_pipeline_run(
  requested_run_date date,
  requested_lock_token uuid,
  requested_lease_seconds integer default 14400,
  allow_terminal_retry boolean default false
)
returns setof public.daily_pipeline_runs
language plpgsql
security invoker
set search_path = public
as $$
declare
  acquired public.daily_pipeline_runs;
begin
  perform pg_advisory_xact_lock(hashtext('daily_pipeline_generation'));
  -- RSS status alone can be stale (including runs excluded by recovery's date floor).
  -- An expired RSS lease without outstanding jobs must not block a newer date.
  -- Missing expiry with a lock token is ambiguous: fail closed.
  -- Correspondent interruptions still require operator review, even after lease expiry.
  if exists (
    select 1 from public.daily_pipeline_runs
    where (run_kind = 'correspondent' or run_date <> requested_run_date or manual_request_id is not null)
      and status in ('collecting','clearing','suggesting','enqueueing','waiting')
      and (
        run_kind = 'correspondent'
        or runner_lease_expires_at > now()
        or (runner_lock_token is not null and runner_lease_expires_at is null)
      )
  ) or exists (
    select 1 from public.daily_pipeline_items i
    join public.job_queue j on j.id = i.job_id
    join public.daily_pipeline_runs r on r.id = i.run_id
    where (r.run_kind = 'correspondent' or r.run_date <> requested_run_date or r.manual_request_id is not null) and j.status in ('pending','processing')
  ) then return; end if;
  insert into public.daily_pipeline_runs (
    run_date,
    runner_lock_token,
    runner_lease_expires_at
  ) values (
    requested_run_date,
    requested_lock_token,
    now() + make_interval(secs => requested_lease_seconds)
  )
  on conflict (run_date, run_kind) where manual_request_id is null do update
  set status = case
        when daily_pipeline_runs.clear_result is null then 'clearing'
        when daily_pipeline_runs.collect_result is null then 'collecting'
        when daily_pipeline_runs.suggest_result is null then 'suggesting'
        else 'enqueueing'
      end,
      runner_lock_token = excluded.runner_lock_token,
      runner_lease_expires_at = excluded.runner_lease_expires_at,
      error_message = null,
      completed_at = null,
      updated_at = now()
  where (
      daily_pipeline_runs.status in ('collecting', 'clearing', 'suggesting', 'enqueueing', 'waiting')
      and daily_pipeline_runs.runner_lease_expires_at < now()
    ) or (
      allow_terminal_retry
      and daily_pipeline_runs.status in ('failed', 'timed_out')
    )
  returning * into acquired;

  if acquired.id is not null then
    return next acquired;
  end if;
end;
$$;



create or replace function public.acquire_daily_correspondent_run(
  requested_parent_id uuid, requested_lock_token uuid,
  requested_lease_seconds integer default 14400
)
returns setof public.daily_pipeline_runs
language plpgsql security invoker set search_path = public
as $$
declare parent public.daily_pipeline_runs;
begin
  perform pg_advisory_xact_lock(hashtext('daily_pipeline_generation'));
  select * into parent from public.daily_pipeline_runs
    where id = requested_parent_id and run_kind = 'rss'
      and notification_completed_at is not null
      and status in ('succeeded', 'partial', 'failed')
      and completed_at is not null
      and success_count + failure_count = selected_count
      and selected_count = (select count(*) from public.daily_pipeline_items where run_id = requested_parent_id)
      and not exists (
        select 1 from public.daily_pipeline_items where run_id = requested_parent_id
          and status not in ('done','failed','published','deleted')
      );
  if not found then return; end if;
  if exists (
    select 1 from public.daily_pipeline_runs
    where status in ('collecting','clearing','suggesting','enqueueing','waiting')
      and (
        run_kind = 'correspondent'
        or runner_lease_expires_at > now()
        or (runner_lock_token is not null and runner_lease_expires_at is null)
      )
  ) or exists (
    select 1 from public.daily_pipeline_items i
    join public.job_queue j on j.id = i.job_id
    where j.status in ('pending','processing')
  ) then return; end if;
  return query insert into public.daily_pipeline_runs (
    run_date, run_kind, parent_run_id, manual_request_id, status, ingestion_run_id,
    clear_result, runner_lock_token, runner_lease_expires_at
  ) values (
    parent.run_date, 'correspondent', parent.id, parent.manual_request_id, 'collecting', gen_random_uuid(),
    '{"skipped":true}'::jsonb, requested_lock_token,
    now() + make_interval(secs => requested_lease_seconds)
  ) on conflict do nothing returning *;
end;
$$;
revoke execute on function public.acquire_daily_correspondent_run(uuid,uuid,integer)
  from public, anon, authenticated;
grant execute on function public.acquire_daily_correspondent_run(uuid,uuid,integer) to service_role;

create or replace function public.acquire_manual_pipeline_run(
  requested_run_id uuid, requested_run_date date, requested_lock_token uuid,
  requested_lease_seconds integer default 14400
)
returns setof public.daily_pipeline_runs
language plpgsql security invoker set search_path = public
as $$
declare candidate public.daily_pipeline_runs;
begin
  if requested_run_id is null or requested_run_date is null or requested_lock_token is null
     or requested_lease_seconds <= 0 then raise exception 'Invalid manual pipeline request'; end if;
  perform pg_advisory_xact_lock(hashtext('daily_pipeline_generation'));
  select * into candidate from public.daily_pipeline_runs where id = requested_run_id;
  if found then
    if candidate.manual_request_id is distinct from requested_run_id or candidate.run_kind <> 'rss'
      then raise exception 'Not a manual RSS run'; end if;
    if candidate.status in ('succeeded','partial') then return; end if;
    if candidate.runner_lease_expires_at >= now()
       or (candidate.runner_lock_token is not null and candidate.runner_lease_expires_at is null)
      then return; end if;
  end if;
  if exists (
    select 1 from public.daily_pipeline_runs
    where id <> requested_run_id
      and status in ('collecting','clearing','suggesting','enqueueing','waiting')
      and (run_kind = 'correspondent' or runner_lease_expires_at > now()
        or (runner_lock_token is not null and runner_lease_expires_at is null))
  ) or exists (
    select 1 from public.job_queue j
    where j.status in ('pending','processing') and not exists (
      select 1 from public.daily_pipeline_items i where i.job_id=j.id and i.run_id=requested_run_id
    )
  ) then return; end if;
  return query insert into public.daily_pipeline_runs (
    id, run_date, run_kind, manual_request_id, status, clear_result,
    runner_lock_token, runner_lease_expires_at
  ) values (
    requested_run_id, requested_run_date, 'rss', requested_run_id, 'collecting',
    '{"success":true,"skipped":true,"reason":"manual preserves existing suggestions"}'::jsonb,
    requested_lock_token, now() + make_interval(secs => requested_lease_seconds)
  ) on conflict (id) do update set
    status = case when daily_pipeline_runs.collect_result is null then 'collecting'
      when daily_pipeline_runs.suggest_result is null then 'suggesting' else 'enqueueing' end,
    runner_lock_token=excluded.runner_lock_token,
    runner_lease_expires_at=excluded.runner_lease_expires_at,
    completed_at=null, error_message=null, updated_at=now()
  returning *;
end;
$$;
revoke execute on function public.acquire_manual_pipeline_run(uuid,date,uuid,integer)
  from public, anon, authenticated;
grant execute on function public.acquire_manual_pipeline_run(uuid,date,uuid,integer) to service_role;
