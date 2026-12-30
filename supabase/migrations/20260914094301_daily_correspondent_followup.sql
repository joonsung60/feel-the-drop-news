-- Existing runs remain RSS; separate child runs reuse review/deploy items.
alter table public.daily_pipeline_runs
  add column run_kind text not null default 'rss' check (run_kind in ('rss','correspondent')),
  add column parent_run_id uuid references public.daily_pipeline_runs(id),
  add column notification_completed_at timestamptz;
alter table public.daily_pipeline_runs drop constraint daily_pipeline_runs_run_date_key;
alter table public.daily_pipeline_runs add unique (run_date, run_kind);
create unique index daily_correspondent_parent_uidx on public.daily_pipeline_runs(parent_run_id)
  where parent_run_id is not null;
alter table public.daily_pipeline_runs add constraint daily_correspondent_parent_check
  check ((run_kind = 'rss' and parent_run_id is null) or
         (run_kind = 'correspondent' and parent_run_id is not null));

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
    where (run_kind = 'correspondent' or run_date <> requested_run_date)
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
    where (r.run_kind = 'correspondent' or r.run_date <> requested_run_date) and j.status in ('pending','processing')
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
  on conflict (run_date, run_kind) do update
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
    run_date, run_kind, parent_run_id, status, ingestion_run_id,
    clear_result, runner_lock_token, runner_lease_expires_at
  ) values (
    parent.run_date, 'correspondent', parent.id, 'collecting', gen_random_uuid(),
    '{"skipped":true}'::jsonb, requested_lock_token,
    now() + make_interval(secs => requested_lease_seconds)
  ) on conflict do nothing returning *;
end;
$$;
revoke execute on function public.acquire_daily_correspondent_run(uuid,uuid,integer)
  from public, anon, authenticated;
grant execute on function public.acquire_daily_correspondent_run(uuid,uuid,integer) to service_role;
