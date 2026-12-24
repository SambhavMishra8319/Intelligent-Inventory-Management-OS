#!/usr/bin/env bash
# CI only: proves a backup can be restored. Backs up the database the tests just filled, rebuilds an empty one from the
# migrations, restores, compares every table, then signs in as a restored Owner. Everything is on this runner.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = "true" ] || { echo "This erases the local database: GitHub Actions only."; exit 1; }
export BACKUP_PASSPHRASE="rehearsal-only-$RANDOM$RANDOM$RANDOM"
dir="$RUNNER_TEMP/backups"

node scripts/backup.ts create "$dir/before" --local
before=$(ls "$dir"/before/*.backup)

echo "A database in use must be refused:"
if node scripts/backup.ts restore "$before" --local 2> "$dir/refused.txt"; then echo "::error::Restore overwrote a database in use"; exit 1; fi
grep "already has shops or users" "$dir/refused.txt"

npx supabase db reset --local --no-seed
start=$SECONDS
node scripts/backup.ts restore "$before" --local
echo "Restore took $((SECONDS - start)) s"

node scripts/backup.ts create "$dir/after" --local
node scripts/backup.ts compare "$before" "$dir"/after/*.backup
node .github/scripts/restored-check.mjs
