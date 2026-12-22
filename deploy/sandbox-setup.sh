#!/bin/bash
# What deploy/as-worker's hunt sandboxes need on the host. Run as root, by
# provision.sh and on every deploy. Idempotent.
set -euo pipefail

command -v bwrap >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -yq bubblewrap

# Each hunt's checkout, home and tmp, and the cache they share. The worker
# writes, the service reads through the group (the setgid bit keeps it).
install -d -o crowsnest-worker -g crowsnest-work -m 2750 \
  /srv/crowsnest /srv/crowsnest/work /srv/crowsnest/homes /srv/crowsnest/tmp /srv/crowsnest/cache
