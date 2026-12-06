/**
 * Nansen CLI - Shared list-query helpers
 *
 * Builds pagination and order_by request fragments from CLI options.
 * Lives in a leaf module so src/cli.js and src/commands/*.js share one
 * implementation without circular imports.
 */

import { NansenError, CommandError, ErrorCode } from './api.js';
import { normalizeFilterAddresses } from './input-validation.js';

/**
 * The request `pagination` object for --page/--limit, or undefined when
 * neither is given. Both must be positive whole numbers: --page 0 used to be
 * clamped to 1 silently (API-1081).
 */
export function buildPagination(options) {
  if (options.limit === undefined && options.page === undefined) return undefined;
  const pagination = { page: 1 };
  if (options.page !== undefined) {
    const page = Number(options.page);
    if (typeof options.page === 'boolean' || String(options.page).trim() === '' || !Number.isSafeInteger(page) || page < 1) {
      throw new NansenError('--page must be a positive integer', ErrorCode.INVALID_PARAMS);
    }
    pagination.page = page;
  }
  if (options.limit !== undefined) {
    const perPage = Number(options.limit);
    if (typeof options.limit === 'boolean' || String(options.limit).trim() === '' || !Number.isSafeInteger(perPage) || perPage < 1) {
      throw new NansenError('--limit must be a positive integer', ErrorCode.INVALID_PARAMS);
    }
    pagination.per_page = perPage;
  }
  return pagination;
}

function normalizeSortDirection(rawDirection, field) {
  const direction = typeof rawDirection === 'string' ? (rawDirection || 'desc').toUpperCase() : undefined;
  if (direction !== 'ASC' && direction !== 'DESC') {
    throw new NansenError(
      `--sort direction must be asc or desc, got "${rawDirection}" (e.g. --sort ${field}:desc)`,
      ErrorCode.INVALID_PARAMS,
    );
  }
  return direction;
}

// Parse simple sort syntax: "field:direction" or "field" (defaults to DESC)
export function parseSort(sortOption, orderByOption, { validateJsonDirections = false } = {}) {
  // If --order-by is provided, use it (full JSON control)
  if (orderByOption) {
    const isEntry = e => e !== null && typeof e === 'object' && !Array.isArray(e)
      && typeof e.field === 'string' && e.field.trim() !== '';
    if (!Array.isArray(orderByOption) || !orderByOption.every(isEntry)) {
      throw new NansenError(
        `--order-by must be a JSON array of {"field", "direction"} objects, e.g. --order-by '[{"field":"value_usd","direction":"DESC"}]'`,
        ErrorCode.INVALID_PARAMS,
      );
    }
    return validateJsonDirections ? orderByOption.map(entry => {
      if (!Object.hasOwn(entry, 'direction')) return entry;
      const rawDirection = typeof entry.direction === 'string' ? entry.direction.trim() : `[${typeof entry.direction}]`;
      return { ...entry, direction: normalizeSortDirection(rawDirection, entry.field.trim()) };
    }) : orderByOption;
  }
  if (!sortOption) return undefined;
  if (typeof sortOption !== 'string') {
    throw new NansenError('--sort must be "field" or "field:direction"', ErrorCode.INVALID_PARAMS);
  }
  const parts = sortOption.split(':');
  if (parts.length > 2) {
    throw new NansenError(
      `--sort must be "field" or "field:direction", got "${sortOption}" (e.g. --sort ${parts[0].trim()}:desc)`,
      ErrorCode.INVALID_PARAMS,
    );
  }
  const field = parts[0].trim();
  const rawDirection = (parts[1] || '').trim();
  if (!field) {
    throw new NansenError('--sort needs a field name, e.g. --sort value_usd:desc', ErrorCode.INVALID_PARAMS);
  }
  return [{ field, direction: normalizeSortDirection(rawDirection, field) }];
}

/**
 * Normalise a comma-separated-string-or-array CLI option into an array of
 * strings, or undefined if absent. Accepts either a single "a,b,c" string or
 * an array (parseArgs collects repeated flags, e.g. `--tag a --tag b`, into
 * one), and rejects non-string values/elements (e.g. `--flag '{}'` is
 * parsed by parseArgs as a JSON object) with an actionable
 * INVALID_PARAMS error instead of crashing on .split()/.trim().
 */
export function parseCsvOption(val, name) {
  if (val === undefined || val === '') return undefined;
  if (Array.isArray(val)) {
    if (!val.every(v => typeof v === 'string')) {
      throw new NansenError(`--${name} values must be strings`, ErrorCode.INVALID_PARAMS);
    }
    // A repeated flag may itself carry a list (`--tags defi,nft --tags sports`),
    // so split each element the same way a single value is split.
    return val.flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean);
  }
  if (typeof val !== 'string') {
    throw new NansenError(`--${name} must be a string`, ErrorCode.INVALID_PARAMS);
  }
  return val.split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Normalise a `--filters '<json>'` option into a plain object, or `{}` when
 * absent. parseArgs already JSON-parses the value, so anything that is not a
 * plain object here (`--filters '[]'`, `--filters abc`, a repeated flag) would
 * otherwise go straight into the request body and fail upstream with a 422.
 */
export function parseObjectOption(val, name) {
  if (val === undefined || val === '') return {};
  if (val === null || typeof val !== 'object' || Array.isArray(val)) {
    throw new NansenError(
      `--${name} must be a JSON object, e.g. --${name} '{"key": "value"}'`,
      ErrorCode.INVALID_PARAMS,
    );
  }
  return val;
}

/**
 * `--filters '<json>'` as a plain object with every EVM address lowercased.
 * The API stores EVM addresses lowercase, so a checksummed address matched no
 * rows and the command returned an empty success (API-1081).
 */
export function parseFiltersOption(val) {
  return normalizeFilterAddresses(parseObjectOption(val, 'filters'));
}

/** Reject explicit blank strings before a handler selects an omitted-option default. */
export function rejectBlankOption(value, name, example) {
  if (typeof value === 'string' && value.trim() === '') {
    throw new CommandError(`--${name} requires a value. Usage: --${name} ${example}`, 'MISSING_PARAM');
  }
}

/**
 * Report the date window a command used as `_meta.dateRange`
 * (`{ from, to, days, defaulted }`), keeping the other `_meta` keys. Plain-object
 * results only, like `_meta.search`; runCLI drops it again for --stream,
 * --table and CSV, and --fields drops `_meta` unless asked for.
 */
export function withDateRangeMeta(result, dateRange) {
  if (!dateRange || !result || typeof result !== 'object' || Array.isArray(result)) return result;
  return { ...result, _meta: { ...result._meta, dateRange } };
}
