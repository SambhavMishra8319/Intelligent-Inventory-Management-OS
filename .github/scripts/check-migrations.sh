#!/usr/bin/env bash
# CI only: the runner's database must have been built from empty with exactly the migrations in the repository.
set -euo pipefail
container="supabase_db_$(node -e 'const t=require("fs").readFileSync("supabase/config.jsonc","utf8");console.log(/"project_id"\s*:\s*"([^"]+)"/.exec(t)[1])')"
expected=$(ls supabase/migrations/*.sql | wc -l)
latest=$(ls supabase/migrations/*.sql | sort | tail -1 | xargs basename | cut -d_ -f1)
read -r applied max < <(docker exec "$container" psql -U postgres -At -F ' ' -c \
  "select count(*), max(version) from supabase_migrations.schema_migrations")
echo "Migrations in repository: $expected (latest $latest). Applied to the CI database: $applied (latest $max)."
if [ "$applied" != "$expected" ] || [ "$max" != "$latest" ]; then
  echo "::error title=Migrations::The CI database has $applied migrations (latest $max); the repository has $expected (latest $latest)."
  exit 1
fi
