#!/usr/bin/env node
/* eslint-disable no-console */

/**
 * cf-dns-bulk.js
 *
 * Reads domains from a TXT file, checks if they exist as Zones in Cloudflare,
 * and creates/updates (upserts) standardized DNS records.
 *
 * Requirements:
 * - Node.js 18+ (recommended: Node 22)
 * - CF_API_TOKEN in .env or as an environment variable
 *
 * Usage:
 *   node cf-dns-bulk.js --file domains.txt
 *   node cf-dns-bulk.js --file domains.txt --dry-run
 *   node cf-dns-bulk.js --file domains.txt --concurrency 2 --min-time 250 --verbose
 */

const fs = require("node:fs/promises");
const path = require("node:path");

const axios = require("axios");
const Bottleneck = require("bottleneck");
const chalk = require("chalk");
const { Command } = require("commander");
const inquirer = require("inquirer");
require("dotenv").config();

// =====================
// Helpers: time, sleep, logger
// =====================
function ts() {
  // ISO is great for logs (sorts well). Change here if you prefer local time.
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildLogger({ verbose }) {
  const levelColor = {
    INFO: chalk.cyan,
    WARN: chalk.yellow,
    ERROR: chalk.red,
    DEBUG: chalk.gray,
    OK: chalk.green,
  };

  function line(level, msg) {
    const color = levelColor[level] || ((x) => x);
    const tag = color(level.padEnd(5, " "));
    console.log(`${chalk.dim(`[${ts()}]`)} ${tag} ${msg}`);
  }

  return {
    info: (m) => line("INFO", m),
    warn: (m) => line("WARN", m),
    error: (m) => line("ERROR", m),
    ok: (m) => line("OK", m),
    debug: (m) => (verbose ? line("DEBUG", m) : undefined),
  };
}

// =====================
// Domain parsing/validation
// =====================
function normalizeDomain(raw) {
  const x = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, ""); // remove trailing dot
  return x;
}

function isValidAsciiDomain(domain) {
  // Focus on operational stability: accepts only ASCII domains.
  // (Cloudflare represents them as punycode internally, but we won't roll our own conversion here.)
  if (!domain || domain.length > 253) return false;
  if (!/^[a-z0-9.-]+$/.test(domain)) return false;
  if (!domain.includes(".")) return false;

  const labels = domain.split(".");
  for (const label of labels) {
    if (!label || label.length > 63) return false;
    if (label.startsWith("-") || label.endsWith("-")) return false;
  }
  return true;
}

async function readDomainsFile(filePath) {
  const abs = path.resolve(filePath);
  const content = await fs.readFile(abs, "utf8");
  const lines = content.split(/\r?\n/);

  const domains = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;

    // Remove inline comment: "example.com # comment"
    const noInlineComment = trimmed.split("#")[0].trim();
    if (!noInlineComment) continue;

    const d = normalizeDomain(noInlineComment);
    domains.push(d);
  }

  // Deduplicate while preserving order
  const seen = new Set();
  const unique = [];
  for (const d of domains) {
    if (!seen.has(d)) {
      seen.add(d);
      unique.push(d);
    }
  }
  return unique;
}

// =====================
// Cloudflare client (Axios + limiter + retry)
// =====================
function formatCfError(err) {
  const status = err?.response?.status;
  const data = err?.response?.data;
  const msg = err?.message || "Unknown error";

  let details = "";
  if (data && typeof data === "object") {
    if (Array.isArray(data.errors) && data.errors.length) {
      const parts = data.errors
        .slice(0, 4)
        .map((e) => {
          const code = e.code != null ? `code=${e.code}` : "";
          const message = e.message ? `message="${e.message}"` : "";
          return [code, message].filter(Boolean).join(" ");
        })
        .filter(Boolean);
      details = parts.join(" | ");
    } else if (data?.message) {
      details = String(data.message);
    }
  }

  const s = status ? `HTTP ${status}` : "HTTP ?";
  return details ? `${s} - ${msg} - ${details}` : `${s} - ${msg}`;
}

function makeCfClient({ token, timeoutMs, limiter, log }) {
  const client = axios.create({
    baseURL: "https://api.cloudflare.com/client/v4",
    timeout: timeoutMs,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    validateStatus: () => true, // we handle status manually
  });

  async function requestWithRetry({ method, url, params, data, maxRetries = 6 }) {
    let attempt = 0;
    let backoff = 500; // ms

    while (true) {
      attempt += 1;

      const res = await limiter.schedule(() =>
        client.request({
          method,
          url,
          params,
          data,
        })
      );

      // Cloudflare envelope typically comes as { success, errors, result }
      const status = res.status;
      const payload = res.data;

      // HTTP success + success=true (when present)
      const okHttp = status >= 200 && status < 300;
      const okCf = payload && typeof payload === "object" ? payload.success !== false : true;

      if (okHttp && okCf) return payload;

      // Rate limit
      if (status === 429 && attempt <= maxRetries) {
        const ra = res.headers?.["retry-after"];
        const waitSec = ra ? Number(ra) : NaN;
        const waitMs = Number.isFinite(waitSec) ? Math.max(1000, waitSec * 1000) : Math.min(15000, backoff * 2);

        log.warn(`429 rate limit on ${method} ${url} (attempt ${attempt}/${maxRetries}) -> waiting ${Math.ceil(waitMs / 1000)}s`);
        await sleep(waitMs);
        backoff = Math.min(30000, backoff * 2);
        continue;
      }

      // 5xx: retry
      if (status >= 500 && attempt <= maxRetries) {
        const waitMs = Math.min(15000, backoff);
        log.warn(`HTTP ${status} on ${method} ${url} (attempt ${attempt}/${maxRetries}) -> retry in ${waitMs}ms`);
        await sleep(waitMs);
        backoff = Math.min(30000, backoff * 2);
        continue;
      }

      // Other errors: permanent failure
      const e = new Error(`Cloudflare API error: ${status}`);
      e.response = res;
      throw e;
    }
  }

  return {
    requestWithRetry,
  };
}

// =====================
// Cloudflare API wrappers
// =====================
async function verifyToken(cf, log) {
  log.info("Verifying token with Cloudflare (/user/tokens/verify)...");
  const data = await cf.requestWithRetry({
    method: "GET",
    url: "/user/tokens/verify",
    maxRetries: 2,
  });

  if (!data?.success) {
    throw new Error("Invalid token or insufficient permissions (verify=false).");
  }

  const status = data?.result?.status || "unknown";
  log.ok(`Token verified (status=${status}).`);
}

async function getZoneByName(cf, domain) {
  const data = await cf.requestWithRetry({
    method: "GET",
    url: "/zones",
    params: { name: domain, per_page: 50 },
  });

  const zones = data?.result || [];
  return zones;
}

async function resolveZoneForFqdn(cf, log, fqdn) {
  const parts = fqdn.split(".");
  if (parts.length < 2) return null;

  // Try from most specific candidate to least specific (still a valid zone name).
  for (let i = 0; i <= parts.length - 2; i += 1) {
    const candidate = parts.slice(i).join(".");
    try {
      const zones = await getZoneByName(cf, candidate);
      if (zones && zones.length) {
        const zone = zones[0];
        if (zones.length > 1) {
          log.warn(`resolveZone: multiple zones for ${candidate}; using the first one (id=${zone.id}).`);
        }
        return { zone, zoneName: candidate };
      }
    } catch (e) {
      log.warn(`resolveZone: error querying zone ${candidate} -> ${formatCfError(e)} (continuing...)`);
      // Keep trying broader parent candidates.
    }
  }

  return null;
}

async function listDnsRecords(cf, zoneId, { type, name }) {
  const params = { per_page: 100 };
  if (type) params.type = type;
  if (name) params.name = name;

  const data = await cf.requestWithRetry({
    method: "GET",
    url: `/zones/${zoneId}/dns_records`,
    params,
  });
  return data?.result || [];
}

async function createDnsRecord(cf, zoneId, record) {
  const data = await cf.requestWithRetry({
    method: "POST",
    url: `/zones/${zoneId}/dns_records`,
    data: record,
  });
  return data?.result;
}

async function updateDnsRecord(cf, zoneId, recordId, record) {
  // PUT overwrite (more deterministic for the operator)
  const data = await cf.requestWithRetry({
    method: "PUT",
    url: `/zones/${zoneId}/dns_records/${recordId}`,
    data: record,
  });
  return data?.result;
}

async function deleteDnsRecord(cf, zoneId, recordId) {
  const data = await cf.requestWithRetry({
    method: "DELETE",
    url: `/zones/${zoneId}/dns_records/${recordId}`,
  });
  return data?.result;
}

// =====================
// Upsert logic
// =====================
function supportsProxied(type) {
  return type === "A" || type === "AAAA" || type === "CNAME";
}

function desiredRecordsForDomain(domain, ttl) {
  return [
    {
      key: "ROOT_A_FORWARD",
      type: "A",
      name: domain,
      content: "161.97.146.91",
      ttl,
      proxied: false,
    },
    {
      key: "ROOT_MX",
      type: "MX",
      name: domain,
      content: "mail.abin.lat",
      priority: 10,
      ttl,
    },
    {
      key: "ROOT_SPF_TXT",
      type: "TXT",
      name: domain,
      content: "\"v=spf1 mx ~all\"",
      ttl,
    },
    {
      key: "DMARC_TXT",
      type: "TXT",
      name: `_dmarc.${domain}`,
      content: "\"v=DMARC1; p=quarantine\"",
      ttl,
    },
    {
      key: "DKIM_S1_CNAME",
      type: "CNAME",
      name: `s1._domainkey.${domain}`,
      content: "s1._domainkey.dkim.abin.lat",
      ttl,
      proxied: false,
    },
  ];
}

function recordMatches(existing, desired) {
  if (!existing) return false;
  if (existing.type !== desired.type) return false;
  if (existing.name !== desired.name) return false;

  // content match (case-insensitive for hostnames)
  const exContent = String(existing.content ?? "");
  const dsContent = String(desired.content ?? "");
  const contentOk =
    desired.type === "TXT"
      ? exContent === dsContent
      : exContent.toLowerCase() === dsContent.toLowerCase();

  if (!contentOk) return false;

  if (desired.type === "MX") {
    const exPr = Number(existing.priority);
    const dsPr = Number(desired.priority);
    if (exPr !== dsPr) return false;
  }

  if (supportsProxied(desired.type)) {
    // proxied only applies to CNAME/A/AAAA
    if (typeof desired.proxied === "boolean" && existing.proxied !== desired.proxied) return false;
  }

  return true;
}

function buildCreatePayload(desired) {
  const base = {
    type: desired.type,
    name: desired.name,
    content: desired.content,
    ttl: desired.ttl,
  };

  if (desired.type === "MX") base.priority = desired.priority;
  if (supportsProxied(desired.type)) base.proxied = Boolean(desired.proxied);

  return base;
}

function findConflictingRecords(allByName, desiredType) {
  if (!supportsProxied(desiredType)) return [];

  // A/AAAA/CNAME cannot coexist on the same name.
  return allByName.filter((r) => supportsProxied(r.type) && r.type !== desiredType);
}

async function ensureRecord({ cf, log, zoneId, desired, dryRun }) {
  // Fetch existing records with the same type+name
  const existing = await listDnsRecords(cf, zoneId, { type: desired.type, name: desired.name });

  // If an exact match already exists -> ok
  const exact = existing.find((r) => recordMatches(r, desired));
  if (exact) {
    log.ok(`${desired.key}: already exists (skip)`);
    return { action: "skip", ok: true };
  }

  // If any record with the same type+name exists, update the first one (deterministic behavior)
  if (existing.length > 0) {
    const target = existing[0];
    const payload = buildCreatePayload(desired);

    if (dryRun) {
      log.info(`${desired.key}: DRY-RUN -> update ${desired.type} ${desired.name}`);
      return { action: "dry-update", ok: true };
    }

    try {
      await updateDnsRecord(cf, zoneId, target.id, payload);
      log.ok(`${desired.key}: updated -> ${desired.type} ${desired.name} = ${desired.content}`);
      if (existing.length > 1) {
        log.warn(`${desired.key}: found ${existing.length} ${desired.type} records with same name; updated the first one (id=${target.id}).`);
      }
      return { action: "update", ok: true };
    } catch (e) {
      log.error(`${desired.key}: update failed -> ${formatCfError(e)}`);
      return { action: "update", ok: false, error: e };
    }
  }

  // Does not exist -> create
  const payload = buildCreatePayload(desired);

  const allByName = await listDnsRecords(cf, zoneId, { name: desired.name });
  const conflicts = findConflictingRecords(allByName, desired.type);

  if (conflicts.length > 0) {
    if (dryRun) {
      for (const conflict of conflicts) {
        log.info(`${desired.key}: DRY-RUN -> delete conflict ${conflict.type} ${conflict.name} (id=${conflict.id})`);
      }
    } else {
      for (const conflict of conflicts) {
        try {
          await deleteDnsRecord(cf, zoneId, conflict.id);
          log.warn(`${desired.key}: removed conflict ${conflict.type} ${conflict.name} (id=${conflict.id})`);
        } catch (e) {
          log.error(`${desired.key}: failed to remove conflict ${conflict.type} ${conflict.name} -> ${formatCfError(e)}`);
          return { action: "delete-conflict", ok: false, error: e };
        }
      }
    }
  }

  if (dryRun) {
    log.info(`${desired.key}: DRY-RUN -> create ${desired.type} ${desired.name}`);
    return { action: "dry-create", ok: true };
  }

  try {
    await createDnsRecord(cf, zoneId, payload);
    log.ok(`${desired.key}: created -> ${desired.type} ${desired.name} = ${desired.content}`);
    return { action: "create", ok: true };
  } catch (e) {
    log.error(`${desired.key}: create failed -> ${formatCfError(e)}`);
    return { action: "create", ok: false, error: e };
  }
}

async function processDomain({ cf, log, domain, ttl, dryRun }) {
  const result = {
    domain,
    zoneFound: false,
    records: [],
    errors: 0,
  };

  if (!isValidAsciiDomain(domain)) {
    log.warn(`Invalid domain (ASCII only) -> "${domain}" (skip)`);
    return result;
  }

  log.info(`Resolving Zone (accepts subdomain) -> ${chalk.bold(domain)}`);
  const resolved = await resolveZoneForFqdn(cf, log, domain);
  if (!resolved) {
    log.warn(`No zone found for "${domain}" (nor parent domain) (skip)`);
    return result;
  }

  const zone = resolved.zone;
  result.zoneFound = true;

  log.ok(`Zone OK -> input=${domain} zone=${resolved.zoneName} (id=${zone.id}, status=${zone.status})`);

  const desiredList = desiredRecordsForDomain(domain, ttl);

  // Upsert records (sequential within each domain for clean and predictable logs)
  for (const desired of desiredList) {
    log.debug(`ensure: ${desired.key} (${desired.type} ${desired.name})`);
    const r = await ensureRecord({ cf, log, zoneId: zone.id, desired, dryRun });
    result.records.push({ key: desired.key, ...r });
    if (!r.ok) result.errors += 1;
  }

  return result;
}

// =====================
// Main
// =====================
async function main() {
  const program = new Command();

  program
    .option("-f, --file <path>", "Text file with domains (one per line)")
    .option("--dry-run", "Simulate only, no changes applied", false)
    .option("--concurrency <n>", "Concurrency (default: 2)", (v) => Number(v), 2)
    .option("--min-time <ms>", "Minimum delay between requests in ms (default: 250)", (v) => Number(v), 250)
    .option("--timeout <ms>", "Timeout per request in ms (default: 15000)", (v) => Number(v), 15000)
    .option("--ttl <n>", "TTL (1=auto). Default: 1", (v) => Number(v), 1)
    .option("-v, --verbose", "Enable DEBUG logs", false)
    .option("--no-interactive", "Disable interactive menu (useful for automation)", false);

  program.parse(process.argv);
  const opts = program.opts();

  const log = buildLogger({ verbose: opts.verbose });

  const token = process.env.CF_API_TOKEN;
  if (!token) {
    log.error("CF_API_TOKEN not found. Set it in .env or as an environment variable.");
    process.exit(1);
  }

  let filePath = opts.file;

  // Interactive menu only when --file is not provided and not disabled
  if (!filePath && !opts.noInteractive) {
    const answers = await inquirer.prompt([
      {
        type: "input",
        name: "file",
        message: "Path to the TXT file with domains:",
        default: "domains.txt",
      },
      {
        type: "confirm",
        name: "dryRun",
        message: "Run in DRY-RUN mode (no DNS changes)?",
        default: true,
      },
      {
        type: "number",
        name: "concurrency",
        message: "Concurrency (parallel requests):",
        default: opts.concurrency,
      },
      {
        type: "number",
        name: "minTime",
        message: "Minimum delay between requests (ms):",
        default: opts.minTime,
      },
    ]);

    filePath = answers.file;
    opts.dryRun = Boolean(answers.dryRun);
    opts.concurrency = Number(answers.concurrency) || opts.concurrency;
    opts.minTime = Number(answers.minTime) || opts.minTime;
  }

  if (!filePath) {
    log.error("You must provide --file <path> (or use interactive mode).");
    process.exit(1);
  }

  // Limiter (prevents accidental DoS + respects rate limits)
  const limiter = new Bottleneck({
    maxConcurrent: Math.max(1, opts.concurrency),
    minTime: Math.max(0, opts.minTime),
  });

  const cf = makeCfClient({
    token,
    timeoutMs: Math.max(1000, opts.timeout),
    limiter,
    log,
  });

  // Verify credentials
  try {
    await verifyToken(cf, log);
  } catch (e) {
    log.error(`Invalid token / insufficient permissions -> ${e.message}`);
    process.exit(1);
  }

  // Load domains
  let domains;
  try {
    domains = await readDomainsFile(filePath);
  } catch (e) {
    log.error(`Failed reading file "${filePath}" -> ${e.message}`);
    process.exit(1);
  }

  if (!domains.length) {
    log.warn("No domains found in the file.");
    process.exit(0);
  }

  log.info(`Domains loaded: ${domains.length}`);
  log.info(`Mode: ${opts.dryRun ? chalk.yellow("DRY-RUN") : chalk.green("APPLY")}`);
  log.info(`Limiter: concurrency=${opts.concurrency} minTime=${opts.minTime}ms timeout=${opts.timeout}ms ttl=${opts.ttl}`);

  // Processing (concurrent across domains, limited by Bottleneck via requests)
  const summary = {
    total: domains.length,
    zoneFound: 0,
    domainErrors: 0,
    recordErrors: 0,
    processed: 0,
  };

  // Process domains in light parallelism (promises), but requests go through the limiter.
  const tasks = domains.map(async (domain) => {
    log.info(chalk.dim("────────────────────────────────────────"));
    const r = await processDomain({
      cf,
      log,
      domain,
      ttl: opts.ttl,
      dryRun: opts.dryRun,
    });

    summary.processed += 1;
    if (r.zoneFound) summary.zoneFound += 1;
    if (r.errors > 0) {
      summary.domainErrors += 1;
      summary.recordErrors += r.errors;
    }
  });

  await Promise.all(tasks);

  log.info(chalk.dim("────────────────────────────────────────"));
  log.ok(`Done. processed=${summary.processed}/${summary.total} zones_found=${summary.zoneFound} domains_with_errors=${summary.domainErrors} record_errors=${summary.recordErrors}`);

  // Exit code useful for automation
  process.exit(summary.recordErrors > 0 ? 2 : 0);
}

// Hardening: prevent silent crashes
process.on("unhandledRejection", (err) => {
  console.error(`[${ts()}] FATAL unhandledRejection:`, err);
  process.exit(3);
});
process.on("uncaughtException", (err) => {
  console.error(`[${ts()}] FATAL uncaughtException:`, err);
  process.exit(4);
});

main();
