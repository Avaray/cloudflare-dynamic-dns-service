import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";

/** Toggleable log categories (each log record belongs to exactly one). */
export const LOG_CATEGORIES = ["startup", "scheduled", "ip_lookup", "ip_change", "zone_discovery", "dns_records", "dns_updates", "duplicates", "verification", "errors"] as const;
export type LogCategory = (typeof LOG_CATEGORIES)[number];

/** Parse CDDS_LOG_CATEGORIES. Unset = undefined (all enabled); empty = none enabled. Unknown names are preserved so validation rejects them. */
export function parseLogCategories(raw?: string | null): LogCategory[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0) as LogCategory[];
}

/** Is `category` enabled given an enabled-list (undefined = all enabled)? */
export function categoryEnabled(enabled: readonly string[] | undefined, category: string): boolean {
  return !enabled || enabled.includes(category);
}

export type EndpointKind = "discord" | "slack" | "telegram" | "googlechat" | "ifttt" | "generic";

/** Classify a log endpoint URL. Telegram URLs are the full sendMessage URL (chat_id may be carried as a `?chat_id=` query parameter). */
export function detectEndpointKind(endpoint: string): EndpointKind {
  if (endpoint.includes("discord.com/api/webhooks")) return "discord";
  if (endpoint.includes("hooks.slack.com")) return "slack";
  if (endpoint.includes("api.telegram.org/")) return "telegram";
  if (endpoint.includes("chat.googleapis.com")) return "googlechat";
  if (endpoint.includes("maker.ifttt.com/trigger/")) return "ifttt";
  return "generic";
}

/** Build the POST payload for a log endpoint (Discord / Slack / Telegram / Google Chat / IFTTT / generic JSON webhook). */
export function buildEndpointPayload(endpoint: string, msg: { level: string; tag: string; timestamp: string; message: string }, opts?: { discordUsername?: string; discordMessageFormat?: string }): { kind: EndpointKind; payload: any } {
  const kind = detectEndpointKind(endpoint);
  if (kind === "discord") {
    const content = (opts?.discordMessageFormat || "[{timestamp}] **[{level}]** {message}")
      .replace(/{level}/gi, msg.level.toUpperCase())
      .replace(/{tag}/gi, msg.tag)
      .replace(/{timestamp}/gi, msg.timestamp)
      .replace(/{message}/gi, msg.message);
    return { kind, payload: { username: opts?.discordUsername || "Cloudflare DDNS", content } };
  }
  if (kind === "slack" || kind === "googlechat") {
    return { kind, payload: { text: msg.message } };
  }
  if (kind === "ifttt") {
    return { kind, payload: { value1: msg.message } };
  }
  if (kind === "telegram") {
    let chatId: string | null = null;
    try {
      chatId = new URL(endpoint).searchParams.get("chat_id");
    } catch {}
    return { kind, payload: { ...(chatId ? { chat_id: chatId } : {}), text: msg.message } };
  }
  return { kind, payload: { timestamp: msg.timestamp, level: msg.level.toUpperCase(), tag: msg.tag, message: msg.message } };
}

export interface EndpointLogRecord {
  level: string;
  tag: string;
  timestamp: string;
  message: string;
  category?: string;
}

/** Coalesce consecutive identical records into `×N` summary lines and cap the total size, counting overflow records as suppressed. */
export function formatEndpointBatch(records: EndpointLogRecord[], suppressed: number, maxChars: number): string {
  const runs: Array<{ record: EndpointLogRecord; count: number }> = [];
  for (const record of records) {
    const last = runs[runs.length - 1];
    if (last && last.record.level === record.level && last.record.tag === record.tag && last.record.message === record.message) last.count++;
    else runs.push({ record, count: 1 });
  }
  const lines: string[] = [];
  let hidden = suppressed;
  let length = 0;
  for (const run of runs) {
    const line = `[${run.record.timestamp}] [${run.record.level.toUpperCase()}] [${run.record.tag}] ${run.record.message}` + (run.count > 1 ? ` (×${run.count})` : "");
    if (length + line.length + 1 > maxChars) {
      hidden += run.count;
      continue;
    }
    lines.push(line);
    length += line.length + 1;
  }
  if (hidden > 0) lines.push(`… and ${hidden} more record(s) suppressed (endpoint buffer overflow)`);
  return lines.join("\n");
}

/**
 * Buffers endpoint-bound log records and flushes them as one combined POST per
 * window instead of one POST per record (endpoint spam / rate-limit guard).
 * Records in immediate categories (default: errors, ip_change) flush the whole
 * pending batch right away; a full buffer drops newest records, counted as
 * suppressed and reported in the next flush. File/console sinks are unaffected.
 */
export class EndpointBatcher {
  private buffer: EndpointLogRecord[] = [];
  private suppressed = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly maxRecords: number;
  private readonly maxChars: number;
  private readonly immediateCategories: ReadonlySet<string>;
  private readonly send: (text: string, first: EndpointLogRecord) => Promise<void>;
  private readonly onError?: (e: unknown) => void;
  readonly windowMs: number;

  constructor(opts: { windowMs: number; maxRecords?: number; maxChars?: number; immediateCategories?: string[]; send: (text: string, first: EndpointLogRecord) => Promise<void>; onError?: (e: unknown) => void }) {
    this.windowMs = Math.max(0, opts.windowMs);
    this.maxRecords = opts.maxRecords ?? 200;
    this.maxChars = opts.maxChars ?? 1800;
    this.immediateCategories = new Set(opts.immediateCategories ?? ["errors", "ip_change"]);
    this.send = opts.send;
    this.onError = opts.onError;
  }

  start(): void {
    if (this.timer || this.windowMs <= 0) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.windowMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get pendingCount(): number {
    return this.buffer.length;
  }

  /** Queue one record; immediate categories (and zero-window mode) flush right away. */
  async push(record: EndpointLogRecord): Promise<void> {
    if (this.windowMs <= 0) {
      await this.deliver([record], 0);
      return;
    }
    if (this.buffer.length >= this.maxRecords) this.suppressed++;
    else this.buffer.push(record);
    if (record.category && this.immediateCategories.has(record.category)) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.buffer.length === 0 && this.suppressed === 0) return;
    const records = this.buffer;
    const suppressed = this.suppressed;
    this.buffer = [];
    this.suppressed = 0;
    await this.deliver(records, suppressed);
  }

  private async deliver(records: EndpointLogRecord[], suppressed: number): Promise<void> {
    if (records.length === 0 && suppressed === 0) return;
    const text = formatEndpointBatch(records, suppressed, this.maxChars);
    try {
      await this.send(text, records[0] ?? { level: "info", tag: "SYSTEM", timestamp: "", message: "" });
    } catch (e) {
      this.onError?.(e);
    }
  }
}

/** One log endpoint with its own logging options. The first endpoint uses the legacy unsuffixed variables (CDDS_LOG_ENDPOINT etc.); additional endpoints are indexed (CDDS_LOG_ENDPOINT_2, _3, ...). */
export interface EndpointConfig {
  url: string;
  categories?: LogCategory[];
  batchSeconds: number;
  discordUsername?: string;
  discordMessageFormat?: string;
}

export interface CloudflareConfig {
  apiKey: string;
  apiKeyType: "key" | "token";
  checkIntervalMinutes?: number;
  dryRun: boolean;
  email: string;
  ipType?: "ipv4" | "ipv6" | "both";
  logs: boolean;
  logConsole: boolean;
  logFile: boolean | string;
  logEndpoint?: string | false;
  discordUsername?: string;
  discordMessageFormat?: string;
  logFormat: "text" | "json";
  logMaxLines: number;
  /** Default enabled log categories for sinks without their own list; undefined = all enabled. */
  logCategories?: LogCategory[];
  /** Per-sink enabled log categories; undefined = inherit logCategories. */
  logConsoleCategories?: LogCategory[];
  logFileCategories?: LogCategory[];
  logEndpointCategories?: LogCategory[];
  /** All configured log endpoints (primary first); undefined/empty = none. */
  logEndpoints?: EndpointConfig[];
  /** Seconds between batched endpoint POSTs (0 = immediate per-record delivery). */
  endpointBatchSeconds: number;
  proxied?: boolean;
  healthcheckUrl?: string;
  allowMultipleInstances?: boolean;
  recordId?: string;
  targets: string[];
  ttl: number;
  zoneId: string;
}

const LEGACY_LOG_LEVELS = ["debug", "info", "warn", "error", "ip_only"];

/**
 * Map a legacy CDDS_LOG_LEVEL / CDDS_LOG_ENDPOINT_LEVEL value to the closest
 * category list (undefined = no restriction). `ip_only` maps exactly;
 * `warn`/`error` approximate to the `errors` category.
 */
export function legacyLogLevelToCategories(level?: string): LogCategory[] | undefined {
  if (level === "ip_only") return ["ip_change"];
  if (level === "warn" || level === "error") return ["errors"];
  return undefined;
}

const pad2 = (n: number) => n.toString().padStart(2, "0");

/** Local timestamp `YYYYMMDD-HHMMSS-mmm` (replaces the `datr` package). */
export function formatTimestamp(date: Date = new Date()): string {
  const ymd = `${date.getFullYear().toString().padStart(4, "0")}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
  const hms = `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return `${ymd}-${hms}-${date.getMilliseconds().toString().padStart(3, "0")}`;
}

/** Does a /proc/<pid>/cmdline look like a CDDS process? Null = could not be read (not Linux / permissions) — do not block. */
export function pidLooksLikeCdds(cmdline: string | null): boolean {
  if (cmdline === null) return true;
  return /cli\.(js|ts)\b|main\.(js|ts)\b|\bcdds\b/.test(cmdline);
}

/** Extract the `--env`/`-e` argument value from a process cmdline, if present. */
export function configPathFromCmdline(cmdline: string | null): string | null {
  if (!cmdline) return null;
  const tokens = cmdline.split(/\s+/).filter(Boolean);
  const idx = tokens.findIndex((t) => t === "--env" || t === "-e");
  if (idx === -1 || !tokens[idx + 1]) return null;
  return tokens[idx + 1];
}

/** Read a process cmdline on Linux; null everywhere else or on error. */
export function readProcessCmdline(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    return null;
  }
}

/** True when the pid exists (EPERM also counts as existing). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** True when `pid` exists and (where checkable on Linux) is actually a CDDS process — guards against PID reuse. */
export function isCddsProcess(pid: number): boolean {
  return pidAlive(pid) && pidLooksLikeCdds(readProcessCmdline(pid));
}

/** Bounded in-memory tail of log entries (one push per record), used for non-blocking log rotation. */
export class LineBuffer {
  private lines: string[] = [];
  constructor(private maxLines: number) {}
  setMax(maxLines: number): void {
    this.maxLines = maxLines;
    this.trim();
  }
  push(line: string): void {
    this.lines.push(line);
    this.trim();
  }
  private trim(): void {
    if (this.maxLines > 0 && this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines);
    }
  }
  get length(): number {
    return this.lines.length;
  }
  toArray(): string[] {
    return [...this.lines];
  }
}

export function getEnvPath(): string {
  return process.env.CDDS_ENV_PATH ? resolve(process.env.CDDS_ENV_PATH) : resolve(process.cwd(), ".env");
}

export function getLogDir(): string {
  return process.env.CDDS_LOGS_DIR ? resolve(process.env.CDDS_LOGS_DIR) : dirname(getEnvPath());
}

/** Normalize a version string for comparison: trim whitespace and a leading "v". */
export function normalizeVersion(v: string): string {
  return v.trim().replace(/^v/i, "");
}

/** Extract the first semver-looking version from command output (e.g. `cdds version`). */
export function parseVersionOutput(out: string): string | null {
  const m = out.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/);
  return m ? m[0] : null;
}

/** Read the installed version from the package.json next to the calling module (../package.json in the installed layout, ./package.json in dev). */
export function getInstalledVersion(moduleUrl: string, fallback: string): string {
  for (const rel of ["../package.json", "./package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, moduleUrl), "utf8"));
      if (pkg?.version) return normalizeVersion(String(pkg.version));
    } catch {}
  }
  return normalizeVersion(fallback);
}

export interface DaemonState {
  pid: number;
  version: string;
  startedAt: string;
}

/** Path of the daemon state file (written by the daemon at startup so tooling can tell which version is actually running; lives next to the PID file). */
export function getDaemonStatePath(logDir: string = getLogDir()): string {
  return resolve(logDir, "cdds-daemon-state.json");
}

/** Persist the running daemon's PID/version/start time. Best-effort: callers should not fail over a state file. */
export function writeDaemonState(state: DaemonState, logDir: string = getLogDir()): void {
  mkdirSync(logDir, { recursive: true });
  writeFileSync(getDaemonStatePath(logDir), JSON.stringify({ pid: state.pid, version: normalizeVersion(state.version), startedAt: state.startedAt }, null, 2) + "\n", "utf8");
}

/** Read the daemon state file. Returns null when missing or malformed. */
export function readDaemonState(logDir: string = getLogDir()): DaemonState | null {
  try {
    const raw = JSON.parse(readFileSync(getDaemonStatePath(logDir), "utf8"));
    if (typeof raw?.pid === "number" && typeof raw?.version === "string" && typeof raw?.startedAt === "string") {
      return { pid: raw.pid, version: normalizeVersion(raw.version), startedAt: raw.startedAt };
    }
  } catch {}
  return null;
}

/** Per-user CLI state directory (XDG state home); falls back to the log dir when no home directory is known. */
export function getCliStateDir(): string {
  const base = process.env.XDG_STATE_HOME || (process.env.HOME ? resolve(process.env.HOME, ".local", "state") : null);
  return base ? resolve(base, "cdds") : getLogDir();
}

export function getLastSeenVersionPath(stateDir: string = getCliStateDir()): string {
  return resolve(stateDir, "last-seen-version");
}

/** Version the CLI last ran as (for one-time "updated from X to Y" notices). Null when never recorded. */
export function readLastSeenVersion(stateDir: string = getCliStateDir()): string | null {
  try {
    const v = normalizeVersion(readFileSync(getLastSeenVersionPath(stateDir), "utf8"));
    return v || null;
  } catch {
    return null;
  }
}

export function writeLastSeenVersion(version: string, stateDir: string = getCliStateDir()): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(getLastSeenVersionPath(stateDir), normalizeVersion(version) + "\n", "utf8");
}

/** Shorten a full commit SHA for display/notifications: lowercase, first 7 chars. Returns null for non-hex input. */
export function shortCommitHash(full: string): string | null {
  const v = full.trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(v) ? v.slice(0, 7) : null;
}

/** Marker with the full commit SHA of the last dev (git) update, for installs without a .git directory. */
export function getGitHeadPath(stateDir: string = getCliStateDir()): string {
  return resolve(stateDir, "git-head");
}

export function readGitHead(stateDir: string = getCliStateDir()): string | null {
  try {
    const v = readFileSync(getGitHeadPath(stateDir), "utf8").trim().toLowerCase();
    return /^[0-9a-f]{7,64}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeGitHead(fullSha: string, stateDir: string = getCliStateDir()): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(getGitHeadPath(stateDir), fullSha.trim().toLowerCase() + "\n", "utf8");
}

export function clearGitHead(stateDir: string = getCliStateDir()): void {
  try {
    unlinkSync(getGitHeadPath(stateDir));
  } catch {}
}

/** Marker of the last update notification actually delivered (e.g. "npm:1.24.0" or "git:874aae5"), used to avoid endpoint spam. */
export function getLastNotifiedUpdatePath(stateDir: string = getCliStateDir()): string {
  return resolve(stateDir, "last-notified-update");
}

export function readLastNotifiedUpdate(stateDir: string = getCliStateDir()): string | null {
  try {
    const v = readFileSync(getLastNotifiedUpdatePath(stateDir), "utf8").trim();
    return v || null;
  } catch {
    return null;
  }
}

export function writeLastNotifiedUpdate(key: string, stateDir: string = getCliStateDir()): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(getLastNotifiedUpdatePath(stateDir), key.trim() + "\n", "utf8");
}

export type PreferredRuntimeKind = "bun" | "node" | "deno";

export interface PreferredRuntime {
  kind: PreferredRuntimeKind;
  /** Command (argv) that builds the project inside a checkout directory. */
  buildCommand: string[];
  /** Command (argv) that installs a prepared project folder globally. */
  globalInstallCommand: (dir: string) => string[];
}

function hasBinary(name: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [name], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Pick the best available runtime for build/install operations, in preference
 * order bun > node > deno (best to worst). Returns null when none is on PATH.
 */
export function detectPreferredRuntime(): PreferredRuntime | null {
  if (hasBinary("bun")) {
    return { kind: "bun", buildCommand: ["bun", "run", "build"], globalInstallCommand: (dir) => ["bun", "add", "-g", dir] };
  }
  if (hasBinary("node")) {
    return { kind: "node", buildCommand: ["npm", "run", "build"], globalInstallCommand: (dir) => ["npm", "install", "-g", dir] };
  }
  if (hasBinary("deno")) {
    return { kind: "deno", buildCommand: ["deno", "run", "--allow-all", "npm:tsdown"], globalInstallCommand: (dir) => ["deno", "install", "-g", "--allow-all", "--name", "cdds", resolve(dir, "dist", "cli.js")] };
  }
  return null;
}

function unquoteValue(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1);
  }
  // Unquoted: strip trailing inline comment introduced by whitespace + '#'
  const commentIdx = v.search(/\s#/);
  return (commentIdx === -1 ? v : v.slice(0, commentIdx)).trim();
}

/** Parse .env text into a record. Handles `export `, quotes and inline comments. */
export function parseEnvText(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed
      .slice(0, eqIndex)
      .trim()
      .replace(/^export\s+/, "");
    if (!key) continue;
    env[key] = unquoteValue(trimmed.slice(eqIndex + 1));
  }
  return env;
}

/** Load the .env file into process.env (existing variables win). Missing file is fine. */
export function loadDotEnv(envPath: string = getEnvPath()): void {
  try {
    const parsed = parseEnvText(readFileSync(envPath, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // .env file is optional
  }
}

/** Parse a global `--env`/`-e` argument early and set CDDS_ENV_PATH. */
export function applyEarlyEnvArg(argv: string[] = process.argv): void {
  const idx = argv.findIndex((a) => a === "--env" || a === "-e");
  if (idx !== -1 && argv[idx + 1]) {
    process.env.CDDS_ENV_PATH = resolve(argv[idx + 1]);
  }
}

/** Write a config file atomically with mode 0600 (it contains secrets). */
export function writeConfigFileAtomic(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

export function parseTargets(targetsString: string): string[] {
  if (!targetsString || targetsString.trim() === "") return [];
  return targetsString
    .split(",")
    .map((t) => t.trim().replace(/\.$/, "").toLowerCase())
    .filter((t) => t.length > 0);
}

export function getTargets(env: Record<string, string | undefined> = process.env): string[] {
  if (env.CDDS_TARGETS && env.CDDS_TARGETS.trim() !== "") {
    return parseTargets(env.CDDS_TARGETS);
  }
  return ["subdomain.yourdomain.com"];
}

/** Auto-detect: 37 hex chars = Global API key, anything else = scoped token. */
export function detectApiKeyType(key: string): "key" | "token" {
  return /^[0-9a-f]{37}$/i.test(key) ? "key" : "token";
}

/**
 * Resolve the effective API key type. An explicit user setting
 * (`key`/`token`) wins; `auto`/empty falls back to detection.
 * Invalid explicit values are returned as-is (cast) so validateConfig rejects them.
 */
export function resolveApiKeyType(key: string, explicit?: string | null): "key" | "token" {
  const e = explicit?.trim().toLowerCase();
  if (!e || e === "auto") return detectApiKeyType(key);
  return e as "key" | "token";
}

function parseNumberOrNaN(raw: string | undefined, fallback: string): number {
  return Number(raw ?? fallback);
}

/** Build a CloudflareConfig from an env record (process.env or a parsed .env file). */
export function buildConfig(env: Record<string, string | undefined>, dryRun = false): CloudflareConfig {
  const apiKey = env.CDDS_API_KEY ?? "your_cloudflare_api_key_here";
  const isSystemd = env.CDDS_SYSTEMD_MODE === "true";
  const wantsLegacyLog = env.CDDS_ACTION_LOGFILE === "true" || env.CDDS_IP_LOGFILE === "true";

  let logFile: boolean | string = false;
  if (env.CDDS_LOG_FILE) {
    if (env.CDDS_LOG_FILE.toLowerCase() === "true") logFile = true;
    else if (env.CDDS_LOG_FILE.toLowerCase() !== "false") logFile = env.CDDS_LOG_FILE;
  } else if (wantsLegacyLog && !isSystemd) {
    logFile = true;
  }

  let logEndpoint: string | false = false;
  if (env.CDDS_LOG_ENDPOINT && env.CDDS_LOG_ENDPOINT.toLowerCase() !== "false" && env.CDDS_LOG_ENDPOINT.trim() !== "") {
    logEndpoint = env.CDDS_LOG_ENDPOINT.trim();
  }

  // Legacy log levels are no longer a setting of their own; they only seed
  // category defaults for configs written before per-sink categories existed.
  const legacyLevel = (env.CDDS_LOG_LEVEL ?? (env.CDDS_LOGS === "false" ? "error" : "info")).toLowerCase();
  if (!LEGACY_LOG_LEVELS.includes(legacyLevel)) {
    throw new Error("Log level must be one of: debug, info, warn, error, ip_only");
  }
  const legacyEndpointLevel = env.CDDS_LOG_ENDPOINT_LEVEL?.toLowerCase();
  if (legacyEndpointLevel && !LEGACY_LOG_LEVELS.includes(legacyEndpointLevel)) {
    throw new Error("Endpoint log level must be one of: debug, info, warn, error, ip_only");
  }
  const ipTypeRaw = (env.CDDS_IP_TYPE ?? "ipv4").toLowerCase();

  // Multiple log endpoints: the primary one uses the legacy unsuffixed
  // variables; additional ones are indexed (CDDS_LOG_ENDPOINT_2, _3, ...),
  // each with its own categories/batch/Discord options.
  const defaultDiscordFormat = "[{timestamp}] **[{level}]** {message}";
  const primaryEndpointCategories = parseLogCategories(env.CDDS_LOG_ENDPOINT_CATEGORIES) ?? legacyLogLevelToCategories(legacyEndpointLevel);
  const logEndpoints: EndpointConfig[] = [];
  if (logEndpoint) {
    logEndpoints.push({
      url: logEndpoint,
      categories: primaryEndpointCategories,
      batchSeconds: parseNumberOrNaN(env.CDDS_ENDPOINT_BATCH_SECONDS, "60"),
      discordUsername: env.CDDS_DISCORD_USERNAME || "Cloudflare DDNS",
      discordMessageFormat: env.CDDS_DISCORD_MESSAGE_FORMAT ?? defaultDiscordFormat,
    });
  }
  const indexedEndpointIdx = [
    ...new Set(
      Object.keys(env)
        .map((k) => /^CDDS_LOG_ENDPOINT_(\d+)$/.exec(k)?.[1])
        .filter((v): v is string => Boolean(v))
        .map(Number),
    ),
  ].sort((a, b) => a - b);
  for (const n of indexedEndpointIdx) {
    const rawUrl = env[`CDDS_LOG_ENDPOINT_${n}`]?.trim() ?? "";
    if (!rawUrl || rawUrl.toLowerCase() === "false") continue;
    logEndpoints.push({
      url: rawUrl,
      categories: parseLogCategories(env[`CDDS_LOG_ENDPOINT_${n}_CATEGORIES`]),
      batchSeconds: parseNumberOrNaN(env[`CDDS_LOG_ENDPOINT_${n}_BATCH_SECONDS`] ?? env.CDDS_ENDPOINT_BATCH_SECONDS, "60"),
      discordUsername: env[`CDDS_LOG_ENDPOINT_${n}_DISCORD_USERNAME`] || env.CDDS_DISCORD_USERNAME || "Cloudflare DDNS",
      discordMessageFormat: env[`CDDS_LOG_ENDPOINT_${n}_DISCORD_MESSAGE_FORMAT`] ?? env.CDDS_DISCORD_MESSAGE_FORMAT ?? defaultDiscordFormat,
    });
  }

  return {
    apiKey,
    apiKeyType: resolveApiKeyType(apiKey, env.CDDS_API_KEY_TYPE),
    checkIntervalMinutes: parseNumberOrNaN(env.CDDS_CHECK_INTERVAL, "5"),
    dryRun,
    email: env.CDDS_EMAIL ?? "your_email@example.com",
    ipType: (["ipv4", "ipv6", "both"].includes(ipTypeRaw) ? ipTypeRaw : ipTypeRaw) as CloudflareConfig["ipType"],
    logs: true,
    logConsole: env.CDDS_LOG_CONSOLE !== "false",
    logFile,
    logEndpoint: (logEndpoints[0]?.url ?? false) as string | false,
    discordUsername: logEndpoints[0]?.discordUsername ?? (env.CDDS_DISCORD_USERNAME || "Cloudflare DDNS"),
    discordMessageFormat: logEndpoints[0]?.discordMessageFormat ?? env.CDDS_DISCORD_MESSAGE_FORMAT ?? "[{timestamp}] **[{level}]** {message}",
    logFormat: (env.CDDS_LOG_FORMAT ?? "text").toLowerCase() as "text" | "json",
    logMaxLines: parseNumberOrNaN(env.CDDS_LOG_MAX_LINES, "1000"),
    logCategories: parseLogCategories(env.CDDS_LOG_CATEGORIES) ?? legacyLogLevelToCategories(legacyLevel),
    logConsoleCategories: parseLogCategories(env.CDDS_LOG_CONSOLE_CATEGORIES),
    logFileCategories: parseLogCategories(env.CDDS_LOG_FILE_CATEGORIES),
    logEndpointCategories: primaryEndpointCategories,
    logEndpoints,
    endpointBatchSeconds: logEndpoints[0]?.batchSeconds ?? parseNumberOrNaN(env.CDDS_ENDPOINT_BATCH_SECONDS, "60"),
    proxied: env.CDDS_PROXIED?.toLowerCase() === "true",
    healthcheckUrl: env.CDDS_HEALTHCHECK_URL?.trim() ? env.CDDS_HEALTHCHECK_URL.trim() : undefined,
    allowMultipleInstances: ["true", "1", "yes"].includes((env.CDDS_ALLOW_MULTIPLE_INSTANCES ?? "").toLowerCase()),
    targets: getTargets(env),
    ttl: parseNumberOrNaN(env.CDDS_TTL, "60"),
    zoneId: env.CDDS_ZONE_ID ?? "",
  };
}

const DOMAIN_REGEX = /^(?:[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?\.)+(?:[a-zA-Z]{2,}|xn--[a-zA-Z0-9-]{2,})\.?$/;

export function validateConfig(config: CloudflareConfig): void {
  if (!["key", "token"].includes(config.apiKeyType)) {
    throw new Error(`Invalid CDDS_API_KEY_TYPE: "${config.apiKeyType}" (expected "key", "token" or "auto")`);
  }
  if (config.apiKeyType === "key") {
    if (!config.email || config.email === "your_email@example.com") {
      throw new Error("Please set your Cloudflare email (CDDS_EMAIL environment variable) when using API key");
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.email)) {
      throw new Error(`Invalid email address format: ${config.email}`);
    }
  }
  if (!config.apiKey || config.apiKey === "your_cloudflare_api_key_here") {
    throw new Error("Please set your Cloudflare API key/token (CDDS_API_KEY environment variable)");
  }
  if (!config.targets || config.targets.length === 0 || config.targets.some((t) => t === "subdomain.yourdomain.com")) {
    throw new Error("Please set your target domain(s) (CDDS_TARGETS environment variable - comma-separated for multiple targets)");
  }
  for (const target of config.targets) {
    if (!DOMAIN_REGEX.test(target)) {
      throw new Error(`Invalid domain name format: ${target}`);
    }
  }
  if (!Number.isFinite(config.ttl) || !Number.isInteger(config.ttl) || config.ttl < 60 || config.ttl > 604800) {
    throw new Error(`TTL must be an integer between 60 and 604800 seconds (got: ${config.ttl})`);
  }
  if (!Number.isFinite(config.checkIntervalMinutes) || config.checkIntervalMinutes! < 1) {
    throw new Error("Check interval must be at least 1 minute");
  }
  if (config.ipType && !["ipv4", "ipv6", "both"].includes(config.ipType)) {
    throw new Error("IP Type must be one of: 'ipv4', 'ipv6', 'both'");
  }
  if (!["text", "json"].includes(config.logFormat)) {
    throw new Error(`Log format must be one of: text, json (got: ${config.logFormat})`);
  }
  if (!Number.isFinite(config.logMaxLines) || config.logMaxLines < 1) {
    throw new Error("CDDS_LOG_MAX_LINES must be a positive number");
  }
  for (const cats of [config.logCategories, config.logConsoleCategories, config.logFileCategories, config.logEndpointCategories]) {
    if (cats) {
      const unknown = cats.filter((c) => !(LOG_CATEGORIES as readonly string[]).includes(c));
      if (unknown.length > 0) {
        throw new Error(`Unknown log categories: ${unknown.join(", ")} (valid: ${LOG_CATEGORIES.join(", ")})`);
      }
    }
  }
  if (config.logEndpoint) {
    try {
      const url = new URL(config.logEndpoint);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    } catch {
      throw new Error(`Invalid log endpoint URL: ${config.logEndpoint}`);
    }
  }
  if (!Number.isFinite(config.endpointBatchSeconds) || !Number.isInteger(config.endpointBatchSeconds) || config.endpointBatchSeconds < 0 || config.endpointBatchSeconds > 3600) {
    throw new Error(`CDDS_ENDPOINT_BATCH_SECONDS must be an integer between 0 and 3600 (got: ${config.endpointBatchSeconds})`);
  }
  for (const ep of config.logEndpoints ?? []) {
    try {
      const url = new URL(ep.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    } catch {
      throw new Error(`Invalid log endpoint URL: ${ep.url}`);
    }
    if (!Number.isFinite(ep.batchSeconds) || !Number.isInteger(ep.batchSeconds) || ep.batchSeconds < 0 || ep.batchSeconds > 3600) {
      throw new Error(`Endpoint batch seconds must be an integer between 0 and 3600 (got: ${ep.batchSeconds} for ${ep.url})`);
    }
    if (ep.categories) {
      const unknown = ep.categories.filter((c) => !(LOG_CATEGORIES as readonly string[]).includes(c));
      if (unknown.length > 0) {
        throw new Error(`Unknown log categories: ${unknown.join(", ")} (valid: ${LOG_CATEGORIES.join(", ")})`);
      }
    }
  }
  if (config.healthcheckUrl) {
    try {
      const url = new URL(config.healthcheckUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    } catch {
      throw new Error(`Invalid healthcheck URL: ${config.healthcheckUrl}`);
    }
  }
}
