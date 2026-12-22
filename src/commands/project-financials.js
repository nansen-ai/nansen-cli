/**
 * Nansen CLI - Project financials (beta)
 *
 * `nansen research project-financials <projects|timeseries|ranking|summary>`
 * calls the /api/v1beta1/project-financials/ routes. They are beta: request and
 * response shapes may change without notice. Data comes from Token Terminal;
 * every response carries an `attribution` object, which the CLI also names on
 * stderr when the output format drops it (see cli.js).
 *
 * Options are checked against src/schema.json before the handler runs
 * (input-validation.js): enums, required options and aliases are resolved
 * there, so the handler only shapes the request body.
 */

import { buildPagination } from '../query-options.js';
import { unknownCommandError } from '../input-validation.js';

export const PROJECT_FINANCIALS_SUBCOMMANDS = ['projects', 'timeseries', 'ranking', 'summary'];

export const PROJECT_FINANCIALS_BETA_NOTE = 'Beta (v1beta1): subject to change without notice. Data: Token Terminal (https://tokenterminal.com).';

export const PROJECT_FINANCIALS_HELP = `nansen research project-financials — Project revenue, fees and other financials

${PROJECT_FINANCIALS_BETA_NOTE}

SUBCOMMANDS:
  projects     List projects with financial data (IDs, sectors, chains, metrics, date range)
  timeseries   Daily, weekly or monthly metrics for up to 10 projects
  ranking      Rank projects by one metric over a trailing window
  summary      Financial summary of up to 10 projects

EXAMPLES:
  nansen research project-financials projects --search aave
  nansen research project-financials timeseries --projects aave,hyperliquid --metrics fees,revenue --interval week
  nansen research project-financials ranking --metric revenue --timeframe 30d --limit 10
  nansen research project-financials summary --projects aave

Run: nansen research project-financials <subcommand> --help`;

// A list option arrives as "a,b", as an array from a repeated flag, or both.
function list(value) {
  if (value === undefined || value === null) return undefined;
  const values = (Array.isArray(value) ? value : [value])
    .flatMap(item => String(item).split(','))
    .map(item => item.trim())
    .filter(Boolean);
  return values.length ? values : undefined;
}

// The validator matches enum values case-insensitively but the API does not;
// every enum on these routes is lower-case, so lower-casing gives its spelling.
function lower(value) {
  if (value === undefined || value === null) return undefined;
  return Array.isArray(value) ? value.map(item => item.toLowerCase()) : String(value).toLowerCase();
}

// A boolean option arrives as a bare flag (`--x`) or with a value (`--x false`);
// the validator has already rejected anything but true/false/1/0.
function bool(options, flags, key) {
  const value = options[key] ?? flags[key];
  if (value === undefined) return undefined;
  return value === true || ['true', '1'].includes(String(value).toLowerCase());
}

function dateRange(options) {
  const from = options['from-date'];
  const to = options['to-date'];
  if (from === undefined && to === undefined) return undefined;
  return { ...(from !== undefined && { from }), ...(to !== undefined && { to }) };
}

export async function runProjectFinancials(args, apiInstance, flags, options, { log = console.log } = {}) {
  const sub = args[0];
  if (!sub || sub === 'help') {
    log(PROJECT_FINANCIALS_HELP);
    return undefined;
  }
  if (!PROJECT_FINANCIALS_SUBCOMMANDS.includes(sub)) {
    throw unknownCommandError('project-financials subcommand', sub, PROJECT_FINANCIALS_SUBCOMMANDS);
  }
  // `<sub> help` skips validation (it is a help request), so answer it here
  // rather than send a request without the required options.
  if (args[1] === 'help') {
    log(`${PROJECT_FINANCIALS_HELP}\n\nOptions for ${sub}: nansen research project-financials ${sub} --help`);
    return undefined;
  }

  switch (sub) {
    case 'projects':
      return apiInstance.projectFinancialsProjects({
        projectIds: list(options.projects),
        sectors: list(options.sectors),
        search: options.search,
        hasMetrics: lower(list(options['has-metrics'])),
        includeProjectsWithoutData: bool(options, flags, 'include-projects-without-data'),
        asOfDate: options['as-of-date'],
        pagination: buildPagination(options),
      });
    case 'timeseries':
      return apiInstance.projectFinancialsTimeseries({
        projectIds: list(options.projects),
        metrics: lower(list(options.metrics)),
        date: dateRange(options),
        groupBy: lower(options['group-by']),
        interval: lower(options.interval),
      });
    case 'ranking':
      return apiInstance.projectFinancialsRanking({
        metric: lower(options.metric),
        window: lower(options.timeframe),
        sectors: list(options.sectors),
        chain: options.chain,
        direction: options.direction === undefined ? undefined : String(options.direction).toUpperCase(),
        asOfDate: options['as-of-date'],
        pagination: buildPagination(options),
      });
    case 'summary':
      return apiInstance.projectFinancialsSummary({ projectIds: list(options.projects), asOfDate: options['as-of-date'] });
  }
  return undefined;
}
