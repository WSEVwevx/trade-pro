#!/usr/bin/env bash
# Trade Pro chaos drills: run ONLY on the standby (the deploy receiver refuses on the primary), weekly from
# GitHub Actions (.github/workflows/chaos.yml). Each drill breaks one thing, measures the recovery and writes
# /var/lib/tradepro-drill/<drill>.json. Every drill undoes itself, even if this script is interrupted.
#
#   chaos.sh kill    SIGKILL the service; systemd must bring it back
#   chaos.sh cache   corrupt a market-history cache file (never the journal); the gateway must start anyway
#   chaos.sh disk    fill the disk to 90 % for 60 s; the gateway must keep answering; then free it
#   chaos.sh net     start a 150 s total network cut in the background (returns at once; see net-run)
#   chaos.sh report  print every drill's last result
set -uo pipefail
OUT=/var/lib/tradepro-drill
APP=/opt/tradepro
mkdir -p "$OUT"
now() { date +%s.%N; }
healthy() { curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:8787/api/health; }
role() { curl -fsS --max-time 3 http://127.0.0.1:8787/api/status 2>/dev/null | sed -n 's/.*"role":"\([a-z]*\).*/\1/p' | head -n1; }
wait_healthy() { local end=$(( $(date +%s) + ${1:-120} )); while (( $(date +%s) < end )); do healthy && return 0; sleep 0.5; done; return 1; }
result() { # drill pass seconds detail
  printf '{"drill":"%s","pass":%s,"recoveredS":%s,"at":"%s","detail":"%s"}\n' "$1" "$2" "$3" "$(date -u +%FT%TZ)" "$4" | tee "$OUT/$1.json"
}
secs() { awk -v a="$1" -v b="$2" 'BEGIN{printf "%.1f", b-a}'; }

[[ "$(role)" == standby || "${1:-}" == report || "${1:-}" == net-run ]] || { echo "chaos: this server is not the standby (role: $(role)); refusing" >&2; exit 3; }

case "${1:-}" in
  kill)
    t0=$(now); systemctl kill -s KILL tradepro
    sleep 1
    if wait_healthy 120; then result kill true "$(secs "$t0" "$(now)")" "SIGKILL; systemd restarted it; role now $(role)"
    else result kill false null "not healthy 120 s after SIGKILL"; fi ;;
  cache)
    f="$(ls -1 "$APP"/data/history-*.json 2>/dev/null | head -n1)"
    [[ -n "$f" ]] || { result cache false null "no history cache file to corrupt"; exit 1; }
    cp -p "$f" "$OUT/cache.bak"
    trap 'healthy || cp -p "$OUT/cache.bak" "$f"' EXIT
    head -c 4096 /dev/urandom > "$f"; chown tradepro:tradepro "$f"
    t0=$(now); systemctl restart tradepro
    if wait_healthy 120; then result cache true "$(secs "$t0" "$(now)")" "$(basename "$f") overwritten with random bytes; gateway restarted and serves (cache rebuilt)"
    else result cache false null "gateway did not start with a corrupt $(basename "$f")"; fi ;;
  disk)
    read -r size avail <<< "$(df -B1 --output=size,avail "$APP/data" | tail -n1)"
    want=$(( size * 90 / 100 - (size - avail) ))
    fill="$OUT/fill.bin"; trap 'rm -f "$fill"' EXIT
    if (( want > 0 )); then fallocate -l "$want" "$fill" || dd if=/dev/zero of="$fill" bs=1M count=$(( want / 1048576 )) status=none; fi
    used=$(df --output=pcent "$APP/data" | tail -n1 | tr -dc 0-9)
    ok=true; for _ in $(seq 1 60); do healthy || ok=false; sleep 1; done
    rm -f "$fill"; t0=$(now)
    if $ok && wait_healthy 30; then result disk true "$(secs "$t0" "$(now)")" "disk held at ${used}% for 60 s; gateway answered every second"
    else result disk false null "gateway stopped answering with the disk at ${used}%"; fi ;;
  net)
    # Runs detached so the SSH session that started it can end; the cut also drops that session.
    systemd-run --unit "tradepro-drill-net-$(date +%s)" --collect "$0" net-run >/dev/null
    echo '{"drill":"net","started":true}' ;;
  net-run)
    rules="$OUT/iptables.before"; iptables-save > "$rules"
    restore() { iptables-restore < "$rules"; }
    trap restore EXIT
    t0=$(now)
    iptables -I INPUT 1 ! -i lo -j DROP; iptables -I OUTPUT 1 ! -o lo -j DROP
    sleep 150
    restore; trap - EXIT
    r="$(role)"
    if [[ "$r" == standby ]] && wait_healthy 60; then result net true "$(secs "$t0" "$(now)")" "all traffic dropped 150 s; stayed standby (did not fence or promote); answering again"
    else result net false null "after the cut the role is '$r' (expected standby)"; fi ;;
  report) cat "$OUT"/*.json 2>/dev/null || echo '{}' ;;
  *) echo "usage: chaos.sh kill|cache|disk|net|report" >&2; exit 2 ;;
esac
