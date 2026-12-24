#!/usr/bin/env bash
# CI only: proves a backup can be restored. Backs up the database the tests just filled, rebuilds an empty one from the
# migrations, restores, compares every table, restores the photos, then signs in as a restored Owner. All on this runner.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = "true" ] || { echo "This erases the local database: GitHub Actions only."; exit 1; }
export BACKUP_PASSPHRASE="rehearsal-only-$RANDOM$RANDOM$RANDOM"
dir="$RUNNER_TEMP/backups"
mkdir -p "$dir"

# Show the end of the output as an annotation on failure (test data only; the passphrase is never printed).
exec > >(tee "$dir/log.txt") 2>&1
report() {
  sleep 1
  echo "::error title=Restore rehearsal, line $1::$(tail -c 3000 "$dir/log.txt" | sed -e 's/%/%25/g' -e 's/\r//g' | awk 'BEGIN{ORS="%0A"}{print}')"
  sleep 1
}
trap 'report $LINENO' ERR

export BACKUP_API_URL="$NEXT_PUBLIC_SUPABASE_URL" BACKUP_SECRET_KEY="$SUPABASE_SECRET_KEY"
node .github/scripts/photo-check.mjs put "$dir/photo-names.json"

node scripts/backup.ts create "$dir/before" --local
before=$(ls "$dir"/before/*.backup)
node scripts/backup.ts verify "$before"

echo "A database in use must be refused:"
if node scripts/backup.ts restore "$before" --local 2> "$dir/refused.txt"; then echo "::error::Restore overwrote a database in use"; exit 1; fi
cat "$dir/refused.txt"
grep -q "already has shops or users" "$dir/refused.txt"

npx supabase db reset --local --no-seed
storage=$(docker ps --format '{{.Names}}' | grep '^supabase_storage_')
docker exec "$storage" sh -c 'rm -rf /mnt/*'          # a new project has no photo files either
start=$SECONDS
node scripts/backup.ts restore "$before" --local
echo "Restore took $((SECONDS - start)) s"

node scripts/backup.ts create "$dir/after" --local --no-photos
node scripts/backup.ts compare "$before" "$dir"/after/*.backup

node .github/scripts/photo-check.mjs missing "$dir/photo-names.json"
node scripts/backup.ts restore-photos "$before"
node scripts/backup.ts restore-photos "$before"       # safe to repeat
node .github/scripts/photo-check.mjs same "$dir/photo-names.json"
node .github/scripts/restored-check.mjs
