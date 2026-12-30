"""Isolated PostgreSQL 15 integration test; no host port or production credentials."""
from pathlib import Path
import subprocess
import time
from uuid import uuid4
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parents[1]
NAME = f"codex-correspondent-pg-test-{uuid4().hex}"


def sql(command):
    result = subprocess.run(
        ["docker", "exec", "-i", NAME, "psql", "-h", "127.0.0.1", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"],
        input=command, text=True, capture_output=True, check=True,
    )
    return result.stdout.strip()


def main():
    subprocess.run(["docker", "run", "--rm", "-d", "--network", "none", "--name", NAME,
                    "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "postgres:15"], check=True,
                   capture_output=True)
    try:
        for _ in range(100):
            try:
                sql("select 1")
                break
            except subprocess.CalledProcessError:
                time.sleep(0.2)
        base = (ROOT / "supabase/migrations/20260818141606_daily_pipeline.sql").read_text()
        tables = base[:base.index("alter table public.suggested_clusters")]
        sql("""
          create role anon; create role authenticated; create role service_role;
          create table public.suggested_clusters (id uuid primary key);
          create table public.articles (id uuid primary key);
          create table public.job_queue (id uuid primary key, status text);
          create table public.raw_articles (id uuid primary key default gen_random_uuid(), origin text, ingestion_run_id uuid);
        """ + tables)
        # An existing pre-migration RSS run must remain intact.
        sql("insert into daily_pipeline_runs(run_date) values ('2026-09-14')")
        sql((ROOT / "supabase/migrations/20260914094301_daily_correspondent_followup.sql").read_text())
        parent = sql("select id from daily_pipeline_runs")
        assert sql("select run_kind from daily_pipeline_runs") == "rss"

        def acquire():
            return sql(f"select id from acquire_daily_correspondent_run('{parent}',gen_random_uuid(),14400)")

        assert acquire() == "", "RSS still running"
        sql("update daily_pipeline_runs set status='succeeded', completed_at=now()")
        assert acquire() == "", "RSS notification not completed"
        sql("update daily_pipeline_runs set notification_completed_at=now()")
        job = sql("insert into job_queue values(gen_random_uuid(),'processing') returning id")
        sql(f"insert into daily_pipeline_items(run_id,selection_order,job_id) values('{parent}',1,'{job}')")
        assert acquire() == "", "remaining RSS job blocks correspondent"
        sql("update job_queue set status='done'")
        sql("update daily_pipeline_runs set selected_count=1,success_count=1")
        assert acquire() == "", "unaggregated item blocks correspondent"
        sql("update daily_pipeline_items set status='done'")
        # Recovery-excluded historical RSS rows: stale item state does not imply live work.
        old = sql("insert into daily_pipeline_runs(run_date,status,runner_lock_token,runner_lease_expires_at) values ('2026-09-09','waiting',gen_random_uuid(),now()-interval '5 days') returning id")
        sql("insert into daily_pipeline_runs(run_date,status) values ('2026-09-10','timed_out')")
        old_job = sql("insert into job_queue values(gen_random_uuid(),'done') returning id")
        sql(f"insert into daily_pipeline_items(run_id,selection_order,job_id,status) values('{old}',1,'{old_job}','processing')")

        def rss_probe():
            return sql("begin; select id from acquire_daily_pipeline_run('2026-09-15',gen_random_uuid()); rollback;")

        def child_probe():
            return sql(f"begin; select id from acquire_daily_correspondent_run('{parent}',gen_random_uuid()); rollback;")

        assert rss_probe(), "flag=false RSS acquisition ignores expired job-free historical RSS"
        assert child_probe(), "expired historical RSS does not block child acquisition"
        for state in ['pending', 'processing']:
            sql(f"update job_queue set status='{state}' where id='{old_job}'")
            assert rss_probe() == "", state + " historical job must block RSS"
            assert child_probe() == "", state + " historical job must block child"
        sql(f"update job_queue set status='done' where id='{old_job}'")
        sql(f"update daily_pipeline_runs set runner_lease_expires_at=now()+interval '1 hour' where id='{old}'")
        assert rss_probe() == "", "live historical RSS lease must block RSS"
        assert child_probe() == "", "live historical RSS lease must block child"
        sql(f"update daily_pipeline_runs set runner_lease_expires_at=null where id='{old}'")
        assert rss_probe() == "", "ambiguous lock without expiry fails closed"
        assert child_probe() == "", "ambiguous lock without expiry fails closed"
        sql(f"update daily_pipeline_runs set runner_lease_expires_at=now()-interval '5 days' where id='{old}'")

        # Review does not alter generation success counts or re-run finish.
        sql("alter table daily_pipeline_items drop constraint daily_pipeline_items_status_check")
        sql("alter table daily_pipeline_items add check (status in ('selected','queued','processing','done','failed','published','deleted'))")
        for reviewed in ['published', 'deleted']:
            result = sql(f"begin; update daily_pipeline_items set status='{reviewed}',article_id=null where run_id='{parent}'; select id from acquire_daily_correspondent_run('{parent}',gen_random_uuid()); rollback;")
            assert result, reviewed + " parent items permit followup with saved generation counts"

        with ThreadPoolExecutor(max_workers=2) as executor:
            claims = list(executor.map(lambda _: acquire(), range(2)))
        child = next(value for value in claims if value)
        assert sum(bool(value) for value in claims) == 1, claims
        assert sql("select count(*) from daily_pipeline_runs") == "4"
        assert acquire() == "", "duplicate/recovery trigger"
        assert sql("select id from acquire_daily_pipeline_run('2026-09-15',gen_random_uuid())") == "", "active correspondent blocks RSS"
        sql(f"update daily_pipeline_runs set runner_lease_expires_at=now()-interval '1 hour' where id='{child}'")
        assert rss_probe() == "", "interrupted correspondent remains fail-closed even with expired lease"
        sql(f"update daily_pipeline_runs set status='failed',runner_lease_expires_at=null where id='{child}'")
        assert acquire() == "", "failed correspondent is not automatically replayed"
        sql((ROOT / "supabase/migrations/20260914105738_daily_correspondent_collection_resume.sql").read_text())
        sql(f"update daily_pipeline_runs set completed_at=now(),runner_lock_token=null,error_message='collect 단계 실패: timeout' where id='{child}'")
        def resume():
            return sql(f"select id from resume_daily_correspondent_collection('{child}',gen_random_uuid())")
        assert resume() == "", "no saved correspondent rows"
        sql(f"insert into raw_articles(origin,ingestion_run_id) select 'rss',ingestion_run_id from daily_pipeline_runs where id='{child}'")
        assert resume() == "", "RSS rows cannot be salvaged"
        sql(f"insert into raw_articles(origin,ingestion_run_id) select 'correspondent',ingestion_run_id from daily_pipeline_runs where id='{child}'")
        sql(f"update job_queue set status='processing' where id='{old_job}'")
        assert resume() == "", "even old processing jobs block explicit resume"
        sql(f"update job_queue set status='done' where id='{old_job}'")
        sql(f"update daily_pipeline_runs set runner_lease_expires_at=now()+interval '1 hour' where id='{old}'")
        assert resume() == "", "active RSS blocks resume"
        sql(f"update daily_pipeline_runs set runner_lease_expires_at=now()-interval '5 days' where id='{old}'")
        sql(f"update daily_pipeline_runs set error_message='suggest 단계 실패: timeout' where id='{child}'")
        assert resume() == "", "Suggest failure must not repeat side effects"
        sql(f"update daily_pipeline_runs set error_message='collect 단계 실패: timeout' where id='{child}'")
        sql(f"insert into daily_pipeline_items(run_id,selection_order) values('{child}',1)")
        assert resume() == "", "existing child items block resume"
        sql(f"delete from daily_pipeline_items where run_id='{child}'")
        with ThreadPoolExecutor(max_workers=2) as executor:
            resumed = list(executor.map(lambda _: resume(), range(2)))
        assert resumed.count(child) == 1, resumed
        assert sql(f"select collect_result->>'inserted' from daily_pipeline_runs where id='{child}'") == "1"
        assert sql(f"select collect_result->>'partial' from daily_pipeline_runs where id='{child}'") == "true"
        assert resume() == "", "one-time explicit collection resume"
        assert rss_probe() == "", "resuming child blocks RSS"
        assert sql("select has_function_privilege('anon','resume_daily_correspondent_collection(uuid,uuid,integer)','execute')") == "f"
        sql(f"update daily_pipeline_runs set status='succeeded',runner_lock_token=null,runner_lease_expires_at=null where id='{child}'")
        assert sql("select id from acquire_daily_pipeline_run('2026-09-15',gen_random_uuid())"), "RSS can resume once no child work remains"
        print("PASS: migration, stale historical RSS, live/ambiguous lease, real pending/processing jobs, reviewed parent, notification gate, concurrent claim, recovery replay, interrupted correspondent")
    finally:
        subprocess.run(["docker", "stop", NAME], check=True, capture_output=True)


if __name__ == "__main__":
    main()
