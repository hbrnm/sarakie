-- Append-only revisions for refreshed daily scanner digests.
-- The original scan_digests row remains the first digest claim for each day.
create table public.scan_digest_revisions (
  id bigint generated always as identity primary key,
  scan_date date not null,
  analysis_run_id uuid not null references public.analysis_runs (id),
  text text not null check (length(text) between 1 and 20000),
  created_at timestamptz not null default now()
);
create index scan_digest_revisions_latest_idx
  on public.scan_digest_revisions (scan_date desc, created_at desc, id desc);

create trigger scan_digest_revisions_append_only
  before update or delete on public.scan_digest_revisions
  for each row execute function public.fvis_forbid_mutation();
create trigger scan_digest_revisions_no_truncate
  before truncate on public.scan_digest_revisions
  for each statement execute function public.fvis_forbid_mutation();

alter table public.scan_digest_revisions enable row level security;
revoke all on table public.scan_digest_revisions from anon, authenticated;
