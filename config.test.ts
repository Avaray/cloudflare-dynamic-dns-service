import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvText, resolveApiKeyType, detectApiKeyType, buildConfig, validateConfig, logPassesFilter, writeConfigFileAtomic, formatTimestamp, LineBuffer, parseLogCategories, categoryEnabled, LOG_CATEGORIES, configPathFromCmdline, resolveWizardLogLevel } from "./config.ts";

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
    expect(cfg.logLevel).toBe("debug");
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
    ["invalid log level", { CDDS_LOG_LEVEL: "verbose" }, "Log level"],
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

describe("logPassesFilter (per-sink filtering)", () => {
  test("endpoint level can widen relative to the main level", () => {
    // main=ip_only would drop this error, an endpoint filtered at=error must still get it
    expect(logPassesFilter("error", "SYSTEM", "ip_only")).toBe(false);
    expect(logPassesFilter("error", "SYSTEM", "error")).toBe(true);
  });
  test("ip_only only passes IP_CHANGE records", () => {
    expect(logPassesFilter("info", "IP_CHANGE", "ip_only")).toBe(true);
    expect(logPassesFilter("info", "SYSTEM", "ip_only")).toBe(false);
  });
  test("level ordering and unset filter", () => {
    expect(logPassesFilter("error", "SYSTEM", "warn")).toBe(true);
    expect(logPassesFilter("info", "SYSTEM", "error")).toBe(false);
    expect(logPassesFilter("debug", "SYSTEM", undefined)).toBe(true);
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

describe("resolveWizardLogLevel (ip_only preset)", () => {
  test("'IP changes only' preset seeds the ip_change category at info level", () => {
    expect(resolveWizardLogLevel("ip_only")).toEqual({ level: "info", categories: ["ip_change"] });
  });
  test("regular levels pass through without touching categories", () => {
    for (const level of ["debug", "info", "warn", "error"] as const) {
      expect(resolveWizardLogLevel(level)).toEqual({ level });
    }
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

// (CloudflareDDNS client tests live in main.test.ts)
