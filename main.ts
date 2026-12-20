import gip from "gip";
import { promises as fsp, readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { applyEarlyEnvArg, loadDotEnv, buildConfig, validateConfig, getTargets, getLogDir, getEnvPath, formatTimestamp, LineBuffer, isCddsProcess, categoryEnabled, buildEndpointPayload, EndpointBatcher, getInstalledVersion, writeDaemonState, type CloudflareConfig, type EndpointConfig, type LogCategory } from "./config.ts";

applyEarlyEnvArg();
loadDotEnv();

export { detectApiKeyType, getTargets, validateConfig, type CloudflareConfig } from "./config.ts";

interface TargetInfo {
  recordIdV4?: string;
  recordIdV6?: string;
  target: string;
  zoneId: string;
}

interface DNSRecord {
  content: string;
  created_on?: string;
  id: string;
  name: string;
  proxied: boolean;
  ttl: number;
  type: string;
}

export interface InstanceLock {
  path: string;
  release(): void;
}

/**
 * Acquire the single-instance lock at `lockPath` (created exclusively, holds our PID).
 * Returns null when a live CDDS process already holds it. Stale locks (dead or
 * recycled PID) are reclaimed. `probePid` is injectable for tests.
 */
export function acquireInstanceLock(lockPath: string, probePid: (pid: number) => boolean = isCddsProcess): InstanceLock | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, String(process.pid), { encoding: "utf8", flag: "wx" });
      return {
        path: lockPath,
        release: () => {
          try {
            if (readFileSync(lockPath, "utf8").trim() === String(process.pid)) unlinkSync(lockPath);
          } catch {}
        },
      };
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      const holder = parseInt(readFileSync(lockPath, "utf8").trim(), 10);
      if (Number.isFinite(holder) && probePid(holder)) return null;
      try {
        unlinkSync(lockPath);
      } catch {}
    }
  }
  return null;
}

/** Pick the record to keep among duplicates: the oldest (least DNS churn), stable when dates are missing. */
export function pickKeeperRecord(records: DNSRecord[]): DNSRecord | null {
  if (records.length === 0) return null;
  if (records.length === 1) return records[0];
  const dated = records.filter((r) => r.created_on);
  if (dated.length === 0) return records[0];
  return [...dated].sort((a, b) => String(a.created_on).localeCompare(String(b.created_on)))[0];
}

interface CloudflareZone {
  id: string;
  name: string;
  paused: boolean;
  status: string;
}

interface CloudflareResponse {
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: DNSRecord | DNSRecord[];
  success: boolean;
}

interface CloudflareZoneResponse {
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: CloudflareZone[];
  success: boolean;
}

class CloudflareDDNS {
  private config: CloudflareConfig;
  private currentIP: { ipv4: string | null; ipv6: string | null } = { ipv4: null, ipv6: null };
  private lastKnownIP: { ipv4: string | null; ipv6: string | null } = { ipv4: null, ipv6: null };
  private targetInfos: TargetInfo[] = [];

  private logSink: ((level: "info" | "error" | "warn" | "debug", category: LogCategory, args: any[]) => void) | null = null;
  private cycleEndHandler: ((success: boolean) => void) | null = null;
  private activeSignal: AbortSignal | undefined;
  private cycleErrorCount = 0;

  /** Register the categorized log sink (wired to writeLog by startDaemon). */
  public setLogSink(handler: ((level: "info" | "error" | "warn" | "debug", category: LogCategory, args: any[]) => void) | null): void {
    this.logSink = handler;
  }

  private emitLog(level: "info" | "error" | "warn" | "debug", category: LogCategory, args: any[]): void {
    // Per-sink category filtering happens in writeLog; here only the master
    // switch (config.logs=false, used by `cdds check`) drops records entirely.
    if (!this.config.logs) return;
    if (this.logSink) this.logSink(level, category, args);
    else if (level === "error") console.error(...args);
    else if (level === "warn") console.warn(...args);
    else if (level === "debug") console.debug(...args);
    else console.log(...args);
  }

  private info(category: LogCategory, ...args: any[]): void {
    this.emitLog("info", category, args);
  }

  private error(category: LogCategory, ...args: any[]): void {
    this.emitLog("error", category, args);
  }

  /** Register a handler called after every update cycle with its overall success (for healthcheck pings). */
  public setCycleEndHandler(handler: ((success: boolean) => void) | null): void {
    this.cycleEndHandler = handler;
  }

  /** Current public IP addresses (used by `cdds check`). */
  public async fetchCurrentIPs(): Promise<{ ipv4: string | null; ipv6: string | null }> {
    return this.getCurrentIP();
  }

  /** Verify the configured credentials against the Cloudflare API (used by `cdds check`). */
  public async checkCredentials(): Promise<boolean> {
    const url = this.config.apiKeyType === "token" ? "https://api.cloudflare.com/client/v4/user/tokens/verify" : "https://api.cloudflare.com/client/v4/zones?per_page=1";
    const response = await this.cfFetch(url, { method: "GET", headers: this.getAuthHeaders() });
    const data = await this.cfJson<{ success: boolean }>(response).catch(() => ({ success: false }));
    return response.ok && data.success;
  }

  /** Resolve the zone for every configured target (used by `cdds check`). */
  public async discoverZones(): Promise<Array<{ target: string; zoneId?: string; error?: string }>> {
    const results: Array<{ target: string; zoneId?: string; error?: string }> = [];
    for (const target of this.config.targets) {
      try {
        results.push({ target, zoneId: await this.getZoneId(target) });
      } catch (e: any) {
        results.push({ target, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return results;
  }

  constructor(config: CloudflareConfig) {
    this.config = {
      checkIntervalMinutes: 5,
      ...config,
    };
  }

  private getAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...extra };
    if (this.config.apiKeyType === "token") {
      headers["Authorization"] = `Bearer ${this.config.apiKey}`;
    } else {
      headers["X-Auth-Email"] = this.config.email;
      headers["X-Auth-Key"] = this.config.apiKey;
    }
    return headers;
  }

  /** fetch with timeout and limited retry on 429/5xx/network errors. Honors the active cycle signal. */
  private async cfFetch(url: string, init: RequestInit = {}, retries = 2): Promise<Response> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (this.activeSignal?.aborted) throw new Error("Aborted");
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      this.activeSignal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch(url, { ...init, signal: controller.signal });
        clearTimeout(timer);
        this.activeSignal?.removeEventListener("abort", onAbort);
        if ((response.status === 429 || response.status >= 500) && attempt < retries) {
          const retryAfter = Number(response.headers.get("Retry-After"));
          await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * (attempt + 1));
          continue;
        }
        return response;
      } catch (e) {
        clearTimeout(timer);
        this.activeSignal?.removeEventListener("abort", onAbort);
        lastError = e;
        if (attempt < retries) {
          await this.sleep(1000 * (attempt + 1));
          continue;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async cfJson<T>(response: Response): Promise<T> {
    const text = await response.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`Cloudflare API returned non-JSON response (HTTP ${response.status}): ${text.slice(0, 120)}`);
    }
  }

  // Get current external IP using gip
  private async getCurrentIP(): Promise<{ ipv4: string | null; ipv6: string | null }> {
    const result: { ipv4: string | null; ipv6: string | null } = { ipv4: null, ipv6: null };
    try {
      if (this.config.ipType === "ipv4" || this.config.ipType === "both") {
        try {
          result.ipv4 = await gip({ verbose: false, ensure: 3, type: "ipv4" });
        } catch (e: any) {
          this.error("ip_lookup", "Failed to get IPv4 address:", e.message);
        }
      }
      if (this.config.ipType === "ipv6" || this.config.ipType === "both") {
        try {
          result.ipv6 = await gip({ verbose: false, ensure: 3, type: "ipv6" });
        } catch (e: any) {
          this.error("ip_lookup", "Failed to get IPv6 address:", e.message);
        }
      }
      return result;
    } catch (error) {
      throw new Error(`Failed to get current IP: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Auto-discover zone ID from target domain
  private async getZoneId(target: string): Promise<string> {
    // First check if we already have cached zone ID for this target
    const cachedInfo = this.targetInfos.find((info) => info.target === target);
    if (cachedInfo && cachedInfo.zoneId) {
      return cachedInfo.zoneId;
    }

    // If global zone ID is provided, use it for all targets
    if (this.config.zoneId && this.config.zoneId.trim() !== "") {
      return this.config.zoneId;
    }

    if (this.config.logs) {
      this.info("zone_discovery", `Auto-discovering zone ID for ${target}...`);
    }

    try {
      // Extract root domain from target
      const parts = target.split(".");

      // Try suffixes with at least two labels (full target first for zone apexes, never the bare TLD)
      for (let i = 0; i <= parts.length - 2; i++) {
        const testDomain = parts.slice(i).join(".");
        if (this.config.logs) {
          this.info("zone_discovery", `Checking if zone exists for: ${testDomain}`);
        }

        const zoneId = await this.findZoneForDomain(testDomain);
        if (zoneId) {
          if (this.config.logs) {
            this.info("zone_discovery", `Found zone ID for ${testDomain}: ${zoneId}`);
          }

          // Cache the zone ID for this target
          const existingInfo = this.targetInfos.find((info) => info.target === target);
          if (existingInfo) {
            existingInfo.zoneId = zoneId;
          } else {
            this.targetInfos.push({ target, zoneId });
          }

          return zoneId;
        }
      }

      throw new Error(`Could not find any Cloudflare zone for domain: ${target}`);
    } catch (error) {
      throw new Error(`Zone ID discovery failed for ${target}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Find zone ID for a specific domain
  private async findZoneForDomain(domain: string): Promise<string | null> {
    try {
      const url = `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(domain)}`;
      const headers = this.getAuthHeaders();
      const response = await this.cfFetch(url, { method: "GET", headers });

      if (!response.ok) {
        if (this.config.logs) {
          this.info("zone_discovery", `API request failed for ${domain}: ${response.status} ${response.statusText}`);
        }
        return null;
      }

      const data = await this.cfJson<CloudflareZoneResponse>(response);

      if (!data.success) {
        if (this.config.logs && data.errors.length > 0) {
          this.info("zone_discovery", `Zone API error for ${domain}: ${data.errors.map((e) => e.message).join(", ")}`);
        }
        return null;
      }

      if (data.result.length > 0) {
        const zone = data.result[0];
        if (this.config.logs) {
          this.info("zone_discovery", `Found zone: ${zone.name} (ID: ${zone.id}, Status: ${zone.status})`);
        }
        return zone.id;
      }

      if (this.config.logs) {
        this.info("zone_discovery", `No zone found for ${domain}`);
      }
      return null;
    } catch (error) {
      if (this.config.logs) {
        this.info("zone_discovery", `Error checking zone for ${domain}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    }
  }

  // Get ALL DNS records for a target (to check for duplicates). Throws on API/network errors
  // so callers never mistake a failure for "record does not exist".
  private async getAllDNSRecords(target: string, recordType: "A" | "AAAA"): Promise<DNSRecord[]> {
    const zoneId = await this.getZoneId(target);
    const timestamp = Date.now();
    const url = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records?name=${encodeURIComponent(target)}&type=${recordType}&_=${timestamp}`;
    const headers = this.getAuthHeaders({ "Cache-Control": "no-cache" });
    const response = await this.cfFetch(url, { method: "GET", headers });
    const data = await this.cfJson<CloudflareResponse>(response);
    if (!data.success) {
      throw new Error(`Cloudflare API error: ${data.errors.map((e) => e.message).join(", ")}`);
    }
    const all = Array.isArray(data.result) ? data.result : [];
    return all.filter((r) => r.name.toLowerCase() === target.toLowerCase() && r.type === recordType);
  }

  // Clean up duplicate records (keep the oldest one to minimize DNS churn)
  private async cleanupDuplicateRecords(target: string, records: DNSRecord[], recordType: "A" | "AAAA"): Promise<DNSRecord | null> {
    if (records.length <= 1) {
      return records[0] || null;
    }

    if (this.config.logs) {
      this.info("duplicates", `Found ${records.length} duplicate ${recordType} records for ${target}:`);
      records.forEach((r) => this.info("duplicates", `- ID: ${r.id}, IP: ${r.content}`));
    }

    const keepRecord = pickKeeperRecord(records) ?? records[0];
    const toDelete = records.filter((r) => r.id !== keepRecord.id);

    const zoneId = await this.getZoneId(target);
    const headers = this.getAuthHeaders();

    for (const record of toDelete) {
      try {
        const url = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records/${record.id}`;

        if (this.config.dryRun) {
          this.info("duplicates", `[DRY RUN] Would delete duplicate record: ${record.id} (IP: ${record.content})`);
        } else {
          const delResponse = await this.cfFetch(url, { method: "DELETE", headers });
          if (!delResponse.ok) {
            const delData = await this.cfJson<CloudflareResponse>(delResponse).catch(() => null);
            throw new Error(`HTTP ${delResponse.status}: ${delData?.errors?.map((e) => e.message).join(", ") ?? delResponse.statusText}`);
          }
          if (this.config.logs) {
            this.info("duplicates", `Deleted duplicate record: ${record.id} (IP: ${record.content})`);
          }
        }

        // Add delay between deletions
        await this.sleep(1000);
      } catch (error) {
        if (this.config.logs) {
          this.error("duplicates", `Error deleting duplicate record ${record.id}:`, error);
        }
      }
    }

    return keepRecord;
  }

  // Get DNS record from Cloudflare (with duplicate cleanup). Throws on API/network errors.
  private async getDNSRecord(target: string, recordType: "A" | "AAAA"): Promise<DNSRecord | null> {
    const records = await this.getAllDNSRecords(target, recordType);

    if (this.config.logs) {
      this.info("dns_records", `Found ${records.length} ${recordType} records for ${target}:`);
      records.forEach((r) => this.info("dns_records", `- ID: ${r.id}, IP: ${r.content}, TTL: ${r.ttl}`));
    }

    if (records.length === 0) {
      return null;
    }

    const record = await this.cleanupDuplicateRecords(target, records, recordType);

    if (record) {
      const existingInfo = this.targetInfos.find((info) => info.target === target);
      const zoneId = await this.getZoneId(target);
      if (existingInfo) {
        if (recordType === "A") existingInfo.recordIdV4 = record.id;
        else existingInfo.recordIdV6 = record.id;
        existingInfo.zoneId = zoneId;
      } else {
        this.targetInfos.push({
          target,
          zoneId,
          ...(recordType === "A" ? { recordIdV4: record.id } : { recordIdV6: record.id }),
        });
      }
    }

    return record;
  }

  // Create DNS record in Cloudflare (with duplicate check)
  private async createDNSRecord(target: string, newIP: string, recordType: "A" | "AAAA"): Promise<boolean> {
    try {
      // Ensure we have a zone ID for this target
      const zoneId = await this.getZoneId(target);

      const url = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`;

      const createData = {
        type: recordType,
        name: target,
        content: newIP,
        ttl: this.config.ttl,
        proxied: this.config.proxied ?? false,
      };

      const headers = this.getAuthHeaders();

      if (this.config.dryRun) {
        this.info("dns_updates", `[DRY RUN] Would create DNS record: ${target} → ${newIP}`);
        return true;
      }

      const response = await this.cfFetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(createData),
      });

      const data = await this.cfJson<CloudflareResponse>(response);

      if (!data.success) {
        // Check if error is because record already exists
        const existsError = data.errors.some((e) => e.message.toLowerCase().includes("already exists") || e.code === 81057);

        if (existsError) {
          if (this.config.logs) {
            this.info("dns_updates", `Record already exists for ${target}, attempting to update...`);
          }
          return await this.updateDNSRecord(target, newIP, recordType);
        }

        throw new Error(`Failed to create DNS record for ${target}: ${data.errors.map((e) => e.message).join(", ")}`);
      }

      const newRecord = data.result as DNSRecord;

      // Cache the new record ID
      const existingInfo = this.targetInfos.find((info) => info.target === target);
      if (existingInfo) {
        if (recordType === "A") existingInfo.recordIdV4 = newRecord.id;
        else existingInfo.recordIdV6 = newRecord.id;
        existingInfo.zoneId = zoneId;
      } else {
        this.targetInfos.push({
          target,
          zoneId,
          ...(recordType === "A" ? { recordIdV4: newRecord.id } : { recordIdV6: newRecord.id }),
        });
      }

      if (this.config.logs) {
        this.info("dns_updates", `DNS record created successfully: ${target} → ${newIP}`);
      }
      return true;
    } catch (error) {
      if (this.config.logs) {
        this.error("errors", `Error creating DNS record for ${target}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return false;
    }
  }

  // Update DNS record in Cloudflare
  private async updateDNSRecord(target: string, newIP: string, recordType: "A" | "AAAA", existingRecord?: DNSRecord): Promise<boolean> {
    try {
      // Use the already-fetched record if provided, otherwise fetch it
      const record = existingRecord ?? (await this.getDNSRecord(target, recordType));
      if (!record) {
        if (this.config.logs) {
          this.info("dns_updates", `No existing record found for ${target}, creating new one...`);
        }
        return await this.createDNSRecord(target, newIP, recordType);
      }

      const recordId = record.id;
      const zoneId = await this.getZoneId(target);

      const url = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records/${recordId}`;

      const updateData = {
        type: recordType,
        name: target,
        content: newIP,
        ttl: this.config.ttl,
        proxied: this.config.proxied ?? false,
      };

      const headers = this.getAuthHeaders();

      if (this.config.dryRun) {
        this.info("dns_updates", `[DRY RUN] Would update DNS record: ${target} → ${newIP}`);
        return true;
      }

      const response = await this.cfFetch(url, {
        method: "PUT",
        headers,
        body: JSON.stringify(updateData),
      });

      const data = await this.cfJson<CloudflareResponse>(response);

      if (!data.success) {
        throw new Error(`Failed to update DNS record for ${target}: ${data.errors.map((e) => e.message).join(", ")}`);
      }

      if (this.config.logs) {
        this.info("dns_updates", `DNS record updated successfully: ${target} → ${newIP}`);
      }
      return true;
    } catch (error) {
      if (this.config.logs) {
        this.error("errors", `Error updating DNS record for ${target}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return false;
    }
  }

  /** Query one DNS-over-HTTPS provider; returns the answer IPs, or null when unreachable. */
  private async queryDoH(provider: { name: string; url: string }, target: string, recordType: "A" | "AAAA"): Promise<string[] | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const onAbort = () => controller.abort();
    this.activeSignal?.addEventListener("abort", onAbort, { once: true });
    try {
      const sep = provider.url.includes("?") ? "&" : "?";
      const url = `${provider.url}${sep}name=${encodeURIComponent(target)}&type=${recordType}`;
      const response = await fetch(url, {
        headers: { Accept: "application/dns-json" },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const data = (await response.json()) as { Answer?: Array<{ type: number; data: string }> };
      const wantedType = recordType === "A" ? 1 : 28;
      return (data.Answer ?? []).filter((a) => a.type === wantedType).map((a) => a.data);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      this.activeSignal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Verify a DNS write in two phases: (1) read-after-write through the Cloudflare
   * API, then (2) independent public resolvers over DNS-over-HTTPS (Cloudflare +
   * Google) to confirm real propagation. Proxied records skip phase 2 because
   * public resolvers only ever see Cloudflare edge IPs for them. If every DoH
   * provider is unreachable, the API result is trusted.
   */
  private async verifyDNSUpdate(target: string, expectedIP: string, recordType: "A" | "AAAA", maxRetries: number = 5): Promise<boolean> {
    if (this.config.dryRun) return true;

    let apiOk = false;
    for (let i = 0; i < maxRetries; i++) {
      if (this.activeSignal?.aborted) return false;
      await this.sleep(2000); // Wait 2 seconds between checks

      let record: DNSRecord | null = null;
      try {
        record = (await this.getAllDNSRecords(target, recordType))[0] ?? null;
      } catch {
        record = null;
      }
      if (record && record.content === expectedIP) {
        apiOk = true;
        break;
      }
      if (this.config.logs) {
        this.info("verification", `Waiting for DNS update to land for ${target}... (attempt ${i + 1}/${maxRetries})`);
      }
    }

    if (!apiOk) {
      if (this.config.logs) {
        this.info("verification", `DNS verification timed out for ${target}, but update may still be processing`);
      }
      return false;
    }
    if (this.config.logs) {
      this.info("verification", `DNS update verified via Cloudflare API: ${target} points to ${expectedIP}`);
    }
    if (this.config.proxied) {
      if (this.config.logs) {
        this.info("verification", `Skipping public-resolver check for ${target}: proxied records resolve to Cloudflare edge IPs`);
      }
      return true;
    }

    const providers = [
      { name: "Cloudflare", url: "https://cloudflare-dns.com/dns-query" },
      { name: "Google", url: "https://dns.google/resolve" },
    ];
    const maxAttempts = 12; // ~60s of polling at 5s intervals
    let sawAnswer = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.activeSignal?.aborted) return false;
      const results = await Promise.all(providers.map(async (p) => ({ provider: p.name, ips: await this.queryDoH(p, target, recordType) })));
      if (results.some((r) => r.ips !== null)) sawAnswer = true;
      const matched = results.filter((r) => r.ips?.includes(expectedIP)).map((r) => r.provider);
      if (matched.length > 0) {
        if (this.config.logs) {
          this.info("verification", `DNS propagation confirmed via ${matched.join(" + ")} DoH: ${target} → ${expectedIP}`);
        }
        return true;
      }
      if (attempt < maxAttempts - 1) {
        if (this.config.logs) {
          this.info("verification", `Waiting for DNS propagation for ${target}... (attempt ${attempt + 1}/${maxAttempts})`);
        }
        await this.sleep(5000);
      }
    }

    if (!sawAnswer) {
      if (this.config.logs) {
        this.info("verification", `Public resolvers unreachable for ${target}; trusting the Cloudflare API result`);
      }
      return true;
    }
    if (this.config.logs) {
      this.info("verification", `Public resolvers still serve the old address for ${target} (expected ${expectedIP}); likely still propagating`);
    }
    return false;
  }

  // Utility function for sleeping; resolves early when the cycle is aborted.
  private sleep(ms: number, signal: AbortSignal | undefined = this.activeSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  private logIpChange(message: string): void {
    this.info("ip_change", message);
  }

  // Main update cycle for a single target
  private async performUpdateForTarget(target: string): Promise<void> {
    try {
      const existingInfo = this.targetInfos.find((info) => info.target === target);
      if (existingInfo) {
        existingInfo.recordIdV4 = undefined;
        existingInfo.recordIdV6 = undefined;
      }

      // Only the configured address family is managed; the other family's records are left untouched.
      const typesToProcess: Array<{ type: "A" | "AAAA"; ip: string | null }> = [];
      if (this.config.ipType === "ipv4" || this.config.ipType === "both") {
        typesToProcess.push({ type: "A", ip: this.currentIP.ipv4 });
      }
      if (this.config.ipType === "ipv6" || this.config.ipType === "both") {
        typesToProcess.push({ type: "AAAA", ip: this.currentIP.ipv6 });
      }

      for (const { type, ip } of typesToProcess) {
        if (!ip) {
          this.info("ip_lookup", `Skipping ${type} record for ${target} - no IP available`);
          continue;
        }

        try {
          const dnsRecord = await this.getDNSRecord(target, type);

          if (!dnsRecord) {
            if (this.config.logs) {
              this.info("dns_updates", `DNS ${type} record not found for ${target}, creating new record...`);
            }
            const createSuccess = await this.createDNSRecord(target, ip, type);
            if (!createSuccess) {
              this.cycleErrorCount++;
              if (this.config.logs) {
                this.error("errors", `Failed to create ${type} record for ${target}`);
              }
            } else {
              // Verify the record was created
              await this.verifyDNSUpdate(target, ip, type);
            }
            continue;
          }

          const dnsIP = dnsRecord.content;
          const dnsProxied = dnsRecord.proxied;
          const configProxied = this.config.proxied ?? false;
          if (this.config.logs) {
            this.info("dns_records", `DNS ${type} record IP for ${target}: ${dnsIP} (proxied: ${dnsProxied})`);
          }

          // Check if update is needed (IP or proxied status changed)
          const ipChanged = ip !== dnsIP;
          const proxiedChanged = dnsProxied !== configProxied;

          if (!ipChanged && !proxiedChanged) {
            if (this.config.logs) {
              this.info("dns_records", `No update needed for ${target} - ${type} IP and proxy status match`);
            }
            continue;
          }

          if (ipChanged) {
            this.logIpChange(`IP address changed for ${target} (${type}): ${dnsIP} → ${ip}`);
          }
          if (this.config.logs) {
            if (proxiedChanged) {
              this.info("dns_updates", `Proxy status changed for ${target}: ${dnsProxied} → ${configProxied}`);
            }
            this.info("dns_updates", `Updating DNS ${type} record for ${target}...`);
          }

          // Update DNS record, passing the already-fetched record to avoid redundant API call
          const updateSuccess = await this.updateDNSRecord(target, ip, type, dnsRecord);
          if (!updateSuccess) {
            this.cycleErrorCount++;
            if (this.config.logs) {
              this.error("errors", `Failed to update DNS ${type} record for ${target}`);
            }
          } else {
            await this.verifyDNSUpdate(target, ip, type);
          }
        } catch (error) {
          this.cycleErrorCount++;
          if (this.config.logs) {
            this.error("errors", `Error updating ${type} record for ${target}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } catch (error) {
      this.cycleErrorCount++;
      if (this.config.logs) {
        this.error("errors", `Error in update cycle for ${target}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // Main update cycle for all targets. The signal aborts in-flight requests
  // and sleeps so shutdown interrupts even a mid-cycle update.
  private async performUpdate(signal?: AbortSignal): Promise<void> {
    this.activeSignal = signal;
    this.cycleErrorCount = 0;
    try {
      if (this.config.logs) {
        this.info("ip_lookup", `Checking current IP...`);
      }
      this.currentIP = await this.getCurrentIP();
      if (!signal?.aborted) {
        if ((this.config.ipType === "ipv4" || this.config.ipType === "both") && !this.currentIP.ipv4) this.cycleErrorCount++;
        if ((this.config.ipType === "ipv6" || this.config.ipType === "both") && !this.currentIP.ipv6) this.cycleErrorCount++;
      }
      if (this.config.logs) {
        const ips = [];
        if (this.currentIP.ipv4) ips.push(`IPv4: ${this.currentIP.ipv4}`);
        if (this.currentIP.ipv6) ips.push(`IPv6: ${this.currentIP.ipv6}`);
        this.info("ip_lookup", `Current external IP(s): ${ips.join(", ")}`);
      }

      // Process each target
      for (const target of this.config.targets) {
        if (signal?.aborted) break;
        if (this.config.logs && this.config.targets.length > 1) {
          this.info("dns_records", `Processing target: ${target}`);
        }
        await this.performUpdateForTarget(target);
      }

      // Only overwrite a family when we actually obtained an address this cycle:
      // a failed lookup must not erase the last known IP.
      if (this.currentIP.ipv4) this.lastKnownIP.ipv4 = this.currentIP.ipv4;
      if (this.currentIP.ipv6) this.lastKnownIP.ipv6 = this.currentIP.ipv6;
    } catch (error) {
      this.cycleErrorCount++;
      if (this.config.logs) {
        this.error("errors", `Error in update cycle: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      this.activeSignal = undefined;
      if (!signal?.aborted) {
        try {
          this.cycleEndHandler?.(this.cycleErrorCount === 0);
        } catch {}
      }
    }
  }

  // Start the monitoring loop. Resolves when `signal` aborts (graceful SIGTERM/SIGINT shutdown).
  public async start(signal?: AbortSignal): Promise<void> {
    const intervalMinutes = this.config.checkIntervalMinutes!;
    if (this.config.logs) {
      this.info("startup", "─".repeat(50));
      this.info("startup", `Starting Cloudflare DDNS service for ${this.config.targets.length} target${this.config.targets.length > 1 ? "s" : ""}`);
      this.info("startup", `Version: ${getInstalledVersion(import.meta.url, "unknown")}`);
      this.info("startup", `Config file: ${getEnvPath()}`);
      this.info("startup", `Targets: ${this.config.targets.join(", ")}`);
      this.info("startup", `Update interval: ${intervalMinutes} minutes`);
      this.info("startup", `Zone ID: ${this.config.zoneId || "Auto-discover"}`);
      this.info("startup", `API Key Type: ${this.config.apiKeyType} (Auto-detected)`);
      this.info("startup", `TTL: ${this.config.ttl} seconds`);
      this.info("startup", `Will auto-discover record IDs for each target`);
      this.info("startup", `Logs: ${this.config.logs ? "Enabled" : "Disabled"}`);
      if (this.config.dryRun) {
        this.info("startup", `Dry Run: Enabled (API calls will be bypassed)`);
      }
    }

    // Initial check on startup
    await this.performUpdate(signal);

    // Keep the process running
    if (this.config.logs) {
      this.info("startup", `Service started. Monitoring ${this.config.targets.length} target${this.config.targets.length > 1 ? "s" : ""} every ${intervalMinutes} minutes...`);
    }

    // Sequential loop — next check starts only after previous one completes
    while (!signal?.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMinutes * 60 * 1000);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      if (signal?.aborted) break;
      if (this.config.logs) {
        this.info("scheduled", "─".repeat(50));
        this.info("scheduled", "Running scheduled check");
      }
      await this.performUpdate(signal);
    }
    if (this.config.logs) {
      this.info("startup", "Shutting down Cloudflare DDNS service...");
    }
  }
}

// Configuration singleton built from the shared builder in config.ts.
// Built lazily on first daemon start so importing this module (e.g. from
// the CLI or tests) does not freeze env values before --env handling.
let cachedConfig: CloudflareConfig | null = null;
export function getConfig(): CloudflareConfig {
  if (!cachedConfig) {
    cachedConfig = buildConfig(process.env, process.argv.includes("--dry-run"));
    if (process.argv.includes("--allow-multiple")) cachedConfig.allowMultipleInstances = true;
  }
  return cachedConfig;
}

// (Configuration is built by getConfig() above from config.ts)

// (validateConfig lives in config.ts)

export { CloudflareDDNS };

// Main execution
export async function startDaemon() {
  const config = getConfig();
  const logDir = getLogDir();

  // Record which version is actually running (for `cdds status` staleness checks). Best-effort.
  try {
    writeDaemonState({ pid: process.pid, version: getInstalledVersion(import.meta.url, "unknown"), startedAt: new Date().toISOString() }, logDir);
  } catch {}
  let logFilePath = resolve(logDir, "cdds.log");

  if (config.logFile) {
    if (typeof config.logFile === "string") {
      logFilePath = resolve(logDir, config.logFile);
    }
    const targetDir = dirname(logFilePath);
    try {
      if (!existsSync(targetDir)) {
        mkdirSync(targetDir, { recursive: true });
      }
    } catch (e: any) {
      process.stderr.write(`Configuration error: Cannot access or create log directory at '${targetDir}'.\nEnsure the path is valid.\n`);
      process.exit(1);
    }
  }

  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  const origDebug = console.debug;

  // Non-blocking log file handling: an in-memory tail buffer drives rotation,
  // and all file writes run through a serialized async queue (no sync whole-file
  // reads/writes on the event loop). The buffer is seeded once from the existing
  // file tail so a pre-existing oversized log gets trimmed on the first rotation.
  const lineBuffer = new LineBuffer(config.logMaxLines);
  let linesSinceRewrite = 0;
  let fileQueue: Promise<void> = Promise.resolve();
  const enqueueFileOp = (op: () => Promise<void>) => {
    fileQueue = fileQueue.then(op).catch(() => {});
  };
  if (config.logFile) {
    fsp
      .readFile(logFilePath, "utf8")
      .then((text) => {
        if (lineBuffer.length === 0) {
          for (const line of text
            .split("\n")
            .filter((l) => l.length > 0)
            .slice(-config.logMaxLines)) {
            lineBuffer.push(line);
          }
        }
      })
      .catch(() => {});
  }

  // Log endpoints (one or more): each gets its own batcher (or immediate
  // delivery when its batchSeconds is 0) and its own category gate. Records
  // are batched per endpoint to avoid channel spam / webhook rate limits.
  const endpointConfigs: EndpointConfig[] = config.logEndpoints?.length ? config.logEndpoints : config.logEndpoint ? [{ url: config.logEndpoint, categories: config.logEndpointCategories, batchSeconds: config.endpointBatchSeconds, discordUsername: config.discordUsername, discordMessageFormat: config.discordMessageFormat }] : [];

  function sendEndpointNow(epCfg: EndpointConfig, level: string, tag: string, ts: string, message: string): void {
    const { payload } = buildEndpointPayload(epCfg.url, { level, tag, timestamp: ts, message }, { discordUsername: epCfg.discordUsername, discordMessageFormat: epCfg.discordMessageFormat });
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5000);
    fetch(epCfg.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: ac.signal })
      .catch(() => {})
      .finally(() => clearTimeout(t));
  }

  interface EndpointRuntime {
    cfg: EndpointConfig;
    batcher: EndpointBatcher | null;
  }
  const endpointRuntimes: EndpointRuntime[] = endpointConfigs.map((epCfg) => {
    const batcher =
      epCfg.batchSeconds > 0
        ? new EndpointBatcher({
            windowMs: epCfg.batchSeconds * 1000,
            send: async (text, first) => {
              const { payload } = buildEndpointPayload(epCfg.url, { level: first.level, tag: first.tag, timestamp: first.timestamp, message: text }, { discordUsername: epCfg.discordUsername, discordMessageFormat: "{message}" });
              const ac = new AbortController();
              const t = setTimeout(() => ac.abort(), 5000);
              try {
                await fetch(epCfg.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: ac.signal });
              } finally {
                clearTimeout(t);
              }
            },
          })
        : null;
    batcher?.start();
    return { cfg: epCfg, batcher };
  });

  function formatArg(a: any): string {
    if (typeof a === "string") return a;
    if (a instanceof Error) return a.stack || a.message;
    try {
      return JSON.stringify(a) ?? String(a);
    } catch {
      return String(a);
    }
  }

  function writeLog(level: "info" | "error" | "warn" | "debug", tag: string, args: any[], category?: string) {
    // Each sink has its own category toggles (falling back to the global
    // CDDS_LOG_CATEGORIES). Records without a category (raw console.* calls)
    // pass every sink.
    const passesSink = (sinkCategories?: LogCategory[]) => !category || categoryEnabled(sinkCategories ?? config.logCategories, category);
    const passesConsole = passesSink(config.logConsoleCategories);
    const passesFile = passesSink(config.logFileCategories);
    const anyEndpointPasses = endpointRuntimes.some((rt) => passesSink(rt.cfg.categories));
    if (!passesConsole && !passesFile && !anyEndpointPasses) return;

    const ts = formatTimestamp();
    const rawMsg = args.map(formatArg).join(" ");
    const cleanMsg = rawMsg.replace(/\x1b\[[0-9;]*m/g, "");

    let consoleOut = "";
    let fileOut = "";

    if (config.logFormat === "json") {
      const obj = { timestamp: ts, level: level.toUpperCase(), tag, message: cleanMsg };
      consoleOut = JSON.stringify(obj);
      fileOut = consoleOut;
    } else {
      let color = "";
      if (level === "error") color = "\x1b[31m";
      else if (level === "warn") color = "\x1b[93m";
      else if (level === "debug") color = "\x1b[90m";
      else if (tag === "IP_CHANGE") color = "\x1b[32m";
      const reset = "\x1b[0m";
      consoleOut = `${color}[${ts}] [${level.toUpperCase()}] [${tag}] ${rawMsg}${reset}`;
      fileOut = `[${ts}] [${level.toUpperCase()}] [${tag}] ${cleanMsg}`;
    }

    if (passesConsole && config.logConsole !== false) {
      if (level === "error") origError(consoleOut);
      else if (level === "warn") origWarn(consoleOut);
      else if (level === "debug") origDebug(consoleOut);
      else origLog(consoleOut);
    }

    if (passesFile && config.logFile) {
      lineBuffer.push(fileOut);
      linesSinceRewrite++;
      const lineToAppend = fileOut;
      // Rewrite from the in-memory buffer only periodically (every 100 entries at
      // the cap) instead of re-reading the whole file synchronously.
      const rewriteSnapshot = lineBuffer.length >= config.logMaxLines && linesSinceRewrite > 100 ? lineBuffer.toArray().join("\n") + "\n" : null;
      if (rewriteSnapshot !== null) linesSinceRewrite = 0;
      enqueueFileOp(async () => {
        await fsp.appendFile(logFilePath, lineToAppend + "\n", "utf8");
        if (rewriteSnapshot !== null) {
          await fsp.writeFile(logFilePath, rewriteSnapshot, "utf8");
        }
      });
    }

    for (const rt of endpointRuntimes) {
      if (!passesSink(rt.cfg.categories)) continue;
      if (rt.batcher) void rt.batcher.push({ level, tag, timestamp: ts, message: cleanMsg, category });
      else sendEndpointNow(rt.cfg, level, tag, ts, cleanMsg);
    }
  }

  console.log = (...args) => writeLog("info", "SYSTEM", args);
  console.error = (...args) => writeLog("error", "SYSTEM", args);
  console.warn = (...args) => writeLog("warn", "SYSTEM", args);
  console.debug = (...args) => writeLog("debug", "SYSTEM", args);

  try {
    validateConfig(config);
    const ddnsService = new CloudflareDDNS(config);
    // IP-change records are routed explicitly instead of string-matching console output.
    ddnsService.setLogSink((level, category, args) => writeLog(level, category === "ip_change" ? "IP_CHANGE" : "SYSTEM", args, category));

    // Optional dead-man's-switch ping after every cycle (healthchecks.io style):
    // success pings the URL as-is, failures ping "<url>/fail".
    if (config.healthcheckUrl) {
      const healthcheckUrl = config.healthcheckUrl;
      ddnsService.setCycleEndHandler((ok) => {
        const url = ok ? healthcheckUrl : `${healthcheckUrl.replace(/\/$/, "")}/fail`;
        const hcController = new AbortController();
        const hcTimer = setTimeout(() => hcController.abort(), 5000);
        fetch(url, { method: "GET", signal: hcController.signal })
          .catch(() => {})
          .finally(() => clearTimeout(hcTimer));
      });
    }

    // Single-instance lock (default on; disable with CDDS_ALLOW_MULTIPLE_INSTANCES=true
    // or the --allow-multiple flag). Prevents two daemons fighting over the same records.
    const lockPath = resolve(logDir, "cdds.lock");
    let instanceLock: InstanceLock | null = null;
    if (!config.allowMultipleInstances) {
      instanceLock = acquireInstanceLock(lockPath);
      if (!instanceLock) {
        origError(`Another CDDS instance is already running (lock file: ${lockPath}).`);
        origError(`Stop it first, or allow multiple instances with --allow-multiple / CDDS_ALLOW_MULTIPLE_INSTANCES=true.`);
        process.exit(1);
      }
    }

    const abortController = new AbortController();
    const onSignal = () => abortController.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      await ddnsService.start(abortController.signal);
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      for (const rt of endpointRuntimes) rt.batcher?.stop();
      await Promise.all(endpointRuntimes.map((rt) => rt.batcher?.flush().catch(() => {})));
      instanceLock?.release();
      await fileQueue;
    }
  } catch (error) {
    // Use the original console.error so the message is visible even when the
    // configured log level (e.g. ip_only) would filter it out of the sinks.
    origError(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    origError(`\nEnvironment variables you can set:`);
    origError(`CDDS_EMAIL=your_email@example.com`);
    origError(`CDDS_API_KEY=your_api_key_or_token`);
    origError(`CDDS_API_KEY_TYPE=auto (auto, key or token)`);
    origError(`CDDS_TARGETS=subdomain.domain.com,another.domain.com`);
    origError(`CDDS_ZONE_ID=optional_zone_id`);
    origError(`CDDS_TTL=300 (in seconds)`);
    origError(`CDDS_LOG_LEVEL=info (debug, info, warn, error, ip_only)`);
    origError(`CDDS_LOG_CONSOLE=true`);
    origError(`CDDS_LOG_FILE=true`);
    origError(`CDDS_LOG_ENDPOINT=http://example.com/logs`);
    origError(`CDDS_DISCORD_MESSAGE_FORMAT="[{timestamp}] **[{level}]** {message}"`);
    origError(`CDDS_LOG_FORMAT=text (text, json)`);
    origError(`CDDS_CHECK_INTERVAL=5`);
    process.exit(1);
  }
}

// Cross-runtime entry point check (works in Bun, Node.js, and Deno)
const isMain = (() => {
  try {
    // Bun / Node >= 22: a true here is conclusive, but false is not — bundled
    // shared chunks report false even when the entry shim is the main module,
    // so fall through to the argv check below.
    if ((import.meta as any).main === true) return true;
    // Node.js ESM (argv[1] may be relative, and the entry may be a re-export shim)
    const currentFile = fileURLToPath(import.meta.url);
    const argv1 = process.argv[1] ? resolve(process.argv[1]) : "";
    return argv1 === currentFile || /(?:^|[/\\])dist[/\\]main\.js$/.test(argv1);
  } catch {
    return false;
  }
})();

if (isMain) {
  await startDaemon();
}
