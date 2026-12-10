/**
 * API-1080 / API-1081: one validation path for research commands.
 *
 * Unit tests pin the wording (it mirrors the REST API's 422 messages) and the
 * suggestion algorithm (Python difflib, as used by the REST API and the MCP
 * server). The schema-wide tests run every research command through runCLI
 * against a request-capturing API, so a flag that the schema accepts but the
 * handler drops (the "--limit is ignored" class of bug) fails here.
 */

import { describe, it, expect } from 'vitest';
import { NansenAPI } from '../api.js';
import { runCLI, SCHEMA, API_ENDPOINTS, withDefaultChainMeta } from '../cli.js';
import { withDateRangeMeta } from '../query-options.js';
import {
  similarity,
  closestMatch,
  quotedList,
  normalizeFilterAddresses,
  resolveResearchCommand,
  validateResearchInput,
  validateFieldSelection,
  validateOutputOptions,
  RETIRED_CHAINS,
  supportedChains,
  isForeignChainOption,
} from '../input-validation.js';

const EVM = '0x28c6c06298d514db089934071355e5743bf21d60';
const EVM_MIXED = '0x28C6c06298d514Db089934071355E5743bf21d60';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const TX_HASH = `0x${'ab'.repeat(32)}`;

// ============= Helpers =============

function capture(error) {
  return {
    message: error.message,
    code: error.code,
    details: error.details,
  };
}

function check(path, args = {}, flags = {}) {
  const [command, ...subArgs] = path.split(' ');
  const resolved = resolveResearchCommand(SCHEMA, command, subArgs);
  try {
    validateResearchInput(resolved, { flags, options: args, endpoints: API_ENDPOINTS, chains: SCHEMA.chains });
    return null;
  } catch (error) {
    return capture(error);
  }
}

/** Every research leaf: [path words, leaf]. */
function researchLeaves() {
  const leaves = [];
  for (const [category, entry] of Object.entries(SCHEMA.commands.research.subcommands)) {
    if (entry.subcommands) {
      for (const [sub, leaf] of Object.entries(entry.subcommands)) leaves.push([['research', category, sub], leaf]);
    } else {
      leaves.push([['research', category], entry]);
    }
  }
  return leaves;
}

/** Sample values that pass local checks for each required option. */
function sampleValue(name, spec) {
  if (Array.isArray(spec.enum) && spec.enum.length) return String(spec.enum[0]);
  if (spec.format === 'date') return '2025-01-01';
  return {
    address: EVM,
    addresses: EVM,
    wallet: EVM,
    token: SOL_MINT,
    'token-address': SOL_MINT,
    symbol: 'BTC',
    'market-id': '12345',
    query: 'eth',
    'from-date': '2025-01-01',
    'to-date': '2025-01-02',
    'as-of-date': '2025-01-02',
    days: '7',
    'transaction-hash': TX_HASH,
  }[name] ?? 'x';
}

function requiredArgs(leaf, { evmToken = false, skip = [] } = {}) {
  const args = [];
  for (const [name, spec] of Object.entries(leaf.options || {})) {
    if (skip.includes(name)) continue;
    const needed = spec.required || (name === 'as-of-date' && leaf.options['as-of-ts']);
    if (!needed) continue;
    const token = evmToken && (name === 'token' || name === 'token-address');
    args.push(`--${name}`, token ? EVM : sampleValue(name, spec));
  }
  return args;
}

/** A value for an optional option that differs from its default. */
function probeValue(name, spec, leaf) {
  if (spec.type === 'boolean') return spec.default === true ? 'false' : 'true';
  if (name === 'chain' || name === 'chains') {
    const list = API_ENDPOINTS[leaf.endpoint]?.chains ?? spec.enum ?? ['base'];
    return ['base', 'ethereum'].find(chain => list.includes(chain) && chain !== spec.default) ?? list.find(chain => chain !== spec.default);
  }
  if (Array.isArray(spec.enum) && spec.enum.length) return String(spec.enum.find(value => String(value) !== String(spec.default)) ?? spec.enum[0]);
  if (spec.type === 'number' || spec.type === 'integer') {
    let value = (spec.minimum ?? 0) + 3;
    if (value === spec.default) value++;
    return String(spec.maximum !== undefined ? Math.min(value, spec.maximum) : value);
  }
  if (spec.format === 'date' || name === 'date') return '2025-02-03';
  if (spec.format === 'date-time') return '2025-02-03T00:00:00Z';
  if (spec.format === 'json') return name === 'filters' ? JSON.stringify({ probe_field: 1 }) : JSON.stringify([{ field: 'probe_field', direction: 'ASC' }]);
  return { address: EVM, addresses: EVM, wallet: EVM, token: SOL_MINT, 'token-address': SOL_MINT, 'transaction-hash': TX_HASH }[name] ?? 'probe-value';
}

// Options that change what the CLI does with the response, not the request.
const CLIENT_SIDE_OPTIONS = new Set([
  'research profiler counterparties-batch --file', // reads the addresses from a file instead of --addresses
  'research token transfers --enrich', // looks up labels for the returned addresses
]);

async function runCaptured(argv) {
  const calls = [];
  const outputs = [];
  let exitCode = null;
  class CaptureAPI extends NansenAPI {
    constructor() {
      super('test-key', 'https://api.nansen.ai', { retry: { maxRetries: 0 }, cache: { enabled: false } });
    }

    async request(endpoint, body = {}) {
      calls.push({ endpoint, body: JSON.parse(JSON.stringify(NansenAPI.cleanBody(body))) });
      return { data: [{ token_symbol: 'X', value_usd: 1 }] };
    }
  }
  const result = await runCLI(argv, {
    output: line => outputs.push(line),
    errorOutput: () => {},
    exit: code => { exitCode = code; },
    NansenAPIClass: CaptureAPI,
    isTTY: false,
  });
  const last = outputs.length ? outputs[outputs.length - 1] : null;
  let parsed = null;
  try { parsed = JSON.parse(last); } catch { /* not JSON */ }
  return { calls, result, exitCode, output: parsed };
}

describe('research historical-dex-trades ordering', () => {
  const args = [
    'research', 'historical-dex-trades', '--chain', 'ethereum', '--token', EVM,
    '--from-date', '2026-11-01', '--to-date', '2026-11-02',
  ];
  const orderBy = (direction, field = 'value_usd') => JSON.stringify([{ field, direction }]);

  it.each([
    ['--order-by', orderBy('SIDEWAYS'), `--order-by direction must be asc or desc, got "SIDEWAYS" (e.g. --order-by '[{"field":"value_usd","direction":"DESC"}]')`],
    ['--sort', 'value_usd:sideways', '--sort direction must be asc or desc, got "sideways" (e.g. --sort value_usd:desc)'],
    ['--order-by', orderBy('DESC', 42), `--order-by must be a JSON array of {"field", "direction"} objects, e.g. --order-by '[{"field":"value_usd","direction":"DESC"}]'`],
  ])('rejects %s %s before sending a request', async (flag, value, message) => {
    const { calls, exitCode, output } = await runCaptured([...args, flag, value]);
    expect(exitCode).toBe(1);
    expect(output).toMatchObject({ success: false, code: 'INVALID_PARAMS', error: message });
    expect(calls).toEqual([]);
  });

  it.each([['ASC', 'ASC'], ['DESC', 'DESC'], ['asc', 'ASC'], [' DeSc ', 'DESC'], ['', 'DESC'], ['  ', 'DESC']])(
    'sends direction %j as %s for both input forms', async (value, direction) => {
      for (const ordering of [['--order-by', orderBy(value)], ['--sort', `value_usd:${value}`]]) {
        const { calls, output } = await runCaptured([...args, ...ordering]);
        expect(output?.success).not.toBe(false);
        expect(calls).toHaveLength(1);
        expect(calls[0].body.order_by).toEqual([{ field: 'value_usd', direction }]);
      }
    },
  );
});

// ============= Suggestions =============

describe('similarity / closestMatch (difflib parity)', () => {
  it.each([
    ['timefrme', 'timeframe', 0.9411764705882353],
    ['bitcoin', 'ton', 0.6],
    ['abc', 'xyz', 0],
    ['', '', 1],
  ])('ratio(%s, %s) = %f', (a, b, expected) => {
    expect(similarity(a, b)).toBeCloseTo(expected, 12);
  });

  it('suggests the closest candidate above the cutoff', () => {
    expect(closestMatch('timefrme', ['chain', 'timeframe', 'token'])).toBe('timeframe');
    expect(closestMatch('scrrener', ['screener', 'info'])).toBe('screener');
    expect(closestMatch('TimeFrame', ['timeframe'])).toBe('timeframe');
  });

  it('scores like get_close_matches (candidate first, then the word)', () => {
    // SequenceMatcher(None, 'chain', 'cnani').ratio() is 0.6; the reverse is 0.4.
    expect(closestMatch('cnani', ['chain'])).toBe('chain');
  });

  it('returns null when nothing is close', () => {
    expect(closestMatch('turbo', ['chain', 'timeframe', 'token'])).toBeNull();
  });

  it('formats lists like the REST API', () => {
    expect(quotedList(['json'])).toBe("'json'");
    expect(quotedList(['json', 'csv'])).toBe("'json' or 'csv'");
    expect(quotedList(['a', 'b', 'c'])).toBe("'a', 'b' or 'c'");
  });
});

// ============= Command resolution =============

describe('resolveResearchCommand', () => {
  it('resolves research, deprecated top-level and perp analytics paths', () => {
    expect(resolveResearchCommand(SCHEMA, 'research', ['token', 'info']).path).toBe('nansen research token info');
    expect(resolveResearchCommand(SCHEMA, 'research', ['tgm', 'info']).path).toBe('nansen research token info');
    expect(resolveResearchCommand(SCHEMA, 'token', ['info']).path).toBe('nansen token info');
    expect(resolveResearchCommand(SCHEMA, 'perp', ['screener']).path).toBe('nansen perp screener');
    expect(resolveResearchCommand(SCHEMA, 'research', ['historical-dex-trades']).path).toBe('nansen research historical-dex-trades');
    expect(resolveResearchCommand(SCHEMA, 'research', ['portfolio', 'defi-holdings']).path).toBe('nansen research portfolio defi');
  });

  it('skips help and non-research commands', () => {
    expect(resolveResearchCommand(SCHEMA, 'research', [])).toBeNull();
    expect(resolveResearchCommand(SCHEMA, 'research', ['token'])).toBeNull();
    expect(resolveResearchCommand(SCHEMA, 'research', ['token', 'help'])).toBeNull();
    expect(resolveResearchCommand(SCHEMA, 'perp', ['order'])).toBeNull();
    expect(resolveResearchCommand(SCHEMA, 'wallet', ['list'])).toBeNull();
  });

  it('rejects a trailing help on a subcommand if it ever reaches validation', () => {
    // cli.js turns `<sub> help` into --help first. Anything that skips that
    // step must fail here, not send the request.
    expect(resolveResearchCommand(SCHEMA, 'token', ['screener', 'help']).positional).toEqual(['help']);
    const error = check('token screener help', { chain: 'solana' });
    expect(error.code).toBe('INVALID_PARAMS');
    expect(error.message).toContain('For help, run: nansen token screener --help.');
  });

  it('leaves the removed points category to its handler although the schema omits it', () => {
    expect(SCHEMA.commands.research.subcommands.points).toBeUndefined();
    expect(resolveResearchCommand(SCHEMA, 'research', ['points', 'leaderboard'])).toBeNull();
    expect(resolveResearchCommand(SCHEMA, 'research', ['points'])).toBeNull();
  });

  it('rejects a subcommand typo with the closest match', () => {
    expect(() => resolveResearchCommand(SCHEMA, 'research', ['token', 'scrrener'])).toThrow(
      expect.objectContaining({
        code: 'UNKNOWN_COMMAND',
        message: expect.stringMatching(/^Unknown token subcommand: scrrener\. Did you mean 'screener'\? Available: /),
      }),
    );
    expect(() => resolveResearchCommand(SCHEMA, 'research', ['tokn', 'screener'])).toThrow(
      expect.objectContaining({ code: 'UNKNOWN_COMMAND', details: expect.objectContaining({ suggestion: 'token' }) }),
    );
  });
});

// ============= Option validation =============

describe('validateResearchInput', () => {
  it('rejects an unknown option, suggests the closest one and lists the valid options', () => {
    const error = check('research token info', { token: SOL_MINT, timefrme: '30d' });
    expect(error).toEqual({
      message: "Option '--timefrme' is not recognized by nansen research token info. Did you mean '--timeframe'? Command-specific options: --chain, --token, --timeframe. Common options also apply; see: nansen schema.",
      code: 'INVALID_PARAMS',
      details: {
        param: '--timefrme',
        errors: [{
          field: '--timefrme',
          message: "Option '--timefrme' is not recognized by nansen research token info. Did you mean '--timeframe'? Command-specific options: --chain, --token, --timeframe. Common options also apply; see: nansen schema.",
          code: 'unknown_field',
        }],
      },
    });
  });

  it.each([
    ['an alias, as its schema name', 'research token info', { token: SOL_MINT, 'token-adress': SOL_MINT }, 'token-adress', '--token'],
    ['a common option', 'research token info', { token: SOL_MINT, prety: '1' }, 'prety', '--pretty'],
    ['a pagination option on a paginated command', 'research profiler balance', { address: EVM, limt: '5' }, 'limt', '--limit'],
  ])('suggests %s', (_, path, options, raw, suggestion) => {
    const error = check(path, options);
    expect(error.details.errors[0].message).toContain(`Option '--${raw}' is not recognized by nansen ${path}. Did you mean '${suggestion}'? Command-specific options:`);
  });

  it('does not suggest a pagination option the command rejects', () => {
    expect(check('research token info', { token: SOL_MINT, limt: '5' }).message).not.toContain('Did you mean');
  });

  it('keeps the --days hint instead of a suggestion', () => {
    const { message } = check('research token info', { token: SOL_MINT, days: '7' });
    expect(message).toContain('Use --timeframe instead');
    expect(message).not.toContain('Did you mean');
  });

  it('lists the valid options for an invented name (--turbo)', () => {
    const error = check('research token info', { token: SOL_MINT }, { turbo: true });
    expect(error.message).toBe("Option '--turbo' is not recognized by nansen research token info. Command-specific options: --chain, --token, --timeframe. Common options also apply; see: nansen schema.");
  });

  it('rejects an unknown short flag', () => {
    expect(check('research token info', { token: SOL_MINT }, { x: true }).details.param).toBe('-x');
  });

  it('keeps common options valid alongside a command-specific option list', () => {
    const options = {
      token: SOL_MINT, retries: '2', 'cache-ttl': '60', 'x402-payment-signature': 'test-signature',
    };
    const flags = { cache: true, 'no-cache': true, debug: true, stream: true };
    expect(check('research token info', options, flags)).toBeNull();
    const error = check('research token info', options, { ...flags, turbo: true });
    expect(error.details.errors).toHaveLength(1);
    expect(error.message).toBe("Option '--turbo' is not recognized by nansen research token info. Command-specific options: --chain, --token, --timeframe. Common options also apply; see: nansen schema.");
  });

  it('lists all pagination controls only when the command supports them', () => {
    const paginated = check('research profiler balance', { address: EVM }, { turbo: true });
    const unpaginated = check('research token info', { token: SOL_MINT }, { turbo: true });
    for (const option of ['--limit', '--page', '--paginate', '--all', '--max-pages']) {
      expect(paginated.message).toContain(option);
      expect(unpaginated.message).not.toContain(option);
    }
  });

  it.each([
    ['research profiler balance', { address: EVM, limit: '4' }, null],
    ['research token ohlcv', { token: SOL_MINT, limit: '4' }, "Option '--limit' is not supported by nansen research token ohlcv: this endpoint does not paginate."],
    ['research profiler perp-positions', { address: EVM, page: '2' }, "Option '--page' is not supported by nansen research profiler perp-positions: this endpoint does not paginate."],
    ['research smart-money holdings', { token: EVM }, null],
  ])('%s with %j: flags the command used to ignore', (path, args, message) => {
    const error = check(path, args);
    if (message === null) expect(error).toBeNull();
    else expect(error.message).toBe(message);
  });

  it('rejects a paginate flag on an endpoint without pagination', () => {
    expect(check('research token ohlcv', { token: SOL_MINT }, { paginate: true }).details.param).toBe('--paginate');
  });

  it('reports a missing required option locally (with the alternative)', () => {
    expect(check('research profiler balance', { chain: 'ethereum' })).toMatchObject({
      message: "Required option '--address' is missing (or pass --entity).",
      code: 'MISSING_PARAM',
      details: { param: '--address', errors: [{ field: '--address', code: 'missing_field' }] },
    });
    expect(check('research profiler balance', { entity: 'Binance' })).toBeNull();
    expect(check('research profiler balance', { 'entity-name': 'Binance' })).toBeNull();
    expect(check('research token info', {}).message).toBe("Required option '--token' is missing.");
    expect(check('research token info', { 'token-address': SOL_MINT })).toBeNull();
  });

  it('accepts a positional query for search', () => {
    const resolved = resolveResearchCommand(SCHEMA, 'search', ['bitcoin']);
    expect(() => validateResearchInput(resolved, { options: {}, endpoints: API_ENDPOINTS })).not.toThrow();
  });

  it.each([
    [{ chain: '' }, "Option '--chain' requires a value."],
    [{}, "Option '--chain' requires a value.", { chain: true }],
  ])('rejects a blank value %j', (args, message, flags = {}) => {
    expect(check('research token info', { token: SOL_MINT, ...args }, flags)).toMatchObject({
      message,
      code: 'MISSING_PARAM',
    });
  });

  it.each([
    ['research smart-money netflow', { page: '0' }, "Value for '--page' is out of the allowed range (must be at least 1); received: 0"],
    ['research smart-money netflow', { limit: 'ten' }, "Option '--limit' must be a whole number; received: ten"],
    ['research historical-dex-trades', { 'token-address': SOL_MINT, 'from-date': '2024-13-45', 'to-date': '2024-01-02' }, "Invalid date '2024-13-45' for --from-date. Expected YYYY-MM-DD or an ISO 8601 time such as 2025-01-01T00:00:00Z."],
    ['research token flows', { token: SOL_MINT, label: 'smart-mony' }, "Invalid value 'smart-mony' for --label. Did you mean 'smart_money'? Valid options are: 'top_100_holders', 'smart_money', 'public_figure', 'whale' or 'exchange'"],
  ])('%s %j: invalid value', (path, args, message) => {
    expect(check(path, args)?.message).toBe(message);
  });

  it('rejects inherited object properties as subcommands', () => {
    expect(() => resolveResearchCommand(SCHEMA, 'research', ['token', 'toString'])).toThrow(expect.objectContaining({ code: 'UNKNOWN_COMMAND' }));
    expect(() => resolveResearchCommand(SCHEMA, 'research', ['constructor'])).toThrow(expect.objectContaining({ code: 'UNKNOWN_COMMAND' }));
  });

  it('accepts every flag the token handlers apply to filters', () => {
    for (const sub of ['who-bought-sold', 'pnl', 'transfers', 'jup-dca']) {
      expect(check(`research token ${sub}`, { token: SOL_MINT }, { 'smart-money': true }), sub).toBeNull();
    }
    for (const sub of ['perp-positions', 'perp-trades', 'perp-pnl-leaderboard']) {
      expect(check(`research token ${sub}`, { symbol: 'BTC' }, { 'smart-money': true }), sub).toBeNull();
    }
    expect(check('research token screener', {}, { 'include-stablecoins': true })).toBeNull();
  });

  it('renames an alias to its option name for the handler', () => {
    const options = { 'token-address': SOL_MINT };
    expect(check('research token info', options)).toBeNull();
    expect(options).toEqual({ token: SOL_MINT });
    const ohlcv = { token: SOL_MINT, timeframe: '1h' };
    expect(check('research token ohlcv', ohlcv)).toBeNull();
    expect(ohlcv).toEqual({ token: SOL_MINT, interval: '1h' });
  });

  it('rejects one input given under two names', () => {
    const error = check('research token info', { token: SOL_MINT, 'token-address': SOL_MINT });
    expect(error.details.errors).toEqual([expect.objectContaining({
      field: '--token',
      code: 'invalid_field_value',
      message: "Options '--token' and '--token-address' are the same input (--token); pass one.",
    })]);
    expect(check('research token perp-trades', { 'token-symbol': 'BTC', coin: 'BTC' }).details.errors[0].message)
      .toMatch(/'--token-symbol' and '--coin' are the same input \(--symbol\)/);
  });

  it.each(['research token screener', 'research token info', 'research token flow-intelligence'])('points %s --days at --timeframe', path => {
    const args = path === 'research token screener' ? { days: '7' } : { token: SOL_MINT, days: '7' };
    const error = check(path, args);
    expect(error.details.errors[0]).toMatchObject({ field: '--days', code: 'unknown_field' });
    expect(error.details.errors[0].message).toContain('Use --timeframe instead (for example --timeframe 7d)');
  });

  it('does not add the --timeframe hint where --days is not the issue', () => {
    expect(check('research token screener', { turbo: '1' }).message).not.toContain('Use --timeframe');
  });

  it('rejects a JSON value for a plain option instead of dropping it', () => {
    expect(check('research token info', { token: SOL_MINT, timeframe: {} })).toMatchObject({
      message: "Option '--timeframe' must be a string, not JSON; received: {}",
      code: 'INVALID_PARAMS',
    });
    expect(check('research token info', { token: [SOL_MINT, SOL_MINT] }).message).toBe("Option '--token' may only be given once");
    expect(check('research smart-money netflow', { labels: ['Fund', '30D Smart Trader'] })).toBeNull();
    // JSON arrays are values, not repeats.
    expect(check('research smart-money netflow', { 'order-by': [{ field: 'value_usd', direction: 'DESC' }] })).toBeNull();
    expect(check('research profiler compare', { addresses: [EVM, EVM_MIXED] })).toBeNull();
    expect(check('research profiler counterparties-batch', { addresses: [EVM] })).toBeNull();
  });

  it('accepts ISO times where the API takes a date range', () => {
    expect(check('research historical-dex-trades', { 'token-address': SOL_MINT, 'from-date': '2026-01-01T12:00:00Z', 'to-date': '2026-01-02' })).toBeNull();
    expect(check('research historical-dex-trades', { 'token-address': SOL_MINT, 'from-date': '2026-01-01T25:00:00Z', 'to-date': '2026-01-02' })?.details.param).toBe('--from-date');
    expect(check('research historical-top-holders', { 'token-address': SOL_MINT, 'as-of-date': '2026-01-01T12:00:00Z' })?.details.param).toBe('--as-of-date');
  });

  it('accepts the 4h historical OHLCV timeframe', () => {
    expect(check('research historical-token-ohlcv', { 'token-address': SOL_MINT, 'from-date': '2026-01-01', 'as-of-date': '2026-01-02', timeframe: '4h' })).toBeNull();
  });

  it('collects every error, led by the first (like the REST errors list)', () => {
    const error = check('research token info', { timefrme: '1d', chain: 'etherium' });
    expect(error.details.errors.map(e => e.code)).toEqual(['unknown_field', 'missing_field', 'invalid_field_value']);
    expect(error.message).toMatch(/\(2 more errors in details\.errors\)$/);
  });

  describe('chains', () => {
    // RETIRED_CHAINS: retired and gone from every endpoint in the API spec
    // (mantra and citrea stay wherever the spec lists them).

    it('lists no retired chain', () => {
      expect(SCHEMA.chains.filter(chain => RETIRED_CHAINS.includes(chain))).toEqual([]);
      const listed = Object.entries(API_ENDPOINTS)
        .flatMap(([endpoint, { chains = [] }]) => chains.filter(c => RETIRED_CHAINS.includes(c)).map(c => `${endpoint} ${c}`));
      expect(listed).toEqual([]);
    });

    // The global list is hand-written; the endpoint lists come from the API
    // spec. A chain the API stops serving everywhere fails here after
    // `npm run endpoints:sync`, so it is removed from the global list too.
    it('advertises only chains that some endpoint serves', () => {
      const served = new Set(Object.values(API_ENDPOINTS).flatMap(({ chains = [] }) => chains));
      expect(SCHEMA.chains.filter(chain => !served.has(chain))).toEqual([]);
    });

    it.each(RETIRED_CHAINS)('rejects the retired chain %s locally, in --chain and --chains', chain => {
      const single = check('research token holders', { token: SOL_MINT, chain });
      expect(single.details.errors).toEqual([expect.objectContaining({ field: '--chain', code: 'invalid_field_value' })]);
      const list = check('research smart-money netflow', { chains: `ethereum,${chain}` });
      expect(list.details.errors).toEqual([expect.objectContaining({ field: '--chains', code: 'invalid_field_value' })]);
    });

    it('says ton was retired instead of suggesting tron', () => {
      const error = check('research profiler counterparties-batch', { addresses: 'EQAbcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ', chain: 'ton' });
      expect(error.message).toMatch(/^Chain 'ton' is not supported by nansen research profiler counterparties-batch\. Nansen retired this chain\. Supported chains: /);
      expect(error.message).not.toContain('Did you mean');
      expect(error.details.errors).toEqual([expect.objectContaining({ field: '--chain', code: 'invalid_field_value' })]);
    });

    it('treats a retired chain the same in any case and through --chains', () => {
      const single = check('research token holders', { token: SOL_MINT, chain: 'TON' });
      expect(single.message).toMatch(/^Chain 'TON' is not supported .*\. Nansen retired this chain\. Supported/);
      const list = check('research smart-money netflow', { chains: 'ethereum,ton' });
      expect(list.message).toContain("Chain 'ton' is not supported by nansen research smart-money netflow. Nansen retired this chain.");
      expect(list.message).not.toContain('Did you mean');
    });

    // Every research command with a chain option, every retired chain: no
    // "Did you mean" (ton would suggest tron), and the retired note.
    it('never suggests a live chain for a retired one', () => {
      const wrong = [];
      for (const [path, leaf] of researchLeaves()) {
        for (const option of ['chain', 'chains']) {
          if (!leaf.options?.[option] || !supportedChains(leaf, option, API_ENDPOINTS)) continue;
          for (const chain of RETIRED_CHAINS) {
            const error = check(path.join(' '), { [option]: chain });
            const message = error?.details.errors.find(e => e.field === `--${option}`)?.message ?? '';
            if (message.includes('Did you mean') || !message.includes('Nansen retired this chain.')) {
              wrong.push(`${path.join(' ')} --${option} ${chain}: ${message.slice(0, 120) || 'no chain error'}`);
            }
          }
        }
      }
      expect(wrong).toEqual([]);
    });

    it('still suggests tron for a typo of it', () => {
      expect(check('research token holders', { token: SOL_MINT, chain: 'tronn' }).message).toContain("Did you mean 'tron'?");
    });

    it('rejects a chain the endpoint does not accept, with the supported list', () => {
      const error = check('research token flow-intelligence', { token: '1111111111111111111114oLvT2', chain: 'bitcoin' });
      expect(error.message).toMatch(/^Chain 'bitcoin' is not supported by nansen research token flow-intelligence\. Supported chains: arbitrum, /);
      expect(error.message).not.toContain('Did you mean');
      expect(error.details.errors[0]).toMatchObject({ field: '--chain', code: 'invalid_field_value' });
    });

    it('accepts bitcoin where the endpoint supports it', () => {
      expect(check('research token holders', { token: '1111111111111111111114oLvT2', chain: 'bitcoin' })).toBeNull();
    });

    it('suggests a typo', () => {
      expect(check('research smart-money netflow', { chain: 'etherium' }).message).toContain("Did you mean 'ethereum'?");
    });

    it('accepts and normalises the REST API aliases and case', () => {
      const options = { chain: 'BSC' };
      expect(check('research smart-money netflow', options)).toBeNull();
      const resolved = resolveResearchCommand(SCHEMA, 'research', ['smart-money', 'netflow']);
      const mutable = { chain: 'ETH', chains: 'sol,Base' };
      validateResearchInput(resolved, { options: mutable, endpoints: API_ENDPOINTS, chains: SCHEMA.chains });
      expect(mutable).toEqual({ chain: 'ethereum', chains: ['solana', 'base'] });
    });

    it('turns --chains into an array however it was given', () => {
      const resolved = resolveResearchCommand(SCHEMA, 'research', ['token', 'screener']);
      for (const chains of ['eth, SOL', ['eth', 'SOL'], ['eth,sol'], ['ETH', 'base,sol']]) {
        const mutable = { chains };
        validateResearchInput(resolved, { options: mutable, endpoints: API_ENDPOINTS, chains: SCHEMA.chains });
        expect(mutable.chains).toEqual(Array.isArray(chains) && chains.length === 2 && chains[1].includes(',') ? ['ethereum', 'base', 'solana'] : ['ethereum', 'solana']);
      }
    });

    it('rejects a list option with no items', () => {
      for (const chains of [',', ' , ', [',']]) {
        const error = check('research token screener', { chains });
        expect(error.details.errors[0]).toMatchObject({ field: '--chains', code: 'missing_field' });
      }
    });

    it('takes the chain list from the API spec over a hand-written enum', () => {
      expect(check('research transaction-with-token-transfer-lookup', { 'transaction-hash': TX_HASH, chain: 'arc' })).toBeNull();
    });

    it('checks every entry of --chains', () => {
      const error = check('research smart-money netflow', { chains: 'ethereum,notachain' });
      expect(error.details.errors).toHaveLength(1);
      expect(error.message).toMatch(/^Chain 'notachain' is not supported/);
    });

    it('accepts bsc for batch counterparties', () => {
      expect(check('research profiler counterparties-batch', { addresses: EVM, chain: 'bsc' })).toBeNull();
    });
  });
});

describe('validateOutputOptions', () => {
  it('rejects --format xml', () => {
    expect(() => validateOutputOptions({ options: { format: 'xml' } })).toThrow("Invalid value 'xml' for --format. Valid options are: 'json' or 'csv'");
    expect(() => validateOutputOptions({ options: { format: 'jsn' } })).toThrow("Did you mean 'json'?");
    expect(() => validateOutputOptions({ flags: { format: true } })).toThrow("Option '--format' requires a value.");
    expect(() => validateOutputOptions({ options: { format: 'csv' } })).not.toThrow();
  });

  it('rejects a blank or repeated --fields', () => {
    expect(() => validateOutputOptions({ flags: { fields: true } })).toThrow("Option '--fields' requires a value.");
    expect(() => validateOutputOptions({ options: { fields: '' } })).toThrow("Option '--fields' requires a value.");
    expect(() => validateOutputOptions({ options: { fields: ' , ' } })).toThrow("Option '--fields' requires a value.");
    expect(() => validateOutputOptions({ options: { fields: ['id', 'name'] } })).toThrow("Option '--fields' takes one comma-separated list.");
    expect(() => validateOutputOptions({ options: { fields: 'id, name' } })).not.toThrow();
  });
});

describe('validateFieldSelection', () => {
  const data = { data: [{ token_symbol: 'X', value_usd: 1, token: { address: 'a' } }], pagination: { page: 1 } };

  it('accepts names present at any depth, dotted paths and documented returns', () => {
    expect(() => validateFieldSelection(data, ['token_symbol', 'address', 'data.token.address', 'pagination'])).not.toThrow();
    expect(() => validateFieldSelection({ data: [{ a: 1 }] }, ['price_usd'], { returns: ['price_usd'] })).not.toThrow();
  });

  it('rejects a dotted path that does not exist at that position', () => {
    expect(() => validateFieldSelection({ data: [{ token_symbol: 'ETH' }] }, ['results.token_symbol'])).toThrow(
      "Field 'results.token_symbol' is not in the response. Available fields: data, token_symbol",
    );
    expect(() => validateFieldSelection({ data: [{ token_symbol: 'ETH' }] }, ['data.token_symbol'])).not.toThrow();
  });

  it('finds a field that only a late row carries', () => {
    const rows = Array.from({ length: 500 }, (_, i) => (i === 499 ? { id: i, rare: true } : { id: i }));
    expect(() => validateFieldSelection({ data: rows }, ['rare'])).not.toThrow();
  });

  it('rejects a name that matches nothing, with the field list', () => {
    expect(() => validateFieldSelection(data, ['token_symbl'], { path: 'nansen research token screener' })).toThrow(
      expect.objectContaining({
        code: 'INVALID_PARAMS',
        message: "Field 'token_symbl' is not in the response from nansen research token screener. Available fields: data, token_symbol, value_usd, token, address, pagination, page",
      }),
    );
  });

  it('does not guess when the response has no rows', () => {
    expect(() => validateFieldSelection({}, ['anything'])).not.toThrow();
    expect(() => validateFieldSelection({ data: [], pagination: { page: 1 } }, ['address'], { returns: ['name'] })).not.toThrow();
  });

  it.each([40, 41])('labels a field list as partial only above 40 candidates (%i)', count => {
    const names = Array.from({ length: count }, (_, index) => `field_${index}`);
    const response = Object.fromEntries(names.map(name => [name, 1]));
    const listing = count > 40
      ? `Available fields (first 40 of 41): ${names.slice(0, 40).join(', ')}. Run without --fields to inspect the full response; see nansen schema for documented fields.`
      : `Available fields: ${names.join(', ')}`;
    expect(() => validateFieldSelection(response, ['unknown'])).toThrow(
      `Field 'unknown' is not in the response. ${listing}`,
    );
    // The display limit must not limit which fields can be selected.
    expect(() => validateFieldSelection(response, [names.at(-1)])).not.toThrow();
  });

  it('counts documented fields in the partial list and points to the schema', () => {
    const response = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field_${i}`, 1]));
    expect(() => validateFieldSelection(response, ['unknown'], { returns: ['documented_field'] })).toThrow(
      /Available fields \(first 40 of 41\): .*see nansen schema for documented fields\./,
    );
    expect(() => validateFieldSelection(response, ['documented_field'], { returns: ['documented_field'] })).not.toThrow();
  });
});

describe('normalizeFilterAddresses', () => {
  it('lowercases EVM addresses at any depth and leaves other values alone', () => {
    expect(normalizeFilterAddresses({
      token_address: EVM_MIXED,
      nested: { list: [EVM_MIXED, SOL_MINT] },
      label: 'Fund',
      amount: 5,
    })).toEqual({
      token_address: EVM,
      nested: { list: [EVM, SOL_MINT] },
      label: 'Fund',
      amount: 5,
    });
  });
});

// ============= Every research command =============

describe('schema-wide checks', () => {
  const leaves = researchLeaves();

  it('only marks list options on endpoints that have the matching request field', () => {
    const problems = [];
    for (const [words, leaf] of leaves) {
      const fields = API_ENDPOINTS[leaf.endpoint]?.fields;
      if (!fields) continue;
      const name = words.join(' ');
      if (leaf.options?.filters && !fields.includes('filters')) problems.push(`${name}: --filters but no filters field`);
      if (leaf.options?.sort && !fields.includes('order_by')) problems.push(`${name}: --sort but no order_by field`);
      if (leaf.pagination !== false && !fields.includes('pagination')) problems.push(`${name}: pagination allowed but no pagination field`);
    }
    expect(problems).toEqual([]);
  });

  // Every option the schema accepts must reach the request, and only through
  // fields the endpoint has (src/api-endpoints.json). An option that the
  // handler drops, or sends under a field the API does not know (which it
  // rejects with a 422), fails here.
  it.each(leaves.filter(([, leaf]) => leaf.endpoint && API_ENDPOINTS[leaf.endpoint]?.fields).flatMap(([words, leaf]) => Object.entries(leaf.options || {})
    .filter(([name, spec]) => !spec.required && !(name === 'as-of-date' && leaf.options['as-of-ts']))
    .map(([name, spec]) => [`${words.join(' ')} --${name}`, words, leaf, name, spec])))('%s is sent through a field the endpoint has', async (label, words, leaf, name, spec) => {
    const chainProbe = name === 'chain' || name === 'chains';
    const required = requiredArgs(leaf, { evmToken: chainProbe, skip: name === 'as-of-ts' ? ['as-of-date'] : [] });
    const baseline = await runCaptured([...words, ...required]);
    const probe = await runCaptured([...words, ...required, `--${name}`, probeValue(name, spec, leaf)]);
    expect(probe.exitCode, JSON.stringify(probe.output)).toBeNull();
    const fields = API_ENDPOINTS[leaf.endpoint].fields;
    const unknown = probe.calls.filter(call => call.endpoint === leaf.endpoint).flatMap(call => Object.keys(call.body).filter(key => !fields.includes(key)));
    expect(unknown, `${label} sends fields the endpoint does not have`).toEqual([]);
    if (!CLIENT_SIDE_OPTIONS.has(label)) {
      expect(JSON.stringify(probe.calls), `${label} is accepted but not sent`).not.toBe(JSON.stringify(baseline.calls));
    }
  });

  // Every research command with --chain needs a chain list to check against:
  // its endpoint's, the endpoints a composite command lists, or an enum.
  it('knows the chains of every research command with --chain', () => {
    // The general search takes any chain name as free text.
    const freeText = new Set(['/api/v1/search/general']);
    const missing = leaves
      .filter(([, leaf]) => (leaf.options?.chain || leaf.options?.chains) && !leaf.options?.chain?.enum && !leaf.options?.chains?.enum)
      // Another data source's chain list (project financials) is sent as given.
      .filter(([, leaf]) => !isForeignChainOption(leaf, leaf.options.chain ? 'chain' : 'chains'))
      .filter(([, leaf]) => !freeText.has(leaf.endpoint) && !supportedChains(leaf, leaf.options.chain ? 'chain' : 'chains', API_ENDPOINTS)?.length)
      .map(([words]) => words.join(' '));
    expect(missing).toEqual([]);
  });

  it('lists only known endpoints for composite commands', () => {
    const listed = leaves.flatMap(([words, leaf]) => [
      ...(leaf.endpoints || []),
      ...Object.values(leaf.options || {}).flatMap(spec => Object.values(spec.endpoints || {})),
    ].map(path => [words.join(' '), path]));
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter(([, path]) => !API_ENDPOINTS[path]?.chains?.length)).toEqual([]);
  });

  it('documents supportedChains in `nansen schema`', () => {
    expect(SCHEMA.commands.research.subcommands.token.subcommands['flow-intelligence'].supportedChains).not.toContain('bitcoin');
    expect(SCHEMA.commands.research.subcommands.token.subcommands.holders.supportedChains).toContain('bitcoin');
  });

  // An alias is only a schema entry: validation renames it to the option's
  // name, so it must send exactly what the canonical name sends.
  const aliasCases = leaves.filter(([, leaf]) => leaf.endpoint).flatMap(([words, leaf]) => Object.entries(leaf.options || {})
    .flatMap(([name, spec]) => (spec.aliases || []).map(alias => [`${words.join(' ')} --${alias}`, words, leaf, name, spec, alias])));

  it('has aliases to check, including every canonical rename', () => {
    const labels = aliasCases.map(([label]) => label);
    for (const label of [
      'research chain-rank --timeframe-days',
      'research smart-money-pnl-leaderboard --timeframe-days',
      'research historical-token-screener --timeframe-days',
      'research token ohlcv --timeframe',
      'research historical-token-ohlcv --timeframe',
      'research historical-dex-trades --token-address',
      'research smart-money holdings --token-address',
      'research token perp-trades --coin',
      'research position-intelligence --coin',
    ]) expect(labels).toContain(label);
  });

  it.each(aliasCases)('%s sends the same request as its canonical name', async (_label, words, leaf, name, spec, alias) => {
    const required = requiredArgs(leaf, { skip: [name] });
    const value = spec.required ? sampleValue(name, spec) : probeValue(name, spec, leaf);
    const canonical = await runCaptured([...words, ...required, `--${name}`, value]);
    const aliased = await runCaptured([...words, ...required, `--${alias}`, value]);
    expect(canonical.exitCode, JSON.stringify(canonical.output)).toBeNull();
    expect(aliased.exitCode, JSON.stringify(aliased.output)).toBeNull();
    expect(aliased.calls.length).toBeGreaterThan(0);
    expect(aliased.calls).toEqual(canonical.calls);
  });

  const runnable = leaves.filter(([, leaf]) => leaf.endpoint);

  it.each(runnable.map(([words, leaf]) => [words.join(' '), words, leaf]))('%s runs with its required options and sends what it accepts', async (_name, words, leaf) => {
    const args = [...words, ...requiredArgs(leaf)];
    const probeFilters = leaf.options?.filters ? ['--filters', JSON.stringify({ probe_address: EVM_MIXED })] : [];
    const probeSort = leaf.options?.sort ? ['--sort', 'probe_field:asc'] : [];
    const probePages = leaf.pagination !== false ? ['--limit', '7', '--page', '2'] : [];
    const { calls, exitCode, output } = await runCaptured([...args, ...probeFilters, ...probeSort, ...probePages]);

    expect(exitCode, JSON.stringify(output)).toBeNull();
    const call = calls.find(c => c.endpoint === leaf.endpoint);
    expect(call, `no request to ${leaf.endpoint}`).toBeDefined();
    if (probeFilters.length) expect(call.body.filters?.probe_address).toBe(EVM);
    if (probeSort.length) expect(call.body.order_by).toEqual([{ field: 'probe_field', direction: 'ASC' }]);
    if (probePages.length && words.join(' ') !== 'research token screener') {
      expect(call.body.pagination).toEqual({ page: 2, per_page: 7 });
    }
  });

  // The request field is a list; a "a,b" string is rejected or misread by the API.
  const withChains = runnable.filter(([, leaf]) => leaf.options?.chains);

  it('has research commands with --chains to check', () => {
    expect(withChains.map(([words]) => words.join(' '))).toContain('research token screener');
  });

  it.each(withChains.flatMap(([words, leaf]) => {
    const [first, second] = supportedChainList(leaf) ?? ['ethereum', 'solana'];
    return [
      ['comma-separated', ['--chains', `${first},${second}`]],
      ['repeated', ['--chains', first, '--chains', second]],
      ['JSON array', ['--chains', JSON.stringify([first, second])]],
    ].map(([form, chainArgs]) => [words.join(' '), form, words, leaf, chainArgs, [first, second]]);
  }))('%s sends --chains (%s) as an array', async (_name, _form, words, leaf, chainArgs, expected) => {
    const { calls, exitCode, output } = await runCaptured([...words, ...requiredArgs(leaf), ...chainArgs]);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    const call = calls.find(c => c.endpoint === leaf.endpoint);
    expect(call, `no request to ${leaf.endpoint}`).toBeDefined();
    expect(call.body.chains).toEqual(expected);
  });

  it.each(runnable
    .filter(([, leaf]) => supportedChainList(leaf))
    .map(([words, leaf]) => [words.join(' '), words, leaf]))('%s rejects an unsupported chain before any request', async (_name, words, leaf) => {
    const option = leaf.options.chain ? 'chain' : 'chains';
    const { calls, exitCode, output } = await runCaptured([...words, ...requiredArgs(leaf), `--${option}`, 'notachain']);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({ success: false, code: 'INVALID_PARAMS', details: { param: `--${option}` } });
  });

  // `--help` and `nansen schema` show the schema's chain default, while the
  // handler picks the chain it sends. Without --chain they must be the same
  // chain, and the response must name it in `_meta.defaults.chain`.
  // Composite leaves (profiler batch, trace, compare) have no single endpoint:
  // check the first request they make.
  it.each(leaves
    .filter(([, leaf]) => leaf.options?.chain)
    .map(([words, leaf]) => [words.join(' '), words, leaf]))('%s sends its schema chain default when --chain is left out', async (_name, words, leaf) => {
    // compare needs two addresses.
    const args = requiredArgs(leaf).map(arg => (arg === EVM && leaf.options.addresses?.required ? `${EVM},0xd8da6bf26964af9d7eed9e03e53415d37aa96045` : arg));
    const { calls, exitCode, output } = await runCaptured([...words, ...args]);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    const call = leaf.endpoint ? calls.find(c => c.endpoint === leaf.endpoint) : calls[0];
    expect(call, `no request to ${leaf.endpoint ?? 'any endpoint'}`).toBeDefined();
    const sent = call.body.chain ?? call.body.chains ?? call.body.parameters?.chain;
    const documented = leaf.options.chain.default;
    expect(sent === undefined ? undefined : [].concat(sent), 'schema chain default differs from the chain sent').toEqual(documented === undefined ? undefined : [documented]);
    if (!Array.isArray(output.data)) expect(output.data._meta?.defaults?.chain).toBe(documented);
  });
});

// profiler batch, trace and compare call several endpoints, so they accept the
// chains every endpoint they call accepts (batch: those of its --include
// sections), computed from src/api-endpoints.json.
describe('composite profiler commands validate --chain', () => {
  const SECOND_EVM = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
  const commands = {
    batch: ['research', 'profiler', 'batch', '--addresses', EVM, '--delay', '0'],
    trace: ['research', 'profiler', 'trace', '--address', EVM, '--depth', '1', '--delay', '0'],
    compare: ['research', 'profiler', 'compare', '--addresses', `${EVM},${SECOND_EVM}`],
  };
  const chainsOf = path => API_ENDPOINTS[path].chains;
  const intersect = (...lists) => lists[0].filter(chain => lists.every(list => list.includes(chain)));
  const LABELS = '/api/v1/profiler/address/labels';
  const BALANCE = '/api/v1/profiler/address/current-balance';
  const PNL = '/api/v1/profiler/address/pnl';
  const COUNTERPARTIES = '/api/v1/profiler/address/counterparties';

  it.each(Object.entries(commands).flatMap(([name, argv]) => ['notachain', 'sonic'].map(chain => [name, chain, argv])))('%s rejects --chain %s before any request', async (name, chain, argv) => {
    const { calls, exitCode, output } = await runCaptured([...argv, '--chain', chain]);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({ success: false, code: 'INVALID_PARAMS', details: { param: '--chain', errors: [{ field: '--chain', code: 'invalid_field_value' }] } });
    const hint = chain === 'sonic' ? ' Nansen retired this chain.' : '';
    expect(output.error).toMatch(new RegExp(`^Chain '${chain}' is not supported by nansen research profiler ${name}\\.${hint.replace('.', '\\.')} Supported chains: all, `));
  });

  it.each(Object.entries(commands))('%s sends bsc as bnb', async (_name, argv) => {
    const { calls, exitCode, output } = await runCaptured([...argv, '--chain', 'bsc']);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(call => call.body.chain === 'bnb')).toBe(true);
  });

  it('rejects the chain on the deprecated top-level profiler batch', async () => {
    const { calls, exitCode, output } = await runCaptured(['profiler', 'batch', '--addresses', EVM, '--chain', 'notachain']);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({ code: 'INVALID_PARAMS', details: { param: '--chain' } });
  });

  it('batch accepts tron with the default sections and rejects it when pnl is included', async () => {
    const ok = await runCaptured([...commands.batch, '--chain', 'tron']);
    expect(ok.exitCode, JSON.stringify(ok.output)).toBeNull();
    expect(ok.calls.map(call => [call.endpoint, call.body.chain])).toEqual([[LABELS, 'tron'], [BALANCE, 'tron']]);

    for (const include of [['--include', 'pnl'], ['--include', 'labels,pnl'], ['--include', 'labels', '--include', 'pnl']]) {
      const rejected = await runCaptured([...commands.batch, '--chain', 'tron', ...include]);
      expect(rejected.exitCode).toBe(1);
      expect(rejected.calls).toEqual([]);
      expect(rejected.output.details.param).toBe('--chain');
    }
  });

  // The schema's endpoint lists must name exactly what each handler calls, or
  // the chain check would test the wrong endpoints.
  it.each([
    ['trace', commands.trace, leaf => leaf.endpoints],
    ['compare', commands.compare, leaf => leaf.endpoints],
    ['batch --include labels', [...commands.batch, '--include', 'labels'], leaf => [leaf.options.include.endpoints.labels]],
    ['batch --include balance', [...commands.batch, '--include', 'balance'], leaf => [leaf.options.include.endpoints.balance]],
    ['batch --include pnl', [...commands.batch, '--include', 'pnl'], leaf => [leaf.options.include.endpoints.pnl]],
  ])('%s calls the endpoints its schema lists', async (_label, argv, listed) => {
    const { calls, exitCode, output } = await runCaptured(argv);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    const leaf = SCHEMA.commands.research.subcommands.profiler.subcommands[argv[2]];
    expect([...new Set(calls.map(call => call.endpoint))].sort()).toEqual([...listed(leaf)].sort());
  });

  it.each(['constructor', '__proto__', 'toString'])('batch keeps checking the chain when --include also names %s', async (section) => {
    const { calls, exitCode, output } = await runCaptured([...commands.batch, '--chain', 'tron', '--include', `pnl,${section}`]);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({ code: 'INVALID_PARAMS', details: { param: '--chain' } });
  });

  it('computes each list from the endpoints the command calls', () => {
    const allowed = (path, args = {}) => {
      const [command, ...subArgs] = path.split(' ');
      const resolved = resolveResearchCommand(SCHEMA, command, subArgs);
      return supportedChains(resolved.leaf, 'chain', API_ENDPOINTS, new Map(Object.entries(args)));
    };
    expect(allowed('research profiler trace')).toEqual(chainsOf(COUNTERPARTIES));
    expect(allowed('research profiler compare')).toEqual(intersect(chainsOf(COUNTERPARTIES), chainsOf(BALANCE)));
    expect(allowed('research profiler batch')).toEqual(intersect(chainsOf(LABELS), chainsOf(BALANCE)));
    expect(allowed('research profiler batch', { include: 'labels,balance,pnl' })).toEqual(intersect(chainsOf(LABELS), chainsOf(BALANCE), chainsOf(PNL)));
    expect(allowed('research profiler batch', { include: ['pnl'] })).toEqual(chainsOf(PNL));
    expect(allowed('research profiler batch')).toContain('tron');
    expect(allowed('research profiler batch', { include: 'labels,pnl' })).not.toContain('tron');
  });

  it('reads the chain lists from the endpoints map it is given, not a fixed list', () => {
    const leaf = { endpoints: ['/a', '/b'], options: { chain: { type: 'string' } } };
    expect(supportedChains(leaf, 'chain', { '/a': { chains: ['all', 'x', 'y'] }, '/b': { chains: ['y', 'all'] } })).toEqual(['all', 'y']);
    // An endpoint without a chain list (or missing from the map): no check.
    expect(supportedChains(leaf, 'chain', { '/a': { chains: ['x'] } })).toBeNull();
    expect(supportedChains(leaf, 'chain', { '/a': { chains: ['x'] }, '/b': { chains: [] } })).toBeNull();

    const batch = { options: { chain: { type: 'string' }, include: { default: 'a', endpoints: { a: '/a', b: '/b' } } } };
    const endpoints = { '/a': { chains: ['x', 'y'] }, '/b': { chains: ['y'] } };
    expect(supportedChains(batch, 'chain', endpoints)).toEqual(['x', 'y']);
    expect(supportedChains(batch, 'chain', endpoints, new Map([['include', 'a,b']]))).toEqual(['y']);
    // Only unknown sections: nothing is fetched, so nothing to check against.
    expect(supportedChains(batch, 'chain', endpoints, new Map([['include', 'foo']]))).toBeNull();
  });

  it('documents supportedChains for each in `nansen schema`', () => {
    const profiler = SCHEMA.commands.research.subcommands.profiler.subcommands;
    expect(profiler.trace.supportedChains).toEqual(chainsOf(COUNTERPARTIES));
    expect(profiler.compare.supportedChains).toEqual(intersect(chainsOf(COUNTERPARTIES), chainsOf(BALANCE)));
    expect(profiler.batch.supportedChains).toEqual(intersect(chainsOf(LABELS), chainsOf(BALANCE)));
  });
});

describe('_meta.defaults.chain', () => {
  const info = ['research', 'token', 'info', '--token', SOL_MINT];

  it('names the chain used when --chain is left out', async () => {
    const { output } = await runCaptured(info);
    expect(output.data._meta).toEqual({ defaults: { chain: 'solana' } });
  });

  it('is absent when --chain or --chains is given', async () => {
    expect((await runCaptured([...info, '--chain', 'solana'])).output.data._meta).toBeUndefined();
    const screener = await runCaptured(['research', 'token', 'screener', '--chains', 'solana,base']);
    expect(screener.output.data._meta).toBeUndefined();
  });

  it('is reported for the deprecated top-level alias too', async () => {
    const { output } = await runCaptured(['profiler', 'balance', '--address', EVM]);
    expect(output.data._meta).toEqual({ defaults: { chain: 'all' } });
  });

  it('is not added to --fields or --stream output', async () => {
    const fields = await runCaptured([...info, '--fields', 'token_symbol']);
    expect(JSON.stringify(fields.output)).not.toContain('_meta');
    const stream = await runCaptured([...info, '--stream']);
    expect(JSON.stringify(stream.output)).not.toContain('defaults');
  });

  it('keeps the other _meta keys', () => {
    const resolved = resolveResearchCommand(SCHEMA, 'research', ['token', 'info']);
    expect(withDefaultChainMeta({ data: [], _meta: { fromCache: true } }, resolved, {}))
      .toEqual({ data: [], _meta: { fromCache: true, defaults: { chain: 'solana' } } });
    expect(withDefaultChainMeta([1], resolved, {})).toEqual([1]);
    expect(withDefaultChainMeta({ data: [] }, null, {})).toEqual({ data: [] });
  });

  it('shows the chain actually sent in --help', async () => {
    const outputs = [];
    await runCLI(['research', 'token', 'indicators', '--help'], { output: line => outputs.push(line), errorOutput: () => {}, exit: () => {}, isTTY: false });
    expect(outputs.join('\n')).toContain('--chain (solana)');
  });
});

// Every research command that takes --days reports the window it used. A
// window the CLI builds must be the one it sends, so `from`/`to` are read back
// from the request body; the server-built windows are checked on their own.
describe('_meta.dateRange', () => {
  const SECOND_EVM = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
  const SERVER_WINDOW = { 'research chain-rank': 'time_frame', 'research smart-money-pnl-leaderboard': 'timeframe' };
  const daysLeaves = researchLeaves()
    .filter(([, leaf]) => leaf.options?.days)
    .map(([words, leaf]) => [words.join(' '), words, leaf]);
  const argsFor = leaf => requiredArgs(leaf, { skip: ['days'] })
    .map(arg => (arg === EVM && leaf.options.addresses?.required ? `${EVM},${SECOND_EVM}` : arg));
  const explicitDays = leaf => (leaf.options.days.enum
    ? String(leaf.options.days.enum.find(value => value !== leaf.options.days.default))
    : '7');
  // The window each request carried: the request field for CLI-built windows.
  const sentWindows = calls => calls
    .map(call => call.body.date ?? call.body.date_range)
    .filter(Boolean);

  it('covers every --days command', () => {
    expect(daysLeaves.map(([name]) => name)).toHaveLength(23);
  });

  it.each(daysLeaves.filter(([name]) => name !== 'research historical-token-screener'))('%s reports the default window when --days is left out', async (name, words, leaf) => {
    const { calls, exitCode, output } = await runCaptured([...words, ...argsFor(leaf)]);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    const range = output.data._meta?.dateRange;
    expect(range, 'no _meta.dateRange').toBeDefined();
    expect(range.days).toBe(leaf.options.days.default);
    expect(range.defaulted).toBe(true);
    if (SERVER_WINDOW[name]) {
      expect(range).toMatchObject({ from: null, to: null });
      expect(calls[0].body[SERVER_WINDOW[name]]).toBe(range.days);
      return;
    }
    const windows = sentWindows(calls);
    expect(windows.length, 'no date window sent').toBeGreaterThan(0);
    for (const sent of windows) expect(sent).toEqual({ from: range.from, to: range.to });
  });

  it.each(daysLeaves)('%s reports an explicit --days as not defaulted', async (name, words, leaf) => {
    const days = explicitDays(leaf);
    const { calls, exitCode, output } = await runCaptured([...words, ...argsFor(leaf), '--days', days]);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    const range = output.data._meta?.dateRange;
    expect(range).toMatchObject({ days: Number(days), defaulted: false });
    if (SERVER_WINDOW[name]) {
      expect(range).toMatchObject({ from: null, to: null });
      expect(calls[0].body[SERVER_WINDOW[name]]).toBe(Number(days));
    } else if (name === 'research historical-token-screener') {
      expect(calls[0].body).toMatchObject({ timeframe_days: Number(days), to_date: range.to });
    } else {
      const windows = sentWindows(calls);
      expect(windows.length).toBeGreaterThan(0);
      for (const sent of windows) expect(sent).toEqual({ from: range.from, to: range.to });
      const spanDays = (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000;
      expect(spanDays).toBe(Number(days));
    }
  });

  // A window built a second time (an API method falling back to its own
  // buildDateRange, or one inner call of trace/compare) gives the same dates
  // unless UTC midnight passes in between. Here every clock read moves a day,
  // so any second build sends dates that differ from the reported window.
  it.each(daysLeaves.filter(([name]) => !SERVER_WINDOW[name] && name !== 'research historical-token-screener'))('%s sends the reported window even when the clock passes midnight', async (_name, words, leaf) => {
    const RealDate = Date;
    let clock = RealDate.parse('2025-11-25T23:59:59.000Z');
    class SteppingDate extends RealDate {
      constructor(...args) { super(...(args.length ? args : [clock += 86_400_000])); }
      static now() { return (clock += 86_400_000); }
    }
    globalThis.Date = SteppingDate;
    let captured;
    try {
      captured = await runCaptured([...words, ...argsFor(leaf)]);
    } finally {
      globalThis.Date = RealDate;
    }
    const { calls, exitCode, output } = captured;
    expect(exitCode, JSON.stringify(output)).toBeNull();
    const range = output.data._meta.dateRange;
    const windows = sentWindows(calls);
    expect(windows.length).toBeGreaterThan(0);
    for (const sent of windows) expect(sent).toEqual({ from: range.from, to: range.to });
    // One clock read for both ends: the window spans exactly its days, never inverted.
    expect((RealDate.parse(range.to) - RealDate.parse(range.from)) / 86_400_000).toBe(leaf.options.days.default);
  });

  it('counts back from --to-date for historical-token-screener, both ends included', async () => {
    const { output } = await runCaptured(['research', 'historical-token-screener', '--days', '7', '--to-date', '2025-01-02']);
    expect(output.data._meta.dateRange).toEqual({ from: '2024-12-26', to: '2025-01-02', days: 7, defaulted: false });
  });

  it('reports --days 0 as a one-day window', async () => {
    const { calls, output } = await runCaptured(['research', 'profiler', 'pnl-summary', '--address', EVM, '--days', '0']);
    const range = output.data._meta.dateRange;
    expect(range).toMatchObject({ days: 0, defaulted: false });
    expect(range.from).toBe(range.to);
    expect(calls[0].body.date).toEqual({ from: range.from, to: range.to });
  });

  it('reports a --date window with days: null', async () => {
    const single = await runCaptured(['research', 'token', 'who-bought-sold', '--token', SOL_MINT, '--date', '2025-11-20']);
    expect(single.output.data._meta.dateRange).toEqual({ from: '2025-11-20', to: '2025-11-20', days: null, defaulted: false });
    expect(single.calls[0].body.date).toEqual({ from: '2025-11-20', to: '2025-11-20' });

    const range = await runCaptured(['research', 'profiler', 'pnl', '--address', EVM, '--date', '{"from":"2025-11-01","to":"2025-11-10"}', '--days', '7']);
    expect(range.output.data._meta.dateRange).toEqual({ from: '2025-11-01', to: '2025-11-10', days: null, defaulted: false });
    expect(range.calls[0].body.date).toEqual({ from: '2025-11-01', to: '2025-11-10' });
  });

  it('treats the --timeframe-days alias as an explicit --days', async () => {
    const { output } = await runCaptured(['research', 'smart-money-pnl-leaderboard', '--timeframe-days', '30']);
    expect(output.data._meta.dateRange).toEqual({ from: null, to: null, days: 30, defaulted: false });
  });

  it('does not treat token transfers --from/--to (address filters) as a date', async () => {
    const { calls, output } = await runCaptured(['research', 'token', 'transfers', '--token', SOL_MINT, '--from', EVM]);
    expect(output.data._meta.dateRange).toMatchObject({ days: 30, defaulted: true });
    expect(calls[0].body.filters.from_address).toBeDefined();
  });

  it('keeps the other _meta keys and an existing cache marker', async () => {
    expect(withDateRangeMeta({ data: [], _meta: { fromCache: true, cacheAge: 3 } }, { from: 'a', to: 'b', days: 1, defaulted: false }))
      .toEqual({ data: [], _meta: { fromCache: true, cacheAge: 3, dateRange: { from: 'a', to: 'b', days: 1, defaulted: false } } });
    expect(withDateRangeMeta([1], { from: 'a' })).toEqual([1]);
    expect(withDateRangeMeta({ data: [] }, undefined)).toEqual({ data: [] });

    const { output } = await runCaptured(['research', 'profiler', 'pnl-summary', '--address', EVM, '--chain', 'ethereum']);
    expect(Object.keys(output.data._meta)).toEqual(['dateRange']);
  });

  it('is kept with --paginate and on the deprecated top-level alias', async () => {
    const paginated = await runCaptured(['research', 'token', 'pnl', '--token', SOL_MINT, '--paginate']);
    expect(paginated.output.data._meta.dateRange).toMatchObject({ days: 30, defaulted: true });
    const alias = await runCaptured(['profiler', 'pnl-summary', '--address', EVM]);
    expect(alias.output.data._meta.dateRange).toMatchObject({ days: 30, defaulted: true });
  });

  it('is not added to --fields, --stream, --table or CSV output', async () => {
    const summary = ['research', 'profiler', 'pnl-summary', '--address', EVM, '--chain', 'ethereum'];
    const fields = await runCaptured([...summary, '--fields', 'token_symbol']);
    expect(JSON.stringify(fields.output)).not.toContain('dateRange');
    for (const flag of [['--stream'], ['--table'], ['--format', 'csv']]) {
      const outputs = [];
      class StubAPI extends NansenAPI {
        constructor() { super('test-key', 'https://api.nansen.ai', { retry: { maxRetries: 0 }, cache: { enabled: false } }); }
        async request() { return { data: { realized_pnl_usd: 1 } }; }
      }
      await runCLI([...summary, ...flag], { output: line => outputs.push(line), errorOutput: () => {}, exit: () => {}, NansenAPIClass: StubAPI, isTTY: false });
      const text = outputs.join('\n');
      expect(text, flag.join(' ')).toContain('realized_pnl_usd');
      expect(text, flag.join(' ')).not.toContain('dateRange');
    }
  });
});

function supportedChainList(leaf) {
  const spec = leaf.options?.chain ?? leaf.options?.chains;
  if (!spec) return null;
  return spec.enum ?? API_ENDPOINTS[leaf.endpoint]?.chains ?? null;
}

// ============= runCLI envelope =============

describe('runCLI failures always exit 1 with success:false (API-1080)', () => {
  it.each([
    [['research', 'token', 'scrrener']],
    [['token', 'scrrener', '--fields', 'token_symbol']],
    [['smart-money', 'netflw']],
    [['frobnicate']],
  ])('%j', async argv => {
    const { exitCode, output, calls } = await runCaptured(argv);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({ success: false, code: 'UNKNOWN_COMMAND' });
  });

  it('rejects an unknown --fields name instead of printing {}', async () => {
    const { exitCode, output } = await runCaptured(['research', 'token', 'screener', '--fields', 'token_symbl']);
    expect(exitCode).toBe(1);
    expect(output).toMatchObject({
      success: false,
      code: 'INVALID_PARAMS',
      error: expect.stringMatching(/^Field 'token_symbl' is not in the response from nansen research token screener\. Available fields: /),
    });
  });

  it('still filters known --fields', async () => {
    const { exitCode, output } = await runCaptured(['research', 'token', 'screener', '--fields', 'token_symbol']);
    expect(exitCode).toBeNull();
    expect(output).toEqual({ success: true, data: { data: [{ token_symbol: 'X' }] } });
  });

  it('rejects --format xml before any request', async () => {
    const { exitCode, output, calls } = await runCaptured(['research', 'token', 'screener', '--format', 'xml']);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({ success: false, code: 'INVALID_PARAMS', details: { param: '--format' } });
  });

  it('wires --limit/--page into profiler balance', async () => {
    const { calls } = await runCaptured(['research', 'profiler', 'balance', '--address', EVM, '--chain', 'ethereum', '--limit', '4', '--page', '2']);
    expect(calls[0].body.pagination).toEqual({ page: 2, per_page: 4 });
  });

  it('sends a Hyperliquid --symbol and --interval for historical-token-ohlcv', async () => {
    const { calls, exitCode, output } = await runCaptured(['research', 'historical-token-ohlcv', '--chain', 'hyperliquid', '--symbol', 'BTC',
      '--interval', '1h', '--from-date', '2025-01-01', '--as-of-date', '2025-01-02']);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    expect(calls[0].body).toMatchObject({ token_address: 'BTC', chain: 'hyperliquid', timeframe: '1h' });
  });

  it('sends token screener --chains as a list, with aliases applied', async () => {
    const { calls, exitCode } = await runCaptured(['research', 'token', 'screener', '--chains', 'eth,SOL']);
    expect(exitCode).toBeNull();
    expect(calls[0].body.chains).toEqual(['ethereum', 'solana']);
  });

  it('sends the deprecated top-level token screener --chains as a list', async () => {
    const { calls, exitCode } = await runCaptured(['token', 'screener', '--chains', 'ethereum,solana']);
    expect(exitCode).toBeNull();
    expect(calls[0].body.chains).toEqual(['ethereum', 'solana']);
  });

  it('sends smart-money --labels as a list, comma-separated or repeated', async () => {
    const expected = ['Fund', 'Smart Trader'];
    for (const labelArgs of [['--labels', 'Fund,Smart Trader'], ['--labels', 'Fund', '--labels', 'Smart Trader']]) {
      const { calls, exitCode } = await runCaptured(['research', 'smart-money', 'netflow', ...labelArgs]);
      expect(exitCode).toBeNull();
      expect(calls[0].body.filters.include_smart_money_labels).toEqual(expected);
    }
  });

  it('splits repeated --addresses that carry a list themselves', async () => {
    const other = `0x${'11'.repeat(20)}`;
    const third = `0x${'22'.repeat(20)}`;
    const { calls, exitCode, output } = await runCaptured(['research', 'profiler', 'counterparties-batch', '--addresses', `${EVM},${other}`, '--addresses', third, '--chain', 'ethereum']);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    expect(calls[0].body.wallet_addresses).toEqual([EVM, other, third]);
  });

  it.each([
    [['--sectors-filter', 'Crypto:AI,TradFi:Stocks'], 'sectors_filter', ['Crypto:AI', 'TradFi:Stocks']],
    [['--sm-label-filter', 'Fund,Smart Trader'], 'sm_label_filter', ['Fund', 'Smart Trader']],
    [['--trader-label-filter', 'HL Perps Whale,Other'], 'trader_label_filter', ['HL Perps Whale', 'Other']],
  ])('sends perp screener %j as a list', async (listArgs, field, expected) => {
    const { calls, exitCode, output } = await runCaptured(['research', 'perp', 'screener', ...listArgs]);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    expect(calls[0].body.filters[field]).toEqual(expected);
  });

  it('wires --token into smart-money holdings as a lowercased filter', async () => {
    const { calls } = await runCaptured(['research', 'smart-money', 'holdings', '--chain', 'ethereum', '--token', EVM_MIXED]);
    expect(calls[0].body.filters).toEqual({ token_address: EVM });
  });

  it('wires --token into smart-money netflow as a lowercased filter', async () => {
    const { calls, exitCode, output } = await runCaptured(['research', 'smart-money', 'netflow', '--chain', 'ethereum', '--token', EVM_MIXED]);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].body.filters).toEqual({ token_address: EVM });
  });

  it('sends a Solana netflow --token unchanged', async () => {
    const mint = 'EsSzJa8xsyehSvVsNUy6t1KxMXgZYYaJKBAqyJxT3bid';
    const { calls } = await runCaptured(['research', 'smart-money', 'netflow', '--chain', 'solana', '--token', mint]);
    expect(calls[0].body.filters).toEqual({ token_address: mint });
  });

  it('lets netflow --token override token_address in --filters and keeps the other filters', async () => {
    const { calls } = await runCaptured([
      'research', 'smart-money', 'netflow', '--chain', 'solana', '--token', SOL_MINT,
      '--filters', JSON.stringify({ token_address: 'other', include_stablecoins: false }),
    ]);
    expect(calls[0].body.filters).toEqual({ token_address: SOL_MINT, include_stablecoins: false });
  });

  it.each([' ', ''])('rejects a blank netflow --token %j without a request', async (value) => {
    const { calls, exitCode, output } = await runCaptured(['research', 'smart-money', 'netflow', '--token', value]);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output.success).toBe(false);
  });

  it('lowercases mixed-case EVM addresses in --filters', async () => {
    const { calls } = await runCaptured(['research', 'token', 'transfers', '--chain', 'ethereum', '--token', EVM, '--filters', JSON.stringify({ from_address: EVM_MIXED })]);
    expect(calls[0].body.filters.from_address).toBe(EVM);
  });
});

describe('--chain takes one chain', () => {
  it('rejects a comma-separated --chain instead of sending it as one chain name', async () => {
    const { calls, exitCode, output } = await runCaptured(['research', 'smart-money', 'netflow', '--chain', 'eth,sol']);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({
      success: false,
      code: 'INVALID_PARAMS',
      error: expect.stringContaining("Option '--chain' takes one chain; received: eth,sol. Use --chains for several chains."),
      details: { param: '--chain' },
    });
  });

  it.each(['eth,', ','])('rejects --chain %j with an empty list element', async (value) => {
    const { calls, exitCode, output } = await runCaptured(['research', 'smart-money', 'netflow', '--chain', value]);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({ code: 'INVALID_PARAMS', details: { param: '--chain' } });
  });

  it('still accepts --chains with several chains and a single --chain', async () => {
    const many = await runCaptured(['research', 'smart-money', 'netflow', '--chains', 'eth,sol']);
    expect(many.calls[0].body.chains).toEqual(['ethereum', 'solana']);
    const one = await runCaptured(['research', 'smart-money', 'netflow', '--chain', 'eth']);
    expect(one.calls[0].body.chains).toEqual(['ethereum']);
  });
});

// The API serves token indicators (Nansen Score) on five chains only. The list
// comes from the API spec via `npm run endpoints:sync`; a removed chain is
// refused before any request, so it costs no credits.
describe('token indicators chains', () => {
  const INDICATORS_CHAINS = 'base, bnb, ethereum, robinhood, solana';

  it.each(['polygon', 'arbitrum', 'avalanche', 'optimism', 'monad'])('rejects %s without a request', async (chain) => {
    const { calls, exitCode, output } = await runCaptured(['research', 'token', 'indicators', '--token', EVM, '--chain', chain]);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({
      success: false,
      code: 'INVALID_PARAMS',
      error: `Chain '${chain}' is not supported by nansen research token indicators. Supported chains: ${INDICATORS_CHAINS}`,
      details: { param: '--chain' },
    });
  });

  it('rejects a removed chain on the deprecated top-level token indicators too', async () => {
    const { calls, exitCode, output } = await runCaptured(['token', 'indicators', '--token', EVM, '--chain', 'polygon']);
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(output).toMatchObject({
      code: 'INVALID_PARAMS',
      error: `Chain 'polygon' is not supported by nansen token indicators. Supported chains: ${INDICATORS_CHAINS}`,
    });
  });

  it.each([
    ['ethereum', 'ethereum'],
    ['solana', 'solana'],
    ['bnb', 'bnb'],
    ['bsc', 'bnb'],
    ['base', 'base'],
    ['robinhood', 'robinhood'],
  ])('sends --chain %s as %s', async (given, sent) => {
    const token = sent === 'solana' ? SOL_MINT : EVM;
    const { calls, exitCode, output } = await runCaptured(['research', 'token', 'indicators', '--token', token, '--chain', given]);
    expect(exitCode, JSON.stringify(output)).toBeNull();
    expect(calls).toEqual([{ endpoint: '/api/v1/tgm/indicators', body: { token_address: token, chain: sent } }]);
  });
});
