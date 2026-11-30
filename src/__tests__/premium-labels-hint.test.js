/**
 * `--premium-labels` hint: when the flag is not passed and a row comes back
 * with a blank label, the response adds `_meta.hints` and one stderr note.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runCLI, withPremiumLabelsHint, PREMIUM_LABELS_HINT } from '../cli.js';

const TOKEN = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const NOTE = `Note: ${PREMIUM_LABELS_HINT} (_meta.hints)`;

describe('withPremiumLabelsHint', () => {
  let errors;
  const errorOutput = msg => errors.push(msg);
  beforeEach(() => { errors = []; });

  it.each([
    ['empty string', ''],
    ['whitespace', '   '],
    ['null', null],
  ])('adds the hint when a label is %s', (_name, label) => {
    const result = { data: [{ address: 'a', address_label: 'Binance' }, { address: 'b', address_label: label }] };
    expect(withPremiumLabelsHint(result, 'address_label', undefined, errorOutput)).toEqual({
      ...result,
      _meta: { hints: [PREMIUM_LABELS_HINT] },
    });
    expect(errors).toEqual([NOTE]);
  });

  it('adds the hint when the label field is missing', () => {
    const result = { data: [{ address: 'a' }] };
    expect(withPremiumLabelsHint(result, 'address_label', undefined, errorOutput)._meta.hints).toEqual([PREMIUM_LABELS_HINT]);
  });

  it('reads rows nested under data.data and keeps other _meta keys and hints', () => {
    const result = { data: { data: [{ trader_address_label: '' }] }, _meta: { fromCache: true, hints: ['earlier'] } };
    expect(withPremiumLabelsHint(result, 'trader_address_label', undefined, errorOutput)._meta).toEqual({
      fromCache: true,
      hints: ['earlier', PREMIUM_LABELS_HINT],
    });
  });

  it('checks the named field only', () => {
    // A holders-style label next to a blank trader label is not this command's field.
    const result = { data: [{ trader_address_label: 'Wintermute', address_label: '' }] };
    expect(withPremiumLabelsHint(result, 'trader_address_label', undefined, errorOutput)).toBe(result);
    expect(errors).toEqual([]);
  });

  it.each([
    ['every row is labeled', { data: [{ address_label: 'Binance' }, { address_label: 'Coinbase' }] }, undefined],
    ['there are no rows', { data: [] }, undefined],
    ['the response has no row list', { data: { total: 1 } }, undefined],
    ['the flag is true', { data: [{ address_label: '' }] }, true],
    ['the flag is false', { data: [{ address_label: '' }] }, false],
  ])('leaves the result alone when %s', (_name, result, withLabels) => {
    expect(withPremiumLabelsHint(result, 'address_label', withLabels, errorOutput)).toBe(result);
    expect(errors).toEqual([]);
  });
});

describe('--premium-labels hint through runCLI', () => {
  let outputs;
  let errors;
  beforeEach(() => { outputs = []; errors = []; });

  const run = async (argv, method, response) => {
    const mock = vi.fn().mockResolvedValue(response);
    await runCLI(argv, {
      output: msg => outputs.push(msg),
      errorOutput: msg => errors.push(msg),
      exit: () => {},
      NansenAPIClass: function MockAPI() { this[method] = mock; },
    });
    return mock;
  };

  const COMMANDS = [
    ['token holders', ['research', 'token', 'holders', '--token', TOKEN, '--chain', 'solana'], 'tokenHolders', 'address_label'],
    ['token pnl', ['research', 'token', 'pnl', '--token', TOKEN, '--chain', 'solana'], 'tokenPnlLeaderboard', 'trader_address_label'],
    ['token perp-pnl-leaderboard', ['research', 'token', 'perp-pnl-leaderboard', '--symbol', 'BTC'], 'tokenPerpPnlLeaderboard', 'trader_address_label'],
    ['perp leaderboard', ['research', 'perp', 'leaderboard'], 'perpLeaderboard', 'trader_address_label'],
  ];

  describe.each(COMMANDS)('%s', (_name, argv, method, field) => {
    const rows = [{ address: 'a', [field]: 'Binance' }, { address: 'b', [field]: '' }];

    it('adds the hint and the stderr note when a row is unlabeled and the flag was not passed', async () => {
      const mock = await run(argv, method, { data: rows, pagination: { page: 1, per_page: 10, is_last_page: true } });

      // The request is unchanged: premium labels are still not asked for.
      expect(mock.mock.calls[0][0].withLabels).toBeUndefined();
      const payload = JSON.parse(outputs[0]);
      expect(payload.success).toBe(true);
      expect(payload.data.data).toEqual(rows);
      expect(payload.data.pagination).toEqual({ page: 1, per_page: 10, is_last_page: true });
      expect(payload.data._meta.hints).toEqual([PREMIUM_LABELS_HINT]);
      expect(errors.filter(line => line === NOTE)).toHaveLength(1);
    });

    it.each([
      ['--premium-labels', ['--premium-labels'], true],
      ['--premium-labels false', ['--premium-labels', 'false'], false],
    ])('adds no hint with %s', async (_label, extra, withLabels) => {
      const mock = await run([...argv, ...extra], method, { data: rows });

      expect(mock.mock.calls[0][0].withLabels).toBe(withLabels);
      expect(JSON.parse(outputs[0]).data._meta?.hints).toBeUndefined();
      expect(errors.some(line => line.includes('--premium-labels'))).toBe(false);
    });

    it('adds no hint when every row is labeled', async () => {
      await run(argv, method, { data: [{ address: 'a', [field]: 'Binance' }] });

      expect(JSON.parse(outputs[0]).data._meta?.hints).toBeUndefined();
      expect(errors.some(line => line.includes('--premium-labels'))).toBe(false);
    });
  });

  it('keeps the note on stderr when --fields drops _meta from stdout', async () => {
    await run(
      ['research', 'token', 'holders', '--token', TOKEN, '--chain', 'solana', '--fields', 'address,address_label'],
      'tokenHolders',
      { data: [{ address: 'a', address_label: '', ownership_percentage: 0.277 }] },
    );

    expect(JSON.parse(outputs[0])).toEqual({ success: true, data: { data: [{ address: 'a', address_label: '' }] } });
    expect(errors).toContain(NOTE);
  });
});
