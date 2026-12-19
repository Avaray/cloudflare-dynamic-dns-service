# Installing CDDS as a systemd service (Linux, root)

Short guide to running CDDS as a `systemd` service managed by the built-in CLI. The service runs as `root` and restarts automatically on failure and at boot.

## Prerequisites

- A systemd-based Linux distribution
- One JavaScript runtime: Node.js 18+, Bun, or Deno (`curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs` for Node on Debian/Ubuntu)
- A Cloudflare API token (or Global API key + email) with DNS edit permission for your zone

## 1. Install CDDS

```bash
sudo npm install -g cloudflare-dynamic-dns-service
# or: sudo bun add -g cloudflare-dynamic-dns-service
# or: sudo deno install -A -n cdds npm:cloudflare-dynamic-dns-service
```

## 2. Create the configuration

Run the interactive wizard (as your normal user — the file will be owned by you; the service only needs to read it):

```bash
mkdir -p ~/cdds && cd ~/cdds
cdds
```

Answer the prompts (API key/token, targets, TTL, IP type, log level). This creates `~/cdds/.env`. Verify it before installing the service:

```bash
cdds --env ~/cdds/.env check
```

## 3. Install and start the service

```bash
cd ~/cdds
sudo cdds --env ~/cdds/.env
```

In the menu choose **Manage Systemd Service → Install Service**. This writes `/etc/systemd/system/cloudflare-dynamic-dns-service.service` (with the absolute config path and your runtime baked in), runs `systemctl daemon-reload`, enables the unit at boot, and starts it now.

> Always pass `--env` (or set `CDDS_ENV_PATH`) when running the service manager root-owned, so it operates on the intended config file.

## 4. Verify and manage

```bash
cdds status                 # daemon + systemd service state
cdds logs --systemd         # follow the service journal
cdds logs --systemd -n 20   # last 20 journal lines
sudo cdds --env ~/cdds/.env # reopen the service manager (reload / stop / remove)
```

Changes to `.env` take effect after **Reload** in the manager (or `sudo systemctl restart cloudflare-dynamic-dns-service`).

## Notes

- The generated unit runs as `User=root` (required for `systemctl` management and `/etc` journal access), waits for `network-online.target`, and is hardened with `ProtectSystem=strict`, `NoNewPrivileges=true` and `PrivateTmp=true`, with write access limited to the config/log directory.
- Service logs go to the journal by default (`CDDS_LOG_FILE` stays off under systemd unless configured); view them with `cdds logs --systemd` or `journalctl -u cloudflare-dynamic-dns-service`.
- To uninstall: open the service manager as above and choose **Remove Service** (stops the unit, disables it, deletes the unit file, reloads systemd).
