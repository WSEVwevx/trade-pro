#!/usr/bin/env bash
# Fence the other Trade Pro server: stop its VM through the Oracle Cloud API and exit 0 ONLY when Oracle
# reports it STOPPED (or it no longer exists). Any doubt exits non-zero, and then failover does not happen
# (single-writer rule: never promote while the old primary might still be writing).
#
# Called by the gateway as TRADEPRO_FENCE_CMD with TRADEPRO_PEER_NODE=a|b. Authenticates as this VM
# (instance principal, policy "tradepro-backup-lifecycle" written by npm run infra), so no API key is stored
# on the server. Installed by deploy/setup.sh as /usr/local/sbin/tradepro-fence.
set -uo pipefail
OCI=/opt/oci-cli/bin/oci
peer="${TRADEPRO_PEER_NODE:-}"
[[ "$peer" =~ ^[ab]$ ]] || { echo "fence: TRADEPRO_PEER_NODE must be a or b" >&2; exit 2; }
[[ -x $OCI ]] || { echo "fence: OCI CLI not installed at $OCI" >&2; exit 2; }
export OCI_CLI_AUTH=instance_principal OCI_CLI_SUPPRESS_FILE_PERMISSIONS_WARNING=True

md="$(curl -fsS --max-time 5 -H 'Authorization: Bearer Oracle' http://169.254.169.254/opc/v2/instance/)" || { echo "fence: instance metadata unreachable" >&2; exit 3; }
comp="$(printf '%s' "$md" | sed -n 's/.*"compartmentId" *: *"\([^"]*\)".*/\1/p')"
[[ -n "$comp" ]] || { echo "fence: no compartment in metadata" >&2; exit 3; }

list="$($OCI compute instance list --compartment-id "$comp" --display-name "tradepro-$peer" --all \
  --query 'data[?"lifecycle-state"!=`TERMINATED`].{id:id,state:"lifecycle-state"}' --output json 2>&1)" || { echo "fence: list failed: ${list:0:200}" >&2; exit 4; }
id="$(printf '%s' "$list" | sed -n 's/.*"id": *"\([^"]*\)".*/\1/p' | head -n1)"
state="$(printf '%s' "$list" | sed -n 's/.*"state": *"\([^"]*\)".*/\1/p' | head -n1)"
if [[ -z "$id" ]]; then echo "fence: tradepro-$peer does not exist (terminated): fenced"; exit 0; fi
if [[ "$state" == STOPPED ]]; then echo "fence: tradepro-$peer already STOPPED"; exit 0; fi

echo "fence: stopping tradepro-$peer ($state)"
# STOP is a hard power-off on Oracle when the OS does not respond; SOFTSTOP could hang on a frozen VM.
out="$($OCI compute instance action --instance-id "$id" --action STOP --wait-for-state STOPPED --max-wait-seconds 200 2>&1)"
now="$($OCI compute instance get --instance-id "$id" --query 'data."lifecycle-state"' --raw-output 2>/dev/null)"
if [[ "$now" == STOPPED ]]; then echo "fence: tradepro-$peer STOPPED"; exit 0; fi
echo "fence: tradepro-$peer is $now, not confirmed stopped: ${out:0:200}" >&2
exit 5
