#!/usr/bin/env bash
# Trade Pro deploy receiver: the ONLY command the deploy SSH key can run (forced command in authorized_keys).
# Installed by cloud-init as /usr/local/sbin/tradepro-receive. The requested action comes from
# SSH_ORIGINAL_COMMAND and is checked against a fixed list; nothing else from the client is executed.
#
#   put <sha256>          read a release tarball from stdin, verify its SHA-256, unpack it
#   activate <sha256>     snapshot the data, install that release (deploy/setup.sh), keep the previous one
#   rollback              re-activate the previous release
#   current               print the active release id
#   health                print this node's /api/status (public fields only)
#   secret <NAME>         read a value from stdin into the server's settings (allow-listed names only)
#   apply                 restart the services so changed settings take effect (a primary hands over first)
#   role <primary|standby|fence>   change this node's replication role (see docs/OPERATIONS.md)
#   secret-hash <NAME>    SHA-256 of a stored setting (never the value), so deploys resend only changes
#   drill <kill|cache|disk|net|report>   chaos drills, standby only (deploy/chaos.sh)
#   wait-boot             wait for cloud-init to finish on a new VM
set -euo pipefail
REL=/var/lib/tradepro-releases
APP=/opt/tradepro
ENVF=/etc/tradepro.env
SECRETS="TRADEPRO_BACKUP_PAR TRADEPRO_BACKUP_RECIPIENT TRADEPRO_NTFY_TOPIC TRADEPRO_REPL_KEY TRADEPRO_SMOKE_KEY TRADEPRO_DUCKDNS_TOKEN TRADEPRO_PUSH_SUBJECT"
die() { echo "receiver: $*" >&2; exit 2; }
sha_ok() { [[ "${1:-}" =~ ^[0-9a-f]{64}$ ]]; }

if [[ "${1:-}" == "--as-root" ]]; then
  # Root half, reached only through the sudoers rule. Arguments were validated by the user half and are
  # validated again here.
  shift
  [[ $EUID -eq 0 ]] || die "not root"
  action="${1:-}"; arg="${2:-}"
  case "$action" in
    activate)
      sha_ok "$arg" || die "bad release id"
      [[ -f "$REL/$arg/deploy/setup.sh" ]] || die "release $arg is not uploaded"
      # Rule: snapshot before every deploy. Keep the 20 newest snapshots.
      if [[ -d "$APP/data" ]]; then
        snap="$APP/data/snapshots/pre-deploy-$(date -u +%Y%m%dT%H%M%SZ)"
        install -d -m 700 -o tradepro -g tradepro "$APP/data/snapshots" "$snap"
        for f in journal.json auth.json sessions.json state.json alerts.json guard-sent.json push.json push-subs.json coach.json audit.jsonl role.json; do
          if [[ -f "$APP/data/$f" ]]; then cp -p "$APP/data/$f" "$snap/"; fi
        done
        ls -1dt "$APP/data/snapshots"/pre-deploy-* 2>/dev/null | tail -n +21 | xargs -r rm -rf
      fi
      prev="$(cat "$REL/current" 2>/dev/null || true)"
      # Recorded before installing, so "rollback" after a half-finished install goes back to what worked.
      if [[ -n "$prev" && "$prev" != "$arg" ]]; then echo "$prev" > "$REL/previous"; fi
      echo "$arg" > "$REL/current"
      bash "$REL/$arg/deploy/setup.sh" --release "$arg"
      # Keep the 3 newest releases (plus current and previous).
      keep="$(cat "$REL/current" "$REL/previous" 2>/dev/null | tr '\n' ' ')"
      ls -1dt "$REL"/*/ 2>/dev/null | sed 's#/$##' | tail -n +4 | while read -r d; do [[ " $keep " == *" $(basename "$d") "* ]] || rm -rf "$d" "$d.tar.gz"; done
      ;;
    secret)
      [[ " $SECRETS " == *" $arg "* ]] || die "unknown setting"
      IFS= read -r value || true
      [[ -n "$value" && "$value" != *$'\n'* && ${#value} -lt 2048 ]] || die "empty or invalid value"
      if [[ "$arg" == TRADEPRO_DUCKDNS_TOKEN ]]; then
        # Readable by the gateway (failover repoints the public name) and Caddy's DNS challenge, nobody else.
        umask 077; printf '%s\n' "$value" > /etc/tradepro-duckdns.token
        chgrp tradepro /etc/tradepro-duckdns.token 2>/dev/null && chmod 640 /etc/tradepro-duckdns.token
        if [[ -d /etc/caddy ]]; then printf 'DUCKDNS_API_TOKEN=%s\n' "$value" > /etc/caddy/duckdns.env; chmod 600 /etc/caddy/duckdns.env; fi
        touch /run/tradepro-caddy-changed
        echo "saved TRADEPRO_DUCKDNS_TOKEN"; exit 0
      fi
      touch "$ENVF"; chmod 640 "$ENVF"; chgrp tradepro "$ENVF" 2>/dev/null || true
      grep -v "^$arg=" "$ENVF" > "$ENVF.tmp" || true
      printf '%s=%s\n' "$arg" "$value" >> "$ENVF.tmp"; mv "$ENVF.tmp" "$ENVF"; chmod 640 "$ENVF"; chgrp tradepro "$ENVF" 2>/dev/null || true
      echo "saved $arg"
      ;;
    apply)
      if [[ -f /run/tradepro-caddy-changed ]]; then systemctl try-restart caddy 2>/dev/null || true; rm -f /run/tradepro-caddy-changed; fi
      # try-restart: does nothing on a new server where Trade Pro is not installed yet.
      systemctl reset-failed tradepro 2>/dev/null || true
      systemctl try-restart tradepro 2>/dev/null || true
      echo applied
      ;;
    drill)
      # Chaos drills (deploy/chaos.sh): refused unless this server is the standby.
      [[ "$arg" =~ ^(kill|cache|disk|net|report)$ ]] || die "bad drill"
      exec bash "$APP/deploy/chaos.sh" "$arg"
      ;;
    secret-hash)
      # SHA-256 of the stored value (never the value), so the deploy only re-sends settings that changed.
      [[ " $SECRETS " == *" $arg "* ]] || die "unknown setting"
      if [[ "$arg" == TRADEPRO_DUCKDNS_TOKEN ]]; then v="$(tail -n1 /etc/tradepro-duckdns.token 2>/dev/null || true)"
      else v="$(sed -n "s/^$arg=//p" "$ENVF" 2>/dev/null | tail -n1)"; fi
      [[ -n "$v" ]] && printf '%s' "$v" | sha256sum | cut -d' ' -f1 || echo none
      ;;
    role)
      [[ "$arg" =~ ^(primary|standby|fence)$ ]] || die "bad role"
      key="$(sed -n 's/^TRADEPRO_REPL_KEY=//p' "$ENVF" | head -n1)"
      [[ -n "$key" ]] || die "TRADEPRO_REPL_KEY is not set on this server"
      hdr="$(mktemp)"; chmod 600 "$hdr"; trap 'rm -f "$hdr"' EXIT
      printf 'authorization: Bearer %s
' "$key" > "$hdr"   # a header file keeps the key out of the process list
      curl -fsS --max-time 30 -X POST -H 'content-type: application/json' -H "@$hdr" --data "{\"role\":\"$arg\"}" http://127.0.0.1:8787/api/repl/role
      ;;
    *) die "unknown root action" ;;
  esac
  exit 0
fi

# User half: parse the client's request.
read -r -a req <<< "${SSH_ORIGINAL_COMMAND:-}"
action="${req[0]:-}"; arg="${req[1]:-}"
case "$action" in
  put)
    sha_ok "$arg" || die "usage: put <sha256>"
    tmp="$(mktemp "$REL/upload.XXXXXX")"
    head -c 200000000 > "$tmp"
    got="$(sha256sum "$tmp" | cut -d' ' -f1)"
    [[ "$got" == "$arg" ]] || { rm -f "$tmp"; die "checksum mismatch: got $got"; }
    mv "$tmp" "$REL/$arg.tar.gz"; rm -rf "$REL/$arg"; mkdir -p "$REL/$arg"
    tar -xzf "$REL/$arg.tar.gz" -C "$REL/$arg" --no-same-owner
    echo "stored $arg"
    ;;
  activate) sha_ok "$arg" || die "usage: activate <sha256>"; exec sudo -n /usr/local/sbin/tradepro-receive --as-root activate "$arg" ;;
  rollback)
    prev="$(cat "$REL/previous" 2>/dev/null || true)"; sha_ok "$prev" || die "no previous release to roll back to"
    exec sudo -n /usr/local/sbin/tradepro-receive --as-root activate "$prev" ;;
  current) cat "$REL/current" 2>/dev/null || echo none ;;
  health) curl -fsS --max-time 10 http://127.0.0.1:8787/api/status ;;
  apply) exec sudo -n /usr/local/sbin/tradepro-receive --as-root apply ;;
  secret) exec sudo -n /usr/local/sbin/tradepro-receive --as-root secret "$arg" ;;
  drill) [[ "$arg" =~ ^(kill|cache|disk|net|report)$ ]] || die "usage: drill <kill|cache|disk|net|report>"; exec sudo -n /usr/local/sbin/tradepro-receive --as-root drill "$arg" ;;
  secret-hash) exec sudo -n /usr/local/sbin/tradepro-receive --as-root secret-hash "$arg" ;;
  wait-boot) cloud-init status --wait >/dev/null 2>&1 || true; echo ready ;;
  role) [[ "$arg" =~ ^(primary|standby|fence)$ ]] || die "usage: role <primary|standby|fence>"; exec sudo -n /usr/local/sbin/tradepro-receive --as-root role "$arg" ;;
  *) die "not allowed: ${action:-<empty>}" ;;
esac
