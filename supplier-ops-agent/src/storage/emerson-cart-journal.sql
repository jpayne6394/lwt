-- Apply once to the private supplier worker DB before enabling the journal.
-- This worker serves a single configured Emerson account.
create schema if not exists supplier_ops_private;
revoke all on schema supplier_ops_private from public;
create table if not exists supplier_ops_private.emerson_cart_runs (
  kind text not null check (kind in ('test', 'prepare')),
  id uuid not null,
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'running',
  reason text check (reason ~ '^[a-z_]{1,60}$'),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  reconciled_at timestamptz,
  primary key (kind,id),
  check ((status='running')=(finished_at is null)),
  check (status='running' or
    (kind='prepare' and status in ('prepared','blocked','unknown')) or
    (kind='test' and status in ('passed','existing_cart','not_added','cleanup_unverified',
      'removed_cart_changed','auth_required','credentials_rejected','login_confirmation_missing',
      'mfa_required','challenge_required','unavailable'))),
  check (reconciled_at is null or status in ('running','unknown','cleanup_unverified'))
);
revoke all on supplier_ops_private.emerson_cart_runs from public;
-- A worker crash or lost response must never silently authorize a second mutation.
create unique index if not exists emerson_one_unresolved_operation
  on supplier_ops_private.emerson_cart_runs ((1))
  where status in ('running','unknown','cleanup_unverified') and reconciled_at is null;
