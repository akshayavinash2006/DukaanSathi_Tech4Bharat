#!/usr/bin/env bash
# Applies every Supabase migration, in order, to an empty Postgres, then applies them all a
# second time. Fails on any SQL error, so a broken or non-re-runnable migration fails CI
# instead of failing halfway through in the Supabase SQL editor.
#
# Needs psql and a database URL: DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
set -euo pipefail
: "${DATABASE_URL:?Set DATABASE_URL}"
cd "$(dirname "$0")/.."

PSQL=(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --quiet --no-psqlrc)

# The parts of a Supabase project the migrations rely on but plain Postgres lacks.
"${PSQL[@]}" <<'SQL'
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text not null, public boolean default false);
SQL

shopt -s nullglob
files=(supabase/migrations/*.sql)
[ ${#files[@]} -gt 0 ] || { echo "No migrations found"; exit 1; }

for pass in 1 2; do
  echo "== Pass $pass"
  for f in "${files[@]}"; do
    echo "   $f"
    "${PSQL[@]}" -f "$f"
  done
done
echo "All ${#files[@]} migrations apply cleanly and re-run safely."
