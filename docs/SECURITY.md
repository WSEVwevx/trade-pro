# Security

What protects Trade Pro, how it was tested, and what is still a risk. Run the automated check against
any running Trade Pro, but only one you own:

```powershell
npm run security-check -- https://mytrades.duckdns.org
```

## Signing in

| Layer | How it works |
| --- | --- |
| **Password** | Stored as a salted scrypt hash in `data/auth.json` (file mode 600). Mandatory on the internet, with at least 12 characters, and it cannot be removed from the app there. Reset it on the server with `npm run set-password`. |
| **Passkeys** | WebAuthn: Face ID, Touch ID, Windows Hello, a phone or a security key. The private key never leaves your device; only the public key and a signature counter are stored. User verification (biometric or device PIN) is **required**, so a passkey counts as two factors and skips the code. Passkeys are bound to the exact web address, challenges are single-use and expire after 5 minutes, and the login options reveal nothing about which keys exist. |
| **Two-factor (TOTP)** | A 6-digit code from any authenticator app (RFC 6238; implementation checked against the RFC's published test vectors). Each code works once (replay-protected), with ±30 s clock tolerance. Setup expires after 10 minutes. Turning it off needs the password *and* a code. |
| **Recovery codes** | 10 one-time codes shown once at setup, stored only as SHA-256 hashes. |
| **Rate limiting** | 5 failed sign-ins (password, code or passkey) per address per minute, plus 30 per minute in total. A guesser at one address cannot lock out the owner at another. Behind Caddy the real address comes from the proxy, and only when the gateway listens on 127.0.0.1. |
| **Sessions** | Random 256-bit tokens. Only their SHA-256 is stored (`data/sessions.json`, mode 600), so a deploy or a switch keeps you signed in while the file alone cannot be used to sign in. They end after 12 hours, on sign-out (on the server too), when revoked from **Settings → Security → Signed-in devices**, or when the password changes. A revoked session's live connection is closed at once, and every WebSocket message re-checks the session. Tokens are never listed or logged. |

## Audit log

`data/audit.jsonl` records sign-ins (success and failure, with method and device), sign-outs, revoked
sessions, password, two-factor and passkey changes, every order action (place, cancel, modify, close,
reverse), risk changes, broker connect and disconnect, journal imports and restores, and coach
settings. Passwords, codes, tokens and keys are never written.

Each entry stores the SHA-256 of the previous entry, so editing, deleting or reordering any past line
is detected. The check runs on start-up and every time **Settings → Security** opens. This is
*tamper-evident*, not tamper-proof: someone with full control of the server could rewrite the whole
chain. The copy of the log on the second server limits that for an attacker who holds only one of them.

## The web page

- **Content-Security-Policy:**
  - Scripts come only from Trade Pro itself (`script-src 'self'`): no third-party scripts, no inline
    scripts and no `eval`.
  - No plugins (`object-src 'none'`).
  - The page cannot be framed (`frame-ancestors 'none'`).
  - `base-uri 'none'`, and forms post only to Trade Pro.
  - Checked in the browser across the trading view, journal, settings and the TradingView view:
    **0 violations**.
- **No third-party script runs in Trade Pro's page.** The TradingView chart is TradingView's own page
  (the same URL their loader script would build) in a cross-origin frame, so the policy is
  `script-src 'self'` with no exceptions. TradingView's code cannot read Trade Pro's session or call
  the gateway as you. Verified: the app page cannot read into the frame.
  A first attempt that ran their loader script inside a sandboxed frame showed a blank chart, because
  the sandbox also applies to TradingView's nested frame. It was replaced by the direct frame.
- **Other headers:**
  - Permissions-Policy turns off camera, microphone, location, payment, USB, serial and Bluetooth.
  - `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and
    `Cross-Origin-Opener-Policy: same-origin`.
  - Caddy adds HSTS (1 year) and `X-Frame-Options: DENY`, and hides the server name.
- **Origins:** the gateway accepts API calls and WebSocket connections only from its own address (CSRF
  and DNS rebinding are refused). POSTs must be JSON, so a plain form on another site can't send one.

## The server (deploy/setup.sh)

- **The gateway** listens on 127.0.0.1 only, behind Caddy with automatic HTTPS. Plain-http public
  addresses are refused at start-up.
- **The service** runs as its own user. Code is owned by root and only `data/` is writable (systemd
  `ProtectSystem=strict`, `NoNewPrivileges`, `PrivateTmp`, `ProtectHome`, kernel protections).
- **SSH:**
  - Key-only (password and keyboard-interactive logins off), and root logins only with a key. This is
    applied only if a key is already installed, so it can't lock you out.
  - fail2ban bans an address for 1 hour after 5 failed SSH logins in 10 minutes.
- **Ports:** only 22, 80 and 443 are open in the cloud firewall (Phase 1 script) and on the VM.

## Two servers and deploys

| Piece | Protection | What it could do if stolen |
| --- | --- | --- |
| **Replication key** (`TRADEPRO_REPL_KEY`, 256 bit) | Sent as a bearer token over HTTPS, compared in constant time. On the servers in `/etc/tradepro.env` (640, root:tradepro) | Read the replication state, send the standby a false copy, switch roles. **Rotate:** delete `~/.tradepro/repl.key` and deploy |
| **Deploy key** (`~/.ssh/tradepro_deploy`) | Forced command, `restrict` (no shell, no forwarding). The receiver accepts a fixed list of actions and checks every argument twice | **Install any release, and provisioning runs as root: treat it as root on both servers** |
| **Smoke key** (`TRADEPRO_SMOKE_KEY`, ≥ 32 characters) | Signs in read-only: every write over HTTP or WebSocket is refused (tested on every deploy) | Read the journal |
| **Fencing permission** | Instance principal: the two VMs may list and power instances in the Trade Pro compartment, nothing else | A compromised server could stop the other one |
| **DuckDNS token** | `/etc/tradepro-duckdns.token` (640) and Caddy's environment file (600) | Repoint your names and obtain certificates for them |
| **Backup upload link** | Can read, write and list, not delete. Contents are encrypted with a key that is not in the link | Download encrypted backups, fill the bucket |
| **Backup private key** | On the servers (600, service user) for the daily restore test, plus your offline copy | Read every backup |

- The servers' SSH host keys are pinned for GitHub (`TRADEPRO_KNOWN_HOSTS`). From your PC the first contact is trusted and
  remembered.
- Pull requests never get secrets: only pushes to `main` deploy. Dependabot's pull requests run the checks only.
- A read-only standby and the single-writer rule mean a stolen session on the standby can change nothing.

## Latest automated check

### Security check — http://localhost:8793 — 2026-11-21 16:32 UTC

| Area | Check | Result | Observed |
| --- | --- | --- | --- |
| Headers | Content-Security-Policy present | PASS | default-src 'self'; script-src 'self'; style-src 'self' 'uns… |
| Headers | CSP has object-src 'none' | PASS | yes |
| Headers | CSP has frame-ancestors 'none' | PASS | yes |
| Headers | CSP has base-uri 'none' | PASS | yes |
| Headers | CSP has default-src 'self' | PASS | yes |
| Headers | CSP has no 'unsafe-eval' and no inline scripts | PASS | none |
| Headers | X-Content-Type-Options: nosniff | PASS | nosniff |
| Headers | Referrer-Policy: no-referrer | PASS | no-referrer |
| Headers | Permissions-Policy blocks camera/mic/location | PASS | set |
| Access | 15 protected endpoints refuse anonymous requests | PASS | 15/15 |
| Access | …and refuse a forged session token | PASS | 15/15 |
| Access | Health check reveals nothing to strangers | PASS | {"ok":true} |
| Access | Public status shows only whitelisted fields | PASS | backup,cert,deploy,feed,generatedAt,overall,problems,respons |
| Origin | Another website is refused (CSRF) | PASS | 403 |
| Origin | Form posts (no JSON) are refused | PASS | 415 |
| Origin | Unknown Host header refused (DNS rebinding) | PASS | 403 |
| WebSocket | Another website cannot connect | PASS | rejected 401 |
| WebSocket | No data before sign-in; dropped after 5 s | PASS | closed 4401 |
| WebSocket | Forged token is dropped | PASS | closed 4401 |
| Requests | Path traversal does not escape the app folder | PASS | served the app page |
| Requests | Malformed URL gets 400, gateway stays up | PASS | 400, then 200 |
| Requests | Oversized sign-in body is cut off | PASS | connection closed |
| TLS | HTTPS | not tested | not tested (http URL) |
| Ports | Open ports | not tested | skipped for localhost (the gateway binds to 127.0.0.1 only) |
| Sign-in | Guessing is slowed: 6th+ wrong password in a minute refused | PASS | 3 of 7 refused as too many (this address is now locked out for 1 minute) |

23 passed, 0 failed, 2 not tested.

*Local run against a test gateway with a password set. The HTTPS, HSTS, certificate, old-TLS and open-port checks need the
real server: run the command at the top once it is up and paste the result here.*

## Known risks (honest list)

1. **`style-src 'unsafe-inline'`.** Needed by the printable report's inline styles. Inline *scripts*
   stay blocked, so this permits CSS injection, not code execution.
2. **The session token is in the browser's sessionStorage.** A cross-site-scripting bug would expose
   it. The strict policy (no inline or third-party scripts in the app's origin) is the main defence;
   sessions also expire after 12 hours and can be revoked remotely.
3. **The rate limit is in memory.** A restart resets it, and it can't stop a very large botnet spread
   across many addresses beyond the 30-per-minute global cap. A 12+ character password and
   two-factor make guessing impractical anyway.
4. **The audit log is tamper-evident, not tamper-proof.** See above.
5. **Passkey sign-in is verified against a software authenticator in automated tests** (registration,
   sign-in, wrong site, replay, missing user verification, unknown key, expiry). It has not been tried
   with a real phone or Windows Hello yet, because that needs your device.
6. **The printable report frame was not exercised under the new policy in the browser** (the test
   journal was empty). It is a sandboxed same-page frame, and its inline styles are allowed.
7. **GitHub can deploy.** Anyone who can push to `main` can run code on the servers. Use two-factor on GitHub and keep the
   repository private.
8. **Requests that arrive through the other server's proxy** show that server's address to the rate limiter, so the per-address
   limit becomes a shared one for them. The global limit still applies.
9. **The server-side scripts have not run on Linux yet** (syntax-checked, and their logic rehearsed by the local harness).
10. **Delayed and simulated data, the Tradovate adapter** (tested against a mock only) and prop-firm
   rules are outside this document. See README.md.
