#!/bin/bash
# Ship the committed HEAD to the server, install it, restart. Run from the
# repository root.
#
#   deploy/deploy.sh root@<host>
#   SSH_OPTS="-J <jump-host>" deploy/deploy.sh root@<host>
set -euo pipefail
HOST=${1:?usage: deploy/deploy.sh root@<host>}
read -r -a SSH_OPTS <<< "${SSH_OPTS:-}"
REV=$(git rev-parse --short HEAD)
[ -z "$(git status --porcelain)" ] || { echo "commit first: deploys ship HEAD" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive --format=tar.gz -o "$tmp/crowsnest.tgz" HEAD
scp -q "${SSH_OPTS[@]}" "$tmp/crowsnest.tgz" "$HOST:/tmp/crowsnest-$REV.tgz"

ssh "${SSH_OPTS[@]}" "$HOST" REV="$REV" bash -s <<'EOF'
set -euo pipefail
src=/root/crowsnest-src
rm -rf "$src" && mkdir -p "$src" && tar -xzf "/tmp/crowsnest-$REV.tgz" -C "$src"

# The app: root-owned and world-readable (the worker executes the bundled
# Claude Code binary from node_modules), not writable by the service.
new=/opt/crowsnest/app.new
rm -rf "$new" && cp -a "$src" "$new"
(cd "$new" && npm ci --omit=dev --no-audit --no-fund -q)
chmod -R a+rX "$new"
bash "$new/deploy/sandbox-setup.sh"
install -m 0755 "$new/deploy/as-worker" /opt/crowsnest/libexec/as-worker
install -m 0644 "$new/deploy/crowsnest.service" /etc/systemd/system/crowsnest.service
install -m 0644 "$new/deploy/crowsnest.nft" /etc/nftables.conf && nft -f /etc/nftables.conf
systemctl daemon-reload
rm -rf /opt/crowsnest/app.old
[ -d /opt/crowsnest/app ] && mv /opt/crowsnest/app /opt/crowsnest/app.old
mv "$new" /opt/crowsnest/app
echo "$REV" > /opt/crowsnest/app/REVISION

# Restart only what was running: a stopped service stays stopped. A restart
# mid-hunt is safe: the running stage resumes its saved session.
if systemctl is-active --quiet crowsnest.service; then
  systemctl restart crowsnest.service
  echo "deployed $REV and restarted"
else
  echo "deployed $REV (service is stopped; start it with: systemctl start crowsnest)"
fi
EOF
