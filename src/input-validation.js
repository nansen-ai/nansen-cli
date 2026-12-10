/**
 * Nansen CLI - Shared input validation for research commands (API-1080, API-1081).
 *
 * One path checks every research command before it spends a request:
 *   - unknown commands and subcommands (with the closest match),
 *   - options the command does not accept (including flags it would ignore,
 *     such as --limit on an endpoint without pagination),
 *   - missing required options and options given without a value,
 *   - enum, number and date values,
 *   - chains the endpoint does not accept (src/api-endpoints.json).
 *
 * src/schema.json is the source of truth for what each command accepts, so
 * `nansen schema` documents exactly what this module enforces.
 *
 * Every failure is a NansenError whose `details` mirrors the REST API's 422
 * body: `param` names the first bad option and `errors[]` lists each one as
 * { field, message, code } with the API's snake_case field codes. The wording
 * lists valid fields/options for unknown names, as REST and MCP do.
 */

import { NansenError, ErrorCode, SERVER_CODE_MAP } from './api.js';

// ============= Suggestions =============

/** Longest common block of a[alo:ahi] and b[blo:bhi], as [i, j, size]. */
function longestMatch(a, b, alo, ahi, blo, bhi) {
  let best = [alo, blo, 0];
  let lengths = new Map();
  for (let i = alo; i < ahi; i++) {
    const next = new Map();
    for (let j = blo; j < bhi; j++) {
      if (a[i] !== b[j]) continue;
      const size = (lengths.get(j - 1) || 0) + 1;
      next.set(j, size);
      if (size > best[2]) best = [i - size + 1, j - size + 1, size];
    }
    lengths = next;
  }
  return best;
}

function matchingCharacters(a, b, alo, ahi, blo, bhi) {
  const [i, j, size] = longestMatch(a, b, alo, ahi, blo, bhi);
  if (size === 0) return 0;
  return size
    + matchingCharacters(a, b, alo, i, blo, j)
    + matchingCharacters(a, b, i + size, ahi, j + size, bhi);
}

/**
 * Similarity in [0, 1]: Python's difflib.SequenceMatcher(None, a, b).ratio().
 * Used for command names and invalid values.
 */
export function similarity(a, b) {
  const total = a.length + b.length;
  if (total === 0) return 1;
  return (2 * matchingCharacters(a, b, 0, a.length, 0, b.length)) / total;
}

/**
 * The candidate closest to `input` (case-insensitive), or null below `cutoff`.
 * Like difflib.get_close_matches(n=1): highest score wins, and a tie goes to
 * the candidate that sorts last.
 */
export function closestMatch(input, candidates, cutoff = 0.6) {
  const needle = String(input).toLowerCase();
  let best = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const lowered = String(candidate).toLowerCase();
    // get_close_matches scores SequenceMatcher(None, candidate, word): the
    // order matters, because ties in the longest match resolve differently.
    const score = similarity(lowered, needle);
    if (score < cutoff) continue;
    if (score > bestScore || (score === bestScore && lowered > String(best).toLowerCase())) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/** 'a', 'b' or 'c' — the REST API's list wording. */
export function quotedList(values) {
  const quoted = values.map(value => `'${value}'`);
  if (quoted.length <= 1) return quoted.join('');
  return `${quoted.slice(0, -1).join(', ')} or ${quoted[quoted.length - 1]}`;
}

// ============= Errors =============

export function fieldError(field, code, message) {
  return { field, message, code };
}

/**
 * One NansenError for a list of field errors. The first error leads, like the
 * REST API's top-level message; every error stays in details.errors.
 */
export function validationError(errors) {
  const [first] = errors;
  const code = SERVER_CODE_MAP[first.code] ?? ErrorCode.INVALID_PARAMS;
  const more = errors.length > 1 ? ` (${errors.length - 1} more error${errors.length === 2 ? '' : 's'} in details.errors)` : '';
  return new NansenError(`${first.message}${more}`, code, null, { param: first.field, errors });
}

/**
 * UNKNOWN_COMMAND with the closest valid name, e.g.
 * "Unknown token subcommand: scrrener. Did you mean 'screener'? Available: ...".
 */
export function unknownCommandError(kind, name, available) {
  const suggestion = closestMatch(name, available);
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : '';
  return new NansenError(
    `Unknown ${kind}: ${name}.${hint} Available: ${available.join(', ')}`,
    ErrorCode.UNKNOWN_COMMAND,
    null,
    { available, ...(suggestion && { suggestion }) },
  );
}

// ============= Command resolution =============

// Top-level shortcuts that resolve before routing (mirrors COMMAND_ALIASES in cli.js).
const CATEGORY_ALIASES = { tgm: 'token', sm: 'smart-money', prof: 'profiler', port: 'portfolio' };
// Categories that still run without the `research` prefix.
const TOP_LEVEL_CATEGORIES = new Set(['smart-money', 'profiler', 'token', 'search', 'portfolio']);
// Subcommand spellings a handler accepts besides the schema name.
export const SUBCOMMAND_ALIASES = { portfolio: { 'defi-holdings': 'defi' } };
// Commands whose endpoint was removed. Their handler still answers with
// COMMAND_UNAVAILABLE, both as `nansen <name>` and `nansen research <name>`,
// but they are left out of the schema, help listings, completions and "did
// you mean" suggestions so agents do not spend a call on them. Validation
// skips them, since the schema no longer has an entry to check against.
export const UNAVAILABLE_COMMANDS = new Set(['points']);

/**
 * The research schema entry a command line runs, or null when the command is
 * not a research command (or asks for a category's help). A trailing `help`
 * after a subcommand is returned as a positional: cli.js turns it into
 * `--help` before it gets here, and validation rejects it anywhere else. Throws UNKNOWN_COMMAND for a
 * category or subcommand that does not exist.
 *
 * Returns { path, leaf, positional } where `positional` is the arguments after
 * the subcommand.
 */
export function resolveResearchCommand(schema, command, subArgs) {
  const research = schema.commands.research.subcommands;
  let category;
  let rest;
  let prefix;
  if (command === 'research') {
    const raw = subArgs[0];
    if (!raw || raw === 'help') return null;
    category = Object.hasOwn(CATEGORY_ALIASES, raw) ? CATEGORY_ALIASES[raw] : raw;
    if (UNAVAILABLE_COMMANDS.has(category)) return null;
    if (!Object.hasOwn(research, category)) {
      throw unknownCommandError('research category', raw, Object.keys(research));
    }
    rest = subArgs.slice(1);
    prefix = `research ${category}`;
  } else if (command === 'perp' && (subArgs[0] === 'screener' || subArgs[0] === 'leaderboard')) {
    category = 'perp';
    rest = subArgs;
    prefix = 'perp';
  } else if (TOP_LEVEL_CATEGORIES.has(command)) {
    category = command;
    rest = subArgs;
    prefix = command;
  } else {
    return null;
  }

  const entry = research[category];
  if (!entry.subcommands) {
    if (rest[0] === 'help') return null;
    return { path: `nansen ${prefix}`, leaf: entry, positional: rest };
  }
  const rawSub = rest[0];
  if (!rawSub || rawSub === 'help') return null;
  const aliases = SUBCOMMAND_ALIASES[category] ?? {};
  const sub = Object.hasOwn(aliases, rawSub) ? aliases[rawSub] : rawSub;
  // Own properties only: `toString` or `constructor` is not a subcommand.
  const leaf = Object.hasOwn(entry.subcommands, sub) ? entry.subcommands[sub] : null;
  if (!leaf) {
    throw unknownCommandError(`${category} subcommand`, rawSub, Object.keys(entry.subcommands));
  }
  return { path: `nansen ${prefix} ${sub}`, leaf, positional: rest.slice(1) };
}

// ============= Option validation =============

// Options every command accepts: output, caching, retries and debugging.
export const COMMON_OPTIONS = new Set([
  'help', 'h', 'version', 'v', 'pretty', 'p', 'table', 't', 'stream', 's', 'fields', 'format',
  'no-retry', 'retries', 'cache', 'no-cache', 'cache-ttl', 'debug', 'x402-payment-signature',
]);
// Options that only make sense on a paginated endpoint.
export const PAGINATION_OPTIONS = new Set(['limit', 'page', 'paginate', 'all', 'max-pages']);
const PAGINATION_SPECS = {
  limit: { type: 'integer', minimum: 1, description: 'Results per page' },
  page: { type: 'integer', minimum: 1, description: 'Page number (1-based)' },
};

// The chain aliases the REST API accepts.
// The API folds case and maps these to the canonical name, so the CLI does
// the same before it checks the chain and sends the request.
export const CHAIN_ALIASES = {
  bsc: 'bnb',
  'binance-smart-chain': 'bnb',
  binance: 'bnb',
  eth: 'ethereum',
  sol: 'solana',
  arb: 'arbitrum',
  avax: 'avalanche',
  poly: 'polygon',
  op: 'optimism',
  'base-mainnet': 'base',
  fantom: 'ftm',
};

/** The canonical spelling of a chain: lowercase, with REST's aliases applied. */
export function canonicalChain(value) {
  if (typeof value !== 'string') return value;
  const lowered = value.trim().toLowerCase();
  return CHAIN_ALIASES[lowered] ?? lowered;
}

function isBlank(value) {
  return value === true || (typeof value === 'string' && value.trim() === '');
}

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Map every accepted spelling (name and aliases) to its schema option name. */
function optionNames(leaf) {
  const names = new Map();
  for (const [name, spec] of Object.entries(leaf.options || {})) {
    names.set(name, name);
    for (const alias of spec.aliases || []) names.set(alias, name);
  }
  return names;
}

function splitList(value) {
  if (Array.isArray(value)) return value.flatMap(splitList);
  if (typeof value !== 'string') return [value];
  return value.split(',').map(part => part.trim()).filter(Boolean);
}

/**
 * Endpoints a composite command (profiler batch, trace, compare) calls: the
 * leaf's `endpoints` list, or, when an option maps its values to endpoints
 * (batch `--include` section -> endpoint), the endpoints of the values given,
 * or of the option's default. Null for a single-endpoint command.
 */
function compositeEndpoints(leaf, given) {
  if (Array.isArray(leaf.endpoints)) return leaf.endpoints;
  for (const [name, spec] of Object.entries(leaf.options || {})) {
    if (!spec.endpoints || typeof spec.endpoints !== 'object') continue;
    const value = given?.has(name) ? given.get(name) : spec.default;
    // Own keys only: `--include constructor` must not pick up Object.prototype.
    const sections = splitList(value).filter(item => typeof item === 'string' && Object.hasOwn(spec.endpoints, item));
    return [...new Set(sections.map(item => spec.endpoints[item]))];
  }
  return null;
}

/**
 * Chains the command accepts for `option`, or null when unknown. A composite
 * command accepts the chains every endpoint it calls accepts, computed from
 * src/api-endpoints.json so `npm run endpoints:sync` keeps it current.
 * `given` maps schema option names to the values given (batch: --include).
 */
export function supportedChains(leaf, option, endpoints, given) {
  const composite = compositeEndpoints(leaf, given);
  if (composite) {
    const lists = composite.map(path => endpoints?.[path]?.chains);
    // No endpoint, or one without a chain list: nothing to check against.
    if (!lists.length || lists.some(list => !list?.length)) return null;
    return lists[0].filter(chain => lists.every(list => list.includes(chain)));
  }
  // The API spec is authoritative; a hand-written enum is only a fallback.
  const endpoint = endpoints?.[leaf.endpoint];
  if (endpoint?.chains?.length) return endpoint.chains;
  const spec = leaf.options?.[option];
  return Array.isArray(spec?.enum) && spec.enum.length ? spec.enum : null;
}

// Chain typos need a closer match than option names: at 0.6, 'bitcoin' would
// suggest 'ton'.
const CHAIN_SUGGESTION_CUTOFF = 0.75;

// Chains the API retired (2026-11-25) that no endpoint serves any more. They
// are not in schema.json `chains` (nothing accepts them), but they are real
// chains, not typos: 'ton' must not suggest 'tron'. mantra and citrea retired
// too, but some endpoints still serve them, so they are not listed.
export const RETIRED_CHAINS = [
  'algorand', 'aptos', 'bitlayer', 'chiliz', 'gravity', 'katana',
  'plasma', 'sonic', 'stacks', 'stellar', 'ton', 'viction',
];

function chainSuggestion(chain, allowed, knownChains) {
  // A real chain this command does not support is not a typo.
  if (knownChains.has(chain) || RETIRED_CHAINS.includes(chain)) return null;
  return closestMatch(chain, allowed, CHAIN_SUGGESTION_CUTOFF);
}

function chainErrors(path, leaf, option, value, endpoints, knownChains, given) {
  const items = splitList(value);
  const errors = [];
  // --chain names one chain. Only --chains takes a list; "eth,sol" here would be
  // sent as a single, unresolvable chain name.
  const raw = Array.isArray(value) ? value.join(',') : value;
  if (option === 'chain' && typeof raw === 'string' && raw.includes(',')) {
    const hint = leaf.options?.chains ? ' Use --chains for several chains.' : '';
    errors.push(fieldError('--chain', 'invalid_field_value', `Option '--chain' takes one chain; received: ${raw}.${hint}`));
    return errors;
  }
  const allowed = supportedChains(leaf, option, endpoints, given);
  if (!allowed) return [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const chain = canonicalChain(raw);
    if (allowed.includes(chain)) continue;
    const suggestion = chainSuggestion(chain, allowed, knownChains);
    const hint = RETIRED_CHAINS.includes(chain)
      ? ' Nansen retired this chain.'
      : suggestion ? ` Did you mean '${suggestion}'?` : '';
    errors.push(fieldError(
      `--${option}`,
      'invalid_field_value',
      `Chain '${raw}' is not supported by ${path}.${hint} Supported chains: ${allowed.join(', ')}`,
    ));
  }
  return errors;
}

/**
 * True when a --chain/--chains option takes chains from another data source's
 * own list (`chainNamespace` in the schema), such as project financials'
 * chains: Nansen names where Nansen has the chain, the source's IDs for the
 * many it doesn't. Those are sent as given: the API owns that list and its
 * renames, so no Nansen alias rewrite (fantom -> ftm would miss) and no
 * supported-chain check.
 */
export function isForeignChainOption(leaf, option) {
  return typeof leaf?.options?.[option]?.chainNamespace === 'string';
}

/**
 * Rewrite --chain/--chains to canonical spellings, as the API would. --chains
 * becomes an array (the request field is a list), whether it was given as
 * "a,b", repeated, or as a JSON array.
 */
function normalizeChainOptions(options, names, leaf) {
  for (const [raw, canonical] of names) {
    if (canonical !== 'chain' && canonical !== 'chains') continue;
    if (isForeignChainOption(leaf, canonical)) continue;
    const value = options[raw];
    if (canonical === 'chains' && (Array.isArray(value) || (typeof value === 'string' && value.trim() !== ''))) {
      options[raw] = splitList(value).map(canonicalChain);
    } else if (typeof value === 'string' && value.trim() !== '') {
      options[raw] = canonicalChain(value);
    }
  }
}

function isValidDateTime(value) {
  if (isValidDateOnly(value)) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.test(value)) return false;
  return isValidDateOnly(value.slice(0, 10)) && !Number.isNaN(Date.parse(value.replace(' ', 'T')));
}

function valueErrors(name, spec, value) {
  const field = `--${name}`;
  // A JSON option takes an array as its value (--order-by '[...]').
  if (spec.format === 'json') return [];
  // parseArgs turns a repeated option into an array, and so does a JSON
  // array value. List options (`repeatable`) take either; others take one value.
  if (Array.isArray(value) && !spec.repeatable) {
    return [fieldError(field, 'invalid_field_value', `Option '${field}' may only be given once`)];
  }
  // A list option is checked item by item: `--metrics fees,revenue` is two
  // values, each of which must be in the enum.
  const values = spec.repeatable ? splitList(value) : (Array.isArray(value) ? value : [value]);
  const errors = [];
  for (const item of values) {
    // parseArgs turns JSON-looking values into objects. Only JSON options
    // take one; elsewhere it would be dropped and the default sent instead.
    if (item !== null && typeof item === 'object') {
      errors.push(fieldError(field, 'invalid_field_value', `Option '${field}' must be a ${spec.type === 'boolean' ? 'boolean' : spec.type === 'number' || spec.type === 'integer' ? 'number' : 'string'}, not JSON; received: ${JSON.stringify(item)}`));
      continue;
    }
    if (spec.type === 'boolean') {
      if (item === true) continue;
      if (!['true', 'false', '1', '0'].includes(String(item).toLowerCase())) {
        errors.push(fieldError(field, 'invalid_field_value', `Option '${field}' must be true or false`));
      }
      continue;
    }
    if (Array.isArray(spec.enum) && spec.enum.length && typeof item !== 'object') {
      const text = String(item);
      if (!spec.enum.some(option => String(option).toLowerCase() === text.toLowerCase())) {
        const options = spec.enum.map(String);
        const suggestion = closestMatch(text, options);
        errors.push(fieldError(field, 'invalid_field_value', suggestion
          ? `Invalid value '${text}' for ${field}. Did you mean '${suggestion}'? Valid options are: ${quotedList(options)}`
          : `Invalid value '${text}' for ${field}. Valid options are: ${quotedList(options)}`));
        continue;
      }
    }
    if (spec.type === 'number' || spec.type === 'integer') {
      const number = typeof item === 'string' && item.trim() !== '' ? Number(item) : (typeof item === 'number' ? item : NaN);
      if (!Number.isFinite(number) || (spec.type === 'integer' && !Number.isSafeInteger(number))) {
        errors.push(fieldError(field, 'invalid_field_value', `Option '${field}' must be ${spec.type === 'integer' ? 'a whole number' : 'a number'}; received: ${String(item)}`));
        continue;
      }
      if (typeof spec.minimum === 'number' && number < spec.minimum) {
        errors.push(fieldError(field, 'value_out_of_range', `Value for '${field}' is out of the allowed range (must be at least ${spec.minimum}); received: ${String(item)}`));
      } else if (typeof spec.maximum === 'number' && number > spec.maximum) {
        errors.push(fieldError(field, 'value_out_of_range', `Value for '${field}' is out of the allowed range (must be at most ${spec.maximum}); received: ${String(item)}`));
      }
      continue;
    }
    if (spec.format === 'date' && !isValidDateOnly(item)) {
      errors.push(fieldError(field, 'invalid_date_format', `Invalid date '${String(item)}' for ${field}. Expected a real calendar date as YYYY-MM-DD.`));
    } else if (spec.format === 'date-time' && !isValidDateTime(item)) {
      errors.push(fieldError(field, 'invalid_date_format', `Invalid date '${String(item)}' for ${field}. Expected YYYY-MM-DD or an ISO 8601 time such as 2025-01-01T00:00:00Z.`));
    }
  }
  return errors;
}

/** Every option and set flag on the command line, as [name, value] pairs. */
function suppliedOptions(flags, options) {
  return [
    ...Object.entries(options),
    ...Object.entries(flags).filter(([name, value]) => value && !(name in options)),
  ];
}

/**
 * Every option name the command accepts, mapped to the name to suggest: an
 * alias suggests its schema name. One-letter common options are left out.
 */
function suggestionCandidates(names, pagination) {
  const candidates = new Map(names);
  const global = [...COMMON_OPTIONS, ...(pagination ? PAGINATION_OPTIONS : [])];
  for (const name of global) if (name.length > 1 && !candidates.has(name)) candidates.set(name, name);
  return candidates;
}

/**
 * "Option '--tokn' is not recognized by <path>. Did you mean '--token'? ...".
 * The suggestion is the closest accepted name, as for unknown subcommands;
 * a specific `hint` replaces it.
 */
function unknownOptionError(path, raw, visible, candidates, hint = '') {
  const field = raw.length === 1 ? `-${raw}` : `--${raw}`;
  if (!hint && raw.length > 1) {
    const match = closestMatch(raw, candidates.keys());
    if (match) hint = ` Did you mean '--${candidates.get(match)}'?`;
  }
  return fieldError(field, 'unknown_field',
    `Option '${field}' is not recognized by ${path}.${hint} Command-specific options: ${visible.join(', ') || 'none'}. Common options also apply; see: nansen schema.`);
}

/**
 * Reject every option the command does not declare, before it runs: a
 * misspelled flag (--dryrun for --dry-run) must fail, not be dropped. Only
 * names are checked; the command checks values itself. Accepts the leaf's
 * options and aliases, the common options, and the pagination options (both
 * are global options), and leaves the bags unchanged. A leaf with no
 * positional option also rejects every positional argument: `—dry-run`
 * (an em dash, as autocorrect writes it) or a bare `dry-run` is not an
 * option either. Throws one NansenError listing every problem, in the
 * research-command shape.
 */
export function validateDeclaredOptions({ path, leaf, positional = [] }, { flags = {}, options = {} } = {}) {
  const names = optionNames(leaf);
  const visible = [...new Set(names.values())].map(name => `--${name}`);
  // Pagination options pass here but these commands ignore them, so a typo
  // is never pointed at one.
  const candidates = suggestionCandidates(names, false);
  const errors = suppliedOptions(flags, options)
    .map(([raw]) => raw)
    .filter(raw => !names.has(raw) && !COMMON_OPTIONS.has(raw) && !PAGINATION_OPTIONS.has(raw))
    .map(raw => unknownOptionError(path, raw, visible, candidates));
  const takesPositional = Object.values(leaf.options || {}).some(spec => spec.positional);
  if (!takesPositional) {
    for (const arg of positional) {
      const text = String(arg);
      const hint = text === 'help' ? ` For help, run: ${path} --help.` : '';
      errors.push(fieldError(text, 'unknown_field',
        `Argument '${text}' is not recognized by ${path}: it takes no positional arguments, and options start with '--'.${hint} Command-specific options: ${visible.join(', ') || 'none'}. Common options also apply; see: nansen schema.`));
    }
  }
  if (errors.length) throw validationError(errors);
}

// Shared with the legacy list-query parser so both keep the same shape error.
export function validateOrderByShape(orderBy) {
  const isEntry = e => e !== null && typeof e === 'object' && !Array.isArray(e)
    && typeof e.field === 'string' && e.field.trim() !== '';
  if (!Array.isArray(orderBy) || !orderBy.every(isEntry)) {
    throw new NansenError(
      `--order-by must be a JSON array of {"field", "direction"} objects, e.g. --order-by '[{"field":"value_usd","direction":"DESC"}]'`,
      ErrorCode.INVALID_PARAMS,
    );
  }
}

function normalizeResearchOrderBy(orderBy) {
  validateOrderByShape(orderBy);
  return orderBy.map(entry => {
    if (!Object.hasOwn(entry, 'direction')) return entry;
    const raw = typeof entry.direction === 'string' ? entry.direction.trim() : `[${typeof entry.direction}]`;
    // Match --sort's default for explicit empty or whitespace-only directions.
    const direction = (raw || 'desc').toUpperCase();
    if (direction !== 'ASC' && direction !== 'DESC') {
      throw new NansenError(
        `--order-by direction must be asc or desc, got "${raw}" (e.g. --order-by '[{"field":"value_usd","direction":"DESC"}]')`,
        ErrorCode.INVALID_PARAMS,
      );
    }
    return { ...entry, direction };
  });
}

/**
 * Check a research command's options before it runs. Throws one NansenError
 * listing every problem (see validationError). On success it renames aliases
 * to their schema name, and rewrites --chain/--chains in `options` to their canonical spelling (lowercase, REST
 * aliases such as bsc -> bnb applied), as the API itself would, and turns
 * --chains into an array.
 */
export function validateResearchInput(resolved, { flags = {}, options = {}, endpoints = {}, chains = [] } = {}) {
  const { path, leaf, positional = [] } = resolved;
  const names = optionNames(leaf);
  const pagination = leaf.pagination !== false;
  const errors = [];
  const given = new Map(); // schema name -> raw value
  const accepted = [...names.keys()].filter(name => names.get(name) === name);
  const visible = [...new Set([...accepted, ...(pagination ? PAGINATION_OPTIONS : [])])].map(name => `--${name}`);

  const supplied = suppliedOptions(flags, options);
  const spelled = new Map(); // schema name -> the spelling that was given
  for (const [raw, value] of supplied) {
    const canonical = names.get(raw);
    if (canonical) {
      // `--token A --token-address B` names one input twice; the handler
      // would silently use one of them.
      if (spelled.has(canonical)) {
        errors.push(fieldError(`--${canonical}`, 'invalid_field_value',
          `Options '--${spelled.get(canonical)}' and '--${raw}' are the same input (--${canonical}); pass one.`));
        continue;
      }
      spelled.set(canonical, raw);
      given.set(canonical, value);
      continue;
    }
    if (COMMON_OPTIONS.has(raw)) continue;
    if (PAGINATION_OPTIONS.has(raw)) {
      if (pagination) {
        if (PAGINATION_SPECS[raw]) given.set(raw, value);
        continue;
      }
      errors.push(fieldError(`--${raw}`, 'unknown_field', `Option '--${raw}' is not supported by ${path}: this endpoint does not paginate.`));
      continue;
    }
    // --days is the lookback flag elsewhere; here the window is text (24h, 7d).
    const hint = raw === 'days' && leaf.options?.timeframe && !names.has('days')
      ? ' Use --timeframe instead (for example --timeframe 7d); this command takes a time window, not a number of days.'
      : '';
    errors.push(unknownOptionError(path, raw, visible, suggestionCandidates(names, pagination), hint));
  }

  for (const [name, value] of given) {
    const spec = leaf.options?.[name] ?? PAGINATION_SPECS[name];
    if (!spec) continue;
    // A list option needs at least one item: `--chains ,` would send [].
    if (spec.type !== 'boolean' && (isBlank(value) || (spec.repeatable && spec.format !== 'json' && splitList(value).length === 0))) {
      errors.push(fieldError(`--${name}`, 'missing_field', `Option '--${name}' requires a value.`));
      continue;
    }
    errors.push(...valueErrors(name, spec, value));
  }

  // A `help` word the CLI did not turn into --help (`screener help extra`)
  // would otherwise run the request. Other stray words are left as they were.
  const takesPositional = Object.values(leaf.options || {}).some(spec => spec.positional);
  if (!takesPositional && positional.includes('help')) {
    errors.push(fieldError('help', 'unknown_field',
      `Argument 'help' is not recognized by ${path}: it takes no positional arguments. For help, run: ${path} --help.`));
  }

  for (const [name, spec] of Object.entries(leaf.options || {})) {
    if (!spec.required || given.has(name)) continue;
    if (spec.positional && positional.length > 0) continue;
    if ((spec.requiredUnless || []).some(other => given.has(other))) continue;
    const alternatives = (spec.requiredUnless || []).map(other => `--${other}`);
    errors.push(fieldError(`--${name}`, 'missing_field', alternatives.length
      ? `Required option '--${name}' is missing (or pass ${alternatives.join(' or ')}).`
      : `Required option '--${name}' is missing.`));
  }

  const knownChains = new Set(chains);
  for (const option of ['chain', 'chains']) {
    if (!given.has(option) || isBlank(given.get(option))) continue;
    if (isForeignChainOption(leaf, option)) continue;
    errors.push(...chainErrors(path, leaf, option, given.get(option), endpoints, knownChains, given));
  }

  if (errors.length) throw validationError(errors);
  canonicalizeOptionNames(options, flags, names);
  normalizeChainOptions(options, names, leaf);
  if (given.has('order-by')) options['order-by'] = normalizeResearchOrderBy(given.get('order-by'));
}

/**
 * Move every alias to its schema name (--token-address -> --token), so a
 * handler reads one name per input and an alias needs only a schema entry.
 */
function canonicalizeOptionNames(options, flags, names) {
  for (const [raw, canonical] of names) {
    if (raw === canonical) continue;
    for (const bag of [options, flags]) {
      if (!Object.hasOwn(bag, raw)) continue;
      bag[canonical] = bag[raw];
      delete bag[raw];
    }
  }
}

/** Reject an output format the CLI cannot write. */
export function validateOutputOptions({ flags = {}, options = {} } = {}) {
  // --fields is applied after the response arrives; check its shape here so
  // a bad value fails before the (billed) request instead of after it.
  if (flags.fields === true || (typeof options.fields === 'string' && options.fields.split(',').every(f => f.trim() === ''))) {
    throw validationError([fieldError('--fields', 'missing_field', "Option '--fields' requires a value. Usage: --fields name,value_usd")]);
  }
  if (options.fields !== undefined && typeof options.fields !== 'string') {
    throw validationError([fieldError('--fields', 'invalid_field_value', "Option '--fields' takes one comma-separated list. Usage: --fields name,value_usd")]);
  }
  if (flags.format === true || (typeof options.format === 'string' && options.format.trim() === '')) {
    throw validationError([fieldError('--format', 'missing_field', "Option '--format' requires a value. Valid options are: 'json' or 'csv'")]);
  }
  if (options.format === undefined) return;
  const valid = ['json', 'csv'];
  if (typeof options.format !== 'string' || !valid.includes(options.format)) {
    const text = typeof options.format === 'string' ? options.format : JSON.stringify(options.format);
    const suggestion = closestMatch(text, valid);
    throw validationError([fieldError('--format', 'invalid_field_value', suggestion
      ? `Invalid value '${text}' for --format. Did you mean '${suggestion}'? Valid options are: ${quotedList(valid)}`
      : `Invalid value '${text}' for --format. Valid options are: ${quotedList(valid)}`)]);
  }
}

// ============= --fields =============

/** Every key, and every key path counted from the root, in a response payload. */
function collectKeys(data) {
  const names = new Set();
  const paths = new Set();
  let arrays = 0;
  let rows = 0;
  (function walk(node, path, depth) {
    if (depth > 12 || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      arrays++;
      // Every row: an optional field may appear only on a late row, and
      // filterFields() looks at all of them too.
      for (const item of node) {
        if (item !== null && typeof item === 'object') rows++;
        walk(item, path, depth + 1);
      }
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const keyPath = path ? `${path}.${key}` : key;
      names.add(key);
      paths.add(keyPath);
      walk(value, keyPath, depth + 1);
    }
  })(data, '', 0);
  // Lists that are all empty: the row fields are unknown, not absent.
  return { names, paths, empty: arrays > 0 && rows === 0 };
}

/**
 * Reject --fields names that match nothing. A name is known when the response
 * has that key at any depth (a dotted path must exist at exactly that
 * position, as filterFields() requires), or
 * when the command's schema lists it in `returns`. An empty response (no
 * rows) is never rejected: it cannot show which fields exist.
 */
export function validateFieldSelection(data, fields, { path, returns = [] } = {}) {
  if (!fields?.length) return;
  const { names, paths, empty } = collectKeys(data);
  const documented = new Set(returns);
  // With no rows there is nothing to compare against, and a schema `returns`
  // list may be incomplete, so an empty result never fails here.
  if (empty || names.size === 0) return;
  const candidates = [...new Set([...names, ...documented])].filter(name => !name.startsWith('_'));
  const fieldList = candidates.length > 40
    ? `Available fields (first 40 of ${candidates.length}): ${candidates.slice(0, 40).join(', ')}. Run without --fields to inspect the full response; see nansen schema for documented fields.`
    : `Available fields: ${candidates.join(', ')}`;
  const errors = [];
  for (const field of fields) {
    const known = field.includes('.')
      ? paths.has(field) || documented.has(field)
      : names.has(field) || documented.has(field);
    if (known) continue;
    const where = path ? ` from ${path}` : '';
    errors.push(fieldError('--fields', 'unknown_field', `Field '${field}' is not in the response${where}. ${fieldList}`));
  }
  if (errors.length) throw validationError(errors);
}

// ============= Filters =============

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Lowercase every EVM address (0x + 40 hex) inside a filters object. The API
 * stores EVM addresses lowercase, so a checksummed address in a filter
 * matched nothing and returned an empty success. Other address formats
 * (Solana, Tron, TON, ...) are case-sensitive and never match the pattern.
 */
export function normalizeFilterAddresses(value) {
  if (typeof value === 'string') return EVM_ADDRESS.test(value) ? value.toLowerCase() : value;
  if (Array.isArray(value)) return value.map(normalizeFilterAddresses);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeFilterAddresses(item)]));
  }
  return value;
}
