# Operations runbook

Every phone alert names the section to read here. Commands run on the server over SSH unless marked
**PC**. This file grows with each phase; sections marked *(planned)* are not built yet.

## Backups

**How they work**

- **Hourly encrypted copy** of `journal.json`. The `tradepro-backup.timer` writes it to Oracle Object
  Storage (or to a folder set by `TRADEPRO_BACKUP_DIR`).
- **Daily and monthly copies:** the first run of each UTC day also writes a `daily/` copy, and the
  first run of each month a `monthly/` copy.
- **Expiry:** bucket lifecycle rules remove hourly copies after 2 days, daily after 30 and monthly after
  12 months. The backup job never has permission to delete anything.
- **Daily restore check:** at 06:15 the server downloads the newest copy, decrypts it, validates it, and
  checks that trades, fills, net P&L, checksum and the exact bytes match what was recorded when it was
  taken.
- **Encryption:** [age](https://age-encryption.org) (X25519). The public key (`age1…`) is in
  `/etc/tradepro.env`; the private key file is named by `TRADEPRO_BACKUP_IDENTITY_FILE`.
  **Keep an offline copy of the private key.** Without it no backup can be read.

| Task | Command |
| --- | --- |
| Back up now | `sudo systemctl start tradepro-backup && journalctl -u tradepro-backup -n 5` |
| Check now | `sudo systemctl start tradepro-verify && journalctl -u tradepro-verify -n 5` |
| Rebuild a journal from the newest backup (keeps the current one aside) | `cd /opt/tradepro/current && sudo -u tradepro bash -c 'set -a; . /etc/tradepro.env; node node_modules/tsx/dist/cli.mjs scripts/ops.ts restore --to /opt/tradepro/data'`, then `sudo systemctl restart tradepro` |
| **PC:** download and decrypt the newest backup | `npm run backup:pull` (with `TRADEPRO_BACKUP_PAR` and `TRADEPRO_BACKUP_IDENTITY_FILE` set) |

### Alert: "Trade Pro backup failed"

1. Read the error: `journalctl -u tradepro-backup -n 30`.
2. Act on what it says:
   - **"Journal failed validation"**: the journal file itself is damaged. **Do not restart anything.**
     Earlier backups are untouched. Restore the newest good one (table above). The damaged file is
     kept aside automatically.
   - **"Upload failed: HTTP 401/404"**: the Object Storage upload link expired or was deleted. Create a
     new pre-authenticated request (Phase 1 script) and update `TRADEPRO_BACKUP_PAR`.
   - **Network errors**: usually temporary. The next hourly run retries. If it repeats for 3 hours, check
     the server's internet access.

### Alert: "Trade Pro backup check FAILED"

The alert lists what didn't match.

- **"min old"**: backups stopped running. Check `systemctl list-timers tradepro-backup`, then follow
  "Trade Pro backup failed" above.
- **A decrypt error**: the server's identity file doesn't match the public key in
  `/etc/tradepro.env`. Fix the configuration. Existing backups are still readable with the original
  private key.
- **"checksum", "trades" or "net P&L" differ**, or **"not byte-identical"**: the stored copy was
  altered or corrupted. Run a backup now, then check again. If the new copy verifies, the old copy was
  bad. If not, stop and investigate before trusting any backup.

## Self-healing

**What restarts what**

| Problem | Noticed by | Action | Limit |
| --- | --- | --- | --- |
| The gateway process exits or crashes | systemd (`Restart=always`) | Starts it again after 5 s | 3 starts in 10 min. Then systemd stops, and `tradepro-alert@` sends "stopped restarting tradepro" |
| The gateway is frozen (still running, not answering) | `tradepro-probe.timer`, every minute: HTTP `/api/health` plus a WebSocket handshake, from the server itself | After 2 failed checks in a row: `systemctl restart tradepro` | The same 3 in 10 min, then "stopped restarting the gateway" |
| The market-data feed stops delivering | The gateway's watchdog, every 15 s (no contact for 30 s on the simulator, 90 s on the delayed feed) | Starts a fresh provider for the same source | 3 in 10 min, then "stopped restarting market data". Sends "recovered" when data flows again |
| The other server stops answering | The probe, when `TRADEPRO_PEER_URL` is set | Alerts after 3 misses a minute apart | Once per outage, plus "recovered" |
| Oracle stops a VM (idle rule) | The hourly GitHub Actions check (`.github/workflows/uptime.yml`) | Starts the VM through the OCI CLI, waits for Trade Pro to answer | Alerts with the result either way |

Tradovate is not watched by the feed watchdog: when its session drops, the gateway already switches to the
delayed feed by itself.

Every restart and give-up is written to the audit log (`ops.restart`, `ops.gave-up`, `ops.recovered`). It
is shown under **Settings → System → Self-healing**.

### Alert: "Trade Pro stopped restarting …"

Something failed 3 times in 10 minutes, so automatic restarts are paused instead of looping.

1. Look at the reason:
   - Gateway: `journalctl -u tradepro -n 80`
   - Probe: `journalctl -u tradepro-probe -n 30`
   - Market data: **Settings → System → Self-healing**.
2. Common causes:
   - `data/` is not writable, or the disk is full (see "Disk full").
   - A bad `/etc/tradepro.env` value (the gateway prints the exact error and exits).
   - Yahoo refusing requests (`HTTP 429`). Switch to the simulator in **Settings → Data & brokers** and try
     again later.
3. After fixing it: `sudo systemctl reset-failed tradepro && sudo systemctl restart tradepro`. The feed
   watchdog re-arms by itself once data flows again.

### Alert: "Trade Pro: <server> is down"

Sent by the other server (3 misses a minute apart) or by the hourly outside check.

1. Open `https://<that server>/status`. If it loads, the problem was short; the alert said what was seen.
2. If it does not load, SSH in. If SSH fails too, open the Oracle console:
   - If the VM is **Stopped**, start it there. The outside check does this by itself when it is set up.
   - If it is **Running** but unreachable, reboot it from the console.
3. On the server: `systemctl status tradepro caddy`, then `journalctl -u tradepro -n 80`.

### Alert: "Trade Pro failed over" *(fires once Phase 2 exists)*

The template is ready and tested (`npm run ops -- alert-test failover`). Nothing sends it until the two-server
setup exists.

### Alert: "Trade Pro deploy failed" *(fires once Phase 3 exists)*

The template is ready and tested. The deploy pipeline will send it when a release fails its health check and
the previous version keeps running.

## Thresholds

The gateway checks these every 10 minutes. Each one alerts once, then again at most once a day while it
lasts. It re-arms as soon as the condition clears.

| Check | Alert at | Source |
| --- | --- | --- |
| Disk | 80% used | The filesystem holding `data/` |
| Certificate | Expires in under 14 days | The certificate your site actually serves (a TLS connection to its own address, hourly). Only when public |
| Bandwidth | 50% of 10 TB this month | Bytes the gateway sent (HTTP and WebSocket). Caddy/TLS overhead and other programs are not counted |

### Alert: "Trade Pro disk NN% full"

1. `sudo du -xh /opt/tradepro/data /var/log --max-depth=1 | sort -h | tail`
2. Shrink the system journal: `sudo journalctl --vacuum-size=200M`
3. Old market-history caches (`data/history-*.json`) are safe to delete. They are re-downloaded. Never
   delete `journal.json`, `auth.json` or `audit.jsonl`.

### Alert: "Trade Pro certificate expires in N days"

Caddy normally renews 30 days before expiry, so this means renewal is failing.

1. Run `journalctl -u caddy -n 50`. Usually DNS no longer points at this server (check DuckDNS), or port 80
   is blocked.
2. Run `sudo systemctl restart caddy`.

### Alert: "Trade Pro used NN% of free bandwidth"

Normal use is about 2 MB per hour per open browser tab (DECISIONS 57), far below 10 TB. Reaching 50% means
something is wrong. Check **Settings → System → Data sent** for when it started. Sign out unknown devices in
**Settings → Security**. Oracle bills outbound traffic above the free allowance.

## Phone alerts (ntfy)

1. Install the **ntfy** app on your phone.
2. Pick a topic name nobody can guess, for example from **PC**:
   `node -e "console.log('tradepro-' + require('crypto').randomBytes(12).toString('hex'))"`
3. Subscribe to that topic in the app.
4. On the server, add it to `/etc/tradepro.env`: `TRADEPRO_NTFY_TOPIC=<your topic>`. Then run
   `sudo systemctl restart tradepro`.
5. Test every alert. Each one is marked TEST:
   `cd /opt/tradepro && sudo -u tradepro --preserve-env=HOME node --env-file=/etc/tradepro.env node_modules/tsx/dist/cli.mjs scripts/ops.ts alert-test all`
   You should get 10 notifications. The command prints which ones ntfy accepted.

The topic name works like a password: anyone who knows it can read the alerts. That is why alerts never
contain prices, trades, account names or addresses. Trade Pro sends at most 30 alerts a day; ntfy's free
limit is 250.

## Status page

- `https://<your address>/status` is a page anyone can open, with no sign-in. It shows:
  - uptime and response time
  - this server's name and role
  - the market-data state, the running version
  - the last backup and backup check
  - certificate expiry
- `/api/status` is the same data as JSON. It is what the other server and the outside check read.
- It shows no account, trade or personal data, and no IP addresses or client counts. Those are only in
  **Settings → System**, after sign-in.

## Outside check (GitHub Actions)

`.github/workflows/uptime.yml` runs hourly and uses about 720 of the roughly 2,000 free minutes a month.

1. In the GitHub repository, open **Settings → Secrets and variables → Actions → Variables**. Add
   `TRADEPRO_SERVERS`, with one line per server: `<name> <https-url> <instance-OCID>`.
2. Add the secret `NTFY_TOPIC` (the same topic as above).
3. Optional, for automatically starting a VM that Oracle stopped: a separate OCI user that can only see and
   power instances.
   1. In the Oracle console, create a group `TradeProWatchers` and a user `tradepro-watch` in it. Then add
      this policy (replace `<compartment>`):

      ```
      Allow group TradeProWatchers to read instances in compartment <compartment>
      Allow group TradeProWatchers to use instances in compartment <compartment> where request.permission = 'INSTANCE_POWER_ACTIONS'
      ```

      OCI has no start-only permission. Power actions include start, stop and reset, and policies can only
      allow, never subtract. This user cannot create, change or terminate anything.
   2. On your **PC**, create its API key. You run this; the private key stays with you:
      `oci setup keys --key-name tradepro-watch --output-dir $HOME/.oci`
      Upload the public key to the `tradepro-watch` user in the console.
   3. Add the secrets `OCI_CLI_USER`, `OCI_CLI_TENANCY`, `OCI_CLI_FINGERPRINT`, `OCI_CLI_REGION` and
      `OCI_CLI_KEY_CONTENT` (the private key file's contents) with
      `gh secret set OCI_CLI_KEY_CONTENT < $HOME/.oci/tradepro-watch.pem`.
4. Run it once by hand: **Actions → uptime → Run workflow**.

## Push notifications to phones (Web Push)

- **Keys:** `data/push.json`, generated by the gateway on first start, mode 600. It is not in the encrypted
  backups (those hold the journal only). If it is lost, the gateway makes new keys and every device has to tap
  "Send alerts to this device" again; nothing else is affected.
- **Devices:** `data/push-subs.json`. Remove one in **Alerts → Phone & background delivery**; devices that
  uninstalled the app are dropped automatically (404/410).
- **Limits:** 60 pushes per rolling hour. Each guardrail warning is sent once per day or per news event.
- **Subject:** the HTTPS address, or `TRADEPRO_PUSH_SUBJECT=mailto:you@example.com` in the env file if you prefer
  that push services can contact you there. You add this line yourself; Trade Pro never fills in an address.
- **Not arriving?** Use **Send a test**. If it reports "No device accepted the message", the device list shows the
  error. On iPhone, push only works from the home-screen app (iOS 16.4+), not from a Safari tab.

## Planned sections

- Failover between two servers *(Phase 2, planned)*
- Deploy failed / rolled back *(Phase 3, planned)*
