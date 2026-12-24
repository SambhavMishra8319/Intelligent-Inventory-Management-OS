#!/usr/bin/env bash
# CI only: proves a backup can be restored. Backs up the database the tests just filled, rebuilds an empty one from the
# migrations, restores, compares every table, then signs in as a restored Owner. Everything is on this runner.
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

node scripts/backup.ts create "$dir/before" --local
before=$(ls "$dir"/before/*.backup)

echo "A database in use must be refused:"
if node scripts/backup.ts restore "$before" --local 2> "$dir/refused.txt"; then echo "::error::Restore overwrote a database in use"; exit 1; fi
cat "$dir/refused.txt"
grep -q "already has shops or users" "$dir/refused.txt"

npx supabase db reset --local --no-seed
start=$SECONDS
node scripts/backup.ts restore "$before" --local
echo "Restore took $((SECONDS - start)) s"

node scripts/backup.ts create "$dir/after" --local
node scripts/backup.ts compare "$before" "$dir"/after/*.backup
node .github/scripts/restored-check.mjs
