# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Changed

- **Log rotation limit is counted in entries**: The wizard label and docs now say "entries" instead of "lines" for `CDDS_LOG_MAX_LINES` — the limit always counted log records (in JSON format one entry is one line; in text format a multi-line message is one entry). The variable name is unchanged for compatibility.
- **List prompts no longer flicker**: Selection lists now redraw in place instead of clearing the whole screen on every keypress, coalesce bursts of arrow keys into one repaint, and hide the terminal caret while a list is open (restored on exit, including SIGTERM/SIGHUP).

---

## [1.25.0] - 2026-12-20

### Added

- **Multiple log endpoints**: Any number of endpoints can receive logs simultaneously, each with its own options. The first uses the existing `CDDS_LOG_ENDPOINT`/`CDDS_LOG_ENDPOINT_CATEGORIES`/`CDDS_ENDPOINT_BATCH_SECONDS`/Discord variables (fully backward compatible); additional ones are indexed (`CDDS_LOG_ENDPOINT_2`, `_3`, ... with `_CATEGORIES`, `_BATCH_SECONDS`, `_DISCORD_USERNAME`, `_DISCORD_MESSAGE_FORMAT` suffixes). The daemon batches per endpoint and gates records per endpoint; test notifications and update notifications go to all endpoints. The wizard loops per endpoint ("Add another endpoint?"), shows the detected kind (Discord/Slack/Telegram/Generic) live in the URL field header and in the category-list title, and offers **Use from previous** under Done in category lists after the first endpoint to clone the previous endpoint's categories (then tweakable with the usual toggles, Ctrl+T and Ctrl+R).

- **Google Chat and IFTTT endpoints**: Log endpoints at `chat.googleapis.com` (Google Chat incoming webhooks, Slack-style `text` payload) and `maker.ifttt.com/trigger/...` (IFTTT Webhooks, message sent as `value1`) are now detected by domain and get native payloads, including the wizard's live detected-kind header. Self-hosted-only services (Mattermost, Rocket.Chat, Gotify) are intentionally not auto-detected.

- **Endpoint batching (anti-spam)**: Log-endpoint records are now buffered and flushed as one combined POST per `CDDS_ENDPOINT_BATCH_SECONDS` window (default 60, 0 = legacy immediate per-record delivery). Consecutive identical records are coalesced into `×N` summary lines, the batch is size-capped with an overflow-suppressed footer, and `errors`/`ip_change` records flush the pending batch immediately. Pending records are flushed on shutdown. Console/file sinks are unaffected; per-endpoint category toggles still apply before batching.

### Changed

- **Ctrl+R in log category lists** now restores the defaults (all categories on) instead of the toggle set from when the step was entered.

---

## [1.24.0] - 2026-12-20

### Added

- **Dev mode (`--dev`) with git-based updates**: A new `--dev` flag runs the CLI in dev mode — the header shows a cyan `[DEV]` tag after `[SUDO]` and the version gains the short lowercase commit hash as build metadata (e.g. `v1.23.0+874aae5`); normal mode keeps the plain semver. In dev mode the updater tracks the latest commit on GitHub (`main`) instead of npm releases: source checkouts update via `git pull --ff-only` + rebuild (refusing to touch a dirty working tree, and detecting ahead/diverged checkouts), while global installs clone to a temp dir, build there and install globally, tracking the commit via a `git-head` state marker. Build/install operations pick the best available runtime in the order bun > node > deno. After a verified update (either channel) a single endpoint notification is sent when an endpoint is configured and logging is enabled — deduped via a `last-notified-update` marker so re-running the updater never spams; no-change checks stay silent. Switching between `--dev` and normal mode is safe: the channel follows the current invocation's flag, and an npm update clears the stale git marker.

- **Wizard — expert steps always visible**: The Systemd mode, log format, max log lines and permanent-debug steps are no longer hidden behind `CDDS_DEBUG`; `--debug` now only controls CLI diagnostics (`[DEBUG]` logs with stack traces) and the `[DEBUG MODE]` header tag.

- **Update detection — the app now knows it was updated**: After an in-app upgrade, the installer result is verified by asking the installed `cdds` binary for its version; "Successfully upgraded" is shown only when it matches, otherwise an error explains the likely prefix/PATH mismatch. The daemon records its version at startup (next to the PID file), and `cdds status` (including `--json`: `version`, `installedVersion`, `restartRequired`) reports the running daemon's version and flags "restart required" when the installed package is newer than the running process. The interactive CLI also keeps a last-seen-version marker and shows a one-time "CDDS was updated: vX → vY" notice on the next start — including for updates installed manually outside the app. The daemon startup log now includes its version.

- **Config wizard — proxy/SSH warning**: The "Enable Cloudflare Proxy (Orange Cloud)?" step now warns that enabling the proxy may cause problems connecting via SSH, because Cloudflare does not forward arbitrary TCP services (such as SSH) to the origin.

- **Systemd manager — view the service file**: The Systemd manager gained a **View service file (.service)** entry that prints the installed unit file (`/etc/systemd/system/cloudflare-dynamic-dns-service.service`) as-is. When the service is not installed, it previews the unit file that would be generated from the current configuration instead. The preview is read-only and works without root; the manager itself can now be opened without root (all modifying actions still require it).

- **Wizard — post-save menu**: After a successful save the follow-up menu is now ordered **Return to main menu**, **Return to configuration**, **Install as a service**, **Run temporarily (built-in daemon)**. Jumping past the last wizard field with Ctrl+Right lands in this menu, from which Ctrl+Left silently returns to the configuration wizard (no hint advertises it).

- **Log categories — `startup` split into `startup` and `scheduled`**: The `startup` category now covers only process lifecycle messages (startup banner, "Service started…", shutdown). The per-cycle separator and "Running scheduled check" lines moved to a new `scheduled` category with its own wizard toggle ("Scheduled checks"). Defaults are unaffected (all categories on); existing hand-written category lists containing `startup` but not `scheduled` will no longer emit the scheduled lines until `scheduled` is added.

### Changed

- **Unified key hints**: Prompts now show a single hint line in one place, listing only currently available actions (navigation, Enter/Space select or confirm, Ctrl+←/→ field jumps, Ctrl+R reset — only with a default to reset to or a changed selection, Ctrl+D clear — only with a value to clear, Ctrl+S save). Previously wizard selects showed two hint lines at once.
- **Default Discord message format** is now `[{timestamp}] **[{level}]** {message}` (previously `**[{level}]** {message}`); existing configurations are unaffected.
- **Invalid configuration after save**: pressing Enter now returns to the configuration wizard to fix the values (the saved entries are prefilled), and ESC returns to the main menu.
- **Key hints always at the top**: the single hint line now renders above the options/field in every prompt instead of below the list.
- **Color scheme**: warnings use bright yellow, errors red, dev mode magenta, the highlighted list item bright green, wizard field names white, and key hints plus empty-field markers bright black.
- **Ctrl+T toggle all**: In the log category toggle lists, Ctrl+T flips every category at once (all on → all off, otherwise all on).

---

## [1.23.0] - 2026-12-20

### Added

- **Logs submenu — real-time follow and wipe**: The main-menu **Logs** entry now opens a submenu with Show logs (snapshot), Show logs (real time) (live follow of the log file or systemd journal that returns to the menu on Ctrl+C instead of terminating the CLI), Wipe logs (truncates the log file after an explicit confirmation), and Go Back.

### Fixed

- **Wizard — invalid configuration is still saved**: The wizard now always writes the entered values to the config file. Previously a validation error at save time (e.g. one required field left empty) discarded the whole wizard pass; now the file is saved, a warning names the problem, and only the Install/Run actions are skipped so the user can re-run the wizard and fix the one field without retyping everything.

---

## [1.22.1] - 2026-12-20

### Fixed

- **Menu views — output no longer erased before reading**: View current configuration, Check configuration and Show logs printed their output and then immediately cleared the screen with the return prompt, so nothing appeared to happen. The press-Enter prompt now uses a plain readline question that leaves the printed output on screen above it.

---

## [1.22.0] - 2026-12-20

### Added

- **Interactive menu — config view, check, logs and test notification**: The main menu now lists, in order: configuration wizard, **View current configuration** (masked `.env` preview), **Check configuration** (same probes as `cdds check`), **Show logs** (same as `cdds logs`), **Send test notification** (sends a test payload to the configured endpoint; hidden entirely when no endpoint is configured, as is View current configuration when no config exists), daemon and platform service managers, update check and exit. `runCheck`/`runLogs` now return exit codes instead of terminating the process so menu views can return to the menu; `cdds logs --systemd` no longer opens a pager (`journalctl --no-pager`).
- **Slack and Telegram log endpoints**: Endpoint URLs for Slack (`hooks.slack.com/...`, plain `text` payload) and Telegram (`api.telegram.org/bot<token>/sendMessage`, with optional `?chat_id=`) now get native payloads alongside Discord; other URLs keep the generic JSON payload. Payload construction is shared between the daemon and the menu test notification.

### Fixed

- **Wizard — Ctrl+Left/Right navigation commits the current field**: Jumping between wizard steps with Ctrl+←/→ now saves the field being left exactly as if Enter had been pressed (typed text, masked secret input, highlighted selection, and the log-category toggle set as displayed). Previously navigation discarded the in-progress value and the destination step showed the old one.

### Changed

- **Wizard — disabled categories are dimmed**: In the per-output category toggle lists, categories switched OFF render dimmed (gray) so the active set is scannable at a glance; the highlighted item stays fully visible.
- **CLI header shows the version**: The main menu and `cdds help` title now read `Cloudflare Dynamic DNS Service v<version>` (followed by the existing `[DEBUG MODE]` / `[SUDO]` tags) instead of `(CDDS)`.
- **Selection lists accept Space**: Space now selects/toggles the highlighted item exactly like Enter (in the log category toggles it flips ON/OFF the same way), and the navigation hint reads `Enter/Space to select`.

---

## [1.21.0] - 2026-12-20

### Changed

- **Logging model — per-output categories, no log levels**: The log-level concept is gone from the wizard and the daemon. A single **Enable logging** switch gates all output; when it is on, each enabled sink (console, file, endpoint) gets its own ON/OFF category toggle list in the wizard (with **Done** at the top, defaulting to all categories on), respected independently by the daemon via `CDDS_LOG_CONSOLE_CATEGORIES`, `CDDS_LOG_FILE_CATEGORIES` and `CDDS_LOG_ENDPOINT_CATEGORIES` (unset = inherit the global `CDDS_LOG_CATEGORIES`). Legacy `CDDS_LOG_LEVEL` / `CDDS_LOG_ENDPOINT_LEVEL` values in hand-written configs are folded into category defaults on read (`ip_only` → only `ip_change`, `warn`/`error` → only `errors`) and are removed the next time the config is saved through the wizard.

---

## [1.20.0] - 2026-12-19

### Added

- **Wizard — reset a field with `Ctrl+R`**: Every wizard field can be reset to its default value mid-edit: text prompts discard typed input (and undo a `Ctrl+D` clear, including restoring a cleared secret to its hidden stored value), selection prompts jump back to the initially preselected item, and the log-categories step restores the initial ON/OFF set. The hint line shows `Ctrl+R to reset` next to the existing navigation hints.

### Fixed

- **Wizard — `Ctrl+H` reveal on Kitty-protocol terminals**: Terminals using the Kitty keyboard protocol encode `Ctrl+H` as CSI-u (`ESC[104;5u`), which readline leaves undecoded, so the reveal toggle never fired there. The masked prompt now accepts that encoding (and `ctrl+h` key events) in addition to the legacy 0x08 byte.
- **Systemd — start/reload regenerate the unit**: Start and Reload now rewrite the unit file from the current template before starting (Reload always does; Start does when a valid config is available and otherwise starts the existing unit unchanged). A unit generated by a ≤1.18.0 template — whose quoted `WorkingDirectory` made every start fail with "bad unit file setting" — now repairs itself instead of requiring a manual reinstall.

---

## [1.19.0] - 2026-12-19

### Added

- **Wizard — reveal/hide secrets with `Ctrl+H`**: In masked prompts (API key, log endpoint URL), `Ctrl+H` toggles between bullets and plain text for both the stored current value and freshly typed characters. Typed text is preserved across toggles, every prompt starts hidden, and the hint line shows the current `Ctrl+H` action. `Ctrl+H` (0x08) is distinguished from the Backspace key (0x7f) by key sequence.

### Changed

- **Wizard — "IP changes only" is now a preset**: Selecting it in the log-level step stores `CDDS_LOG_LEVEL=info` with only the `ip_change` category enabled, instead of the separate `ip_only` level, so the level and category steps no longer duplicate each other; the category step that follows starts from this preset and can refine it (e.g. add `errors`). Existing `ip_only` configurations migrate automatically when re-saved through the wizard. `CDDS_LOG_LEVEL=ip_only` remains accepted in hand-written configurations, and `CDDS_LOG_ENDPOINT_LEVEL=ip_only` is unchanged (the per-sink endpoint filter cannot be expressed with the global categories).

### Fixed

- **Wizard — clearing a masked secret**: `Ctrl+D` in a masked prompt (API key, log endpoint) now clears the stored default and re-renders the field as `(empty)`, like the plain prompts. Previously the header kept showing `•••••••• (hidden)` and pressing Enter silently restored the old secret, so an emptied field looked filled.
- **Systemd — "bad unit file setting" on start**: Units generated by Install & Start quoted bare-path settings (`WorkingDirectory="/root"`, `ReadWritePaths="…"`). Systemd treats the quotes as part of the path, rejects it as "not absolute", and refuses to start the unit. Paths are now written unquoted with systemd escaping (space as `\x20`, `%` as `%%`), and the obsolete `StandardOutput=syslog`/`StandardError=syslog` lines were dropped (journal is the default). Reinstall the service (Remove, then Install & Start) to regenerate an existing broken unit.

---

## [1.18.0] - 2026-12-19

### Added

- **Toggleable log categories**: Every daemon log record now belongs to one of nine categories (`startup`, `ip_lookup`, `ip_change`, `zone_discovery`, `dns_records`, `dns_updates`, `duplicates`, `verification`, `errors`). Enable only the ones you care about via `CDDS_LOG_CATEGORIES` (unset = all enabled, empty = none, unknown names are rejected) or the new wizard step listing each category with its ON/OFF state. Category filtering applies on top of level filtering, on console, file and endpoint alike.
- **Config path visibility**: The startup banner logs the resolved config file path, and `cdds status` prints the running daemon's config path (resolved from its `--env` argument, `CDDS_ENV_PATH` environment, or working directory; also exposed as `daemon.configPath` in `--json` output).

### Fixed

- **Direct `dist/main.js` startup**: Running the built `main.js` entry directly (e.g. `node dist/main.js`) silently exited without starting the daemon, because the bundled shared chunk reports `import.meta.main=false`. Entry detection now falls through to a resolved `argv[1]` check.

---

## [1.17.0] - 2026-12-19

### Added

- **`cdds check`**: New diagnostic command that validates the effective configuration and probes the Cloudflare API (credentials, zone discovery per target) and public IP lookup. Supports `--json`; exits non-zero when any check fails.
- **`cdds logs`**: New command to view daemon logs from the log file (`-f`/`--follow`, `-n <lines>`, `--file <path>`) or the systemd journal (`--systemd`); falls back to the journal automatically when no log file exists but the systemd unit is installed.
- **`cdds status` now reports all services**: In addition to the built-in daemon, status shows systemd, PM2, launchd and Windows Task Scheduler states where applicable, with `--json` output for scripting.
- **Single-instance lock**: The daemon now refuses to start when another CDDS instance is already running (lock file `cdds.lock` next to the logs). Bypass per run with `--allow-multiple` or permanently with `CDDS_ALLOW_MULTIPLE_INSTANCES=true`.
- **Healthcheck ping**: New `CDDS_HEALTHCHECK_URL` option — after every update cycle the URL is pinged (healthchecks.io style), or `<url>/fail` when the cycle had errors, so a dead daemon stops being silent.
- **`cdds config` subcommands**: Scriptable configuration access — `list`, `get`, `set` and `unset` operate on the `--env`/`CDDS_ENV_PATH` file, mask secrets (`CDDS_API_KEY`, `CDDS_LOG_ENDPOINT`, `CDDS_HEALTHCHECK_URL`) unless `--show-secrets` is given, preserve non-`CDDS_` lines, write atomically with `0600` permissions, and refuse to write invalid configurations.
- **Stronger DNS verification**: After a write, propagation is confirmed through independent public resolvers over DNS-over-HTTPS (Cloudflare and Google) in addition to the Cloudflare API read-back. Proxied records skip the resolver check because public resolvers only see edge IPs.

### Changed

- **Shutdown interrupts in-flight work**: SIGINT/SIGTERM now abort running requests and sleeps mid-cycle instead of only taking effect between cycles.
- **Non-blocking log rotation**: Log file writes and trimming now run through an async queue driven by an in-memory tail buffer instead of synchronous whole-file reads/writes.
- **Removed the `datr` dependency**: Timestamps are now formatted by the built-in `formatTimestamp` helper with identical output.

### Fixed

- **Packaging**: The published npm tarball now contains only the current release's CHANGELOG section (full history stays in the repository), via `prepack`/`postpack` hooks.

---

## [1.16.0] - 2026-12-19

### Fixed

- **Service managers — stop/remove without configuration**: Stopping or removing an installed systemd (and PM2/Task Scheduler/launchd) service no longer fails with a missing-`.env` error when the CLI is launched from a directory without a configuration file. Only install/reload actions that recreate the unit require a valid configuration.
- **Validation — NaN bypass**: Non-numeric `CDDS_TTL`, `CDDS_CHECK_INTERVAL`, `CDDS_LOG_MAX_LINES`, invalid `CDDS_LOG_FORMAT` and out-of-range values are now rejected instead of passing validation (previously `NaN` comparisons slipped through and could spin the update loop).
- **Updater — built-in daemon restart**: Restarting the built-in daemon after an upgrade now actually starts a new daemon process (previously it only sent SIGTERM and reported success, leaving the daemon stopped).
- **Logging — endpoint level isolation**: `CDDS_LOG_ENDPOINT_LEVEL` is now applied independently of the main log level, so e.g. `CDDS_LOG_LEVEL=ip_only` with `CDDS_LOG_ENDPOINT_LEVEL=error` correctly delivers errors to the endpoint.
- **Zone discovery**: No longer queries the bare TLD (e.g. `com`) when auto-discovering zone IDs, and zone-apex targets are found correctly.
- **Paths with spaces**: All service installers and the daemon spawner now use decoded, properly quoted paths, so installations under directories containing spaces work.
- **PID safety**: `cdds stop`/`status`/daemon manager verify the PID still belongs to a CDDS process before signalling it, protecting against PID reuse.
- **Duplicate records**: The record kept during duplicate cleanup is now the oldest one (least DNS churn) instead of an arbitrary one, and failed deletions are no longer reported as successful.

### Changed

- **IP type handling**: Selecting `ipv4` or `ipv6` no longer deletes records of the other family; only the selected family is managed.
- **Security**: The configuration wizard masks the API key while typing, writes `.env` atomically with `0600` permissions, validates the configuration before saving, and service commands no longer go through a shell (systemd unit is hardened with `ProtectSystem=strict`).
- **Graceful shutdown**: The daemon now handles SIGINT/SIGTERM and exits its loop cleanly instead of being killed mid-cycle.
- **API robustness**: Cloudflare API calls have timeouts and retry on 429/5xx responses.

### Added

- **`CDDS_API_KEY_TYPE`**: Option to force the credential type (`key`/`token`) instead of auto-detection; also selectable in the configuration wizard.
- **CI**: Publishing now runs `tsc --noEmit` in addition to the test suite.

---

## [1.15.0] - 2026-08-14

### Added

- **Wizard — back/forward navigation**: Added the ability to navigate backward (`Ctrl+Left`) and forward (`Ctrl+Right`) through the configuration wizard prompts without losing input data.
- **Wizard — quick field clear**: Added `Ctrl+D` shortcut and `!clear` text command to easily erase the current value of a configuration input field.
- **Wizard — save and exit**: Added `Ctrl+S` shortcut to instantly save the current configuration and return to the main menu without answering remaining prompts.
- **Logging — native Discord webhook support**: Added auto-detection for Discord webhook URLs in the logging endpoint configuration (`CDDS_LOG_ENDPOINT`). The service now automatically formats payloads for Discord and prompts for a custom bot username (`CDDS_DISCORD_USERNAME`) and message format (`CDDS_DISCORD_MESSAGE_FORMAT`).
- **Logging — endpoint isolation**: Introduced `CDDS_LOG_ENDPOINT_LEVEL`, allowing HTTP/Discord endpoints to use a different log level than the console/file output (e.g. log errors locally, but send `ip_only` to Discord).
- **Logging — new IP-only log level**: Added an `ip_only` log level that silences all system/service logs and strictly triggers only when an IP change event occurs.

### Changed

- **Wizard — improved text prompts**: Text prompts now display the current configuration value cleanly on a dedicated line above the input cursor, improving readability.

### Fixed

- **Wizard — navigation boundaries**: Navigation shortcuts (`Ctrl+Left/Right`) are now strictly disabled outside of the wizard to prevent unhandled rejection crashes in the main menu.
- **Wizard — missing variable**: Fixed a regression where the `logConsole` setting was missing from the generated wizard state.
- **Wizard — prompt re-render issue**: Fixed a bug where clearing an input field with `Ctrl+D` would fail to keep the prompt open and correctly re-render the empty value.

---

## [1.14.1] - 2026-08-13

### Fixed

- **Daemon Manager — UX improvements**: The `textPrompt` function used for typing free-form answers (e.g. max log lines) now correctly clears the screen and uses the same visual styling as `selectPrompt`. This makes the entire wizard perfectly consistent and full-screen for each question.
- **Daemon Manager — stale PID & EPERM handling**: The built-in daemon manager correctly detects and handles edge cases with process permissions. If the daemon process is running but owned by `root`, the manager will now indicate that sudo is required to manage it and will disable stop/reload actions. Additionally, if the process is dead but its PID file is locked and cannot be deleted due to permissions, the manager will warn the user and provide a new action prompting them to use `sudo` to clean it up. The standalone `cdds status` and `cdds stop` commands have also been updated to gracefully handle these `EPERM` / `EACCES` scenarios.

---

## [1.14.0] - 2026-08-13

### Added

- **Wizard — advanced debug settings**: Added an advanced debug configuration section to the interactive wizard. This menu is accessible only when the `CDDS_DEBUG=true` environment variable is present and allows modifying systemd mode, log format, max log lines, and enabling the debug mode permanently.

### Changed

- **Wizard — non-destructive updates**: The configuration wizard no longer wipes out manually added `CDDS_` environment variables from the `.env` file. It now intelligently parses existing configurations, overwrites only what's modified through the wizard, and safely preserves any custom or unprompted configurations.

---

## [1.13.2] - 2026-08-12

### Fixed

- **Updater — pinned install version**: All package manager install commands (`npm`, `bun`, `deno`, `yarn`, `pnpm`) now install the exact detected version (e.g. `@1.13.2`) instead of `@latest`, preventing package manager cache from silently installing an older version.
- **Updater — locked services visibility**: Services that are running but cannot be restarted without elevated privileges are now always printed as a warning **before** any interactive prompt. Previously this message was hidden behind the "Would you like to restart?" prompt when mixed restartable/locked services were present.

---

## [1.13.1] - 2026-08-12

### Fixed

- **Launchd reload**: Fixed a `TS2304: Cannot find name 'execPath'` TypeScript error in the Launchd `reload` action. The bare `execPath` variable (which was never defined in that scope) has been replaced with the correctly computed `rt.fullCommand`, consistent with the `install` action. This also fixes runtime detection (Deno flags, NVM paths) being ignored during a plist reload.

---

## [1.13.0] - 2026-08-12

### Added

- **Runtime Detection**: Implemented a new `detectRuntime()` function that accurately identifies the active JavaScript runtime (Node.js, Bun, Deno) and exposes the correct executable path, service prefix, and required arguments for each engine.
- **Sudo Indicator**: Added a green `[SUDO]` tag in the CLI header when the application is run with elevated privileges, giving users immediate visual confirmation of their permission context.
- **Sudo Warning**: Added a contextual warning message when `sudo` is detected but the configuration file cannot be loaded, suggesting the user try `sudo -E cdds` to preserve environment variables.
- **Unit Tests for `detectRuntime`**: Added `cli.test.ts` with tests covering Node.js, Bun, Deno runtime detection and sudo environment detection.

### Changed

- **Build System**: Migrated bundler from `tsup` to `tsdown` (powered by rolldown) for faster and more robust CLI builds.
- **Service Installers**: All service managers (Systemd, PM2, Launchd, Windows Task Scheduler) now use the dynamically detected runtime path and arguments instead of hardcoded `process.execPath`. This fixes service installation when running under NVM, Bun, or Deno.
- **PM2 Detection**: PM2 availability check now also detects `npx pm2` and `bunx pm2` as fallback alternatives.
- **CLI Restart Logic**: Internal process respawn logic now correctly passes detected runtime arguments when restarting the CLI.

### Fixed

- **Symlink Resolution**: `detectRuntime()` now calls `realpathSync()` on `process.execPath` to resolve symlinks (e.g. `node -> bun`) before engine detection, preventing misidentification on systems where Node.js is symlinked to Bun.
- **`.env` `export` prefix**: The CLI's config parser now correctly strips the `export ` prefix from variable names (e.g. `export CDDS_ENV_PATH=...`), matching the behavior of shell-sourced env files.
- **Sudo false positive**: Removed unreliable `isSudoE` heuristic (detecting `USER`/`LOGNAME` preservation). The sudo warning now only appears when `sudo` is active **and** the config file cannot be found — a concrete, reliable signal.

---

## [1.12.1] - 2026-08-12

### Fixed

- **CLI Updater**: Fixed a critical bug where selecting "No, maybe later" on the upgrade prompt would still execute the installation command.
- **CLI Updater**: Fixed a stdin bleed-through issue where a buffered `Enter` keypress from one prompt was consumed by the immediately following prompt, causing unintended selections (e.g. auto-accepting service restart after declining the upgrade). Resolved by deferring `resolve()` with `setImmediate()` to flush the input buffer between prompts.
- **CLI Updater**: Fixed an issue where the CLI would unconditionally restart itself after a successful upgrade regardless of user input. A dedicated prompt now correctly offers the choice to restart or return to the main menu.
- **CLI Updater**: Fixed package manager auto-detection defaulting to NPM when running via Bun installed in a directory containing uppercase letters (e.g. `BUN`). Detection now uses runtime environment variables (`process.versions.bun`, `globalThis.Deno`) instead of case-sensitive path matching.

---

## [1.12.0] - 2026-08-11

### Added

- **Advanced Logging System**: Introduced `CDDS_LOG_LEVEL`, `CDDS_LOG_FORMAT` (text/json), and `CDDS_LOG_MAX_LINES` for finer control over application logs.
- **Systemd Integration**: Added `CDDS_SYSTEMD_MODE` to automatically disable redundant file logging when running under systemd journald.
- **CLI Wizard**: Updated the interactive configuration wizard (`cdds start`) to prompt for advanced logging preferences (`CDDS_LOG_LEVEL` and `CDDS_LOG_FILE`).

### Changed

- Refactored `startDaemon` to fully intercept all console methods (`log`, `error`, `warn`, `debug`), centralizing the output formatting.
- **Strict ESM Compatibility**: Replaced dynamic `require()` calls with native `node:` imports to ensure 100% strict cross-runtime compatibility without relying on bundler polyfills (works natively in Node.js, Bun, and Deno).

### Fixed

- **CLI Updater**: Fixed a bug where selecting "No, maybe later" during an update check would still force the upgrade process to execute.
- **CLI Updater**: Fixed package manager auto-detection during upgrades. It now reliably detects Bun and Deno by their runtime environment variables instead of relying on case-sensitive file path string matching, resolving an issue where the updater would erroneously default to NPM when installed via Bun in uppercase directories.
- **Performance I/O Bottleneck**: Optimized file logging by using fast appending (`appendFileSync`) instead of synchronous whole-file rewriting. Log truncation based on `CDDS_LOG_MAX_LINES` is now periodically executed (every 100 lines) to prevent event loop blocking.
- **Log Path Resolution**: Fixed an issue where providing an absolute file path to `CDDS_LOG_FILE` would fail if the target directory did not exist. The directory is now correctly parsed and created automatically.
- **Systemd Bun Path**: Fixed an issue in `cdds upgrade` / `cdds start` where the systemd service installation might use an incorrect fallback path for the `bun` binary.

---

## [1.11.5] - 2026-08-10

### Fixed

- The update check interval (`CDDS_CHECK_INTERVAL`) is now counted from the **end** of each check cycle, not from the start. This prevents overlapping update cycles in cases where a single check takes longer than the configured interval.

### Changed

- Replaced all dimmed (`\x1b[2m`) text with bright-gray (`\x1b[90m`) for better readability across different terminal themes.
- Updated package description to be more accurate and concise.

---

## [1.11.4] - 2026-08-10

### Added

- Added a global `--debug` (or `-d`) flag to the CLI. When enabled, it outputs detailed diagnostic logs, particularly during service detection and the auto-updater's respawn phase, aiding in troubleshooting environments where terminal processes behave unexpectedly.

### Changed

- The CLI now attempts to gracefully respawn itself back into the main menu after a successful `cdds upgrade`, seamlessly restoring the interactive session.

## [1.11.3] - 2026-08-10

### Fixed

- The `cdds upgrade` service restart prompt now correctly separates services by permission level: services the user can restart are shown with a yellow bullet, while services requiring elevated privileges (root/Administrator) are shown dimmed with a note in parentheses at the bottom of the list.
- If only locked (no-permission) services are detected, an informational message is displayed instead of an interactive prompt.
- The list of detected services is now embedded directly inside the `selectPrompt` header, preventing it from being cleared off-screen before the user can read it.

---

## [1.11.2] - 2026-08-10

### Fixed

- Fixed inconsistent timestamp format in the `cdds-actions.log` file — both `console.log` and `console.error` overrides now use `datr()` instead of `new Date().toISOString()`, keeping all log outputs (console, `cdds-actions.log`, `cdds-ip.log`, `cli-manager.log`) consistent.

---

## [1.11.1] - 2026-08-09

### Added

- Added full support for the **Deno** runtime in the auto-updater (`cdds upgrade` will now properly use `deno install -gf`).

### Fixed

- Fixed an issue where the updater incorrectly defaulted to using NPM when executed globally via Bun/Yarn due to the `#!/usr/bin/env node` shebang hijacking the runtime. The CLI now dynamically detects the package manager based on the installation execution path.
- Added a fallback check to verify if the `npm` binary is actually installed on the system before attempting to execute it.

---

## [1.11.0] - 2026-08-09

### Added

- **Auto-restart capability for services:** The `cdds upgrade` command now automatically probes the system for running services (Daemon, PM2, Systemd, Task Scheduler, Launchd) after a successful update and optionally prompts the user to elegantly restart them.

### Fixed

- Improved resilience during daemon startup (`cdds start`) and IP change logging by gracefully catching exceptions for unreachable, read-only, or non-existent `--env` and log directory paths, preventing unhandled raw stack trace crashes and returning human-readable messages instead.

---

## [1.10.0] - 2026-08-09

### Added

- **Built-in Auto-Updater:** Added a new `cdds upgrade` command (and a "Check for updates" option in the interactive CLI menu). It checks the NPM registry for new versions and prompts for a seamless in-place upgrade, automatically detecting the package manager used (Bun or NPM).

### Changed

- **Optimized CI/CD workflow:** Replaced the heavy Node.js environment setup with lightweight `curl` and `jq` for checking NPM registry versions during the GitHub Actions publish workflow, saving time on execution.

### Fixed

- Fixed an edge case in `package.json` resolution that caused `bun cli.ts -v` to report an incorrect fallback version when running the TypeScript entry point directly in a development environment.
- Fixed manual workflow dispatch (`workflow_dispatch`) failing when triggered with an existing version by adding `--allow-same-version` to `npm version`.

---

## [1.9.0] - 2026-08-06

### Added

- **Task Scheduler startup trigger selection:** When installing the service via Windows Task Scheduler, a new prompt lets you choose _when_ the task starts:
  - `On system boot` (default, with a 30s built-in delay)
  - `On system boot with custom delay` — enter any number of seconds; automatically converted to ISO 8601 format (`PT2M30S`, etc.)
  - `On user logon` — uses `<LogonTrigger>` instead of `<BootTrigger>`
- **Config validation — email & domain regex:** Email addresses are now validated against a format regex when using a Global API Key. Each target domain/subdomain is validated against a strict hostname regex.
- **Smarter Configuration Wizard:** The wizard now auto-detects the API key type immediately after entry and skips the email prompt entirely when an API Token is provided.

### Fixed

- `isConfigValid` / `disableMsg` variables were missing from the Task Scheduler manager loop, causing a `Cannot find name` TypeScript error.
- Removed incorrect strict length checks for API keys (`=== 37` / `=== 40`) that broke existing tests and rejected valid tokens of other lengths.

---

## [1.8.2] - 2026-08-06

### Added

- **Enhanced Configuration Validation:** Added strict checking for API key lengths (37 chars for Global Key, 40 chars for API Token), Regex validation for target domains/subdomains, and Regex validation for email addresses.

### Changed

- **Smarter Wizard:** The `.env` Configuration Wizard now auto-detects if you pasted a 40-character API Token and completely skips the email address prompt, streamlining the setup process.

---

## [1.8.1] - 2026-08-06

### Changed

- **CLI Configuration Safety:** Options to start, reload, or install services across all built-in managers (PM2, Systemd, Launchd, Task Scheduler, Native Daemon) are now automatically disabled (dimmed) if the `.env` configuration file is invalid or missing required variables.
- **Documentation:** Clarified `.env` creation behavior in `README.md` and split configuration examples into "Minimal" and "Full" sections for better onboarding. Added a direct link to the changelog.

---

## [1.8.0] - 2026-08-05

### Added

- **`CDDS_LOGS_DIR` environment variable** — allows decoupling log and PID files from the `.env` configuration directory. This is especially useful for global system installs (e.g. storing `.env` in `/etc/cdds` and logs in `/var/log/cdds`). Can be passed as an environment variable or set directly inside the `.env` file itself.

### Changed

- **Enhanced `--env` path visibility in CLI** — if the CLI is started with a custom `--env` path that points to a non-existent or inaccessible file, the path is now explicitly displayed in the header with its status (`File does not exist`, `Permission denied`, or `Invalid configuration`).
- **Wizard auto-creates parent directories** — when completing the Configuration Wizard for a custom `--env` path that doesn't exist yet, the CLI will now automatically create all required parent directories before saving the `.env` file. It also elegantly catches file permission errors instead of crashing.

---

## [1.7.1] - 2026-08-05

### Added

- **`--env` / `-e` global flag** — specify a custom path to the `.env` configuration file directly from the command line (e.g. `cdds --env /srv/cdds/prod.env`); overrides `CDDS_ENV_PATH` and is available for all commands (`start`, `daemon`, `status`, interactive UI); the flag is stripped early so sub-commands are unaffected
- **Config path in main menu header** — when a valid configuration file is detected, its absolute path is now displayed in dimmed text below the app title in the interactive menu, making it immediately clear which config is active

### Fixed

- **Systemd Manager: incorrect `ExecStart` on global installs** — the generated `.service` file now uses the exact absolute path to the script (`bun /path/to/cli.js start --env /path/to/.env`) instead of `bun run cdds start`, which failed whenever the service was not started from the package directory; `CDDS_ENV_PATH` is also set in the `Environment=` line as a fallback
- **PM2 Manager: config path not embedded in `pm2.config.cjs`** — the generated PM2 config now passes `--env /absolute/path/.env` in `args` and sets `CDDS_ENV_PATH` in the `env` block, ensuring the correct config is loaded even when PM2 restarts the process from a different working directory
- **Launchd Manager: `--env` not propagated on install/reload** — the generated `.plist` `ProgramArguments` array now explicitly includes `--env` and the absolute path to the `.env` file as additional entries, so the daemon always loads the correct config after system reboots

### Style

- **Dimmed UI elements use `faint` instead of `dark gray`** — disabled menu items and secondary info text (e.g. config path, plist path) now use ANSI `\x1b[2m` (faint) instead of `\x1b[90m` (hard dark gray); this respects the terminal's native color scheme and is noticeably more readable on light and dark backgrounds

---

## [1.7.0] - 2026-08-05

### Added

- **macOS Launchd Manager** — new service manager for macOS, integrated into the main menu and the install wizard; supports Install & Start, Start, Stop, Reload, and Uninstall operations

### Changed

- **Launchd: LaunchAgent → LaunchDaemon** — migrated from per-user `~/Library/LaunchAgents` (requires active GUI session) to system-wide `/Library/LaunchDaemons`; the daemon now starts at boot, runs as root, and works fully in headless SSH / CI environments; requires `sudo` to install or manage
- **Service managers are now isolated** — each manager (Built-in Daemon, Systemd, PM2, Launchd, Task Scheduler) is now strictly self-contained and only manages its own service; the Built-in Daemon no longer scans the OS for external `cdds` processes or offers to kill them
- **Standardized menu UX across all managers** — all managers now show a consistent header with `Service: <name>` and `Status: <color-coded state>`; menu options (Start / Stop / Reload / Uninstall) appear or are hidden dynamically based on the actual current state
- **Systemd Manager now shows live status** — added `getSystemdStatus()` using `systemctl show -p LoadState,ActiveState,MainPID`; reports `Running (PID: X)`, `Stopped`, `Failed`, or `Not Installed` without crashing the CLI
- **PM2 Manager simplified** — now targets only the exact `Cloudflare-Dynamic-DNS-Service` process name; removed fuzzy cross-process scanning that could match unrelated services
- **Task Scheduler Manager simplified** — removed OS-wide scan for other similarly-named tasks; menu labels standardized to match other managers (`Install & Start Service`, `Stop Service`, `Start Service`, `Uninstall / Remove Service`)
- Launchd and Systemd menu entries show `(requires root)` and are disabled when not running as `sudo`

### Fixed

- **Launchd stop shows "Not Installed"** — after a `Stop Service` (`launchctl unload`) the status check now detects the plist file on disk and correctly reports `Stopped (unloaded)` instead of `Not Installed`; the `Start Service` option remains available without needing to reinstall

---

## [1.6.0] - 2026-08-05

### Added

- **`cdds version` command** — display the current version; also available as `cdds -v` and `cdds --version`; reads the version dynamically from `package.json`
- **"Save Services" option in PM2 Manager** — runs `pm2 save` under the hood, persisting the current process list so it is restored after system reboots (requires `pm2 startup` to be configured); shown whenever PM2 daemon is reachable

### Fixed

- **Console windows on Windows** — all `execSync` calls now include `windowsHide: true` via a wrapper, preventing `cmd.exe` / `conhost.exe` pop-ups when the CLI invokes system commands (e.g. `wmic`, `schtasks`, `powershell`, `pm2`)
- **PM2 new terminal window on start/reload** — PM2 config now uses the absolute path to the Bun/Node executable as `interpreter` and the absolute path to `cli.js` as `script`, instead of the `cdds` global wrapper command; this eliminates the `.cmd` shim that caused Windows to flash a new terminal window on every PM2 spawn
- **PM2 `module is not defined` ESM error** — renamed `pm2.config.js` to `pm2.config.cjs` to resolve the CommonJS/ESM conflict caused by `"type": "module"` in `package.json`
- **PM2 reload now re-applies full config** — "Reload" action regenerates `pm2.config.cjs` with fresh paths and calls `pm2 start` on it, so existing installations automatically receive the absolute-path fix without needing to reinstall

---

## [1.5.0] - 2026-08-03

### Added

- **`CDDS_ENV_PATH` environment variable** — set an absolute path to a custom `.env` file; all related files (`cdds.pid`, `cdds-actions.log`, `cdds-ip.log`, `cli-manager.log`, `pm2.config.js`) are stored in the same directory as the target `.env`, decoupling state from the CLI working directory
- **Kill external daemon from CLI** — the Built-in Daemon Manager now scans OS processes (via `wmic` on Windows, `ps` on Linux) and lists any other running CDDS daemon processes with their PIDs; a dedicated `Kill external daemon (PID: X)` menu option appears for each, with a confirmation step before sending `SIGTERM` / `taskkill /F`
- **Isolated instance-awareness per manager** — each service manager (PM2, Systemd, Task Scheduler, Built-in Daemon) independently detects other running instances of its own type and displays a yellow warning at the top of its menu
- **Reload Daemon** option added to the Windows Task Scheduler manager

### Changed

- **Unified service naming** across all managers:
  - PM2: `Cloudflare-Dynamic-DNS-Service`
  - Systemd: `cloudflare-dynamic-dns-service`
  - Windows Task Scheduler: `Cloudflare-Dynamic-DNS-Service` (unchanged)
- PM2 `cwd` and Systemd `WorkingDirectory` now resolve relative to `getLogDir()` instead of the CLI's `process.cwd()`
- Task Scheduler menu options (`Stop & Disable`, `Enable & Run Now`) are now **hidden** (not dimmed) when contextually irrelevant based on task status (`Running`, `Ready`, `Disabled`)
- Disabled item color in the select prompt softened from dim+gray to plain gray for better readability

### Fixed

- **Windows Terminal tab focus stealing** — spawning the built-in daemon in Git Bash inside Windows Terminal no longer switches the active tab; uses `Start-Process -WindowStyle Hidden` via PowerShell instead of `spawn` on Windows
- **Task Scheduler XML schema error** (`RestartInterval` unexpected node) — corrected XML structure to wrap restart settings in `<RestartOnFailure>`
- **Task Scheduler installation with spaces in paths** — exec path and script path are now properly quoted in the XML `<Command>` and `<Arguments>` nodes
- **Unrelated `.env` files** — CLI now validates that a `.env` file contains at least one `CDDS_` key before treating it as a CDDS config; unrelated files are ignored and the wizard is offered instead
- Non-CDDS environment variables in an existing `.env` are now preserved when the configuration wizard saves a new config

---

## [1.4.0] - 2026-08-02

### Added

- **Dual-Stack (IPv4 + IPv6) Support** — `CDDS_IP_TYPE` can now be set to `both`. The daemon will independently detect, manage, and update both `A` and `AAAA` records simultaneously for full dual-stack compatibility.
- **Strict IP Type Enforcement** — when `CDDS_IP_TYPE` is explicitly `ipv4` or `ipv6`, the daemon actively prevents split-DNS by deleting the opposite record type during every update cycle, even if the primary record requires no update.
- **Reload Daemon** option in the Daemon Manager — restarts the running daemon with the latest `.env` configuration without manual stop/start
- **Action file logging** (`CDDS_ACTION_LOGFILE`) — logs all daemon actions to `cdds-actions.log` with ISO timestamps and ANSI-stripped output
- Emoji prefixes on all non-interactive console output for improved readability

### Changed

- Configuration wizard now asks about the **Cloudflare Proxy** setting before logging options
- Logging questions are grouped at the end of the wizard under a master toggle:
  1. Enable logging? (master Yes/No)
  2. Log to terminal (console)?
  3. Log actions to file (`cdds-actions.log`)?
  4. Log IP changes to file (`cdds-ip.log`)?
- **"Press Enter to continue"** prompt replaced with a silent 1.5s auto-continue timeout after actions in the Daemon Manager

---

## [1.3.0] - 2026-07-31

### Added

- **Post-wizard action menu** — after saving the `.env` file the user is presented with three options: Install as a service, Run temporarily (built-in daemon), or Return to main menu

### Changed

- Replaced the `ink` / React-based interactive CLI (`cli.tsx`) with a zero-dependency implementation (`cli.ts`) using only the Node.js built-in `readline` module
  - Removed dependencies: `ink`, `react`, `ink-select-input`, `ink-text-input`, `@types/react`
  - Custom `selectPrompt` with arrow-key navigation and `textPrompt` with readline input
- Added additional NPM keywords to `package.json` for better discoverability

### Fixed

- CLI crash when transitioning from a text prompt to a select prompt — `stdin` was left paused after `textPrompt` closed its readline interface; fixed by explicitly calling `stdin.resume()` and adding a `null` guard on the keypress event

---

## [1.2.0] - 2026-07-30

### Added

- **IPv4/IPv6 conflict resolution** — when a new DNS record is created, any existing record of the opposite type (A vs AAAA) for the same hostname is automatically deleted to prevent split-DNS issues

### Fixed

- `CDDS_PROXIED` environment variable was not being parsed from `.env`, so the proxy (orange cloud) setting was always ignored
- DNS record was not updated when only the **proxied status** changed while the IP stayed the same
- `.env` file is now loaded automatically on startup without any external library — works across Node.js, Bun, and Deno
- Configuration wizard `SelectInput` fields now pre-select the currently saved value when editing an existing config
- NPM publish workflow fixed to support OIDC Trusted Publishing

### Performance

- Eliminated a redundant Cloudflare API call per update cycle — the DNS record is now fetched once and reused for both comparison and update, halving API requests per target

---

## [1.1.0] - 2026-07-30

### Added

- **IPv6 support** — new `CDDS_IP_TYPE` environment variable (`ipv4` / `ipv6`) controls whether the daemon manages `A` or `AAAA` records; uses the `gip` package for external IP detection
- Unit tests for `ipType` validation (`bun test`)
- `workflow_dispatch` trigger with optional version input for the CI/CD publish workflow

### Changed

- Package made fully compatible with **Node.js**, **Deno**, and **Bun** (cross-runtime entry point detection)
- `files` array added to `package.json` to exclude source files from the published NPM package
- CLI wizard boolean selects now use **Yes / No** labels instead of raw `true / false`
- README rewritten for NPM publication with updated installation and usage instructions

### CI/CD

- Added automated NPM publishing workflow via GitHub Actions

---

## [1.0.0] - 2026-07-29

Initial stable release after full rewrite from Deno to Bun.

### Added

- Interactive CLI (`cdds`) with an arrow-key menu
- **Configuration wizard** — guided setup that generates a `.env` file
- **Config editor** — edit an existing `.env` file from the CLI menu
- **Native background daemon mode** (`cdds start` / `cdds stop` / `cdds status`) with PID file management
- **Daemon Manager panel** in the CLI for controlling the built-in background daemon
- **Systemd service manager** (Linux) — install, start, stop, and uninstall a systemd unit
- **PM2 service manager** — install, stop, and remove a PM2-managed process
- **Windows Task Scheduler manager** — install, stop, enable, and remove a scheduled task; includes Administrator privilege check
- **Cloudflare Proxy (orange cloud)** toggle support via `CDDS_PROXIED`
- **Duplicate DNS record cleanup** — detects and removes stale duplicate records before updating
- Global `cdds` binary entrypoint via `package.json` `bin` field
- Package published to NPM as `cloudflare-dynamic-dns-service`

### Changed

- Migrated runtime from **Deno** to **Bun**
- Date/time formatting delegated to the `datr` package

### Removed

- All Docker-related configuration and references
