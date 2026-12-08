/**
 * Nansen CLI - Research command
 *
 * Direct API analytics, including historical/point-in-time research.
 */

import { NansenError, ErrorCode } from '../api.js';
import { buildPagination, parseSort, rejectBlankOption, parseFiltersOption, withDateRangeMeta } from '../query-options.js';
import { unknownCommandError } from '../input-validation.js';
import { runProjectFinancials } from './project-financials.js';

const SUBCOMMANDS = [
  'historical-dex-trades',
  'historical-pnl-leaderboard',
  'historical-token-flow-summary',
  'historical-token-quant-scores',
  'historical-top-holders',
  'historical-who-bought-sold',
  'historical-smart-money-balances',
  'historical-token-screener',
  'historical-wallet-balances',
  'historical-tx-lookup',
  'historical-wallet-transactions',
  'historical-token-ohlcv',
];

export const RESEARCH_HISTORICAL_SUBCOMMANDS = new Set(SUBCOMMANDS);
// Research commands that group their own subcommands (`research project-financials
// ranking`). They route through this module like the other subcommands, but
// `nansen research` lists them under `categories`, next to `token` or `profiler`.
export const RESEARCH_SUBCOMMAND_GROUPS = new Set(['project-financials']);
export const RESEARCH_SUBCOMMANDS = new Set(['chain-rank', 'token-sectors', 'address-premium-labels', 'smart-money-pnl-leaderboard', 'position-intelligence', 'perp-pnl-summary', 'transaction-with-token-transfer-lookup', 'project-financials', ...SUBCOMMANDS]);

const CHAIN_RANK_TIMEFRAMES = new Set([7, 30, 365]);
const CHAIN_RANK_CHAIN_TYPES = new Set(['all', 'evm']);

const SM_PNL_TIMEFRAME_DAYS = [1, 7, 30, 90, 180];

function requireOptions(options, required) {
  const missing = required.filter(name => !options[name]);
  if (missing.length > 0) {
    throw new NansenError(
      `Required: ${missing.map(n => '--' + n).join(', ')}`,
      ErrorCode.MISSING_PARAM,
    );
  }
}

function resolveDateRange(options) {
  return { fromDate: options['from-date'], toDate: options['to-date'] };
}

function parseTimeframeDays(value) {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new NansenError('--days must be a positive integer', ErrorCode.INVALID_PARAMS);
  }
  return parseInt(trimmed, 10);
}

// chain-rank and smart-money-pnl-leaderboard send only a day count; the server
// picks the dates, so `from` and `to` are null.
function serverDateRange(options, days) {
  return { from: null, to: null, days, defaulted: options.days === undefined };
}

// historical-token-screener covers [to-date - days, to-date], both ends
// included (the server filters block dates between the two).
function trailingDateRange(toDate, days) {
  const end = new Date(`${toDate}T00:00:00.000Z`);
  if (Number.isNaN(end.getTime())) return undefined;
  const from = new Date(end.getTime() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return { from, to: toDate, days, defaulted: false };
}

function parseBooleanOption(options, flags, key) {
  const value = options[key] ?? flags[key];
  if (value === undefined) return undefined;
  // Bare flags arrive through `flags` as true; explicit values arrive through
  // `options` as strings (for example, `--apply-blacklist-filter false`).
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new NansenError(`--${key} must be true or false`, ErrorCode.INVALID_PARAMS);
}

function parseChains(options) {
  if (options.chains) {
    // "a,b", a repeated flag (each value may itself be "a,b") or a JSON array.
    const values = Array.isArray(options.chains) ? options.chains : [options.chains];
    return values.flatMap(value => String(value).split(',')).map(s => s.trim()).filter(Boolean);
  }
  if (options.chain) return [options.chain];
  return undefined;
}

const HELP_TOP = `nansen research — Direct API analytics

SUBCOMMANDS:
  chain-rank                       Rank chains by growth metrics
  token-sectors                     List token sectors available for filtering
  address-premium-labels            Get all labels for an address, including premium labels
  smart-money-pnl-leaderboard       Rank smart money wallets by PnL
  position-intelligence             Aggregate Hyperliquid positions by trader cohort
  perp-pnl-summary                  Summarize realized Hyperliquid PnL for an address
  transaction-with-token-transfer-lookup
                                   Look up a transaction and its token/NFT transfers
  project-financials                Project revenue, fees and other financials (beta)
  historical-dex-trades             Historical DEX trades for a token
  historical-pnl-leaderboard        Historical PnL leaderboard for a token
  historical-token-flow-summary     Historical token flow summary
  historical-token-quant-scores     Historical token quantitative scores
  historical-top-holders            Historical top holders of a token
  historical-who-bought-sold        Historical buyers/sellers of a token
  historical-smart-money-balances   Historical smart money token balances
  historical-token-screener         Historical token screener
  historical-wallet-balances        Historical token balances for a wallet
  historical-tx-lookup              Lookup a historical transaction by hash
  historical-wallet-transactions    Historical transactions for a wallet
  historical-token-ohlcv            Historical token OHLCV candles

COMMON OPTIONS:
  --from-date <YYYY-MM-DD>   Start of date range (for range-based subcommands)
  --to-date <YYYY-MM-DD>     End of date range (for range-based subcommands)
  --as-of-date <YYYY-MM-DD>  Snapshot date (for as-of-date subcommands)
  --chain <chain>            Chain (default: solana for tokens, ethereum for wallets)
  --page <n> --limit <n>     Pagination (not supported by historical-token-flow-summary)
  --sort <field[:asc|desc]>  Sort order (not supported by historical-smart-money-balances)
  --filters '<json>'         Filters as JSON object

Run: nansen research <subcommand> --help`;

const SUB_HELP = {
  'chain-rank': `nansen research chain-rank — Rank chains by growth metrics

USAGE:
  nansen research chain-rank [--days 7|30|365] [--chain-type all|evm]`,
  'token-sectors': `nansen research token-sectors — List token sectors available for filtering

USAGE:
  nansen research token-sectors`,
  'address-premium-labels': `nansen research address-premium-labels — Get all labels for an address, including premium labels

USAGE:
  nansen research address-premium-labels --address <addr> [--chain <chain>] [--page <n>] [--limit <n>]`,
  'smart-money-pnl-leaderboard': `nansen research smart-money-pnl-leaderboard — Rank smart money wallets by PnL

USAGE:
  nansen research smart-money-pnl-leaderboard [--chains c1,c2] [--days 1|7|30|90|180] [--filters '<json>'] [--sort <field[:asc|desc]>] [--page <n>] [--limit <n>]`,
  'position-intelligence': `nansen research position-intelligence — Aggregate Hyperliquid positions by trader cohort

USAGE:
  nansen research position-intelligence --symbol <symbol>

NOTE: --coin, --token and --token-address are accepted as aliases for --symbol (the API request field is token_address).`,
  'perp-pnl-summary': `nansen research perp-pnl-summary — Summarize realized Hyperliquid PnL for an address

USAGE:
  nansen research perp-pnl-summary --address <addr> --from-date <date> --to-date <date>`,
  'transaction-with-token-transfer-lookup': `nansen research transaction-with-token-transfer-lookup — Look up a transaction and its token/NFT transfers

USAGE:
  nansen research transaction-with-token-transfer-lookup --transaction-hash <hash> [--chain <chain>] [--block-timestamp "YYYY-MM-DD HH:MM:SS"]

NOTE: --block-timestamp is required for bitcoin, tron, starknet, and sui.`,
  'historical-dex-trades': `nansen research historical-dex-trades — Historical DEX trades for a token

USAGE:
  nansen research historical-dex-trades --token <addr> --from-date <YYYY-MM-DD> --to-date <YYYY-MM-DD> [--chain <chain>]`,
  'historical-pnl-leaderboard': `nansen research historical-pnl-leaderboard — Historical PnL leaderboard for a token

USAGE:
  nansen research historical-pnl-leaderboard --token <addr> --from-date <YYYY-MM-DD> --to-date <YYYY-MM-DD> [--chain <chain>]`,
  'historical-token-flow-summary': `nansen research historical-token-flow-summary — Historical token flow summary

USAGE:
  nansen research historical-token-flow-summary --token <addr> --from-date <YYYY-MM-DD> --to-date <YYYY-MM-DD> [--chain <chain>]

NOTE: This endpoint does not support pagination.
Whale, public figure, top PnL and exchange label history starts 2025-03-11, so those fields are null for an earlier --to-date.`,
  'historical-token-quant-scores': `nansen research historical-token-quant-scores — Historical token quantitative scores

USAGE:
  nansen research historical-token-quant-scores --token <addr> --as-of-date <YYYY-MM-DD> [--chain <chain>]`,
  'historical-top-holders': `nansen research historical-top-holders — Historical top holders of a token

USAGE:
  nansen research historical-top-holders --token <addr> --as-of-date <YYYY-MM-DD> [--chain <chain>]`,
  'historical-who-bought-sold': `nansen research historical-who-bought-sold — Historical buyers/sellers of a token

USAGE:
  nansen research historical-who-bought-sold --token <addr> --from-date <YYYY-MM-DD> --to-date <YYYY-MM-DD> [--buy-or-sell BUY|SELL] [--chain <chain>]`,
  'historical-smart-money-balances': `nansen research historical-smart-money-balances — Historical smart money token balances

USAGE:
  nansen research historical-smart-money-balances --as-of-date <YYYY-MM-DD> [--chains c1,c2]

NOTE: This endpoint does not support order_by.`,
  'historical-token-screener': `nansen research historical-token-screener — Historical token screener

USAGE:
  nansen research historical-token-screener --days <n> --to-date <YYYY-MM-DD> [--chains c1,c2]`,
  'historical-wallet-balances': `nansen research historical-wallet-balances — Historical token balances for a wallet

USAGE:
  nansen research historical-wallet-balances --address <addr> --as-of-date <YYYY-MM-DD> [--chain <chain>]`,
  'historical-tx-lookup': `nansen research historical-tx-lookup — Lookup a historical transaction by hash

USAGE:
  nansen research historical-tx-lookup --transaction-hash <hash> --as-of-date <YYYY-MM-DD> [--chain <chain>] [--block-timestamp "YYYY-MM-DD HH:MM:SS"]

NOTE: Providing --block-timestamp skips a slow hash-resolution step and returns results much faster.
Entity labels are available from 2025-03-11 onward.`,
  'historical-wallet-transactions': `nansen research historical-wallet-transactions — Historical transactions for a wallet

USAGE:
  nansen research historical-wallet-transactions --address <addr> --as-of-date <YYYY-MM-DD> [--chain <chain>]`,
  'historical-token-ohlcv': `nansen research historical-token-ohlcv — Historical token OHLCV candles

USAGE:
  nansen research historical-token-ohlcv --token <addr|symbol> --from-date <date> --interval <5m|15m|30m|1h|4h|1d|1w> (--as-of-date <date> | --as-of-ts <timestamp>) [--chain <chain>] [--apply-blacklist-filter <true|false>]`,
};

export function buildResearchCommands(deps = {}) {
  const { log = console.log } = deps;

  return {
    'research': async (args, apiInstance, flags, options) => {
      const sub = args[0];

      if (!sub || sub === 'help') {
        log(HELP_TOP);
        return;
      }

      if (!RESEARCH_SUBCOMMANDS.has(sub)) {
        throw unknownCommandError('research subcommand', sub, [...RESEARCH_SUBCOMMANDS]);
      }

      // A category with its own subcommands and help (beta).
      if (sub === 'project-financials') {
        return runProjectFinancials(args.slice(1), apiInstance, flags, options, { log });
      }

      if (flags.help || flags.h || args[1] === 'help') {
        log(SUB_HELP[sub] || HELP_TOP);
        return;
      }

      if (sub === 'token-sectors') return apiInstance.tokenSectors();

      for (const [name, example] of [
        ['chain', 'solana'], ['chains', 'solana'], ['chain-type', 'all'],
        ['interval', '1d'], ['days', '7'],
      ]) {
        rejectBlankOption(options[name], name, example);
      }

      const orderBy = parseSort(options.sort, options['order-by']);
      const pagination = buildPagination(options);
      const filters = parseFiltersOption(options.filters);
      const { fromDate, toDate } = resolveDateRange(options);
      const asOfDate = options['as-of-date'];

      if (sub === 'chain-rank') {
        const timeFrame = parseTimeframeDays(options.days) ?? 7;
        if (!CHAIN_RANK_TIMEFRAMES.has(timeFrame)) {
          throw new NansenError(
            `--days must be one of: ${[...CHAIN_RANK_TIMEFRAMES].join(', ')}`,
            ErrorCode.INVALID_PARAMS,
          );
        }
        const chainType = options['chain-type'] || 'all';
        if (!CHAIN_RANK_CHAIN_TYPES.has(chainType)) {
          throw new NansenError(
            `--chain-type must be one of: ${[...CHAIN_RANK_CHAIN_TYPES].join(', ')}`,
            ErrorCode.INVALID_PARAMS,
          );
        }
        return withDateRangeMeta(await apiInstance.chainRank({ timeFrame, chainType }), serverDateRange(options, timeFrame));
      }

      if (sub === 'address-premium-labels') {
        requireOptions({ address: options.address }, ['address']);
        return apiInstance.addressPremiumLabels({
          address: options.address,
          chain: options.chain || 'all',
          pagination,
        });
      }

      if (sub === 'smart-money-pnl-leaderboard') {
        const timeframe = parseTimeframeDays(options.days) ?? 7;
        if (!SM_PNL_TIMEFRAME_DAYS.includes(timeframe)) {
          throw new NansenError(
            `--days must be one of: ${SM_PNL_TIMEFRAME_DAYS.join(', ')}`,
            ErrorCode.INVALID_PARAMS,
          );
        }
        const result = await apiInstance.smartMoneyPnlLeaderboard({
          chains: parseChains(options) || ['solana'],
          timeframe,
          filters, orderBy, pagination,
        });
        return withDateRangeMeta(result, serverDateRange(options, timeframe));
      }

      if (sub === 'position-intelligence') {
        const symbol = String(options.symbol || '').trim();
        if (!symbol) {
          throw new NansenError(
            'Required: --symbol',
            ErrorCode.MISSING_PARAM,
          );
        }
        return apiInstance.tokenPositionIntelligence({ tokenAddress: symbol });
      }

      if (sub === 'perp-pnl-summary') {
        requireOptions(
          { address: options.address, 'from-date': fromDate, 'to-date': toDate },
          ['address', 'from-date', 'to-date'],
        );
        return apiInstance.addressPerpPnlSummary({ address: options.address, fromDate, toDate });
      }

      if (sub === 'historical-token-ohlcv') {
        const tokenAddress = options.token;
        const asOfTs = options['as-of-ts'];
        requireOptions(
          { token: tokenAddress, 'from-date': fromDate, interval: options.interval },
          ['token', 'from-date', 'interval'],
        );
        if (!asOfDate && !asOfTs) {
          throw new NansenError(
            'Provide one of --as-of-date or --as-of-ts',
            ErrorCode.MISSING_PARAM,
          );
        }
        if (asOfDate && asOfTs) {
          throw new NansenError(
            '--as-of-date and --as-of-ts are mutually exclusive',
            ErrorCode.INVALID_PARAMS,
          );
        }
        return apiInstance.researchHistoricalTokenOhlcv({
          tokenAddress,
          chain: options.chain || 'solana',
          fromDate,
          asOfDate,
          asOfTs,
          timeframe: options.interval,
          applyBlacklistFilter: parseBooleanOption(options, flags, 'apply-blacklist-filter'),
        });
      }

      if (sub === 'transaction-with-token-transfer-lookup') {
        const chain = options.chain || 'ethereum';
        const blockTimestamp = options['block-timestamp'];
        requireOptions({ 'transaction-hash': options['transaction-hash'] }, ['transaction-hash']);
        // Chains the API rejects without block_timestamp. Every other enum value,
        // including 'all', near, and injective, accepts a timestamp-less lookup.
        if (['bitcoin', 'tron', 'starknet', 'sui'].includes(chain)) {
          requireOptions({ 'block-timestamp': blockTimestamp }, ['block-timestamp']);
        }
        return apiInstance.transactionWithTokenTransferLookup({
          transactionHash: options['transaction-hash'],
          chain,
          blockTimestamp,
        });
      }

      // Range-based token endpoints (require --from-date + --to-date)
      const rangeTokenHandlers = {
        'historical-dex-trades': () => apiInstance.researchDexTrades({
          tokenAddress: options.token,
          chain: options.chain,
          fromDate, toDate, filters, orderBy, pagination,
        }),
        'historical-pnl-leaderboard': () => apiInstance.researchPnlLeaderboard({
          tokenAddress: options.token,
          chain: options.chain,
          fromDate, toDate, filters, orderBy, pagination,
        }),
        'historical-token-flow-summary': () => apiInstance.researchTokenFlowSummary({
          tokenAddress: options.token,
          chain: options.chain,
          fromDate, toDate,
        }),
        'historical-who-bought-sold': () => apiInstance.researchWhoBoughtSold({
          tokenAddress: options.token,
          chain: options.chain,
          buyOrSell: options['buy-or-sell'],
          fromDate, toDate, filters, orderBy, pagination,
        }),
      };

      if (rangeTokenHandlers[sub]) {
        requireOptions(
          { token: options.token, 'from-date': fromDate, 'to-date': toDate },
          ['token', 'from-date', 'to-date'],
        );
        if (sub === 'historical-token-flow-summary' && (options.page || options.limit)) {
          throw new NansenError(
            'historical-token-flow-summary does not support --page or --limit (endpoint returns a single aggregated row)',
            ErrorCode.INVALID_PARAMS,
          );
        }
        return rangeTokenHandlers[sub]();
      }

      // As-of-date token endpoints (require --as-of-date)
      const asOfTokenHandlers = {
        'historical-token-quant-scores': () => apiInstance.researchTokenQuantScores({
          tokenAddress: options.token,
          chain: options.chain,
          asOfDate, filters, orderBy, pagination,
        }),
        'historical-top-holders': () => apiInstance.researchTopHolders({
          tokenAddress: options.token,
          chain: options.chain,
          asOfDate, filters, orderBy, pagination,
        }),
      };

      if (asOfTokenHandlers[sub]) {
        requireOptions(
          { token: options.token, 'as-of-date': asOfDate },
          ['token', 'as-of-date'],
        );
        return asOfTokenHandlers[sub]();
      }

      if (sub === 'historical-smart-money-balances') {
        if (options.sort || options['order-by']) {
          throw new NansenError(
            'historical-smart-money-balances does not support --sort or --order-by (endpoint does not support ordering)',
            ErrorCode.INVALID_PARAMS,
          );
        }
        requireOptions({ 'as-of-date': asOfDate }, ['as-of-date']);
        return apiInstance.researchSmartMoneyBalances({
          chains: parseChains(options),
          asOfDate, filters, pagination,
        });
      }

      if (sub === 'historical-token-screener') {
        const timeframeDays = parseTimeframeDays(options.days);
        requireOptions({ days: timeframeDays, 'to-date': options['to-date'] }, ['days', 'to-date']);
        const result = await apiInstance.researchTokenScreener({
          chains: parseChains(options),
          timeframeDays,
          toDate: options['to-date'],
          filters, orderBy, pagination,
        });
        return withDateRangeMeta(result, trailingDateRange(options['to-date'], timeframeDays));
      }

      if (sub === 'historical-wallet-balances') {
        requireOptions(
          { address: options.address, 'as-of-date': asOfDate },
          ['address', 'as-of-date'],
        );
        return apiInstance.researchWalletBalances({
          address: options.address,
          chain: options.chain,
          asOfDate, filters, orderBy, pagination,
        });
      }

      if (sub === 'historical-tx-lookup') {
        requireOptions(
          { 'transaction-hash': options['transaction-hash'], 'as-of-date': asOfDate },
          ['transaction-hash', 'as-of-date'],
        );
        return apiInstance.researchTxLookup({
          txHash: options['transaction-hash'],
          chain: options.chain,
          asOfDate,
          blockTimestamp: options['block-timestamp'],
        });
      }

      if (sub === 'historical-wallet-transactions') {
        requireOptions(
          { address: options.address, 'as-of-date': asOfDate },
          ['address', 'as-of-date'],
        );
        return apiInstance.researchWalletTransactions({
          address: options.address,
          chain: options.chain,
          asOfDate, filters, orderBy, pagination,
        });
      }

      // Should be unreachable because SUBCOMMANDS guarded above.
      throw unknownCommandError('research subcommand', sub, [...RESEARCH_SUBCOMMANDS]);
    },
  };
}
