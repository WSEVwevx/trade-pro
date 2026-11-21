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

## Planned sections

- Server down, failover *(Phase 2, planned)*
- Deploy failed / rolled back *(Phase 3, planned)*
- Disk, certificate, bandwidth *(Phase 6, planned)*
