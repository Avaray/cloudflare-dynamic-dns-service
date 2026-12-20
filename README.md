# **cdds** - Cloudflare Dynamic DNS Service

[![CI](https://github.com/Avaray/cloudflare-dynamic-dns-service/actions/workflows/ci.yml/badge.svg)](https://github.com/Avaray/cloudflare-dynamic-dns-service/actions/workflows/ci.yml)

A lightweight [Dynamic DNS](https://en.wikipedia.org/wiki/Dynamic_DNS) (DDNS) client for [Cloudflare](https://cloudflare.com) users who want to use their own
[domains](https://en.wikipedia.org/wiki/Domain_name) for home-hosted services.

If your [ISP](https://en.wikipedia.org/wiki/Internet_service_provider) frequently changes your IP address, and you want to host services on your home network under a static domain name, **cdds** is a tool for you. It runs efficiently in the background, checks your public [IPv4](https://en.wikipedia.org/wiki/IPv4) or [IPv6](https://en.wikipedia.org/wiki/IPv6) address, and automatically updates your Cloudflare [DNS records](https://en.wikipedia.org/wiki/Domain_Name_System) whenever your IP changes.

## 🚀 Features

- **Interactive [CLI](https://en.wikipedia.org/wiki/Command-line_interface) Setup Wizard:** Just type `cdds` in your terminal and answer a few simple questions. No manual editing of configuration files is required.
- **Service Manager Integrations:** Built-in tools to easily manage the DDNS background service depending on your operating system:
  - **Native Daemon Mode:** Runs in the background (no extra tools required).
  - **[Systemd Service](https://en.wikipedia.org/wiki/Systemd):** Native Linux background service integration (requires `sudo`).
  - **[Windows Task Scheduler](https://en.wikipedia.org/wiki/Windows_Task_Scheduler):** Sets itself up to run automatically as soon as Windows starts or you log in (requires Administrator rights).
  - **[Launchd](https://en.wikipedia.org/wiki/Launchd):** It uses LaunchDaemon on macOS to start the service in the background (requires `sudo`).
  - **[PM2](https://pm2.keymetrics.io/):** Node.js ecosystem process manager integration.
- **Smart DNS Management:**
  - **Dual-Stack Support:** Choose between `ipv4` (A records), `ipv6` (AAAA records), or `both` simultaneously. Only the selected family is managed — records of the other family are left untouched.
  - Auto-discovers Cloudflare Zone IDs.
  - Auto-detects your API credential type (Global Key vs Scoped Token).
  - Multi-target support (update multiple subdomains at once).
- **Verified in-place upgrades:** `cdds upgrade` installs the newest release and verifies the installed binary really reports it before restarting anything; with `--dev` it tracks the latest git commit instead (works for source checkouts and global installs).

## 📋 Requirements

- A JavaScript runtime: [Node.js](https://nodejs.org/) (v18+), [Bun](https://bun.sh/), or [Deno](https://deno.com/).
- A [Cloudflare account](https://dash.cloudflare.com/sign-up) with a domain added.
- A Cloudflare [API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) (recommended) or a [Global API key](https://developers.cloudflare.com/fundamentals/api/get-started/keys/).

## 📦 Installation

To get started, install the package globally using your preferred package manager:

```sh
# using NPM
npm install -g cloudflare-dynamic-dns-service

# using PNPM
pnpm install -g cloudflare-dynamic-dns-service

# using Bun
bun install -g cloudflare-dynamic-dns-service

# using Deno
deno install -g npm:cloudflare-dynamic-dns-service
```

## 🛠️ Usage

After installation, simply run the interactive CLI in your terminal:

```sh
cdds
```

### CLI Menu Options

When you run `cdds`, you will be greeted by an interactive menu with the following options:

1. **Run configuration wizard / Edit existing configuration** — a step-by-step wizard to input your Cloudflare credentials, target subdomains, proxy status, IP type, logging outputs with per-output category toggles, and check interval.
2. **View current configuration** — print the active config file with secrets masked (only shown when a config exists).
3. **Check configuration** — validate the config and probe the Cloudflare API, zones and IP (same checks as `cdds check`).
4. **Logs** — submenu: **Show logs** (recent daemon logs snapshot from file/systemd journal, same as `cdds logs`), **Show logs (real time)** (live follow; Ctrl+C returns to the menu), **Wipe logs** (truncate the log file after confirmation).
5. **Send test notification** — send a test payload to every configured log endpoint (Discord, Slack, Telegram, Google Chat, IFTTT or generic webhook); only shown when an endpoint is configured.
6. **Manage Daemon (built-in)** — start, stop, or reload the native background process (works on all platforms without additional tools).
7. **Manage Systemd Service** (Linux) / **Launchd Service** (macOS) / **Windows Task Scheduler** (Windows) / **PM2 Service** — install and manage the platform service; shown depending on OS and tool availability, root/Administrator may be required.
8. **Check for updates**
9. **Exit**

Wizard keyboard shortcuts: `↑`/`↓` navigate, `Enter` or `Space` select/toggle (in log category lists, switched-off categories are dimmed, **Done** is always the first item, and `Ctrl+T` toggles all categories at once), `Ctrl+←`/`Ctrl+→` jump between fields (the field being left is saved as if you pressed `Enter`), `Ctrl+R` resets the current field to its default value, `Ctrl+D` clears a text field, `Ctrl+H` reveals/hides masked secrets (API key, endpoint URL), and `Ctrl+S` saves and returns to the main menu immediately. If the saved configuration is invalid, `Enter` reopens the wizard to fix the values and `ESC` returns to the main menu.

### Commands

| Command                       | Description                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `cdds`                        | Open interactive UI (configuration wizard + service manager)                                        |
| `cdds start`                  | Run the DDNS updater in the **foreground** (blocks terminal)                                        |
| `cdds start --dry-run`        | Foreground run that only logs what would change, without calling the Cloudflare API                 |
| `cdds start --allow-multiple` | Run even if another CDDS instance is already running (single-instance lock is on by default)        |
| `cdds daemon`                 | Run the DDNS updater in the **background** (detached process)                                       |
| `cdds stop`                   | Stop the background daemon                                                                          |
| `cdds status`                 | Show daemon (incl. its config file path and running version, flagging restart-required when outdated) and installed-service status (`--json` supported) |
| `cdds check`                  | Validate configuration and probe credentials, zones and IP (`--json` supported, exit 1 on failure)  |
| `cdds logs`                   | Show daemon logs (`-f` follow, `-n <lines>`, `--systemd`, `--file <path>`)                          |
| `cdds config`                 | Scriptable config access: `list` / `get` / `set` / `unset` (secrets masked unless `--show-secrets`) |
| `cdds upgrade`                | Check for updates and optionally run a verified in-place upgrade (with `--dev`: track the latest git commit instead of npm releases) |
| `cdds version`                | Print the current version (aliases: `--version`, `-v`)                                              |
| `cdds help`                   | Show help message (aliases: `--help`, `-h`)                                                         |

The `config` subcommands operate on the file selected by `--env`/`CDDS_ENV_PATH`, preserve non-`CDDS_` lines, write atomically with `0600` permissions, and refuse invalid results:

```sh
cdds config list                     # secrets masked (••••1234); --json and --show-secrets supported
cdds config get CDDS_TTL             # prints 120
cdds config set CDDS_TTL=300 CDDS_PROXIED=true
cdds config unset CDDS_ZONE_ID
```

## ⚙️ Configuration

CDDS relies on environment variables for configuration. You can provide these by exporting them in your shell (e.g. `.bashrc`), or by placing them in a configuration file (by default, a `.env` file in the current directory).

> **💡 Custom Config File:** You can use any filename or extension for your configuration file (e.g., `/etc/cdds.conf`). Just point to it using the `CDDS_ENV_PATH` variable. CDDS will seamlessly read from and write to that file.

> **💡 Priority Rule:** System environment variables (like those exported in `.bashrc` or set by systemd) **always take precedence** over values defined in the `.env` file. The `.env` file simply acts as a fallback for missing values.

### Environment Variables

| Variable                            | Description                                                                                                                                                                                                                                                                                                |
| :---------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`CDDS_API_KEY`**                  | Cloudflare API key or token (Auto-detected based on length/format).                                                                                                                                                                                                                                        |
| **`CDDS_API_KEY_TYPE`**             | Force the credential type instead of auto-detection: `key` (Global API key, requires `CDDS_EMAIL`), `token` (scoped token), or `auto` (default).                                                                                                                                                           |
| **`CDDS_EMAIL`**                    | Cloudflare account email (only required if using Global API key).                                                                                                                                                                                                                                          |
| **`CDDS_TARGETS`**                  | Domains to update (comma separated, e.g., `web.example.com,api.example.com`).                                                                                                                                                                                                                              |
| **`CDDS_ZONE_ID`**                  | Cloudflare zone ID. Auto-discovered if left empty.                                                                                                                                                                                                                                                         |
| **`CDDS_TTL`**                      | DNS record TTL in seconds (default `60`).                                                                                                                                                                                                                                                                  |
| **`CDDS_CHECK_INTERVAL`**           | Check interval in minutes (default `5`).                                                                                                                                                                                                                                                                   |
| **`CDDS_IP_TYPE`**                  | IP type to update: `ipv4`, `ipv6`, or `both` for dual-stack (default `ipv4`).                                                                                                                                                                                                                              |
| **`CDDS_LOG_LEVEL`**                | _(legacy)_ Former verbosity setting. No longer shown in the wizard; on read it only seeds default categories (`ip_only` -> only `ip_change`, `warn`/`error` -> only `errors`). `CDDS_LOG_ENDPOINT_LEVEL` works the same for the endpoint.                                                                  |
| **`CDDS_LOG_CATEGORIES`**           | Default comma-separated enabled log categories for every output: `startup`, `scheduled`, `ip_lookup`, `ip_change`, `zone_discovery`, `dns_records`, `dns_updates`, `duplicates`, `verification`, `errors`. Unset = all enabled; empty = none. Each output can override it (below), toggleable per output in the wizard. |
| **`CDDS_LOG_CONSOLE_CATEGORIES`**   | Categories logged to the console; unset = inherit `CDDS_LOG_CATEGORIES`. Toggleable in the wizard after enabling console output.                                                                                                                                                                           |
| **`CDDS_LOG_FILE_CATEGORIES`**      | Categories logged to the log file; unset = inherit `CDDS_LOG_CATEGORIES`. Toggleable in the wizard after enabling file output.                                                                                                                                                                             |
| **`CDDS_LOG_ENDPOINT_CATEGORIES`**  | Categories sent to the log endpoint; unset = inherit `CDDS_LOG_CATEGORIES`. Toggleable in the wizard after setting an endpoint URL. |
| **`CDDS_ENDPOINT_BATCH_SECONDS`**   | Seconds between batched log-endpoint POSTs: records are grouped (consecutive duplicates coalesced as `×N`) and flushed as one combined message per window — immediately for `errors`/`ip_change` records. Default `60`; `0` = immediate per-record delivery. |
| **`CDDS_LOG_ENDPOINT_2`, `_3`, ...** | Additional log endpoints, each with its own options: `CDDS_LOG_ENDPOINT_<n>_CATEGORIES`, `CDDS_LOG_ENDPOINT_<n>_BATCH_SECONDS`, `CDDS_LOG_ENDPOINT_<n>_DISCORD_USERNAME`, `CDDS_LOG_ENDPOINT_<n>_DISCORD_MESSAGE_FORMAT`. The wizard loops ("Add another endpoint?") and offers **Use from previous** under Done in category lists after the first endpoint to clone the previous endpoint's categories. |                                                                                                                                                                        |
| **`CDDS_LOG_ENDPOINT`**             | Log endpoint URL receiving POST JSON logs. Discord, Slack (`hooks.slack.com/...`), Telegram (`api.telegram.org/bot<token>/sendMessage?chat_id=<id>`), Google Chat (`chat.googleapis.com/...`) and IFTTT (`maker.ifttt.com/trigger/<event>/with/key/<key>`, sent as `value1`) URLs get native payloads; any other URL receives generic JSON.                                                                                     |
| **`CDDS_LOG_FILE`**                 | Save logs to file. Accepts `true`/`false` (defaults to `cdds.log` in log directory) or a custom absolute/relative path (e.g. `/var/log/custom.log`). The target directory will be created automatically. Note: Defaults to `false` when running as a systemd service.                                      |
| **`CDDS_LOG_FORMAT`**               | Format of the log output (`text`, `json`). Default `text`.                                                                                                                                                                                                                                                 |
| **`CDDS_LOG_MAX_LINES`**            | Maximum number of log entries to keep in the log file before older entries are removed (in JSON format one entry is one line; in text format a multi-line message is one entry). Default `1000`.                                                                                                                                                                                                            |
| **`CDDS_PROXIED`**                  | Enable Cloudflare proxy (orange cloud) (`true`/`false`, default `false`).                                                                                                                                                                                                                                  |
| **`CDDS_ENV_PATH`**                 | Override configuration file location. Can be any file name/extension. Defaults to `.env` in the current directory.                                                                                                                                                                                         |
| **`CDDS_LOGS_DIR`**                 | Override directory where logs and `.pid` files are saved. Defaults to the config file directory.                                                                                                                                                                                                           |
| **`CDDS_HEALTHCHECK_URL`**          | Dead-man's-switch URL (e.g. healthchecks.io) pinged with GET after every update cycle; `<url>/fail` is pinged when the cycle had errors.                                                                                                                                                                   |
| **`CDDS_ALLOW_MULTIPLE_INSTANCES`** | Allow running multiple CDDS instances at once (`true`/`false`, default `false` — single-instance lock is enforced). Equivalent to the `--allow-multiple` flag.                                                                                                                                             |

### Example Configurations

**Minimal Configuration** (using an API Token and relying on defaults):

```sh
CDDS_API_KEY=YOUR_CLOUDFLARE_API_TOKEN
CDDS_TARGETS=home.yourdomain.com
```

**Full Configuration** (with all options customized):

```zsh
CDDS_API_KEY=YOUR_CLOUDFLARE_GLOBAL_API_KEY
CDDS_EMAIL=your_email@example.com
CDDS_TARGETS=web.example.com,api.example.com
CDDS_ZONE_ID=023e105f4ecef8ad9ca31a8372d0c353
CDDS_TTL=120
CDDS_CHECK_INTERVAL=10
CDDS_IP_TYPE=both
CDDS_LOG_LEVEL=debug
CDDS_LOG_FILE=true
CDDS_LOG_FORMAT=json
CDDS_LOG_MAX_LINES=5000
CDDS_PROXIED=true
CDDS_LOGS_DIR=/var/log/cdds
```

## 📜 Changelog

All notable changes to this project are documented in the [CHANGELOG.md](CHANGELOG.md) file.

## 📝 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

---

Disclaimer: This project is not affiliated with, endorsed by, or sponsored by Cloudflare, Inc.  
Cloudflare is a registered trademark of Cloudflare, Inc.
