/**
 * `nansen research project-financials <projects|timeseries|ranking|summary>`:
 * the beta /api/v1beta1/project-financials/ routes. Runs the real CLI path
 * (validation, handler, NansenAPI body building, output) against an API whose
 * request() records the call instead of sending it.
 */

import { describe, it, expect, vi } from 'vitest';
import { NansenAPI } from '../api.js';
import { runCLI, attributionNote } from '../cli.js';

const ATTRIBUTION = { source: 'Token Terminal', url: 'https://tokenterminal.com' };
const CREDIT = 'Data: Token Terminal (https://tokenterminal.com)';

const RESPONSES = {
  '/api/v1beta1/project-financials/projects': {
    data: [{ project_id: 'aave', project_name: 'Aave', sectors: ['lending'], chains: ['ethereum'], available_metrics: ['fees'], first_date: '2024-01-01', last_date: '2026-12-05', nansen_entity: 'Aave' }],
    pagination: { page: 1, per_page: 10, is_last_page: true },
    attribution: ATTRIBUTION,
  },
  '/api/v1beta1/project-financials/timeseries': {
    data: [{ date: '2026-12-01', project_id: 'aave', project_name: 'Aave', chain: null, metrics: { fees: 1, revenue: 2 } }],
    attribution: ATTRIBUTION,
  },
  '/api/v1beta1/project-financials/ranking': {
    data: [{ rank: 1, project_id: 'aave', project_name: 'Aave', sectors: ['lending'], value: 10, previous_value: 8, pct_change: 0.25 }],
    window_end_date: '2026-12-05',
    pagination: { page: 1, per_page: 10, is_last_page: true },
    attribution: ATTRIBUTION,
  },
  '/api/v1beta1/project-financials/summary': {
    data: [{ project_id: 'aave', project_name: 'Aave' }],
    not_found_project_ids: [],
    as_of_date: '2026-12-05',
    attribution: ATTRIBUTION,
  },
};

async function run(argv) {
  const calls = [];
  const outputs = [];
  const errors = [];
  let exitCode = null;
  class CaptureAPI extends NansenAPI {
    constructor() {
      super('test-key', 'https://api.nansen.ai', { retry: { maxRetries: 0 }, cache: { enabled: false } });
    }

    async request(endpoint, body = {}) {
      calls.push({ endpoint, body: JSON.parse(JSON.stringify(NansenAPI.cleanBody(body))) });
      return structuredClone(RESPONSES[endpoint] ?? { data: [] });
    }
  }
  await runCLI(argv, {
    output: line => outputs.push(line),
    errorOutput: line => errors.push(String(line)),
    exit: code => { exitCode = code; },
    NansenAPIClass: CaptureAPI,
    isTTY: false,
  });
  const last = outputs.length ? outputs[outputs.length - 1] : null;
  let parsed = null;
  try { parsed = JSON.parse(last); } catch { /* not JSON */ }
  return { calls, outputs, errors, exitCode, output: parsed };
}

const pf = (...args) => ['research', 'project-financials', ...args];

describe('project-financials request bodies', () => {
  it('projects sends only the given filters and the pagination', async () => {
    const { calls, output } = await run(pf('projects', '--search', 'aave', '--sectors', 'Lending,DEX', '--has-metrics', 'fees', '--has-metrics', 'revenue,tvl', '--projects', 'aave', '--limit', '5'));
    expect(calls).toEqual([{
      endpoint: '/api/v1beta1/project-financials/projects',
      body: { project_ids: ['aave'], sectors: ['Lending', 'DEX'], search: 'aave', has_metrics: ['fees', 'revenue', 'tvl'], pagination: { page: 1, per_page: 5 } },
    }]);
    expect(output.success).toBe(true);
    expect(output.data.attribution).toEqual(ATTRIBUTION);
  });

  it('projects with no options sends an empty body, so the API defaults apply', async () => {
    const { calls } = await run(pf('projects'));
    expect(calls).toEqual([{ endpoint: '/api/v1beta1/project-financials/projects', body: {} }]);
  });

  it('projects sends include_projects_without_data only when --include-projects-without-data is given', async () => {
    expect((await run(pf('projects', '--include-projects-without-data'))).calls[0].body)
      .toEqual({ include_projects_without_data: true });
    expect((await run(pf('projects', '--include-projects-without-data', 'false'))).calls[0].body)
      .toEqual({ include_projects_without_data: false });
    expect((await run(pf('projects', '--search', 'aave'))).calls[0].body).not.toHaveProperty('include_projects_without_data');
  });

  it('timeseries maps --projects, --metrics, the dates, --group-by and --interval', async () => {
    const { calls } = await run(pf('timeseries', '--projects', 'aave,hyperliquid', '--metrics', 'fees,tvl', '--from-date', '2026-01-01', '--to-date', '2026-03-31', '--group-by', 'chain', '--interval', 'week'));
    expect(calls).toEqual([{
      endpoint: '/api/v1beta1/project-financials/timeseries',
      body: { project_ids: ['aave', 'hyperliquid'], metrics: ['fees', 'tvl'], date: { from: '2026-01-01', to: '2026-03-31' }, group_by: 'chain', interval: 'week' },
    }]);
  });

  it('timeseries sends no date when neither date is given, and an open range for one', async () => {
    expect((await run(pf('timeseries', '--projects', 'aave'))).calls[0].body).toEqual({ project_ids: ['aave'] });
    expect((await run(pf('timeseries', '--projects', 'aave', '--from-date', '2026-01-01'))).calls[0].body)
      .toEqual({ project_ids: ['aave'], date: { from: '2026-01-01' } });
  });

  it('--project-ids is an alias of --projects', async () => {
    const { calls } = await run(pf('summary', '--project-ids', 'aave'));
    expect(calls[0].body).toEqual({ project_ids: ['aave'] });
  });

  it('ranking maps --timeframe to window and --direction to upper-case direction', async () => {
    const { calls } = await run(pf('ranking', '--metric', 'revenue', '--timeframe', '30d', '--sectors', 'lending', '--direction', 'asc', '--page', '2', '--limit', '10'));
    expect(calls).toEqual([{
      endpoint: '/api/v1beta1/project-financials/ranking',
      body: { metric: 'revenue', window: '30d', sectors: ['lending'], direction: 'ASC', pagination: { page: 2, per_page: 10 } },
    }]);
  });

  it('ranking accepts --window as an alias of --timeframe', async () => {
    const { calls } = await run(pf('ranking', '--metric', 'fees', '--window', '24h'));
    expect(calls[0].body).toEqual({ metric: 'fees', window: '24h' });
  });

  it('ranking sends --chain as given: the API owns the project chain list and its renames', async () => {
    const { calls } = await run(pf('ranking', '--metric', 'fees', '--chain', 'bsc'));
    expect(calls[0].body).toEqual({ metric: 'fees', chain: 'bsc' });
    // A source-only chain that Nansen does not support is not rejected locally
    expect((await run(pf('ranking', '--metric', 'fees', '--chain', 'fantom'))).calls[0].body).toEqual({ metric: 'fees', chain: 'fantom' });
  });

  it('a Nansen --chain on other research commands is still normalised (eth -> ethereum)', async () => {
    const { calls } = await run(['research', 'smart-money', 'netflow', '--chain', 'eth']);
    expect(calls[0].body.chains).toEqual(['ethereum']);
  });

  it('sends enum values in the schema spelling, whatever the case typed', async () => {
    expect((await run(pf('projects', '--has-metrics', 'FEES,Revenue', '--has-metrics', 'TVL'))).calls[0].body)
      .toEqual({ has_metrics: ['fees', 'revenue', 'tvl'] });
    expect((await run(pf('timeseries', '--projects', 'aave', '--metrics', 'FEES,Tvl', '--group-by', 'CHAIN', '--interval', 'WEEK'))).calls[0].body)
      .toEqual({ project_ids: ['aave'], metrics: ['fees', 'tvl'], group_by: 'chain', interval: 'week' });
    expect((await run(pf('ranking', '--metric', 'REVENUE', '--timeframe', '30D'))).calls[0].body)
      .toEqual({ metric: 'revenue', window: '30d' });
  });

  it('summary sends the project IDs', async () => {
    const { calls, output } = await run(pf('summary', '--projects', 'aave', '--projects', 'hyperliquid'));
    expect(calls).toEqual([{ endpoint: '/api/v1beta1/project-financials/summary', body: { project_ids: ['aave', 'hyperliquid'] } }]);
    expect(output.data.as_of_date).toBe('2026-12-05');
  });

  it.each([
    ['projects', []],
    ['ranking', ['--metric', 'revenue']],
    ['summary', ['--projects', 'aave']],
  ])('%s sends --as-of-date as as_of_date', async (sub, args) => {
    const { calls } = await run(pf(sub, ...args, '--as-of-date', '2026-06-30'));
    expect(calls).toHaveLength(1);
    expect(calls[0].endpoint).toBe(`/api/v1beta1/project-financials/${sub}`);
    expect(calls[0].body.as_of_date).toBe('2026-06-30');
  });
});

describe('project-financials validation (no request sent)', () => {
  it.each([
    [['timeseries'], "Required option '--projects' is missing."],
    [['summary'], "Required option '--projects' is missing."],
    [['ranking'], "Required option '--metric' is missing."],
  ])('%j requires its option', async (args, message) => {
    const { calls, output, exitCode } = await run(pf(...args));
    expect(calls).toEqual([]);
    expect(exitCode).toBe(1);
    expect(output.details.errors.map(e => e.message)).toContain(message);
  });

  it('rejects an unknown metric', async () => {
    const { calls, output } = await run(pf('ranking', '--metric', 'bogus'));
    expect(calls).toEqual([]);
    expect(output.details.errors[0].message).toMatch(/Invalid value 'bogus' for --metric\. Valid options are: 'fees'/);
  });

  it('checks each item of a comma-separated list against the enum', async () => {
    const { calls, output } = await run(pf('timeseries', '--projects', 'aave', '--metrics', 'fees,bogus'));
    expect(calls).toEqual([]);
    expect(output.details.errors.map(e => e.message)).toEqual([expect.stringMatching(/^Invalid value 'bogus' for --metrics\./)]);
  });

  it('checks a list given as both a repeated flag and commas', async () => {
    const { calls, output } = await run(pf('projects', '--has-metrics', 'fees,revenue', '--has-metrics', 'nope'));
    expect(calls).toEqual([]);
    expect(output.details.errors.map(e => e.message)).toEqual([expect.stringMatching(/^Invalid value 'nope' for --has-metrics\./)]);
  });

  it('rejects an --as-of-date that is not a YYYY-MM-DD date', async () => {
    const { calls, exitCode } = await run(pf('summary', '--projects', 'aave', '--as-of-date', '30/06/2026'));
    expect(calls).toEqual([]);
    expect(exitCode).toBe(1);
  });

  it('rejects pagination on timeseries and summary', async () => {
    for (const args of [['timeseries', '--projects', 'aave', '--limit', '5'], ['summary', '--projects', 'aave', '--page', '2']]) {
      const { calls, exitCode } = await run(pf(...args));
      expect(calls).toEqual([]);
      expect(exitCode).toBe(1);
    }
  });

  it('rejects an unknown subcommand with a suggestion', async () => {
    const { calls, output } = await run(pf('rankings'));
    expect(calls).toEqual([]);
    expect(output.code).toBe('UNKNOWN_COMMAND');
    expect(output.error).toMatch(/ranking/);
  });
});

describe('project-financials attribution', () => {
  it('keeps attribution in the JSON envelope and writes no stderr note', async () => {
    const { output, errors } = await run(pf('ranking', '--metric', 'revenue'));
    expect(output.data.attribution).toEqual(ATTRIBUTION);
    expect(errors.filter(line => line.startsWith('Data:'))).toEqual([]);
  });

  it.each([
    ['--table', ['--table']],
    ['--format csv', ['--format', 'csv']],
    ['--stream', ['--stream']],
    ['--fields project_id', ['--fields', 'project_id']],
    ['--stream --fields rank', ['--stream', '--fields', 'rank']],
  ])('names the source on stderr when %s drops it', async (_label, flags) => {
    const { errors, outputs } = await run(pf('ranking', '--metric', 'revenue', ...flags));
    expect(errors).toContain(CREDIT);
    expect(outputs.join('\n')).not.toContain('Data: Token Terminal');
  });

  it('writes no note when --fields keeps attribution', async () => {
    const { errors, output } = await run(pf('summary', '--projects', 'aave', '--fields', 'project_id,attribution'));
    expect(errors).not.toContain(CREDIT);
    expect(output.data.attribution).toEqual(ATTRIBUTION);
  });

  it('names the source when --fields keeps only part of attribution without the source', async () => {
    const { errors, output } = await run(pf('summary', '--projects', 'aave', '--fields', 'project_id,attribution.url'));
    expect(errors).toContain(CREDIT);
    expect(output.data.attribution).toEqual({ url: ATTRIBUTION.url });
  });

  it('writes no note when --fields keeps attribution.source', async () => {
    const { errors } = await run(pf('summary', '--projects', 'aave', '--fields', 'project_id,attribution.source'));
    expect(errors).not.toContain(CREDIT);
  });

  it('attributionNote ignores responses without a usable attribution', () => {
    expect(attributionNote({ data: [] }, { table: true })).toBeNull();
    expect(attributionNote([{ attribution: ATTRIBUTION }], { table: true })).toBeNull();
    expect(attributionNote({ attribution: { source: '' } }, { table: true })).toBeNull();
    expect(attributionNote({ attribution: { source: 'X' } }, { csv: true })).toBe('Data: X');
    expect(attributionNote({ attribution: ATTRIBUTION }, {})).toBeNull();
  });
});

describe('project-financials help', () => {
  it.each(['projects', 'timeseries', 'ranking', 'summary'])('%s --help says beta, subject to change, and Token Terminal', async (sub) => {
    const { outputs, calls } = await run(pf(sub, '--help'));
    const text = outputs.join('\n');
    expect(calls).toEqual([]);
    expect(text).toContain('Beta (v1beta1): subject to change without notice');
    expect(text).toContain('Token Terminal');
    expect(text).toContain(`Example: nansen research project-financials ${sub}`);
  });

  // The research handler prints its own help with console.log, as
  // `research chain-rank help` does.
  async function logged(argv) {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { calls } = await run(argv);
      return { calls, text: spy.mock.calls.map(args => args.join(' ')).join('\n') };
    } finally {
      spy.mockRestore();
    }
  }

  it('the category help lists the subcommands with the beta note', async () => {
    const { text, calls } = await logged(pf());
    expect(calls).toEqual([]);
    expect(text).toContain('subject to change without notice');
    for (const sub of ['projects', 'timeseries', 'ranking', 'summary']) expect(text).toContain(`  ${sub} `);
  });

  it('`<sub> help` prints the same page as `<sub> --help` instead of sending a request', async () => {
    const viaWord = await run(pf('summary', 'help'));
    const viaFlag = await run(pf('summary', '--help'));
    expect(viaWord.calls).toEqual([]);
    expect(viaWord.exitCode).toBeNull();
    expect(viaWord.outputs.join('\n')).toContain('project-financials summary — Financial summary');
    expect(viaWord.outputs).toEqual(viaFlag.outputs);
  });
});
