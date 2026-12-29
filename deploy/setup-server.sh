#!/bin/bash
# Prepares a new Ubuntu server for the CRM. Run once as root. Holds no passwords.
# Usage: setup-server.sh <folder that holds the other files of deploy/>
set -euo pipefail
from="${1:-$(dirname "$0")}"
export DEBIAN_FRONTEND=noninteractive

# Spare memory for busy moments, such as a large Excel import.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

apt-get update -q
apt-get install -yq curl gnupg ca-certificates unattended-upgrades debian-keyring debian-archive-keyring apt-transport-https
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | gpg --batch --yes --dearmor -o /usr/share/keyrings/mongodb-8.gpg
echo "deb [signed-by=/usr/share/keyrings/mongodb-8.gpg] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" > /etc/apt/sources.list.d/mongodb-8.list
apt-get update -q
apt-get install -yq nodejs caddy mongodb-database-tools

id crmorbit >/dev/null 2>&1 || useradd --create-home --home-dir /opt/crmorbit --shell /bin/bash crmorbit
install -d -o crmorbit -g crmorbit -m 750 /opt/crmorbit /opt/crmorbit/releases /opt/crmorbit/shared /opt/crmorbit/shared/recordings
install -d -o crmorbit -g crmorbit -m 700 /opt/crmorbit/.ssh
install -m 755 "$from/release.sh" /usr/local/bin/crmorbit-release
install -m 755 "$from/backup.sh" /usr/local/bin/crmorbit-backup
install -m 644 "$from/crmorbit.service" "$from/crmorbit-backup.service" "$from/crmorbit-backup.timer" /etc/systemd/system/
install -m 644 "$from/Caddyfile" /etc/caddy/Caddyfile
install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironmentFile=/etc/caddy/crmorbit.env\n' > /etc/systemd/system/caddy.service.d/crmorbit.conf

# The deploy key may restart the CRM and nothing else.
echo 'crmorbit ALL=(root) NOPASSWD: /usr/bin/systemctl restart crmorbit' > /etc/sudoers.d/crmorbit
chmod 440 /etc/sudoers.d/crmorbit
systemctl daemon-reload
systemctl enable crmorbit
echo "Server is ready"
