#!/usr/bin/env bash
# Trade Pro cloud setup for Ubuntu 22.04 / 24.04 (Oracle Always Free, Google e2-micro, any small VM).
#   tar -xzf tradepro-deploy.tar.gz -C tradepro && cd tradepro && sudo bash deploy/setup.sh
# Installs Node and Caddy, adds swap, runs Trade Pro as a locked-down service on 127.0.0.1:8787 behind
# Caddy (automatic HTTPS), opens ports 80/443 and asks you to set the password. Re-run it to update:
# your settings, password and data are kept.
set -euo pipefail

APP=/opt/tradepro
ENVF=/etc/tradepro.env
TOKF=/etc/tradepro-duckdns.token
NODE_MAJOR=24
say()  { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31mXX %s\033[0m\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run it with sudo:  sudo bash deploy/setup.sh"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ -f "$SRC/dist/index.html" && -f "$SRC/server/index.ts" ]] || die "Run this from the unpacked tradepro-deploy folder (dist/ or server/ is missing)."
. /etc/os-release
[[ "${ID:-}" == ubuntu || "${ID_LIKE:-}" == *ubuntu* || "${ID:-}" == debian ]] || warn "Tested on Ubuntu; ${PRETTY_NAME:-this system} may need changes."

# ── 1. Settings ───────────────────────────────────────────────────────────────
OLD_DOMAIN=""
[[ -f $ENVF ]] && OLD_DOMAIN="$(sed -n 's#^TRADEPRO_PUBLIC_URL=https://##p' "$ENVF" | head -n1)"
read -rp "Web address for Trade Pro, e.g. mytrades.duckdns.org [${OLD_DOMAIN:-none}]: " DOMAIN
DOMAIN="${DOMAIN:-$OLD_DOMAIN}"
DOMAIN="$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]' | sed -e 's#^https\?://##' -e 's#/.*$##')"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || die "“$DOMAIN” is not a web address. Create a free one at duckdns.org first (see docs/DEPLOY.md)."

DUCK=""
if [[ "$DOMAIN" == *.duckdns.org && ! -s $TOKF ]]; then
  read -rsp "DuckDNS token (keeps the address pointed at this server; Enter to skip): " DUCK; echo
fi

# ── 2. Swap: 1 GB of RAM is tight for npm ─────────────────────────────────────
if ! swapon --show --noheadings | grep -q .; then
  say "Adding a 1 GB swap file"
  fallocate -l 1G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
  chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# ── 3. Node.js and Caddy ──────────────────────────────────────────────────────
say "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https >/dev/null
have_major=0
command -v node >/dev/null && have_major="$(node -p 'process.versions.node.split(".")[0]')"
if (( have_major < 20 )); then
  say "Installing Node.js $NODE_MAJOR"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
if ! command -v caddy >/dev/null; then
  say "Installing Caddy (HTTPS)"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi
NODE_BIN="$(command -v node)"
echo "Node $(node -v), $(caddy version | cut -d' ' -f1)"

# ── 4. App files (code owned by root; only data/ is writable by the service) ─
say "Installing Trade Pro into $APP"
id tradepro >/dev/null 2>&1 || useradd --system --home-dir "$APP/data" --shell /usr/sbin/nologin tradepro
mkdir -p "$APP/data"
if [[ "$SRC" != "$APP" ]]; then
  for d in dist server shared scripts deploy; do rm -rf "${APP:?}/$d"; cp -a "$SRC/$d" "$APP/"; done
  cp -a "$SRC/package.json" "$SRC/package-lock.json" "$SRC/tsconfig.json" "$APP/"
fi
cd "$APP"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
chown -R root:root "$APP"
chown -R tradepro:tradepro "$APP/data"
chmod 700 "$APP/data"

cat > "$ENVF" <<EOF
TRADEPRO_PUBLIC_URL=https://$DOMAIN
TRADEPRO_HOST=127.0.0.1
TRADEPRO_PORT=8787
TRADEPRO_DATA=$APP/data
EOF
chmod 644 "$ENVF"

# ── 5. Password (mandatory on the internet) ───────────────────────────────────
if ! grep -q '"hash"' "$APP/data/auth.json" 2>/dev/null; then
  say "Choose the Trade Pro password (at least 12 characters; typing is hidden)"
  until sudo -u tradepro env HOME="$APP/data" TRADEPRO_DATA="$APP/data" "$NODE_BIN" node_modules/tsx/dist/cli.mjs scripts/set-password.ts; do warn "Try again."; done
else
  echo "Password already set (reset it any time with: cd $APP && sudo -u tradepro env TRADEPRO_DATA=$APP/data npm run set-password)"
fi

# ── 6. Service ───────────────────────────────────────────────────────────────
say "Creating the tradepro service"
cat > /etc/systemd/system/tradepro.service <<EOF
[Unit]
Description=Trade Pro gateway
After=network-online.target
Wants=network-online.target
# Self-healing: restart on any exit, but at most 3 starts in 10 minutes; then stop and send a phone alert.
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
ExecStart=$NODE_BIN node_modules/tsx/dist/cli.mjs server/index.ts
Restart=always
RestartSec=5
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

# Phone alert when systemd gives up on a unit (uses TRADEPRO_NTFY_TOPIC from $ENVF if set).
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

# Watchdog probe every minute: HTTP + WebSocket check of the gateway (catches a frozen process, which systemd
# alone cannot see), restarts it within the same 3-in-10-minutes budget, and checks the other server if
# TRADEPRO_PEER_URL is set. Runs as root only so it can call 'systemctl restart tradepro'; its state lives in
# /var/lib/tradepro-probe, never in the app's data folder.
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

systemctl daemon-reload
systemctl enable tradepro >/dev/null 2>&1
systemctl restart tradepro
systemctl enable --now tradepro-probe.timer >/dev/null 2>&1

# ── 7. HTTPS reverse proxy ───────────────────────────────────────────────────
say "Configuring Caddy for https://$DOMAIN"
if [[ -f /etc/caddy/Caddyfile ]] && ! grep -q 'Trade Pro' /etc/caddy/Caddyfile; then cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.before-tradepro"; fi
cat > /etc/caddy/Caddyfile <<EOF
# Trade Pro — written by deploy/setup.sh. Caddy gets and renews the HTTPS certificate automatically.
$DOMAIN {
	encode zstd gzip
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		Referrer-Policy no-referrer
		-Server
	}
	request_body {
		max_size 210MB
	}
	reverse_proxy 127.0.0.1:8787
}
EOF
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 || die "Caddy rejected the configuration: run 'caddy validate --config /etc/caddy/Caddyfile'"
systemctl enable caddy >/dev/null 2>&1
systemctl restart caddy

# ── 8. Firewall on the VM itself (Oracle's Ubuntu images block 80/443 by default) ─
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
elif command -v iptables >/dev/null && iptables -S INPUT 2>/dev/null | grep -q -- '-j REJECT'; then
  say "Opening ports 80 and 443 in iptables"
  for p in 443 80; do iptables -C INPUT -p tcp -m state --state NEW --dport "$p" -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp -m state --state NEW --dport "$p" -j ACCEPT; done
  if command -v netfilter-persistent >/dev/null; then netfilter-persistent save >/dev/null 2>&1 || true
  else apt-get install -y -qq iptables-persistent >/dev/null && netfilter-persistent save >/dev/null 2>&1 || warn "Could not save the firewall rules; they reset on reboot."; fi
fi

# ── 8b. SSH hardening: keys only, and ban addresses that keep guessing ────────
say "Hardening SSH (key-only sign-in, fail2ban)"
apt-get install -y -qq fail2ban >/dev/null
cat > /etc/fail2ban/jail.d/tradepro.local <<'EOF'
[sshd]
enabled = true
maxretry = 5
findtime = 10m
bantime = 1h
EOF
systemctl enable fail2ban >/dev/null 2>&1; systemctl restart fail2ban
# Only switch off password logins if this machine already has an authorized key (never lock you out).
if compgen -G "/home/*/.ssh/authorized_keys" >/dev/null || [[ -s /root/.ssh/authorized_keys ]]; then
  printf 'PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
' > /etc/ssh/sshd_config.d/10-tradepro.conf
  if sshd -t 2>/dev/null; then systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  else rm -f /etc/ssh/sshd_config.d/10-tradepro.conf; warn "SSH config test failed; left SSH settings unchanged."; fi
else warn "No SSH key found for any user; password logins left as they were."; fi

# ── 9. DuckDNS updater (optional) ─────────────────────────────────────────────
if [[ -n "$DUCK" ]]; then
  printf '%s\n%s\n' "${DOMAIN%.duckdns.org}" "$DUCK" > "$TOKF"; chmod 600 "$TOKF"
  cat > /usr/local/sbin/tradepro-duckdns <<'EOF'
#!/bin/sh
# Points the DuckDNS name at this server's current public address.
SUB="$(sed -n 1p /etc/tradepro-duckdns.token)"; TOK="$(sed -n 2p /etc/tradepro-duckdns.token)"
curl -fsS --max-time 20 "https://www.duckdns.org/update?domains=${SUB}&token=${TOK}&ip="
EOF
  chmod 700 /usr/local/sbin/tradepro-duckdns
  echo '*/10 * * * * root /usr/local/sbin/tradepro-duckdns >/dev/null 2>&1' > /etc/cron.d/tradepro-duckdns
  r="$(/usr/local/sbin/tradepro-duckdns || true)"
  [[ "$r" == OK* ]] && echo "DuckDNS updated." || warn "DuckDNS answered “$r” — check the subdomain and token."
fi

# ── 10. Checks ───────────────────────────────────────────────────────────────
say "Checking"
ok=0
for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:8787/api/health && { ok=1; break; }; sleep 1; done
(( ok )) && echo "Trade Pro is running." || { journalctl -u tradepro -n 30 --no-pager; die "Trade Pro did not start — see the log above."; }
dns="$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}')"
mine="$(curl -4 -fsS --max-time 10 https://api.ipify.org || true)"
if [[ -z "$dns" ]]; then warn "$DOMAIN does not resolve yet. Point it at ${mine:-the public IP of this server} (docs/DEPLOY.md, step 3)."
elif [[ -n "$mine" && "$dns" != "$mine" ]]; then warn "$DOMAIN points to $dns but this server is $mine. Fix the DNS record, then: sudo systemctl restart caddy"
else echo "$DOMAIN points here ($dns)."; fi

cat <<EOF

Done. Open  https://$DOMAIN  (the first visit can take a minute while the certificate is issued).
  Status / logs:   systemctl status tradepro   ·   journalctl -u tradepro -f   ·   journalctl -u caddy -f
  Reset password:  cd $APP && sudo -u tradepro env TRADEPRO_DATA=$APP/data npm run set-password && sudo systemctl restart tradepro
  Update:          upload a new tradepro-deploy.tar.gz, unpack it and run this script again (data is kept)
EOF
