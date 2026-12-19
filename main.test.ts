import { describe, expect, test, afterEach } from "bun:test";
import { detectApiKeyType, validateConfig, CloudflareDDNS, pickKeeperRecord, type CloudflareConfig } from "./main.ts";
import { buildConfig } from "./config.ts";

describe("Cloudflare DDNS Utils", () => {
  test("detectApiKeyType detects Global Key properly", () => {
    // 37 hex characters
    const globalKey = "1234567890abcdef1234567890abcdef12345";
    expect(detectApiKeyType(globalKey)).toBe("key");
  });

  test("detectApiKeyType detects Token properly", () => {
    // Token is usually not exactly 37 hex characters
    const token = "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890_-";
    expect(detectApiKeyType(token)).toBe("token");

    const shortKey = "abcdef1234567890abcdef1234567890abcd"; // 36 chars
    expect(detectApiKeyType(shortKey)).toBe("token");
  });

  test("validateConfig passes valid token config", () => {
    const validConfig: CloudflareConfig = {
      apiKey: "some_valid_token",
      apiKeyType: "token",
      email: "your_email@example.com", // email can be ignored/default for token
      targets: ["test.example.com"],
      ttl: 300,
      zoneId: "",
      logs: true,
      logConsole: false,
      logLevel: "info",
      logFile: false,
      logFormat: "text",
      logMaxLines: 1000,
      dryRun: false,
      checkIntervalMinutes: 5,
    };
    
    // Should not throw
    expect(() => validateConfig(validConfig)).not.toThrow();
  });

  test("validateConfig fails if using global key without email", () => {
    const invalidConfig: CloudflareConfig = {
      apiKey: "1234567890abcdef1234567890abcdef12345",
      apiKeyType: "key",
      email: "your_email@example.com", // Default placeholder
      targets: ["test.example.com"],
      ttl: 300,
      zoneId: "",
      logs: true,
      logConsole: false,
      logLevel: "info",
      logFile: false,
      logFormat: "text",
      logMaxLines: 1000,
      dryRun: false,
      checkIntervalMinutes: 5,
    };
    
    expect(() => validateConfig(invalidConfig)).toThrow(
      "Please set your Cloudflare email (CDDS_EMAIL environment variable) when using API key"
    );
  });

  test("validateConfig fails with missing API key", () => {
    const invalidConfig: CloudflareConfig = {
      apiKey: "your_cloudflare_api_key_here", // Default placeholder
      apiKeyType: "token",
      email: "valid@example.com",
      targets: ["test.example.com"],
      ttl: 300,
      zoneId: "",
      logs: true,
      logConsole: false,
      logLevel: "info",
      logFile: false,
      logFormat: "text",
      logMaxLines: 1000,
      dryRun: false,
      checkIntervalMinutes: 5,
    };
    
    expect(() => validateConfig(invalidConfig)).toThrow(
      "Please set your Cloudflare API key/token"
    );
  });

  test("validateConfig fails with missing targets", () => {
    const invalidConfig: CloudflareConfig = {
      apiKey: "valid_key",
      apiKeyType: "token",
      email: "valid@example.com",
      targets: ["subdomain.yourdomain.com"], // Default placeholder
      ttl: 300,
      zoneId: "",
      logs: true,
      logConsole: false,
      logLevel: "info",
      logFile: false,
      logFormat: "text",
      logMaxLines: 1000,
      dryRun: false,
      checkIntervalMinutes: 5,
    };
    
    expect(() => validateConfig(invalidConfig)).toThrow(
      "Please set your target domain(s)"
    );
  });

  test("validateConfig passes with valid ipType", () => {
    const validConfigIpv4: CloudflareConfig = {
      apiKey: "some_valid_token",
      apiKeyType: "token",
      email: "valid@example.com",
      targets: ["test.example.com"],
      ttl: 300,
      zoneId: "",
      logs: true,
      logConsole: false,
      logLevel: "info",
      logFile: false,
      logFormat: "text",
      logMaxLines: 1000,
      dryRun: false,
      checkIntervalMinutes: 5,
      ipType: "ipv4"
    };
    expect(() => validateConfig(validConfigIpv4)).not.toThrow();

    const validConfigIpv6: CloudflareConfig = {
      ...validConfigIpv4,
      ipType: "ipv6"
    };
    expect(() => validateConfig(validConfigIpv6)).not.toThrow();
  });

  test("validateConfig fails with invalid ipType", () => {
    const invalidConfig = {
      apiKey: "some_valid_token",
      apiKeyType: "token",
      email: "valid@example.com",
      targets: ["test.example.com"],
      ttl: 300,
      zoneId: "",
      logs: false,
      logConsole: false,
      dryRun: false,
      checkIntervalMinutes: 5,
      ipType: "invalid_type" // ts-ignore would be needed, but we cast to any for runtime test
    } as any;
    
    expect(() => validateConfig(invalidConfig)).toThrow(
      "IP Type must be one of: 'ipv4', 'ipv6', 'both'"
    );
  });
});

describe("pickKeeperRecord", () => {
  const rec = (id: string, created_on?: string) => ({ id, content: "1.2.3.4", name: "h.example.com", proxied: false, ttl: 60, type: "A", created_on });
  test("keeps the oldest record", () => {
    const records = [rec("b", "2024-01-02T00:00:00Z"), rec("a", "2024-01-01T00:00:00Z"), rec("c", "2024-01-03T00:00:00Z")];
    expect(pickKeeperRecord(records)?.id).toBe("a");
    expect(pickKeeperRecord(records)?.id).toBe("a");
  });
  test("falls back to the first record when dates are missing", () => {
    expect(pickKeeperRecord([rec("x"), rec("y")])?.id).toBe("x");
    expect(pickKeeperRecord([])).toBeNull();
  });
});

describe("CloudflareDDNS zone discovery and reads (stubbed fetch)", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  const makeDdns = () => new CloudflareDDNS(buildConfig({
    CDDS_API_KEY: "some_token_value",
    CDDS_TARGETS: "home.example.com",
  }) as CloudflareConfig);
  const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

  test("zone discovery never queries the bare TLD and finds the apex zone", async () => {
    const seenNames: string[] = [];
    globalThis.fetch = (async (url: any) => {
      const name = new URL(String(url)).searchParams.get("name") || "";
      seenNames.push(name);
      if (name === "example.com") {
        return jsonResponse({ success: true, errors: [], messages: [], result: [{ id: "zone123", name, status: "active", paused: false }] });
      }
      return jsonResponse({ success: true, errors: [], messages: [], result: [] });
    }) as any;

    const ddns = makeDdns() as any;
    const zoneId = await ddns.getZoneId("a.b.example.com");
    expect(zoneId).toBe("zone123");
    expect(seenNames).not.toContain("com");
    expect(seenNames).toContain("example.com");
  });

  test("record read failures throw instead of masquerading as 'no records'", async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes("/zones?")) {
        return jsonResponse({ success: true, errors: [], messages: [], result: [{ id: "zone123", name: "example.com", status: "active", paused: false }] });
      }
      return jsonResponse({ success: false, errors: [{ code: 1001, message: "boom" }], messages: [], result: [] });
    }) as any;

    const ddns = makeDdns() as any;
    await expect(ddns.getAllDNSRecords("home.example.com", "A")).rejects.toThrow("boom");
  });
});
