/**
 * Credit cost cache — reads per-endpoint costs from a local cache populated
 * by an inline fetch of the Nansen OpenAPI spec (at most once per 24h).
 *
 * getCostForEndpoint(endpoint)  — sync, reads cache, returns { free, pro } or null
 * getCostVariants(endpoint)     — sync, reads cache, returns parameter-dependent costs or null
 * refreshCostMapIfStale()       — async, fetches inline if cache is missing or stale
 */

import fs from 'fs';
import path from 'path';

const CONFIG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || '', '.nansen');
const CACHE_FILE = path.join(CONFIG_DIR, 'cost-map.json');
const STALE_MS = 24 * 60 * 60 * 1000; // 24 hours
const OPENAPI_URL = 'https://api.nansen.ai/openapi.json';

/** How long a fetched cost map stays fresh. */
export const COST_MAP_TTL_MS = STALE_MS;

/** Absolute path of the cost map cache file, for `nansen cache stats` and `clear`. */
export function getCostMapFile() {
  return CACHE_FILE;
}

/**
 * Write `data` to `file` atomically: write to a unique temp file in the same
 * directory, then rename over the target. rename(2) is atomic on POSIX, so a
 * concurrent reader always sees either the old file or the fully-written new
 * one — never a truncated/empty file. The temp name includes the pid so
 * concurrent writers don't clobber each other's temp files.
 */
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* temp file may not exist */ }
    throw err;
  }
}

function readCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Returns { free, pro } credit cost for the given API path, or null if unavailable.
 */
export function getCostForEndpoint(endpoint) {
  return readCache()?.costs?.[endpoint] ?? null;
}

/**
 * Returns the spec's x-credit-cost-variants for the given API path, e.g.
 * { 'premium_labels=true': { pro: 150 }, ... }, or null if it has none.
 */
export function getCostVariants(endpoint) {
  return readCache()?.variants?.[endpoint] ?? null;
}

const credits = n => `${n} credit${n === 1 ? '' : 's'}`;

/**
 * "5 credits" when both tiers pay the same, otherwise both prices. A cost
 * with no free price (premium labels) is Pro-only.
 */
export function formatCost({ free, pro }) {
  if (free === pro) return credits(free);
  if (free == null) return `${credits(pro)} (Pro tier only)`;
  return `${credits(free)} (Free tier) / ${credits(pro)} (Pro tier)`;
}

/**
 * What did (or would) this call cost?
 *
 * Prefers the credits-used header (what was deducted), then the cost header
 * (the listed price, which a rejected or free call does not pay), then the
 * spec-derived estimate for the endpoint, else null.
 * Returns { used, cost, source: 'header' } (either may be null, not both) or
 * { estimate: { free, pro }, source: 'estimate' }.
 */
export function creditsCharged(meta, endpoint) {
  const used = meta?.credits?.used ?? null;
  const cost = meta?.credits?.cost ?? null;
  if (used !== null || cost !== null) return { used, cost, source: 'header' };
  let estimate = endpoint ? getCostForEndpoint(endpoint) : null;
  const livePages = meta?.pagination?.livePages;
  if (estimate != null && Number.isSafeInteger(livePages) && livePages > 1) {
    estimate = Object.fromEntries(
      Object.entries(estimate).map(([plan, cost]) => [plan, typeof cost === 'number' ? cost * livePages : cost])
    );
  }
  if (estimate != null) return { estimate, source: 'estimate' };
  return null;
}

/**
 * Fetches the OpenAPI spec and writes the cost map to disk if the cache is
 * missing or older than 24h. Awaited inline — only blocks on cold/stale cache.
 * Silent on any error.
 */
export async function refreshCostMapIfStale() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const { fetchedAt } = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (Number.isFinite(fetchedAt) && fetchedAt !== 0 && Date.now() - fetchedAt < STALE_MS) return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let spec;
    try {
      const res = await fetch(OPENAPI_URL, { signal: controller.signal });
      // An error body still parses as JSON. Writing it would stamp fetchedAt
      // fresh, replacing known-good costs with an empty map and suppressing the
      // next attempt for STALE_MS.
      if (!res.ok) return;
      spec = await res.json();
    } finally {
      clearTimeout(timer);
    }

    // No paths object means this is not the spec. Treat it as a failed fetch
    // rather than as "every endpoint is free".
    if (!spec?.paths || typeof spec.paths !== 'object') return;

    const costs = {};
    const variants = {};
    for (const [p, methods] of Object.entries(spec.paths)) {
      for (const op of Object.values(methods)) {
        if (op['x-credit-cost']) {
          costs[p] = op['x-credit-cost'];
          if (op['x-credit-cost-variants']) variants[p] = op['x-credit-cost-variants'];
          break;
        }
      }
    }

    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { mode: 0o700, recursive: true });
    writeAtomic(CACHE_FILE, JSON.stringify({ costs, variants, fetchedAt: Date.now() }));
  } catch {
    // silent — network failure, parse error, write error
  }
}
