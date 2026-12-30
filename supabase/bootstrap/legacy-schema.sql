-- Fresh projects only, BEFORE the first recorded migration. These seven
-- relations and the image bucket predate the Supabase migration ledger.
-- Run in one transaction with ON_ERROR_STOP, using Supabase roles + Storage.
-- No IF NOT EXISTS: fail closed on an existing project.
create table public.rss_sources (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  url text not null,
  is_active boolean default true,
  last_fetched_at timestamptz
);

create table public.raw_articles (
  id uuid primary key default gen_random_uuid(),
  source_id uuid references public.rss_sources(id),
  title text not null,
  content text,
  url text not null unique,
  image_url text,
  author text,
  published_at timestamptz,
  fetched_at timestamptz default now(),
  is_used boolean default false,
  embed_url text
);

create table public.article_clusters (
  id uuid primary key default gen_random_uuid(),
  topic text not null,
  keywords text[],
  created_at timestamptz default now(),
  is_processed boolean default false
);

create table public.cluster_articles (
  cluster_id uuid references public.article_clusters(id),
  raw_article_id uuid references public.raw_articles(id),
  primary key (cluster_id, raw_article_id)
);

create table public.suggested_clusters (
  id uuid primary key default gen_random_uuid(),
  topic text not null,
  keywords text[],
  article_ids text[],
  cohesion_score double precision,
  status text default 'pending',
  cluster_id uuid references public.article_clusters(id),
  created_at timestamptz default now()
);

create table public.articles (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  content text not null,
  embed_url text,
  source_platform text,
  created_at timestamptz default now(),
  published boolean default false,
  cluster_id uuid references public.article_clusters(id),
  published_at timestamptz,
  slug text,
  category text,
  genre text,
  tags text[],
  updated_at timestamptz,
  image_url text
);
create unique index articles_slug_unique on public.articles (slug) where slug is not null;

create table public.image_sources (
  id uuid primary key default gen_random_uuid(),
  image_url text not null,
  image_path text,
  source_memo text,
  source_date date,
  extracted_text text,
  generated_article_id uuid references public.articles(id) on delete set null,
  status text not null default 'analyzed',
  created_at timestamptz default now()
);

alter table public.rss_sources enable row level security;
alter table public.raw_articles enable row level security;
alter table public.article_clusters enable row level security;
alter table public.cluster_articles enable row level security;
alter table public.suggested_clusters enable row level security;
alter table public.articles enable row level security;
alter table public.image_sources enable row level security;

revoke all privileges on public.rss_sources, public.raw_articles,
  public.article_clusters, public.cluster_articles, public.suggested_clusters,
  public.articles, public.image_sources from public, anon, authenticated;
grant select, insert, update, delete on public.rss_sources, public.raw_articles,
  public.article_clusters, public.cluster_articles, public.suggested_clusters,
  public.articles, public.image_sources to service_role;

-- The admin counter only uses these columns. Article reads are enabled
-- separately by 20261020162648 after the earlier tables exist.
grant select (id, is_active) on public.rss_sources to anon;
create policy rss_active_count on public.rss_sources
  for select to anon using (is_active is true);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('image-sources', 'image-sources', true, 10485760,
        array['image/jpeg', 'image/png', 'image/webp']::text[]);
