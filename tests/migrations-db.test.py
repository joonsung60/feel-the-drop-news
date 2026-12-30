"""Replay the full migration chain in an offline, disposable PostgreSQL container."""
from pathlib import Path
import argparse
import subprocess
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase/migrations"
BOOTSTRAP = ROOT / "supabase/bootstrap"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--postgres", choices=["15", "17"], default="17")
    args = parser.parse_args()
    paths = sorted(MIGRATIONS.glob("*.sql"))
    versions = [p.name.split("_", 1)[0] for p in paths]
    assert len(versions) == len(set(versions)) >= 40
    assert {"20260825094055", "20261224033221", "20261230004422", "20261230020443"} <= set(versions)
    name = "ftd-replay-" + uuid.uuid4().hex

    def sql(text):
        result = subprocess.run(
            ["docker", "exec", "-i", name, "psql", "-X", "-h", "127.0.0.1",
             "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"],
            input=text, text=True, capture_output=True, timeout=60,
        )
        if result.returncode:
            raise RuntimeError(result.stderr)
        return result.stdout.strip()

    subprocess.run(["docker", "run", "--rm", "-d", "--network", "none", "--name", name,
                    "-e", "POSTGRES_HOST_AUTH_METHOD=trust", f"postgres:{args.postgres}"], check=True)
    try:
        for _ in range(150):
            try:
                sql("select 1")
                break
            except RuntimeError:
                time.sleep(.2)
        else:
            raise RuntimeError("PostgreSQL did not start")
        print(sql("show server_version"))
        # The historical tag test has text identifiers, so run it on its
        # original minimal fixture and roll back all DDL before blank replay.
        sql("""
            begin;
            create table public.articles (
                id text primary key, generation_key text, category text, genre text,
                published boolean default false
            );
            insert into public.articles(id, generation_key, category, genre)
            values ('existing-kpop', 'kpop:' || repeat('a', 64), '릴리즈', 'house');
        """ + (MIGRATIONS / "20260924060737_article_tags.sql").read_text()
            + "\n" + (ROOT / "tests/article-tags-migration.sql").read_text() + "\nrollback;")
        print("Passed article-tags-migration")
        # Only Supabase platform objects are simulated. No application tables
        # or functions are provided by the fixture.
        sql("""
            create role anon;
            create role authenticated;
            create role service_role bypassrls;
            create schema storage;
            create table storage.buckets (
                id text primary key, name text, public boolean,
                file_size_limit bigint, allowed_mime_types text[]
            );
            create table storage.objects (id uuid default gen_random_uuid(), bucket_id text);
            alter table storage.objects enable row level security;
        """)
        for path in [BOOTSTRAP / "legacy-schema.sql", *paths, BOOTSTRAP / "finalize.sql"]:
            try:
                sql("begin;\n" + path.read_text() + "\ncommit;")
            except RuntimeError as exc:
                raise RuntimeError(path.name) from exc
        print(f"Replayed {len(paths)} migrations")
        sql("""
            do $$
            begin
              assert not exists (select from pg_tables where schemaname='public' and not rowsecurity);
              assert (select public from storage.buckets where id='image-sources');
              assert (select not public from storage.buckets where id='press-assets');
              assert not has_table_privilege('anon', 'public.suggested_clusters', 'DELETE');
              assert has_function_privilege('service_role','public.apply_telegram_batch(jsonb,jsonb)','EXECUTE');
              assert not has_function_privilege('anon','public.apply_telegram_batch(jsonb,jsonb)','EXECUTE');
            end $$;
            begin;
            set local role service_role;
            insert into public.rss_sources(name, url) values ('fixture', 'https://example.invalid/');
            set local role anon;
            select count(id) from public.rss_sources where is_active;
            rollback;
        """)
        for fixture in ["article-data-api-access", "daily-manual", "daily-interruption", "published-cover-access"]:
            sql((ROOT / "tests" / (fixture + ".integration.sql")).read_text())
            print(f"Passed {fixture}")
    finally:
        subprocess.run(["docker", "stop", name], check=True, capture_output=True)


if __name__ == "__main__":
    main()
