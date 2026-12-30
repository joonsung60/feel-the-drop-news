"""Isolated PostgreSQL 15 migration/transaction test; no production credentials."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import subprocess
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
NAME = "codex-press-pg-" + uuid.uuid4().hex[:10]


def sql(command):
    result = subprocess.run(
        ["docker", "exec", "-i", NAME, "psql", "-h", "127.0.0.1", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"],
        input=command, text=True, capture_output=True,
    )
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


def fails(command):
    try:
        sql(command)
    except RuntimeError:
        return
    raise AssertionError("Expected SQL rejection")


def main():
    subprocess.run(["docker", "run", "--rm", "-d", "--network", "none", "--name", NAME,
                    "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "postgres:15"], check=True, capture_output=True)
    try:
        for _ in range(100):
            try:
                sql("select 1")
                break
            except RuntimeError:
                time.sleep(.2)
        else:
            raise RuntimeError("PostgreSQL did not start")
        sql("""
        create role anon; create role authenticated; create role service_role bypassrls;
        create schema storage;
        create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint);
        create table storage.objects(id uuid default gen_random_uuid(),bucket_id text);
        alter table storage.objects enable row level security;
        grant usage on schema storage to anon,authenticated,service_role;
        grant select on storage.objects to anon,authenticated,service_role;
        create policy existing_policy on storage.objects for select to anon using (true);
        create table public.articles(
          id uuid primary key default gen_random_uuid(), title text, content text, content_blocks jsonb,
          slug text unique, category text, genre text, tags text[], cluster_id uuid,
          image_url text, cover_image_mode text, cover_image_path text, show_cover_in_article boolean,
          generation_key text unique, published boolean default false, published_at timestamptz,
          created_at timestamptz default now(), updated_at timestamptz
        );
        create table public.job_queue(
          id uuid primary key default gen_random_uuid(),job_type text,status text,lock_token uuid,
          lease_expires_at timestamptz,attempt_count int default 0,updated_at timestamptz default now(),
          idempotency_key text unique,created_at timestamptz default now()
        );
        grant select,insert,update,delete on public.articles,public.job_queue to service_role;
        """)
        for name in [
            "20260527000000_text_sources.sql", "20260529000000_text_sources_mode.sql",
            "20260617042130_enable_rls_text_sources.sql", "20260825094055_primary_hero_pin.sql",
            "20260825145032_feature_collection_homepage_placements.sql", "20261221024242_press_release.sql",
            "20261221040650_press_editor_publication.sql",
            "20261224033221_telegram_article_edit.sql",
            "20261224035205_press_message_delivery.sql",
            "20261230004422_telegram_press_credit.sql",
            "20261230020443_telegram_batch.sql",
        ]:
            sql((ROOT / "supabase/migrations" / name).read_text())
        sql("insert into storage.objects(bucket_id) values('press-assets'),('public-images')")
        assert sql("set role anon; select count(*) from storage.objects;") == "1"
        fails("set role anon; select * from text_sources;")
        fails("set role anon; select * from press_message_delivery;")
        fails("set role authenticated; select * from press_message_delivery;")
        assert sql("set role service_role; insert into press_message_delivery(message_id,thread_id) values ('m1','t1') returning message_id") == "m1"
        fails("set role service_role; insert into press_message_delivery(message_id,thread_id) values ('m1','t1')")
        source = sql("""set role service_role; insert into text_sources(raw_text,external_key,press_metadata)
          values('fixture','gmail:press:thread','{"messageIds":["m1"],"errors":[]}')
          returning id;""")
        fails("insert into text_sources(raw_text,external_key) values('duplicate','gmail:press:thread')")
        payload = {
            "title": "보도자료 기사 제목", "content": "원고", "content_blocks": {"version": 1, "blocks": []},
            "slug": "press-fixture", "category": "뉴스", "genre": "edm", "tags": ["kpop"],
            "cover_image_mode": "none", "show_cover_in_article": False,
            "embargo_until": "2099-01-01T00:00:00Z",
            "press_review": {"provider": "", "coverCredit": "", "embargoKnown": False, "rightsConfirmed": False},
            "source_message_ids": ["m1"],
        }
        insert = f"set role service_role; select save_press_draft('{source}', '{json.dumps(payload)}');"
        with ThreadPoolExecutor(max_workers=2) as executor:
            article_ids = list(executor.map(lambda _: sql(insert), range(2)))
        article = article_ids[0]
        assert article and article_ids == [article, article]
        assert sql("select count(*) from articles") == "1"
        sql(f"update articles set title='Editor revised' where id='{article}'")
        assert sql(insert) == article
        assert sql(f"select title from articles where id='{article}'") == "Editor revised"
        fails(f"update articles set published=true where id='{article}'")
        claim = str(uuid.uuid4())
        assert sql(f"set role service_role; select claim_press_publication('{article}',null,'{claim}')") == "t"
        assert sql(f"select claim_press_publication('{article}',null,gen_random_uuid())") == "f"
        publish = f"set role service_role; select publish_press_article('{article}',null,'{claim}','approved','{{\"version\":1,\"blocks\":[]}}',null,null,true)"
        fails(publish.replace(claim, str(uuid.uuid4())))
        fails(f"set role service_role; select publish_press_article('{article}',null,'{claim}','https://press.invalid/private','{{}}',null,null,true)")
        assert sql(publish) == article
        assert sql(f"select published,press_deploy_pending from articles where id='{article}'") == "t|t"
        assert sql(f"select press_review->>'provider',press_review->>'rightsConfirmed',press_review->>'embargoKnown',embargo_until > now() from articles where id='{article}'") == "|false|false|t"
        assert sql(f"select count(*) from article_features where article_id='{article}'") == "1"
        sql((ROOT / "tests/telegram-press-edit.integration.sql").read_text())
        with ThreadPoolExecutor(max_workers=2) as executor:
            deploy_claims = list(executor.map(lambda _: sql(f"select claim_press_deploy('{article}')"), range(2)))
        assert sum(bool(value) for value in deploy_claims) == 1
        fails(publish)
        sql(f"update articles set published=false where id='{article}'; delete from articles where id='{article}';")
        assert sql(insert) == "", "Deleted draft must remain consumed"
        assert sql("select count(*) from articles") == "0"
        # An unrelated legacy article and queued job remain functional.
        sql("insert into articles(title,published) values('ordinary',true)")
        sql("insert into job_queue(job_type,status,idempotency_key,created_at) values('press','pending','press:one',now()-interval '1 day'),('rss','pending',null,now())")
        fails("insert into job_queue(job_type,status,idempotency_key) values('press','pending','press:one')")
        assert sql("select job_type from claim_pending_job(gen_random_uuid(),900)") == "rss"
        assert sql("select job_type from claim_pending_job(gen_random_uuid(),900)") == "press"
        print("Press DB integration passed (dedup, editor preservation, editorial approval without metadata gates, private RLS, feature, deletion, job priority)")
    finally:
        subprocess.run(["docker", "stop", NAME], check=False, capture_output=True)


if __name__ == "__main__":
    main()
