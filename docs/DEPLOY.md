# Put Trade Pro on the internet, running itself, for free

Two small free cloud servers run Trade Pro at one address such as `https://mytrades.duckdns.org`. One is the
**primary**; the other is a **standby** with a continuously updated copy. If the primary dies, the standby takes
over. Pushing a commit deploys it. You choose the password; nothing else needs typing on a server.

> **Status.** Everything below is built and tested on a PC ([what was measured](OPERATIONS.md#measured)).
> **It has not run on Oracle, GitHub or a Linux server yet**, because that needs your accounts. The first
> run is the real test: expect to find something, and read the error it prints.

![How the pieces fit together](architecture.svg)

## What it costs

$0, if you keep the Oracle account **Always Free** (do *not* upgrade it to Pay As You Go).

| Service | Free limit | What this uses | Can it bill you? |
| --- | --- | --- | --- |
| Oracle Always Free | 2 × VM.Standard.E2.1.Micro, 200 GB disk, 20 GB Object Storage, 50,000 requests/month, 10 TB out | 2 VMs, 100 GB disk, about 800 backup requests/month | Not while the account stays Always Free. **If you upgrade it, usage above the limits is billed.** The scripts refuse any other VM shape, more than 2 VMs or disks over 50 GB. |
| GitHub Free (private repo) | about 2,000 Linux minutes a month | hourly outside check ≈ 720, nightly tests, weekly drill, each deploy ≈ 10. Near the limit if you deploy more than about twice a day. | Default spending limit is $0: jobs stop instead of billing. **Don't raise it.** |
| DuckDNS, Let's Encrypt, ntfy.sh | see decisions 61 and 104 | 3 names, 4 certificates, at most 30 alerts a day | No |

**Oracle may stop free VMs it considers idle** (95th-percentile CPU and network under 20% over 7 days). Trade Pro
never fakes load. A stopped primary is a failover; the hourly outside check starts stopped VMs again.

## Set it up once (about 45 minutes)

Run every command in PowerShell in the Trade Pro folder on your PC. The order matters.

### 1. Accounts (only you can do this)

1. **Oracle:** sign up at cloud.oracle.com/free. Pick the home region nearest to you; it can't be changed. The
   card is for identity only. Stay on Always Free.
2. **DuckDNS:** sign in at duckdns.org and create three subdomains: one public (`mytrades`) and one per server
   (`mytrades-a`, `mytrades-b`). Save the token shown at the top into a file called `.tradepro-duckdns-token` in
   your user folder.
3. **ntfy:** install the ntfy app on your phone. Step 4 gives you the topic to subscribe to.
4. **GitHub:** create a **private** repository. Don't push yet.

### 2. Tools

```powershell
winget install Oracle.OCI-CLI
```

```powershell
winget install GitHub.cli
```

Connect the OCI CLI to your account. It asks for your user and tenancy OCIDs (console → your profile) and makes an
API key. Upload the public key it prints in the console under **My profile → API keys**.

```powershell
oci setup config
```

```powershell
gh auth login
```

### 3. Names

```powershell
Copy-Item deploy\infra\infra.example.json deploy\infra\infra.json
```

Open `deploy\infra\infra.json` and put in your three DuckDNS names. Leave `compartment` empty to use the root
compartment.

### 4. Keys that belong to this system

The deploy key (SSH, can only run the deploy receiver):

```powershell
npm run deploy -- --keygen
```

The backup key. Copy the file somewhere offline: without it no backup can be read. Copy the `age1…` line it prints
into `~\.tradepro\backup-recipient.txt`.

```powershell
npm run ops -- keygen --out "$HOME\.tradepro\backup-identity.txt"
```

The phone alert topic. Subscribe to the printed name in the ntfy app. It works like a password.

```powershell
node -e "const t='tradepro-'+require('crypto').randomBytes(12).toString('hex');const fs=require('fs'),p=require('os').homedir()+'/.tradepro';fs.mkdirSync(p,{recursive:true});fs.writeFileSync(p+'/ntfy-topic',t);console.log(t)"
```

### 5. Build the servers

```powershell
npm run infra -- plan
```

```powershell
npm run infra -- apply
```

```powershell
npm run infra -- backup-link
```

`apply` creates the network, opens ports 22, 80 and 443, makes the backup bucket and its expiry rules, the
fencing permission and both VMs, then points the two server names at them. Run it again any time: the second
run says "Nothing to change".

### 6. First install, then your password

```powershell
npm run deploy
```

It waits for nothing but the servers' first boot (a few minutes after step 5; run it again if it says they don't
answer). At the end it prints one `ssh` command: run it and **type the password you want** (12+ characters, hidden).
That makes server `a` the primary; `b` fetches its copy and unlocks by itself within a minute.

Then open `https://mytrades.duckdns.org`. Turn on a passkey or two-factor in **Settings → Security**.

### 7. Move your journal

On the PC: **Journal → Backup → Download backup**. On the website: **Journal → Backup → Restore** → *Merge*. The
server snapshots its data first.

**Daily restore test (recommended).** It needs the backup private key on the servers (decision 65). Run both lines for
`mytrades-a`, then again for `mytrades-b`:

```powershell
scp -i $HOME\.ssh\tradepro_admin $HOME\.tradepro\backup-identity.txt ubuntu@mytrades-a.duckdns.org:
```

```powershell
ssh -i $HOME\.ssh\tradepro_admin ubuntu@mytrades-a.duckdns.org "sudo install -m 600 -o tradepro -g tradepro backup-identity.txt /opt/tradepro/data/backup-identity.txt && rm backup-identity.txt && echo TRADEPRO_BACKUP_IDENTITY_FILE=/opt/tradepro/data/backup-identity.txt | sudo tee -a /etc/tradepro.env >/dev/null && sudo systemctl enable --now tradepro-verify.timer"
```

### 8. Automatic deploys from GitHub

These give GitHub exactly what the pipeline needs. Every value is read from a file or your settings; none is
printed. Replace the three names.

```powershell
gh variable set TRADEPRO_PUBLIC_NAME --body "mytrades.duckdns.org"
```

```powershell
gh variable set TRADEPRO_NODE_A --body "mytrades-a.duckdns.org"
```

```powershell
gh variable set TRADEPRO_NODE_B --body "mytrades-b.duckdns.org"
```

```powershell
Get-Content "$HOME\.tradepro\known_hosts" -Raw | gh variable set TRADEPRO_KNOWN_HOSTS
```

```powershell
Get-Content "$HOME\.ssh\tradepro_deploy" -Raw | gh secret set TRADEPRO_DEPLOY_KEY
```

```powershell
Get-Content "$HOME\.tradepro\repl.key" -Raw | gh secret set TRADEPRO_REPL_KEY
```

```powershell
Get-Content "$HOME\.tradepro\smoke.key" -Raw | gh secret set TRADEPRO_SMOKE_KEY
```

```powershell
Get-Content "$HOME\.tradepro\ntfy-topic" -Raw | gh secret set TRADEPRO_NTFY_TOPIC
```

```powershell
Get-Content "$HOME\.tradepro\backup-par.url" -Raw | gh secret set TRADEPRO_BACKUP_PAR
```

```powershell
Get-Content "$HOME\.tradepro\backup-recipient.txt" -Raw | gh secret set TRADEPRO_BACKUP_RECIPIENT
```

```powershell
Get-Content "$HOME\.tradepro-duckdns-token" -Raw | gh secret set TRADEPRO_DUCKDNS_TOKEN
```

Then push. Set up the hourly outside check as well ([OPERATIONS.md](OPERATIONS.md#outside-check-github-actions)).

**Trust note.** Whoever holds the deploy key can install code on the servers. Keep two-factor on for GitHub, and
don't add people to the repository whom you would not give the server to (decision 106).

### 9. Prove it

| Check | How | Expect |
| --- | --- | --- |
| Rebuild from nothing | `npm run infra -- recreate b --yes` | `b` comes back serving HTTPS with no hand edits |
| Planned stop | On the primary: `sudo systemctl stop tradepro` | Seconds of pause; no fill lost; then start it again |
| Crash | Stop the primary's VM in the Oracle console | Takeover about 2 minutes later, with a phone alert |
| Broken release | Push a commit that breaks the page | The pipeline fails, users see nothing, ntfy says why |
| Standby cut off | `npm run chaos` | The public site never blinks and the primary alerts |

Write the numbers into [OPERATIONS.md](OPERATIONS.md#measured), next to the local ones.

## Every day: nothing

| What happens | By itself |
| --- | --- |
| You push to `main` | Typecheck, tests, build, security audit, size budget → standby → smoke test → switch → public smoke test → other server. On any failure: rolled back, with the reason on your phone |
| A process crashes or hangs | Restarted, at most 3 times in 10 minutes, then an alert |
| The primary dies | The standby confirms it is stopped, takes over, repoints the name, alerts |
| Oracle stops a VM | Started again within the hour; it rejoins as standby |
| Every hour / every day | Encrypted backup / a real restore test of the newest one |
| Every night | Full browser test suite; a failure opens a GitHub issue |
| Every Sunday 06:17 UTC | Chaos drill on the standby |
| Every Monday | Dependency updates: minor and patch merge after the checks pass, major waits for you |
| Certificates | Renewed by Caddy |

When something needs you, the phone alert names the section in [OPERATIONS.md](OPERATIONS.md).

## By hand

| Task | Command (PC) |
| --- | --- |
| Deploy without GitHub (same steps) | `npm run deploy` |
| See what a deploy would do | `npm run deploy -- --plan` |
| Smoke test the live site | `npm run deploy -- --smoke https://mytrades.duckdns.org` |
| Accept a bigger bundle | `npm run deploy -- --update-budget`, then commit |
| Server list and addresses | `npm run infra -- status` |
| Open a server | `ssh -i $HOME\.ssh\tradepro_admin ubuntu@mytrades-a.duckdns.org` |
| Forgot the password (on the primary) | `cd /opt/tradepro && sudo -u tradepro env TRADEPRO_DATA=/opt/tradepro/data node node_modules/tsx/dist/cli.mjs scripts/set-password.ts && sudo systemctl restart tradepro` |

**Where the keys are** (all on your PC, none in the repository)

| File | What it is |
| --- | --- |
| `~/.ssh/tradepro_deploy` | Deploy key (forced command only) |
| `~/.ssh/tradepro_admin` | Your own SSH key to the servers |
| `~/.tradepro/repl.key`, `smoke.key` | Replication key, read-only smoke key |
| `~/.tradepro/backup-identity.txt` | **Backup private key. Keep an offline copy.** |
| `~/.tradepro/backup-par.url`, `ntfy-topic` | Backup upload link, alert topic |
| `~/.tradepro-duckdns-token` | Your DuckDNS token |

## One server instead

On any Ubuntu 22.04/24.04 VM (Oracle, or Google's e2-micro; **Google bills traffic above 1 GB a month, so set a
$1 budget alert**): `npm run deploy:pack`, copy `deploy-out\tradepro-deploy.tar.gz` to it, then:

```bash
mkdir -p tradepro && tar -xzf tradepro-deploy.tar.gz -C tradepro && cd tradepro && sudo bash deploy/setup.sh --domain mytrades.duckdns.org
```

It asks nothing, and prints the one command that sets your password. To keep the name pointed at the server, put the
DuckDNS token in `/etc/tradepro-duckdns.token` first. There is no failover and a deploy restarts the app.

## Differences from running on your PC

- **Prices:** Yahoo may refuse cloud addresses. Switch to the simulator (labelled SIMULATED) in **Settings → Data**.
- **AI coach:** Ollama does not fit in 1 GB; the server uses the template coach (or your own Claude key, billed by
  Anthropic).
- **Tradovate:** your password goes over HTTPS to *your* server and is never saved. Some prop firms restrict logins
  from data centres. A failover drops the Tradovate session: sign in again.
- **A switch or deploy** keeps you signed in, pauses orders for a second or two, and reconnects by itself.

## Troubleshooting

- **The site can't be reached, or a certificate error:** `journalctl -u caddy -n 50`. Usually a name does not point at
  its server (`npm run infra -- status` fixes that) or the DuckDNS token is wrong.
- **"waiting for its first copy of the data":** a new server whose primary is not up, or no password set yet (step 6).
- **"Forbidden origin":** you opened the server by its IP. Use the name.
- **The deploy says a server is fenced:** a failover is being decided; wait 2 minutes. If it stays, follow
  [Failover blocked](OPERATIONS.md#alert-trade-pro-failover-needs-you).
- **Out of host capacity** from `infra apply`: Oracle has no free Micro in that domain now. Run it again later.

## Settings on the servers (`/etc/tradepro.env`, written by the deploy)

| Setting | Meaning |
| --- | --- |
| `TRADEPRO_PUBLIC_URL` | Turns on public mode: only these HTTPS addresses are accepted and a password is required |
| `TRADEPRO_HOST`, `TRADEPRO_PORT`, `TRADEPRO_DATA` | Loopback address, port, data folder |
| `TRADEPRO_NODE`, `TRADEPRO_PEER_URL`, `TRADEPRO_REPL_KEY` | This server's letter, the other server, the shared key |
| `TRADEPRO_FENCE_CMD`, `TRADEPRO_WITNESS_URLS` | How to confirm the other VM is stopped; the online check before doing so |
| `TRADEPRO_SMOKE_KEY` | Read-only sign-in for smoke tests |
| `TRADEPRO_BACKUP_*`, `TRADEPRO_NTFY_TOPIC`, `TRADEPRO_PUSH_SUBJECT` | Backups, alerts, push contact |
