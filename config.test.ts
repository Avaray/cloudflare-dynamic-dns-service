import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvText, resolveApiKeyType, detectApiKeyType, buildConfig, validateConfig, writeConfigFileAtomic, formatTimestamp, LineBuffer, parseLogCategories, categoryEnabled, LOG_CATEGORIES, configPathFromCmdline, legacyLogLevelToCategories, buildEndpointPayload, detectEndpointKind, normalizeVersion, parseVersionOutput, getInstalledVersion, writeDaemonState, readDaemonState, writeLastSeenVersion, readLastSeenVersion, shortCommitHash, readGitHead, writeGitHead, clearGitHead, readLastNotifiedUpdate, writeLastNotifiedUpdate, detectPreferredRuntime, EndpointBatcher, formatEndpointBatch, type EndpointLogRecord } from "./config.ts";

const validEnv: Record<string, string> = {
  CDDS_API_KEY: "some_token_value",
  CDDS_TARGETS: "home.example.com",
  CDDS_TTL: "120",
  CDDS_CHECK_INTERVAL: "5",
};

describe("parseEnvText", () => {
  test("handles export prefix, quotes, inline comments and '=' in values", () => {
    const env = parseEnvText(["# comment", "", "export CDDS_API_KEY=abc=def", 'CDDS_DISCORD_MESSAGE_FORMAT="**[{level}]** hi # there"', "CDDS_TARGETS='a.example.com,b.example.com'", "CDDS_TTL=120 # minutes comment", "NO_EQUALS_LINE"].join("\n"));
    expect(env.CDDS_API_KEY).toBe("abc=def");
    expect(env.CDDS_DISCORD_MESSAGE_FORMAT).toBe("**[{level}]** hi # there");
    expect(env.CDDS_TARGETS).toBe("a.example.com,b.example.com");
    expect(env.CDDS_TTL).toBe("120");
    expect(env.NO_EQUALS_LINE).toBeUndefined();
  });
});

describe("resolveApiKeyType", () => {
  const globalKey = "1234567890abcdef1234567890abcdef12345"; // 37 hex
  test("auto-detects when no explicit type is given", () => {
    expect(resolveApiKeyType(globalKey)).toBe("key");
    expect(resolveApiKeyType(globalKey, "auto")).toBe("key");
    expect(resolveApiKeyType("tokenvalue")).toBe("token");
    expect(detectApiKeyType(globalKey)).toBe("key");
  });
  test("explicit user setting wins over detection", () => {
    expect(resolveApiKeyType(globalKey, "token")).toBe("token");
    expect(resolveApiKeyType("tokenvalue", "key")).toBe("key");
    expect(resolveApiKeyType("tokenvalue", "KEY")).toBe("key");
  });
  test("invalid explicit value is rejected by validateConfig", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_API_KEY_TYPE: "bogus" });
    expect(() => validateConfig(cfg)).toThrow("CDDS_API_KEY_TYPE");
  });
});

describe("buildConfig", () => {
  test("preserves a custom CDDS_LOG_FILE path", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_LOG_FILE: "/var/log/custom.log" });
    expect(cfg.logFile).toBe("/var/log/custom.log");
  });
  test("normalizes case for enums, targets and booleans", () => {
    const cfg = buildConfig({
      ...validEnv,
      CDDS_TARGETS: "Home.Example.COM., API.Example.com",
      CDDS_IP_TYPE: "BOTH",
      CDDS_PROXIED: "TRUE",
      CDDS_LOG_LEVEL: "DEBUG",
    });
    expect(cfg.targets).toEqual(["home.example.com", "api.example.com"]);
    expect(cfg.ipType).toBe("both");
    expect(cfg.proxied).toBe(true);
    expect(cfg.logCategories).toBeUndefined(); // legacy DEBUG level imposes no category restriction
    expect(() => validateConfig(cfg)).not.toThrow();
  });
  test("honors CDDS_API_KEY_TYPE from env", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_API_KEY_TYPE: "key", CDDS_EMAIL: "a@b.com" });
    expect(cfg.apiKeyType).toBe("key");
  });
});

describe("validateConfig numeric and enum guards", () => {
  const cases: Array<[string, Record<string, string>, string]> = [
    ["NaN TTL", { CDDS_TTL: "abc" }, "TTL"],
    ["TTL below minimum", { CDDS_TTL: "30" }, "TTL"],
    ["NaN check interval", { CDDS_CHECK_INTERVAL: "xyz" }, "Check interval"],
    ["interval below 1", { CDDS_CHECK_INTERVAL: "0" }, "Check interval"],
    ["NaN log max lines", { CDDS_LOG_MAX_LINES: "many" }, "CDDS_LOG_MAX_LINES"],
    ["invalid log format", { CDDS_LOG_FORMAT: "yaml" }, "Log format"],
    ["invalid endpoint URL scheme", { CDDS_LOG_ENDPOINT: "ftp://example.com/logs" }, "log endpoint"],
  ];
  for (const [name, patch, needle] of cases) {
    test(`rejects ${name}`, () => {
      const cfg = buildConfig({ ...validEnv, ...patch });
      expect(() => validateConfig(cfg)).toThrow(needle);
    });
  }
  test("accepts a fully valid config", () => {
    expect(() => validateConfig(buildConfig(validEnv))).not.toThrow();
  });
});

describe("per-sink log categories and legacy levels", () => {
  test("parses per-sink category lists", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_LOG_CONSOLE_CATEGORIES: "ip_change", CDDS_LOG_FILE_CATEGORIES: "", CDDS_LOG_ENDPOINT_CATEGORIES: "errors,startup" });
    expect(cfg.logConsoleCategories).toEqual(["ip_change"]);
    expect(cfg.logFileCategories).toEqual([]);
    expect(cfg.logEndpointCategories).toEqual(["errors", "startup"]);
    expect(() => validateConfig(cfg)).not.toThrow();
  });
  test("legacy ip_only maps to the ip_change category (global and endpoint)", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_LOG_LEVEL: "ip_only", CDDS_LOG_ENDPOINT_LEVEL: "ip_only" });
    expect(cfg.logCategories).toEqual(["ip_change"]);
    expect(cfg.logEndpointCategories).toEqual(["ip_change"]);
  });
  test("explicit categories win over legacy levels", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_LOG_LEVEL: "ip_only", CDDS_LOG_CATEGORIES: "startup", CDDS_LOG_ENDPOINT_LEVEL: "error", CDDS_LOG_ENDPOINT_CATEGORIES: "ip_change" });
    expect(cfg.logCategories).toEqual(["startup"]);
    expect(cfg.logEndpointCategories).toEqual(["ip_change"]);
  });
  test("validation rejects unknown per-sink categories and invalid legacy levels", () => {
    expect(() => validateConfig(buildConfig({ ...validEnv, CDDS_LOG_FILE_CATEGORIES: "bogus_cat" }))).toThrow("Unknown log categories");
    expect(() => buildConfig({ ...validEnv, CDDS_LOG_LEVEL: "verbose" })).toThrow("Log level must be one of");
    expect(() => buildConfig({ ...validEnv, CDDS_LOG_ENDPOINT_LEVEL: "verbose" })).toThrow("Endpoint log level must be one of");
  });
  test("legacyLogLevelToCategories mapping", () => {
    expect(legacyLogLevelToCategories("ip_only")).toEqual(["ip_change"]);
    expect(legacyLogLevelToCategories("error")).toEqual(["errors"]);
    expect(legacyLogLevelToCategories("warn")).toEqual(["errors"]);
    expect(legacyLogLevelToCategories("info")).toBeUndefined();
    expect(legacyLogLevelToCategories(undefined)).toBeUndefined();
  });
});

describe("writeConfigFileAtomic", () => {
  test("writes content with 0600 permissions and replaces existing files", () => {
    const dir = mkdtempSync(join(tmpdir(), "cdds-test-"));
    const path = join(dir, ".env");
    writeFileSync(path, "old");
    writeConfigFileAtomic(path, "CDDS_API_KEY=secret\n");
    expect(readFileSync(path, "utf8")).toBe("CDDS_API_KEY=secret\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("formatTimestamp (datr replacement)", () => {
  test("formats YYYYMMDD-HHMMSS-mmm with zero padding", () => {
    expect(formatTimestamp(new Date(2026, 0, 5, 9, 7, 3, 42))).toBe("20260105-090703-042");
    expect(formatTimestamp(new Date(2026, 11, 19, 21, 58, 26, 924))).toBe("20261219-215826-924");
    expect(formatTimestamp(new Date(2026, 5, 1, 0, 0, 0, 0))).toBe("20260601-000000-000");
  });
});

describe("LineBuffer", () => {
  test("keeps only the newest maxLines lines", () => {
    const buf = new LineBuffer(3);
    for (const l of ["1", "2", "3", "4", "5"]) buf.push(l);
    expect(buf.toArray()).toEqual(["3", "4", "5"]);
    expect(buf.length).toBe(3);
  });
  test("setMax trims immediately", () => {
    const buf = new LineBuffer(10);
    for (const l of ["a", "b", "c", "d"]) buf.push(l);
    buf.setMax(2);
    expect(buf.toArray()).toEqual(["c", "d"]);
  });
});

describe("healthcheck and allow-multiple config", () => {
  test("parses CDDS_HEALTHCHECK_URL and CDDS_ALLOW_MULTIPLE_INSTANCES", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_HEALTHCHECK_URL: "https://hc-ping.com/abc", CDDS_ALLOW_MULTIPLE_INSTANCES: "true" });
    expect(cfg.healthcheckUrl).toBe("https://hc-ping.com/abc");
    expect(cfg.allowMultipleInstances).toBe(true);
    expect(() => validateConfig(cfg)).not.toThrow();
    expect(buildConfig(validEnv).allowMultipleInstances).toBe(false);
  });
  test("rejects an invalid healthcheck URL", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_HEALTHCHECK_URL: "not-a-url" });
    expect(() => validateConfig(cfg)).toThrow("healthcheck");
  });
});

describe("log categories", () => {
  test("unset means all enabled; empty means none", () => {
    expect(parseLogCategories(undefined)).toBeUndefined();
    expect(parseLogCategories("")).toEqual([]);
    expect(categoryEnabled(undefined, "errors")).toBe(true);
    expect(categoryEnabled([], "errors")).toBe(false);
  });
  test("parses and normalizes a comma list", () => {
    expect(parseLogCategories("ip_change, Errors ,dns_updates")).toEqual(["ip_change", "errors", "dns_updates"]);
    expect(categoryEnabled(["ip_change"], "ip_change")).toBe(true);
    expect(categoryEnabled(["ip_change"], "startup")).toBe(false);
  });
  test("buildConfig reads CDDS_LOG_CATEGORIES and validation rejects unknowns", () => {
    const cfg = buildConfig({ ...validEnv, CDDS_LOG_CATEGORIES: "ip_change,startup" });
    expect(cfg.logCategories).toEqual(["ip_change", "startup"]);
    expect(LOG_CATEGORIES).toContain("verification");
    const bad = buildConfig({ ...validEnv, CDDS_LOG_CATEGORIES: "bogus_cat" });
    expect(() => validateConfig(bad)).toThrow("Unknown log categories");
  });
});

describe("endpoint payloads (Discord/Slack/Telegram/generic)", () => {
  const msg = { level: "info", tag: "SYSTEM", timestamp: "20260101-000000-000", message: "hello" };
  test("detects endpoint kinds by URL", () => {
    expect(detectEndpointKind("https://discord.com/api/webhooks/1/abc")).toBe("discord");
    expect(detectEndpointKind("https://hooks.slack.com/services/T000/B000/XXXX")).toBe("slack");
    expect(detectEndpointKind("https://api.telegram.org/bot123:ABC/sendMessage?chat_id=42")).toBe("telegram");
    expect(detectEndpointKind("https://example.com/hook")).toBe("generic");
  });
  test("discord payload applies the message format", () => {
    const { kind, payload } = buildEndpointPayload("https://discord.com/api/webhooks/1/abc", msg, { discordUsername: "CDDS", discordMessageFormat: "[{level}] {message}" });
    expect(kind).toBe("discord");
    expect(payload).toEqual({ username: "CDDS", content: "[INFO] hello" });
  });
  test("slack payload is plain text", () => {
    expect(buildEndpointPayload("https://hooks.slack.com/services/T000/B000/XXXX", msg).payload).toEqual({ text: "hello" });
  });
  test("telegram payload carries chat_id from the URL query", () => {
    expect(buildEndpointPayload("https://api.telegram.org/bot123:ABC/sendMessage?chat_id=42", msg).payload).toEqual({ chat_id: "42", text: "hello" });
    expect(buildEndpointPayload("https://api.telegram.org/bot123:ABC/sendMessage", msg).payload).toEqual({ text: "hello" });
  });
  test("generic payload keeps the structured shape", () => {
    expect(buildEndpointPayload("https://example.com/hook", msg).payload).toEqual({ timestamp: "20260101-000000-000", level: "INFO", tag: "SYSTEM", message: "hello" });
  });
});

describe("configPathFromCmdline", () => {
  test("extracts --env and -e values", () => {
    expect(configPathFromCmdline("node /x/dist/cli.js start --env /home/u/cdds/.env")).toBe("/home/u/cdds/.env");
    expect(configPathFromCmdline("bun cli.ts start -e custom.env")).toBe("custom.env");
  });
  test("returns null when no env argument is present", () => {
    expect(configPathFromCmdline("node /x/dist/cli.js start")).toBeNull();
    expect(configPathFromCmdline(null)).toBeNull();
    expect(configPathFromCmdline("node cli.js start --env")).toBeNull();
  });
});

describe("version helpers", () => {
  test("normalizeVersion strips whitespace and a leading v", () => {
    expect(normalizeVersion("v1.24.0")).toBe("1.24.0");
    expect(normalizeVersion("  1.24.0\n")).toBe("1.24.0");
    expect(normalizeVersion("V2.0.0-beta.1")).toBe("2.0.0-beta.1");
  });
  test("parseVersionOutput finds the first semver in command output", () => {
    expect(parseVersionOutput("v1.24.0\n")).toBe("1.24.0");
    expect(parseVersionOutput("prefix 1.2.3-rc.1+build suffix")).toBe("1.2.3-rc.1+build");
    expect(parseVersionOutput("no version here")).toBeNull();
  });
  test("getInstalledVersion falls back when no package.json is found", () => {
    expect(getInstalledVersion("file:///nonexistent-dir/x.ts", "9.9.9")).toBe("9.9.9");
    expect(getInstalledVersion("file:///nonexistent-dir/x.ts", "v9.9.9")).toBe("9.9.9");
  });
});

describe("daemon state file", () => {
  test("round-trips pid/version/startedAt and normalizes the version", () => {
    const dir = mkdtempSync(join(tmpdir(), "cdds-dstate-"));
    writeDaemonState({ pid: 4242, version: "v1.24.0", startedAt: "2026-12-20T00:00:00.000Z" }, dir);
    expect(readDaemonState(dir)).toEqual({ pid: 4242, version: "1.24.0", startedAt: "2026-12-20T00:00:00.000Z" });
  });
  test("returns null for a missing or malformed file", () => {
    const dir = mkdtempSync(join(tmpdir(), "cdds-dstate-"));
    expect(readDaemonState(dir)).toBeNull();
    writeFileSync(join(dir, "cdds-daemon-state.json"), "{not json", "utf8");
    expect(readDaemonState(dir)).toBeNull();
    writeFileSync(join(dir, "cdds-daemon-state.json"), JSON.stringify({ pid: "x" }), "utf8");
    expect(readDaemonState(dir)).toBeNull();
  });
});

describe("last-seen version marker", () => {
  test("round-trips and overwrites", () => {
    const dir = mkdtempSync(join(tmpdir(), "cdds-lastseen-"));
    expect(readLastSeenVersion(dir)).toBeNull();
    writeLastSeenVersion("v1.23.0", dir);
    expect(readLastSeenVersion(dir)).toBe("1.23.0");
    writeLastSeenVersion("1.24.0", dir);
    expect(readLastSeenVersion(dir)).toBe("1.24.0");
  });
});

describe("git update markers", () => {
  test("shortCommitHash lowercases and truncates to 7 chars", () => {
    expect(shortCommitHash("874AAE5ABCDEF0123456789")).toBe("874aae5");
    expect(shortCommitHash("  abcdef1  ")).toBe("abcdef1");
    expect(shortCommitHash("xyz")).toBeNull();
    expect(shortCommitHash("")).toBeNull();
  });
  test("git-head marker round-trips, validates and clears", () => {
    const dir = mkdtempSync(join(tmpdir(), "cdds-githead-"));
    expect(readGitHead(dir)).toBeNull();
    writeGitHead("ABCDEF0123456789ABCDEF0123456789ABCDEF01", dir);
    expect(readGitHead(dir)).toBe("abcdef0123456789abcdef0123456789abcdef01");
    clearGitHead(dir);
    expect(readGitHead(dir)).toBeNull();
    writeFileSync(join(dir, "git-head"), "not-a-sha\n", "utf8");
    expect(readGitHead(dir)).toBeNull();
  });
  test("last-notified-update marker round-trips", () => {
    const dir = mkdtempSync(join(tmpdir(), "cdds-notified-"));
    expect(readLastNotifiedUpdate(dir)).toBeNull();
    writeLastNotifiedUpdate("git:874aae5", dir);
    expect(readLastNotifiedUpdate(dir)).toBe("git:874aae5");
  });
  test("detectPreferredRuntime picks bun first when available", () => {
    const rt = detectPreferredRuntime();
    if (rt) {
      expect(["bun", "node", "deno"]).toContain(rt.kind);
      if (rt.kind === "bun") expect(rt.buildCommand).toEqual(["bun", "run", "build"]);
      if (rt.kind === "node") expect(rt.buildCommand).toEqual(["npm", "run", "build"]);
    }
  });
});

describe("endpoint kinds: Google Chat and IFTTT", () => {
  test("detects Google Chat and IFTTT by domain", () => {
    expect(detectEndpointKind("https://chat.googleapis.com/v1/spaces/AAAAAAAAABA/messages?key=k&token=t")).toBe("googlechat");
    expect(detectEndpointKind("https://maker.ifttt.com/trigger/cdds_ip_changed/with/key/abc123")).toBe("ifttt");
    expect(detectEndpointKind("https://example.com/hook")).toBe("generic");
  });
  test("payloads: Google Chat shares the Slack text shape, IFTTT uses value1", () => {
    const msg = { level: "info", tag: "SYSTEM", timestamp: "2026-12-20 10:00:00", message: "hello" };
    expect(buildEndpointPayload("https://chat.googleapis.com/v1/spaces/S/messages?key=k&token=t", msg)).toEqual({ kind: "googlechat", payload: { text: "hello" } });
    expect(buildEndpointPayload("https://maker.ifttt.com/trigger/ev/with/key/k", msg)).toEqual({ kind: "ifttt", payload: { value1: "hello" } });
  });
});

describe("endpoint batching", () => {
  const rec = (message: string, extra: Partial<EndpointLogRecord> = {}): EndpointLogRecord => ({ level: "info", tag: "SYSTEM", timestamp: "2026-12-20 10:00:00", message, ...extra });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("formatEndpointBatch coalesces consecutive duplicates and caps size with a suppressed footer", () => {
    const text = formatEndpointBatch([rec("a"), rec("a"), rec("a"), rec("b")], 0, 10000);
    expect(text).toContain("a (×3)");
    expect(text).toContain("[SYSTEM] b");
    const capped = formatEndpointBatch([rec("x".repeat(50)), rec("y".repeat(50)), rec("z".repeat(50))], 2, 120);
    expect(capped.length).toBeLessThanOrEqual(120 + 80);
    expect(capped).toContain("suppressed (endpoint buffer overflow)");
  });

  test("batcher flushes once per window with grouped lines", async () => {
    const sent: string[] = [];
    const b = new EndpointBatcher({
      windowMs: 30,
      send: async (t) => {
        sent.push(t);
      },
    });
    b.start();
    await b.push(rec("hello"));
    await b.push(rec("hello"));
    await b.push(rec("world"));
    expect(sent.length).toBe(0);
    await sleep(70);
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("hello (×2)");
    expect(sent[0]).toContain("world");
    b.stop();
  });

  test("immediate categories flush the pending batch right away", async () => {
    const sent: string[] = [];
    const b = new EndpointBatcher({
      windowMs: 60000,
      send: async (t) => {
        sent.push(t);
      },
    });
    b.start();
    await b.push(rec("normal"));
    expect(sent.length).toBe(0);
    await b.push(rec("boom", { level: "error", category: "errors" }));
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("normal");
    expect(sent[0]).toContain("boom");
    b.stop();
  });

  test("full buffer drops newest records and reports them as suppressed", async () => {
    const sent: string[] = [];
    const b = new EndpointBatcher({
      windowMs: 60000,
      maxRecords: 2,
      send: async (t) => {
        sent.push(t);
      },
    });
    await b.push(rec("one"));
    await b.push(rec("two"));
    await b.push(rec("three"));
    await b.push(rec("four"));
    expect(b.pendingCount).toBe(2);
    await b.flush();
    expect(sent[0]).toContain("one");
    expect(sent[0]).toContain("and 2 more record(s) suppressed");
    expect(sent[0]).not.toContain("three");
  });

  test("multiple endpoints: legacy primary plus indexed with per-endpoint options", () => {
    const cfg = buildConfig({
      ...validEnv,
      CDDS_LOG_ENDPOINT: "https://discord.com/api/webhooks/1/a",
      CDDS_LOG_ENDPOINT_CATEGORIES: "errors",
      CDDS_ENDPOINT_BATCH_SECONDS: "30",
      CDDS_LOG_ENDPOINT_2: "https://hooks.slack.com/services/x",
      CDDS_LOG_ENDPOINT_2_CATEGORIES: "ip_change",
      CDDS_LOG_ENDPOINT_2_BATCH_SECONDS: "5",
      CDDS_LOG_ENDPOINT_3: "https://example.com/hook",
    });
    expect(cfg.logEndpoints?.length).toBe(3);
    expect(cfg.logEndpoints?.[0].url).toBe("https://discord.com/api/webhooks/1/a");
    expect(cfg.logEndpoints?.[0].categories).toEqual(["errors"]);
    expect(cfg.logEndpoints?.[0].batchSeconds).toBe(30);
    expect(cfg.logEndpoints?.[1].categories).toEqual(["ip_change"]);
    expect(cfg.logEndpoints?.[1].batchSeconds).toBe(5);
    expect(cfg.logEndpoints?.[2].batchSeconds).toBe(30);
    expect(cfg.logEndpoint).toBe("https://discord.com/api/webhooks/1/a");
    expect(() => validateConfig(cfg)).not.toThrow();
  });

  test("invalid indexed endpoint URL/batch is rejected", () => {
    expect(() => validateConfig(buildConfig({ ...validEnv, CDDS_LOG_ENDPOINT_2: "not-a-url" }))).toThrow("Invalid log endpoint URL");
    expect(() => validateConfig(buildConfig({ ...validEnv, CDDS_LOG_ENDPOINT: "https://example.com/h", CDDS_LOG_ENDPOINT_2: "https://example.com/h2", CDDS_LOG_ENDPOINT_2_BATCH_SECONDS: "-1" }))).toThrow("Endpoint batch seconds");
  });

  test("CDDS_ENDPOINT_BATCH_SECONDS defaults to 60 and is validated", () => {
    expect(buildConfig({ ...validEnv }).endpointBatchSeconds).toBe(60);
    expect(buildConfig({ ...validEnv, CDDS_ENDPOINT_BATCH_SECONDS: "0" }).endpointBatchSeconds).toBe(0);
    expect(() => validateConfig(buildConfig({ ...validEnv, CDDS_ENDPOINT_BATCH_SECONDS: "-5" }))).toThrow("CDDS_ENDPOINT_BATCH_SECONDS");
    expect(() => validateConfig(buildConfig({ ...validEnv, CDDS_ENDPOINT_BATCH_SECONDS: "9999" }))).toThrow("CDDS_ENDPOINT_BATCH_SECONDS");
    expect(() => validateConfig(buildConfig({ ...validEnv, CDDS_ENDPOINT_BATCH_SECONDS: "abc" }))).toThrow("CDDS_ENDPOINT_BATCH_SECONDS");
  });
});

// (CloudflareDDNS client tests live in main.test.ts)
