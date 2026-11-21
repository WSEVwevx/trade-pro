# Put Trade Pro on the internet for free

Trade Pro runs on a small free cloud computer (a "VM") and you open it from any browser at an address
like `https://mytrades.duckdns.org`. It stays on when your PC is off.

What you get:

- **HTTPS**: a real certificate from Let's Encrypt, set up and renewed automatically by Caddy.
- **A password**: it is mandatory and the app refuses to start without one. It needs at least 12
  characters and cannot be removed from inside the app. Wrong guesses are limited to 5 a minute per
  address and 30 a minute in total.
- **A locked-down service**: Trade Pro listens only on the server's own loopback address, behind Caddy.
  It runs as its own user and can write only to its data folder. It restarts automatically and starts
  on boot.

Time needed: about 45 minutes the first time. Cost: $0 if you stay within the free limits below.
Both providers ask for a card to verify your identity.

## 1. Choose a provider

| | **Oracle Cloud Always Free** (recommended) | **Google Cloud free tier** |
| --- | --- | --- |
| Computer | VM.Standard.E2.1.Micro (AMD, 1 GB RAM); up to 2 | 1 × e2-micro (1 GB RAM), only in us-west1, us-central1 or us-east1 |
| Outbound data | 10 TB / month | **1 GB / month**; more is billed to your card |
| Disk | Boot volume included | 30 GB *standard* persistent disk |
| Catch | Oracle may **stop idle free VMs** (95th-percentile CPU and network under 20% over 7 days). Trade Pro is light, so this can happen. You get an email; start it again in the console. | Usage beyond the free limits is charged. Set a budget alert (step 2B). |
| Can it bill you? | No, unless you upgrade the account to Pay As You Go | Yes, beyond the limits |

**How much data Trade Pro uses.** Measured with the gateway's WebSocket compression:

- About **2 MB per hour** with a chart open, streaming simulated order flow (0.6 KB/s).
- The page itself is about 0.5 MB on the first visit, then cached.

So Google's 1 GB covers roughly 400 hours of use a month. Oracle's 10 TB is effectively unlimited.

Sources: [Oracle Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm),
[Google free features](https://docs.cloud.google.com/free/docs/free-cloud-features). Free tiers change;
check those pages before you sign up.

## 2A. Oracle: create the server

1. Sign up at **cloud.oracle.com/free**.
   - Your **home region** cannot be changed later, and free VMs exist only there. Pick the one nearest to you.
2. Menu → **Compute → Instances → Create instance**.
   - **Image**: *Change image* → **Canonical Ubuntu 24.04**.
   - **Shape**: *Change shape* → *Specialty and previous generation* → **VM.Standard.E2.1.Micro** (it is
     marked *Always Free-eligible*).
   - **Networking**: create a new virtual cloud network with a **public subnet**, and keep *Assign a
     public IPv4 address* ticked.
   - **SSH keys**: *Generate a key pair for me* → **Save private key**. You need this file to log in.
   - Click **Create**. Wait for *Running*, then copy the **Public IP address**.
3. Open the web ports in Oracle's firewall.
   - On the instance page, click the **subnet** → **Security** (or *Security lists*) → the default list
     → **Add ingress rules**.
   - Add two rules, both with source `0.0.0.0/0`, protocol TCP: one with destination port **80**, one
     with **443**.
   - Port 80 is only used to obtain the certificate and to redirect to HTTPS.
   - The setup script opens the same ports in the VM's own firewall.

## 2B. Google: create the server (alternative)

1. Sign up at **cloud.google.com/free** and create a project.
2. **Billing → Budgets & alerts → Create budget**: amount **$1**, alerts at 50% and 100%.
3. **Compute Engine → VM instances → Create instance**.
   - Region **us-central1**, **us-east1** or **us-west1**.
   - Machine type **e2-micro**.
   - Boot disk: **Ubuntu 24.04 LTS**, type **Standard persistent disk**, 30 GB. The default *Balanced*
     disk is not free.
   - Firewall: tick **Allow HTTP traffic** and **Allow HTTPS traffic**. Create.
   - Copy the **External IP**.
4. You log in with the **SSH** button next to the VM. It opens a terminal in your browser, with an
   *Upload file* button.

## 3. Get a free web address (DuckDNS)

1. Go to **duckdns.org**, sign in, and add a subdomain, e.g. `mytrades`. That gives you
   `mytrades.duckdns.org`.
2. Put the server's public IP in **current ip** and click **update ip**.
3. Keep the **token** shown at the top of the page. The setup script can use it to keep the address
   pointed at your server.

## 4. Build the upload package (on your PC)

In the Trade Pro folder:

```powershell
npm run deploy:pack
```

This builds the app and creates `deploy-out\tradepro-deploy.tar.gz` (about 0.6 MB). Your `data`
folder is **not** included; step 7 moves your journal over.

## 5. Copy it to the server and run the setup

**Oracle** (from PowerShell on your PC). First let Windows' SSH accept the key file: it refuses a key
that other accounts can read. Adjust the path to where you saved the key.

```powershell
icacls "$HOME\Downloads\ssh-key.key" /inheritance:r /grant:r "$($env:USERNAME):(R)"
```

```powershell
scp -i "$HOME\Downloads\ssh-key.key" deploy-out\tradepro-deploy.tar.gz ubuntu@YOUR_IP:
```

```powershell
ssh -i "$HOME\Downloads\ssh-key.key" ubuntu@YOUR_IP
```

**Google**: click **SSH** on the VM, then **Upload file** and choose `tradepro-deploy.tar.gz`.

Then, in the server terminal:

```bash
mkdir -p tradepro && tar -xzf tradepro-deploy.tar.gz -C tradepro && cd tradepro && sudo bash deploy/setup.sh
```

The script asks for:

1. **Your web address**, e.g. `mytrades.duckdns.org`.
2. **Your DuckDNS token** (optional). With it, a job re-points the address every 10 minutes if the
   server's IP changes.
3. **The Trade Pro password**, twice, at least 12 characters. Typing is hidden. Only a salted scrypt
   hash is stored.

It then:

- adds 1 GB of swap;
- installs Node.js 24 and Caddy;
- installs Trade Pro into `/opt/tradepro`;
- creates the `tradepro` service;
- configures HTTPS;
- opens ports 80/443 on the VM;
- checks that the address points at this server.

It takes about 5 minutes.

## 6. Open it

Go to `https://mytrades.duckdns.org` and sign in. The first visit can take a minute while the
certificate is issued.

## 7. Move your journal over

1. On your PC, in Trade Pro: **Journal → Backup → Download backup**.
2. On the website: **Journal → Backup → Restore**.
   - Choose **Merge** to keep anything already on the server.
   - Choose **Replace** to make the server an exact copy. The server snapshots first either way.

Risk settings, sessions and preferences are set again in **Settings**.

## Differences from running on your PC

- **Prices.** Yahoo may refuse requests from cloud data centres. If the chart shows no data, switch to
  the simulator in **Settings → Data & brokers**. It is clearly labelled SIMULATED.
- **AI coach.** Ollama needs far more than 1 GB of RAM, so the server uses the template coach. An
  optional Claude key also works; it is billed per use by Anthropic.
- **Tradovate.**
  - Your Tradovate password goes over HTTPS to *your* server, is used once to get a token, and is
    never saved.
  - Some prop firms restrict logins from data-centre addresses. Check your firm's rules.
- **Restarts.**
  - A restart signs everyone out (sessions are kept in memory). Sign in again.
  - Trades, journal and settings are on disk in `/opt/tradepro/data`.
- **Backups.** Download a journal backup regularly (**Journal → Backup**). This matters most on Oracle,
  which can reclaim idle free VMs.

## Everyday commands (on the server)

| Task | Command |
| --- | --- |
| Is it running? | `systemctl status tradepro` |
| Live log | `journalctl -u tradepro -f` (HTTPS: `journalctl -u caddy -f`) |
| Restart | `sudo systemctl restart tradepro` |
| Forgot the password | `cd /opt/tradepro && sudo -u tradepro env TRADEPRO_DATA=/opt/tradepro/data npm run set-password && sudo systemctl restart tradepro` |
| Update to a new version | Run step 4 again on your PC, upload the new package, then the same `mkdir … && sudo bash deploy/setup.sh` line. Press Enter to keep the address; your data and password are kept. |

## Troubleshooting

- **The browser says the site can't be reached, or there is a certificate error.** Run
  `journalctl -u caddy -n 50`. Usually one of these is the cause:
  - the DuckDNS address doesn't point at the server's IP (step 3);
  - port 80/443 is closed in the cloud firewall (Oracle: step 2A.3; Google: the HTTP/HTTPS boxes).
- **"Forbidden origin".** You opened the server by its IP or another name. Use the exact address you
  gave the setup script; re-run the script to change it.
- **"Too many attempts — wait a minute".** 5 wrong passwords from your address in a minute. Wait 60
  seconds.
- **The service won't start.** Run `journalctl -u tradepro -n 50`. A message beginning
  `[trade-pro]` says exactly what's wrong (for example, no password set).

## How public mode works (for the curious)

| Setting (in `/etc/tradepro.env`) | Meaning |
| --- | --- |
| `TRADEPRO_PUBLIC_URL=https://name` | Turns on public mode. Requests are accepted only from this exact HTTPS address, plus localhost, so other websites cannot use your session. A password is required and cannot be removed. Plain `http://` addresses are refused. |
| `TRADEPRO_HOST=127.0.0.1` | Address the gateway listens on. Keep it on the loopback address behind Caddy. Any other value without `TRADEPRO_PUBLIC_URL` is refused, because it would expose the gateway without HTTPS. |
| `TRADEPRO_PORT`, `TRADEPRO_DATA` | Port and data folder, as on the PC. |

In public mode, `/api/health` reveals nothing to visitors who aren't signed in. Malformed requests get
a 400 and cannot crash the gateway.
