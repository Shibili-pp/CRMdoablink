#!/bin/bash
# Sends a copy of the database to the private backup storage. Runs every night.
set -euo pipefail
# MONGODB_URI, BACKUP_BUCKET and BACKUP_REGION come from the service file.
# The storage accepts files from this server's address only, and does not let anyone read them without an AWS login.
file="$(mktemp)"; config="$(mktemp)"
trap 'rm -f "$file" "$config"' EXIT
# In a file, so the password does not show in the list of running programs.
printf 'uri: "%s"\n' "$MONGODB_URI" > "$config"
mongodump --config "$config" --archive="$file" --gzip --quiet
name="database/$(date -u +%Y-%m-%d-%H%M).archive.gz"
curl -fsS --retry 3 -T "$file" "https://$BACKUP_BUCKET.s3.$BACKUP_REGION.amazonaws.com/$name"
echo "Saved $name ($(stat -c %s "$file") bytes)"
