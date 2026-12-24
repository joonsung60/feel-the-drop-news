create table public.press_message_delivery (
  message_id text primary key,
  thread_id text not null,
  source_id uuid references public.text_sources(id) on delete set null,
  article_id uuid references public.articles(id) on delete set null,
  telegram_sent jsonb not null default '{}'::jsonb,
  telegram_completed_at timestamptz,
  labels_done_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);

alter table public.press_message_delivery enable row level security;
revoke all on public.press_message_delivery from public, anon, authenticated;
grant select, insert, update on public.press_message_delivery to service_role;
