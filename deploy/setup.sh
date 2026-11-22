#!/usr/bin/env bash
# Trade Pro provisioner for Ubuntu 22.04 / 24.04 (Oracle Always Free). Idempotent and non-interactive:
# run it any number of times; it converges the server to the same state and keeps settings, password and data.
#
#   Two-server mode (servers built by `npm run infra`): run by the deploy receiver, never by hand:
#       bash deploy/setup.sh --release <sha256>
#     Reads /etc/tradepro/node (written by cloud-init) for this server's letter, its own name, the other
#     server's name and the public name.
#   One server (manual install, the original path):
#       sudo bash deploy/setup.sh --domain mytrades.duckdns.org
#
# The only thing it never does is choose the password. On a new two-server pair the password arrives from the
# primary with the first copy of the data; on a single server it prints the one command you run.
set -euo pipefail

APP=/opt/tradepro
ENVF=/etc/tradepro.env
NODEF=/etc/tradepro/node
TOKF=/etc/tradepro-duckdns.token
NODE_MAJOR=24
say()  { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31mXX %s\033[0m\n' "$*" >&2; exit 1; }

RELEASE=""; DOMAIN_ARG=""
while (($#)); do
  case "$1" in
    --release) RELEASE="${2:-}"; shift 2 ;;
    --domain)  DOMAIN_ARG="${2:-}"; shift 2 ;;
    *) die "unknown option $1 (use --release <id> or --domain <name>)" ;;
  esac
done
[[ $EUID -eq 0 ]] || die "Run it as root:  sudo bash deploy/setup.sh --domain <name>"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ -f "$SRC/dist/index.html" && -f "$SRC/server/index.ts" ]] || die "Run this from an unpacked release (dist/ or server/ is missing)."
. /etc/os-release
[[ "${ID:-}" == ubuntu || "${ID_LIKE:-}" == *ubuntu* || "${ID:-}" == debian ]] || warn "Tested on Ubuntu; ${PRETTY_NAME:-this system} may need changes."
clean() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -e 's#^https\?://##' -e 's#/.*$##'; }
is_name() { [[ "$1" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]]; }

# ── 1. Settings: from the node file (two servers) or --domain / the existing settings (one server) ─────
envget() { [[ -f $ENVF ]] && sed -n "s#^$1=##p" "$ENVF" | tail -n1 || true; }
NODE=""; NODE_NAME=""; PEER_NAME=""; PUBLIC=""
if [[ -f $NODEF ]]; then
  # shellcheck disable=SC1090
  . "$NODEF"
  NODE="${TRADEPRO_NODE:-}"; NODE_NAME="$(clean "${TRADEPRO_NODE_NAME:-}")"; PEER_NAME="$(clean "${TRADEPRO_PEER_NAME:-}")"; PUBLIC="$(clean "${TRADEPRO_PUBLIC_NAME:-}")"
  [[ "$NODE" =~ ^[ab]$ ]] && is_name "$NODE_NAME" && is_name "$PUBLIC" || die "$NODEF is incomplete (needs TRADEPRO_NODE, TRADEPRO_NODE_NAME, TRADEPRO_PUBLIC_NAME)."
  [[ -z "$PEER_NAME" ]] || is_name "$PEER_NAME" || die "TRADEPRO_PEER_NAME in $NODEF is not a name"
else
  PUBLIC="$(clean "${DOMAIN_ARG:-$(envget TRADEPRO_PUBLIC_URL | cut -d, -f1)}")"
  is_name "$PUBLIC" || die "Give the web address:  sudo bash deploy/setup.sh --domain mytrades.duckdns.org  (create one at duckdns.org first, docs/DEPLOY.md)."
fi
TWO=0; [[ -n "$NODE" && -n "$PEER_NAME" ]] && TWO=1
TOKEN=""; [[ -s $TOKF ]] && TOKEN="$(tail -n1 "$TOKF" | tr -d '[:space:]')"
echo "Public name: $PUBLIC${NODE:+ · this server: $NODE ($NODE_NAME)}${PEER_NAME:+ · other server: $PEER_NAME}${RELEASE:+ · release ${RELEASE:0:12}}"

# ── 2. Swap (cloud-init adds it on new servers; older ones get it here) ───────────────────────────────
if ! swapon --show --noheadings | grep -q .; then
  say "Adding a 1 GB swap file"
  fallocate -l 1G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
  chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# ── 3. Packages: Node.js, Caddy (with the DuckDNS DNS plugin), and the OCI CLI for fencing ────────────
export DEBIAN_FRONTEND=noninteractive
need=(curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https fail2ban)
((TWO)) && need+=(python3-venv)
missing=(); for p in "${need[@]}"; do dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p"); done
if ((${#missing[@]})); then say "Installing ${missing[*]}"; apt-get update -qq; apt-get install -y -qq "${missing[@]}" >/dev/null; fi
have_major=0
command -v node >/dev/null && have_major="$(node -p 'process.versions.node.split(".")[0]')"
if (( have_major < 20 )); then
  say "Installing Node.js $NODE_MAJOR"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
if ! dpkg -s caddy >/dev/null 2>&1; then
  say "Installing Caddy (HTTPS)"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi
# Both servers need certificates for the public name, but it points at only one of them at a time, so the
# certificate is proven through DuckDNS (DNS challenge) instead of over HTTP. That needs Caddy built with the
# caddy-dns/duckdns plugin, from Caddy's own download service. Kept at /usr/local/bin/caddy-tradepro.
CADDY=/usr/bin/caddy
if [[ "$PUBLIC" == *.duckdns.org && -n "$TOKEN" ]]; then
  CADDY=/usr/local/bin/caddy-tradepro
  if ! [[ -x $CADDY ]] || ! $CADDY list-modules 2>/dev/null | grep -q '^dns.providers.duckdns'; then
    say "Downloading Caddy with the DuckDNS plugin"
    arch="$(dpkg --print-architecture)"
    curl -fsSL --max-time 300 -o "$CADDY.new" "https://caddyserver.com/api/download?os=linux&arch=${arch}&p=github.com%2Fcaddy-dns%2Fduckdns"
    chmod 755 "$CADDY.new"
    "$CADDY.new" list-modules | grep -q '^dns.providers.duckdns' || die "downloaded Caddy lacks the DuckDNS plugin"
    mv "$CADDY.new" "$CADDY"
  fi
  printf 'DUCKDNS_API_TOKEN=%s\n' "$TOKEN" > /etc/caddy/duckdns.env; chmod 600 /etc/caddy/duckdns.env
  mkdir -p /etc/systemd/system/caddy.service.d
  cat > /etc/systemd/system/caddy.service.d/tradepro.conf <<EOF
[Service]
EnvironmentFile=/etc/caddy/duckdns.env
ExecStart=
ExecStart=$CADDY run --environ --config /etc/caddy/Caddyfile
ExecReload=
ExecReload=$CADDY reload --config /etc/caddy/Caddyfile --force
EOF
fi
if ((TWO)) && ! [[ -x /opt/oci-cli/bin/oci ]]; then
  say "Installing the OCI CLI (used only to stop the other server during a failover)"
  python3 -m venv /opt/oci-cli && /opt/oci-cli/bin/pip install -q --disable-pip-version-check oci-cli
fi
NODE_BIN="$(command -v node)"
echo "Node $(node -v), $($CADDY version | cut -d' ' -f1)"

# ── 4. App files: code owned by root, only data/ writable by the service ─────────────────────────────
say "Installing Trade Pro into $APP"
id tradepro >/dev/null 2>&1 || useradd --system --home-dir "$APP/data" --shell /usr/sbin/nologin tradepro
mkdir -p "$APP/data"
if [[ "$SRC" != "$APP" ]]; then
  for d in dist server shared scripts deploy; do rm -rf "${APP:?}/$d.new"; cp -a "$SRC/$d" "$APP/$d.new"; done
  for d in dist server shared scripts deploy; do rm -rf "${APP:?}/$d"; mv "$APP/$d.new" "$APP/$d"; done
  cp -a "$SRC/package.json" "$SRC/package-lock.json" "$SRC/tsconfig.json" "$APP/"
  if [[ -f "$SRC/release.json" ]]; then cp -a "$SRC/release.json" "$APP/"; fi
fi
cd "$APP"
# Dependencies only when the lock file changed (most deploys): saves minutes on a 1 GB server.
lock="$(sha256sum package-lock.json | cut -d' ' -f1)"
if [[ "$(cat "$APP/.deps-lock" 2>/dev/null)" != "$lock" || ! -d node_modules ]]; then
  npm ci --omit=dev --no-audit --no-fund --loglevel=error
  echo "$lock" > "$APP/.deps-lock"
fi
[[ -n "$RELEASE" ]] && echo "$RELEASE" > "$APP/RELEASE"
chown -R root:root "$APP"
chown -R tradepro:tradepro "$APP/data"
chmod 700 "$APP/data"
[[ -f $TOKF ]] && { chgrp tradepro "$TOKF"; chmod 640 "$TOKF"; }

# ── 5. Settings file: merged in place, so secrets set by the deploy receiver are kept ────────────────
touch "$ENVF"
setenv() { # KEY VALUE (empty VALUE removes the key)
  local tmp; tmp="$(mktemp)"; grep -v "^$1=" "$ENVF" > "$tmp" || true
  [[ -n "$2" ]] && printf '%s=%s\n' "$1" "$2" >> "$tmp"
  cat "$tmp" > "$ENVF"; rm -f "$tmp"
}
urls="https://$PUBLIC"; [[ -n "$NODE_NAME" ]] && urls="$urls,https://$NODE_NAME"
setenv TRADEPRO_PUBLIC_URL "$urls"
setenv TRADEPRO_HOST 127.0.0.1
setenv TRADEPRO_PORT 8787
setenv TRADEPRO_DATA "$APP/data"
setenv TRADEPRO_NODE "$NODE"
setenv TRADEPRO_PUBLIC_NAME "$PUBLIC"
setenv TRADEPRO_PEER_URL "$([[ $TWO == 1 ]] && echo "https://$PEER_NAME")"
setenv TRADEPRO_FENCE_CMD "$([[ $TWO == 1 ]] && echo /usr/local/sbin/tradepro-fence)"
setenv TRADEPRO_DUCKDNS_TOKEN_FILE "$([[ -f $TOKF ]] && echo "$TOKF")"
chown root:tradepro "$ENVF"; chmod 640 "$ENVF"
if ((TWO)); then install -m 755 "$APP/deploy/fence-oci.sh" /usr/local/sbin/tradepro-fence; fi
# Keep the deploy receiver current (cloud-init installed the version from when the VM was built). install
# writes a new file, so the copy running this script is unaffected.
if [[ -x /usr/local/sbin/tradepro-receive ]]; then install -m 755 "$APP/deploy/receiver.sh" /usr/local/sbin/tradepro-receive; fi
if ((TWO)) && ! grep -q '^TRADEPRO_REPL_KEY=' "$ENVF"; then warn "TRADEPRO_REPL_KEY is not set yet: this server runs alone until the deploy sets it (npm run deploy does this)."; fi

# ── 6. Password: never asked here ────────────────────────────────────────────────────────────────────
if ! grep -q '"hash"' "$APP/data/auth.json" 2>/dev/null; then
  if ((TWO)); then echo "No password on this server yet: it arrives with the first copy of the data (on the very first install, set it once on server a; the deploy prints the command)."
  else warn "Set the password now (the service will not start without it):"
       echo "   cd $APP && sudo -u tradepro env TRADEPRO_DATA=$APP/data $NODE_BIN node_modules/tsx/dist/cli.mjs scripts/set-password.ts && sudo systemctl restart tradepro"; fi
fi

# ── 7. Services ──────────────────────────────────────────────────────────────────────────────────────
cat > /etc/systemd/system/tradepro.service <<EOF
[Unit]
Description=Trade Pro gateway
After=network-online.target
Wants=network-online.target
# Self-healing: restart on any crash, at most 3 starts in 10 minutes; then stop and send a phone alert.
# Role changes (promotion, switchover) are handled inside the supervisor and are not counted as crashes.
StartLimitIntervalSec=600
StartLimitBurst=3
OnFailure=tradepro-alert@%n.service

[Service]
User=tradepro
Group=tradepro
WorkingDirectory=$APP
EnvironmentFile=$ENVF
Environment=NODE_ENV=production
Environment=HOME=$APP/data
Environment=NODE_OPTIONS=--max-old-space-size=512
ExecStart=$NODE_BIN node_modules/tsx/dist/cli.mjs server/supervisor.ts
Restart=always
RestartSec=5
# Stop = the supervisor asks the gateway to hand over to the standby first (seconds), then exits.
KillMode=mixed
TimeoutStopSec=45
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$APP/data
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes

[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/tradepro-alert@.service <<EOF
[Unit]
Description=Trade Pro alert: %i stopped restarting

[Service]
Type=oneshot
User=tradepro
Group=tradepro
WorkingDirectory=$APP
EnvironmentFile=$ENVF
Environment=HOME=$APP/data
ExecStart=$NODE_BIN node_modules/tsx/dist/cli.mjs scripts/ops.ts alert gave-up %i
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
EOF
cat > /etc/systemd/system/tradepro-probe.service <<EOF
[Unit]
Description=Trade Pro watchdog probe
After=tradepro.service

[Service]
Type=oneshot
WorkingDirectory=$APP
EnvironmentFile=$ENVF
Environment=TRADEPRO_PROBE_STATE=/var/lib/tradepro-probe
StateDirectory=tradepro-probe
ExecStart=$NODE_BIN node_modules/tsx/dist/cli.mjs scripts/ops.ts probe --restart
TimeoutStartSec=90
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=full
EOF
cat > /etc/systemd/system/tradepro-probe.timer <<EOF
[Unit]
Description=Trade Pro watchdog probe every minute

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
EOF
# Encrypted backups (hourly) and the daily restore check, once a backup key is configured. On a standby
# they skip themselves, so both servers carry the same timers and a promotion needs no change.
if grep -q '^TRADEPRO_BACKUP_RECIPIENT=' "$ENVF"; then
  for u in tradepro-backup.service tradepro-backup.timer tradepro-verify.service tradepro-verify.timer; do
    sed "s#/usr/bin/node#$NODE_BIN#" "$APP/deploy/systemd/$u" > "/etc/systemd/system/$u"
  done
  systemctl daemon-reload; systemctl enable --now tradepro-backup.timer >/dev/null 2>&1
  # The restore check needs the private key; it runs here only if you chose to keep one on the server.
  if grep -q '^TRADEPRO_BACKUP_IDENTITY_FILE=' "$ENVF"; then systemctl enable --now tradepro-verify.timer >/dev/null 2>&1; fi
fi
systemctl daemon-reload
systemctl enable tradepro tradepro-probe.timer >/dev/null 2>&1
# A deliberate start must not be refused by the crash limit (a release that crash-looped just used it up, and
# this may be the rollback).
systemctl reset-failed tradepro 2>/dev/null || true
systemctl restart tradepro
systemctl start tradepro-probe.timer

# ── 8. HTTPS (Caddy) ────────────────────────────────────────────────────────────────────────────────
say "Configuring Caddy"
if [[ -f /etc/caddy/Caddyfile ]] && ! grep -q 'Trade Pro' /etc/caddy/Caddyfile; then cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before-tradepro; fi
tls=""; [[ $CADDY == /usr/local/bin/caddy-tradepro ]] && tls=$'\ttls {\n\t\tdns duckdns {env.DUCKDNS_API_TOKEN}\n\t}'
{
  echo "# Trade Pro, written by deploy/setup.sh (do not edit: the next deploy rewrites it)."
  echo "(tradepro_common) {"
  printf '\tencode zstd gzip\n\theader {\n\t\tStrict-Transport-Security "max-age=31536000"\n\t\tX-Content-Type-Options nosniff\n\t\tX-Frame-Options DENY\n\t\tReferrer-Policy no-referrer\n\t\t-Server\n\t}\n\trequest_body {\n\t\tmax_size 210MB\n\t}\n'
  if [[ -n "$tls" ]]; then printf '%s\n' "$tls"; fi
  echo "}"
  if ((TWO)); then
    cat <<EOF
# The public name: whichever server accepts writes (this one or the other), checked every 2 s.
$PUBLIC {
	import tradepro_common
	reverse_proxy 127.0.0.1:8787 127.0.0.1:8788 {
		lb_policy first
		lb_try_duration 10s
		lb_try_interval 250ms
		health_uri /api/repl/writable
		health_interval 2s
		health_timeout 2s
		fail_duration 5s
	}
}
# This server by its own name: always this server (replication, smoke tests, the deploy's health checks).
$NODE_NAME {
	import tradepro_common
	reverse_proxy 127.0.0.1:8787
}
# Local bridge to the other server, used only as the second upstream above.
http://127.0.0.1:8788 {
	bind 127.0.0.1
	reverse_proxy https://$PEER_NAME {
		header_up Host {upstream_hostport}
	}
}
EOF
  else
    printf '%s {\n\timport tradepro_common\n\treverse_proxy 127.0.0.1:8787\n}\n' "$PUBLIC"
    if [[ -n "$NODE_NAME" ]]; then printf '%s {\n\timport tradepro_common\n\treverse_proxy 127.0.0.1:8787\n}\n' "$NODE_NAME"; fi
  fi
} > /etc/caddy/Caddyfile.new
DUCKDNS_API_TOKEN="${TOKEN:-x}" $CADDY validate --config /etc/caddy/Caddyfile.new --adapter caddyfile >/dev/null 2>&1 || { DUCKDNS_API_TOKEN=x $CADDY validate --config /etc/caddy/Caddyfile.new --adapter caddyfile; die "Caddy rejected the new configuration; the old one is still active."; }
mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile
systemctl enable caddy >/dev/null 2>&1
systemctl restart caddy

# ── 9. Firewall on the VM (Oracle's Ubuntu images block 80/443 by default; cloud-init opens them too) ─
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
elif command -v iptables >/dev/null && iptables -S INPUT 2>/dev/null | grep -q -- '-j REJECT'; then
  for p in 443 80; do iptables -C INPUT -p tcp -m state --state NEW --dport "$p" -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp -m state --state NEW --dport "$p" -j ACCEPT; done
  if command -v netfilter-persistent >/dev/null; then netfilter-persistent save >/dev/null 2>&1 || true
  else apt-get install -y -qq iptables-persistent >/dev/null && netfilter-persistent save >/dev/null 2>&1 || warn "Could not save the firewall rules; they reset on reboot."; fi
fi

# ── 10. SSH hardening (cloud-init does this on new servers; kept for manual installs) ─────────────────
cat > /etc/fail2ban/jail.d/tradepro.local <<'EOF'
[sshd]
enabled = true
maxretry = 5
findtime = 10m
bantime = 1h
EOF
systemctl enable fail2ban >/dev/null 2>&1; systemctl restart fail2ban
if [[ ! -f /etc/ssh/sshd_config.d/10-tradepro.conf ]] && { compgen -G "/home/*/.ssh/authorized_keys" >/dev/null || [[ -s /root/.ssh/authorized_keys ]]; }; then
  printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' > /etc/ssh/sshd_config.d/10-tradepro.conf
  if sshd -t 2>/dev/null; then systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  else rm -f /etc/ssh/sshd_config.d/10-tradepro.conf; warn "SSH config test failed; left SSH settings unchanged."; fi
fi

# ── 11. DuckDNS: keep THIS server's own name pointed here. The public name moves only on failover. ────
rm -f /etc/cron.d/tradepro-duckdns /usr/local/sbin/tradepro-duckdns
if [[ -n "$TOKEN" ]]; then
  own="${NODE_NAME:-$PUBLIC}"
  cat > /usr/local/sbin/tradepro-duckdns <<EOF
#!/bin/sh
# Points $own at this server's current public address (the address can change after a stop/start).
TOK="\$(tail -n1 $TOKF)"
curl -fsS --max-time 20 "https://www.duckdns.org/update?domains=${own%.duckdns.org}&token=\${TOK}&ip="
EOF
  chmod 700 /usr/local/sbin/tradepro-duckdns
  echo '*/10 * * * * root /usr/local/sbin/tradepro-duckdns >/dev/null 2>&1' > /etc/cron.d/tradepro-duckdns
  r="$(/usr/local/sbin/tradepro-duckdns || true)"; [[ "$r" == OK* ]] && echo "DuckDNS: $own points here." || warn "DuckDNS answered “$r” for $own."
fi

# ── 12. Checks ─────────────────────────────────────────────────────────────────────────────────────
say "Checking"
ok=0
for _ in $(seq 1 60); do curl -fsS -o /dev/null http://127.0.0.1:8787/api/health && { ok=1; break; }; sleep 1; done
(( ok )) || { journalctl -u tradepro -n 40 --no-pager; die "Trade Pro did not start: see the log above."; }
echo "Trade Pro is running${RELEASE:+ (release ${RELEASE:0:12})}."
mine="$(curl -4 -fsS --max-time 10 https://api.ipify.org || true)"
check_name="${NODE_NAME:-$PUBLIC}"
dns="$(getent ahostsv4 "$check_name" | awk 'NR==1{print $1}')"
if [[ -z "$dns" ]]; then warn "$check_name does not resolve yet (point it at ${mine:-the public IP of this server})."
elif [[ -n "$mine" && "$dns" != "$mine" ]]; then warn "$check_name points to $dns but this server is $mine."
else echo "$check_name points here ($dns)."; fi
echo "Done: https://$PUBLIC${NODE_NAME:+ (this server directly: https://$NODE_NAME)}"
