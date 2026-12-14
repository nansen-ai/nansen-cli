/**
 * Request-id, credit, rate-limit, and notice metadata, read from Nansen API
 * response headers.
 *
 * The API reports what a call actually cost, what quota is left, and an id that
 * identifies the call end to end. Until now the CLI dropped those headers on the
 * floor and showed only the static per-endpoint estimate published in the
 * OpenAPI spec (see cost-cache.js), which is a quote rather than a charge.
 *
 * readResponseMeta(response) — parse the headers, or null if none are present
 * creditWarning(meta)        — stderr warning string when the balance is short, else null
 *
 * Every header is optional. Some auth rails charge no credits, some responses
 * are served before quota is resolved, and older deployments may send neither
 * the rate-limit triplet nor the request id — so a missing header means
 * "unknown", never zero.
 */

/** Header names, as documented in the API reference. */
const CREDITS_USED = 'x-nansen-credits-used';
const CREDITS_REMAINING = 'x-nansen-credits-remaining';
const CREDITS_COST = 'x-nansen-credits-cost';
const RATE_LIMIT = 'x-ratelimit-limit';
const RATE_REMAINING = 'x-ratelimit-remaining';
const RATE_RESET = 'x-ratelimit-reset';
const UPGRADE_HINT = 'x-nansen-upgrade-hint';
const PLAN_NOTICE = 'x-nansen-plan-notice';
const API_KEY_NOTICE = 'x-nansen-api-key-notice';
const REQUEST_ID = 'x-request-id';

/**
 * Read a header as a non-negative integer, or null when absent/unparseable.
 * Tolerates any header bag with a .get() — a real Headers, or a Map in tests.
 */
function intHeader(response, name) {
  const raw = stringHeader(response, name);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Read a header as a non-negative decimal number, or null when absent, unparseable
 * or not exactly representable. The remaining balance can hold a fraction of a
 * credit, up to 6 decimal places ("9994.7126"), after usage-priced requests such
 * as inference. Below 2^32 a JavaScript number keeps 6 decimal places exactly;
 * a whole value is exact up to Number.MAX_SAFE_INTEGER.
 */
function decimalHeader(response, name) {
  const raw = stringHeader(response, name);
  const match = raw === null ? null : /^(\d+)(\.\d{1,6})?$/.exec(raw);
  if (match === null) return null;
  const value = Number(raw);
  const limit = match[2] === undefined ? Number.MAX_SAFE_INTEGER : 2 ** 32 - 1;
  return Number(match[1]) <= limit ? value : null;
}

/**
 * Read a header as a trimmed non-empty string, or null when absent.
 * Tolerates any header bag with a .get() — a real Headers, or a Map in tests.
 */
export function stringHeader(response, name) {
  const raw = response?.headers?.get?.(name);
  if (raw == null) return null;
  const value = String(raw).trim();
  return value === '' ? null : value;
}

/**
 * Extract request-id, credit, rate-limit, and notice metadata from a fetch Response.
 * Returns null when the response carries none of it, so callers can skip
 * attaching an object full of nulls.
 */
export function readResponseMeta(response) {
  const used = intHeader(response, CREDITS_USED);
  const remaining = decimalHeader(response, CREDITS_REMAINING);
  const cost = intHeader(response, CREDITS_COST);
  const limit = intHeader(response, RATE_LIMIT);
  const rateRemaining = intHeader(response, RATE_REMAINING);
  const resetSeconds = intHeader(response, RATE_RESET);
  const upgradeHint = stringHeader(response, UPGRADE_HINT);
  const planNotice = stringHeader(response, PLAN_NOTICE);
  const apiKeyNotice = stringHeader(response, API_KEY_NOTICE);
  const requestId = stringHeader(response, REQUEST_ID);
  const warning = stringHeader(response, 'warning');

  const meta = {};
  if (requestId !== null) {
    // The single value that identifies this call to Nansen support. Opaque —
    // never parse it or assume a format.
    meta.requestId = requestId;
  }
  if (used !== null || remaining !== null || cost !== null) {
    // cost is the server's listed price for this call; used is what was
    // actually deducted. They can disagree (e.g. free rails, rejected calls).
    meta.credits = { used, remaining, cost };
  }
  if (limit !== null || rateRemaining !== null || resetSeconds !== null) {
    // resetSeconds is a delta in seconds — how long the tripped window needs to
    // drain — not a wall-clock timestamp.
    meta.rateLimit = { limit, remaining: rateRemaining, resetSeconds };
  }
  if (upgradeHint !== null || planNotice !== null || apiKeyNotice !== null || warning !== null) {
    meta.notices = {
      ...(warning !== null && { warning }),
      ...(upgradeHint !== null && { upgradeHint }),
      ...(planNotice !== null && { planNotice }),
      ...(apiKeyNotice !== null && { apiKeyNotice }),
    };
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

/**
 * Combine response metadata from the individual requests in one paginated CLI
 * command. Credit usage/cost is additive, while balance, rate-limit state, and
 * request id keep their normal "freshest response" meaning. Cached pages cost
 * nothing and do not replace the freshest live server metadata.
 */
export function aggregatePaginatedResponseMeta(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return null;

  const warning = [...new Set(pages.map(page => page.meta?.notices?.warning).filter(Boolean))].join(', ');
  const livePages = pages.filter(page => !page.cached);
  const metas = livePages.map(page => page.meta);
  const present = metas.filter(Boolean);
  if (livePages.length === 0) {
    return {
      ...(warning && { notices: { warning } }),
      credits: { used: 0, remaining: null, cost: 0 },
      pagination: { pagesFetched: pages.length, livePages: 0, cachedPages: pages.length },
    };
  }

  const latest = present.at(-1) || null;
  const result = latest ? { ...latest } : {};

  const sumKnown = (key) => {
    // This all-pages guard makes the unchecked access in reduce safe: it only
    // runs when every page has credits[key] and that value is a safe integer.
    if (metas.some(meta => !Number.isSafeInteger(meta?.credits?.[key]))) return null;
    return metas.reduce((sum, meta) => sum + meta.credits[key], 0);
  };
  const used = sumKnown('used');
  const cost = sumKnown('cost');
  const latestCredits = [...present].reverse().find(meta => meta.credits)?.credits;
  if (used !== null || cost !== null || latestCredits) {
    result.credits = {
      used,
      remaining: latestCredits?.remaining ?? null,
      cost,
    };
  }

  const notices = {};
  for (const meta of present) Object.assign(notices, meta.notices || {});
  if (warning) notices.warning = warning;
  if (Object.keys(notices).length > 0) result.notices = notices;

  result.pagination = {
    pagesFetched: pages.length,
    livePages: livePages.length,
    cachedPages: pages.length - livePages.length,
  };
  return result;
}

/**
 * Yield notice strings for any server-set advisory headers.
 * Each yields a `⚠️  <message>` line for stderr.
 * Order: API warning → apiKeyNotice → upgradeHint → planNotice.
 */
export function noticeWarnings(meta) {
  const notices = meta?.notices;
  if (!notices) return [];
  const out = [];
  if (notices.warning) out.push(`⚠️  ${notices.warning}`);
  if (notices.apiKeyNotice) out.push(`⚠️  ${notices.apiKeyNotice}`);
  if (notices.upgradeHint) out.push(`ℹ️  ${notices.upgradeHint}`);
  if (notices.planNotice) out.push(`ℹ️  ${notices.planNotice}`);
  return out;
}

/**
 * Warn only when the remaining balance will not cover another call of the size
 * just made.
 */
export function creditWarning(meta) {
  const credits = meta?.credits;
  if (!credits) return null;
  const { used, remaining, cost } = credits;
  if (remaining === null) return null;
  if (remaining === 0) {
    return '⚠️  Out of API credits. Top up at https://app.nansen.ai/api?tab=api';
  }
  // Compare against the listed price, which the next call will need; used is
  // the fallback. used can be lower (a rejected call is not charged).
  const charged = cost ?? used;
  if (charged !== null && charged > 0 && remaining < charged) {
    const livePages = meta?.pagination?.livePages;
    const costScope = livePages > 1
      ? `the aggregate cost of ${livePages} live page requests`
      : 'this call cost';
    return `⚠️  ${remaining} API credit${remaining === 1 ? '' : 's'} left — less than ${costScope} (${charged}). Top up at https://app.nansen.ai/api?tab=api`;
  }
  return null;
}
