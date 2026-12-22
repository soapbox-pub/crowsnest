#!/bin/bash
# Provision a fresh Ubuntu 24.04 host (an unprivileged Proxmox LXC with
# nesting=1) for Crowsnest. Idempotent: safe to re-run.
#
#   scp -r deploy root@<host>:/root/ && ssh root@<host> bash /root/deploy/provision.sh
#
# Every download is pinned and checked against the hash its publisher lists.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

NODE_VERSION=22.23.1 # Armada's .nvmrc; most other repositories are happy with it too
GO_VERSION=1.27.5 GO_SHA256=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
BUN_VERSION=1.5.0 BUN_SHA256=a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e
DENO_VERSION=2.9.10 DENO_SHA256=8ce63c0f2940d01c56d01c24669876398f2308ace98791f0648e882e09cb2b63
OSV_VERSION=2.8.1 OSV_SHA256=57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f

apt-get update -q
apt-get -yq upgrade
apt-get install -yq build-essential pkg-config git curl ca-certificates jq unzip xz-utils \
  python3 python3-venv python3-pip libssl-dev libsqlite3-dev clang cmake protobuf-compiler \
  unattended-upgrades sudo nftables bubblewrap

fetch() { # url sha256 dest
  curl -fsSL "$1" -o "$3"
  echo "$2  $3" | sha256sum -c - >/dev/null
}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# ── Node, verified against nodejs.org's published checksums ─────────────────
if [ "$(node --version 2>/dev/null)" != "v$NODE_VERSION" ]; then
  tarball="node-v$NODE_VERSION-linux-x64.tar.xz"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$tarball" -o "$tmp/$tarball"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  (cd "$tmp" && grep " $tarball\$" SHASUMS256.txt | sha256sum -c -)
  tar -xJf "$tmp/$tarball" -C /usr/local --strip-components=1 --no-same-owner
fi

# ── Go ─────────────────────────────────────────────────────────────────────
if [ "$(/usr/local/go/bin/go version 2>/dev/null | cut -d' ' -f3)" != "go$GO_VERSION" ]; then
  fetch "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz" "$GO_SHA256" "$tmp/go.tgz"
  rm -rf /usr/local/go && tar -xzf "$tmp/go.tgz" -C /usr/local --no-same-owner
fi

# ── Bun, Deno, osv-scanner ─────────────────────────────────────────────────
if [ "$(bun --version 2>/dev/null)" != "$BUN_VERSION" ]; then
  fetch "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip" "$BUN_SHA256" "$tmp/bun.zip"
  unzip -oq "$tmp/bun.zip" -d "$tmp" && install -m 0755 "$tmp/bun-linux-x64/bun" /usr/local/bin/bun
fi
if ! deno --version 2>/dev/null | grep -q "deno $DENO_VERSION "; then
  fetch "https://github.com/denoland/deno/releases/download/v$DENO_VERSION/deno-x86_64-unknown-linux-gnu.zip" "$DENO_SHA256" "$tmp/deno.zip"
  unzip -oq "$tmp/deno.zip" -d "$tmp" && install -m 0755 "$tmp/deno" /usr/local/bin/deno
fi
if ! osv-scanner --version 2>/dev/null | grep -q "$OSV_VERSION"; then
  fetch "https://github.com/google/osv-scanner/releases/download/v$OSV_VERSION/osv-scanner_linux_amd64" "$OSV_SHA256" "$tmp/osv-scanner"
  install -m 0755 "$tmp/osv-scanner" /usr/local/bin/osv-scanner
fi

# ── Rust, shared read-only: agents get their own CARGO_HOME (see as-worker) ──
if [ ! -x /opt/rust/cargo/bin/cargo ]; then
  curl -fsSL https://sh.rustup.rs -o "$tmp/rustup.sh"
  RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo sh "$tmp/rustup.sh" -y --no-modify-path --profile minimal --default-toolchain stable -c clippy -c rustfmt
fi
RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo /opt/rust/cargo/bin/rustup update stable -q || true
chmod -R a+rX /opt/rust

# ── ngit (and git-remote-nostr), hash-pinned by its installer ──────────────
if ! command -v ngit >/dev/null; then
  bash /root/deploy/ngit-install.sh --standalone --install-dir /usr/local/bin
fi

# ── Users ──────────────────────────────────────────────────────────────────
# crowsnest         runs the service; holds the nsec and the Claude token.
# crowsnest-worker  runs the Opus agents; holds nothing worth stealing.
getent group crowsnest-work >/dev/null || groupadd --system crowsnest-work
id crowsnest >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/crowsnest --shell /bin/bash crowsnest
id crowsnest-worker >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/crowsnest-worker --shell /bin/bash -g crowsnest-work crowsnest-worker
usermod -aG crowsnest-work crowsnest

# The service home is traversable (workers clone the mirrors from it) but
# its secrets and state are not.
chmod 0751 /var/lib/crowsnest
install -d -o crowsnest -g crowsnest -m 0700 /var/lib/crowsnest/secrets /var/lib/crowsnest/state /var/lib/crowsnest/publish /var/lib/crowsnest/agent
install -d -o crowsnest -g crowsnest -m 0755 /var/lib/crowsnest/repos
chmod 0750 /var/lib/crowsnest-worker
bash /root/deploy/sandbox-setup.sh

install -d -o root -g crowsnest -m 0750 /etc/crowsnest
touch /etc/crowsnest/env
chown root:crowsnest /etc/crowsnest/env && chmod 0640 /etc/crowsnest/env

install -d -m 0755 /opt/crowsnest /opt/crowsnest/libexec
install -m 0755 /root/deploy/as-worker /opt/crowsnest/libexec/as-worker

cat > /etc/sudoers.d/crowsnest <<'EOF'
# The service starts agents and their tooling as the unprivileged worker,
# always through as-worker, which resets the environment and puts every
# command in its hunt's sandbox.
crowsnest ALL=(crowsnest-worker) NOPASSWD: /opt/crowsnest/libexec/as-worker
EOF
chmod 0440 /etc/sudoers.d/crowsnest
visudo -cf /etc/sudoers.d/crowsnest

# No safe.directory for the service: git's ownership check is what stops it
# running a worker-owned repository's config. Worker branches reach it as bundles.
sudo -u crowsnest git config --global --unset-all safe.directory || true
sudo -u crowsnest git config --global user.name Crowsnest
sudo -u crowsnest git config --global user.email crowsnest@nostr.invalid

# ── Keep the worker off the LAN ─────────────────────────────────────────────
install -m 0644 /root/deploy/crowsnest.nft /etc/nftables.conf
systemctl enable --now nftables
nft -f /etc/nftables.conf

# ── Service ────────────────────────────────────────────────────────────────
install -m 0644 /root/deploy/crowsnest.service /etc/systemd/system/crowsnest.service
systemctl daemon-reload
systemctl enable crowsnest.service

echo "provisioned"
