/**
 * --dry-run / --yes gate on the perp commands that change Hyperliquid state
 * (order, close, cancel, leverage, transfer, approve-builder-fee).
 *
 * The signing seams (local secp256k1 signing, Privy typed-data signing) and the
 * only Hyperliquid submission seam (submitExchange) are spies, and global fetch
 * throws, so a dry run or a declined prompt that reached any of them fails the
 * test instead of passing quietly.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../wallet.js', async (importOriginal) => ({
  ...(await importOriginal()),
  showWallet: vi.fn(),
  getWalletConfig: vi.fn(() => ({})),
  exportWallet: vi.fn(),
}));

vi.mock('../keychain.js', () => ({
  retrievePassword: vi.fn(() => ({ password: null, source: null })),
}));

vi.mock('../hl-client.js', () => ({
  submitExchange: vi.fn(async () => ({ status: 'ok', response: { data: { statuses: [{ resting: { oid: 1 } }] } } })),
}));

vi.mock('../crypto.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, signSecp256k1: vi.fn(actual.signSecp256k1) };
});

vi.mock('../telemetry.js', async (importOriginal) => ({
  ...(await importOriginal()),
  trackPerpOrderCompleted: vi.fn(),
}));

const privyMocks = vi.hoisted(() => ({
  getWallet: vi.fn(),
  ethSignTypedDataV4: vi.fn(),
}));
vi.mock('../privy.js', async (importOriginal) => ({
  ...(await importOriginal()),
  PrivyClient: vi.fn().mockImplementation(function () {
    this.getWallet = privyMocks.getWallet;
    this.ethSignTypedDataV4 = privyMocks.ethSignTypedDataV4;
  }),
}));

import { exportWallet, getWalletConfig, showWallet } from '../wallet.js';
import { submitExchange } from '../hl-client.js';
import { signSecp256k1 } from '../crypto.js';
import { buildPerpCommands } from '../perp.js';
import { buildCommands } from '../cli.js';
import { HL_TESTNET_API_URL } from '../hl-env.js';

const WALLET = '0x' + '1'.repeat(40);
const BUILDER = '0x' + 'ab'.repeat(20);
const KEY = '11'.repeat(32);
const ETH = { name: 'ETH', asset_id: 1, sz_decimals: 4, max_leverage: 50 };

const ORDER = { coin: 'ETH', side: 'buy', size: '0.01', price: '2000', type: 'limit', wallet: 'x' };
const CLOSE = { coin: 'ETH', side: 'sell', size: '0.01', price: '2000', wallet: 'x' };
const CANCEL = { coin: 'ETH', oid: '4242', wallet: 'x' };
const LEVERAGE = { coin: 'ETH', leverage: '5', 'margin-type': 'isolated', wallet: 'x' };
const TRANSFER = { direction: 'perp-to-spot', amount: '500', wallet: 'x' };
const APPROVE = { wallet: 'x' };
// An open long, so `close` (sell) has something to close.
const LONG_ETH = [{ coin: 'ETH', szi: '0.02', entryPx: '1950' }];

function mockApi({
  approved = true,
  positions = [],
  orders = [],
  sanctioned = false,
} = {}) {
  return {
    request: vi.fn(async (endpoint) => {
      if (endpoint.startsWith('/api/v1/perp/meta')) return { assets: [ETH] };
      if (endpoint.startsWith('/api/v1/perp/builder-fee')) {
        return { approved, max_fee_rate: approved ? 80 : 0, required_fee: 80, builder_address: BUILDER };
      }
      if (endpoint.startsWith('/api/v1/perp/positions')) return { positions };
      if (endpoint.startsWith('/api/v1/perp/orders')) return { orders };
      if (endpoint.startsWith('/api/v1/sanctions/screen')) return { results: [{ address: WALLET, sanctioned }] };
      throw new Error(`unexpected endpoint ${endpoint}`);
    }),
  };
}

const called = (api, prefix) => api.request.mock.calls.some(([endpoint]) => endpoint.startsWith(prefix));

function expectNothingSigned() {
  expect(submitExchange).not.toHaveBeenCalled();
  expect(signSecp256k1).not.toHaveBeenCalled();
  expect(privyMocks.ethSignTypedDataV4).not.toHaveBeenCalled();
}

let originalFetch;
beforeEach(() => {
  submitExchange.mockClear();
  signSecp256k1.mockClear();
  exportWallet.mockReset().mockReturnValue({ evm: { privateKey: KEY } });
  showWallet.mockReturnValue({ name: 'x', evm: WALLET, provider: 'local' });
  getWalletConfig.mockReturnValue({});
  privyMocks.getWallet.mockReset().mockResolvedValue({ id: 'pw-1', address: WALLET });
  privyMocks.ethSignTypedDataV4.mockReset().mockResolvedValue({ signature: '0x' + '11'.repeat(65) });
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () => {
    throw new Error('no network in this test');
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function capture(extra = {}) {
  const out = [];
  const err = [];
  const cmds = buildPerpCommands({
    log: m => out.push(m),
    warn: () => {},
    confirmationLog: m => err.push(m),
    ...extra,
  });
  return { cmds, out, err, text: () => out.join('\n'), errText: () => err.join('\n') };
}

describe('perp --dry-run', () => {
  it('order: prints the plan and signs, approves and submits nothing', async () => {
    const { cmds, text } = capture();
    const api = mockApi({ approved: false, positions: [{ coin: 'ETH', szi: '0.5', entryPx: '1900', leverage: { type: 'cross', value: 10 } }] });

    const result = await cmds.order([], api, { 'dry-run': true }, {
      ...ORDER, type: 'market', 'take-profit': '2200', 'stop-loss': '1800',
    });

    expect(result).toBeUndefined();
    expectNothingSigned();
    // A dry run needs no key, so no password is read.
    expect(exportWallet).not.toHaveBeenCalled();
    const out = text();
    expect(out).toContain('Perp order plan — ETH');
    expect(out).toMatch(/Side:\s+buy \(long\)/);
    expect(out).toMatch(/Size:\s+0\.01 ETH/);
    expect(out).toMatch(/Type:\s+market \(IOC\)/);
    expect(out).toMatch(/Price:\s+2000 reference, worst fill 2060 \(3% slippage\)/);
    expect(out).toMatch(/Take-profit:\s+sell 0\.01 ETH, reduce-only, market when the price reaches 2200/);
    expect(out).toMatch(/Stop-loss:\s+sell 0\.01 ETH, reduce-only, market when the price reaches 1800/);
    expect(out).toMatch(/Est\. notional:\s+~\$20\.00 at the reference price, ~\$20\.60 at the worst fill/);
    expect(out).toMatch(/Leverage:\s+10x cross/);
    expect(out).toMatch(/Open position:\s+long 0\.5 @ 1900, 10x cross/);
    expect(out).toMatch(/Builder fee:.*Not yet approved/);
    expect(out).toContain('DRY RUN — nothing was sent to Hyperliquid');
    expect(out).not.toContain('quote');
    // The pre-submit header belongs to a real run only.
    expect(out).not.toContain('Perp Order:');
    // Screened like a real run would be right before signing.
    expect(called(api, '/api/v1/sanctions/screen')).toBe(true);
  });

  it('order: says the leverage is the account setting when there is no position', async () => {
    const { cmds, text } = capture();
    await cmds.order([], mockApi(), { 'dry-run': true }, ORDER);
    expect(text()).toMatch(/Leverage:\s+your current ETH setting, unchanged by this order/);
    expect(text()).toMatch(/Price:\s+2000$/m);
    expectNothingSigned();
  });

  it('order: shows the signed take-profit and stop-loss legs, not just their prices', async () => {
    const { cmds, text } = capture();
    await cmds.order([], mockApi(), { 'dry-run': true }, {
      ...ORDER, 'take-profit': '2200', 'stop-loss': '1800',
    });
    const out = text();
    expect(out).toMatch(/Take-profit:\s+sell 0\.01 ETH, reduce-only, market when the price reaches 2200$/m);
    expect(out).toMatch(/Stop-loss:\s+sell 0\.01 ETH, reduce-only, market when the price reaches 1800$/m);
    expectNothingSigned();
  });

  it('order: a nonzero notional below one cent is not shown as $0.00', async () => {
    const { cmds, text } = capture();
    await cmds.order([], mockApi(), { 'dry-run': true }, { ...ORDER, size: '0.0001', price: '40' });
    expect(text()).toMatch(/Est\. notional:\s+<\$0\.01$/m);
    expectNothingSigned();
  });

  it('order: computes the notional from the signed strings without float rounding', async () => {
    const { cmds, text } = capture();
    // 1.005 * 1 is 1.00499999... as a float, which toFixed(2) shows as 1.00.
    await cmds.order([], mockApi(), { 'dry-run': true }, { ...ORDER, size: '1.005', price: '1' });
    expect(text()).toMatch(/Est\. notional:\s+~\$1\.01$/m);
    expectNothingSigned();
  });

  it('order: still runs the normal validation', async () => {
    const { cmds } = capture();
    await expect(cmds.order([], mockApi(), { 'dry-run': true }, { ...ORDER, side: 'lng' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expectNothingSigned();
  });

  it('order: a blocked wallet fails the preview the same way a real run would', async () => {
    const { cmds } = capture();
    await expect(cmds.order([], mockApi({ sanctioned: true }), { 'dry-run': true }, ORDER))
      .rejects.toMatchObject({ code: 'SANCTIONED' });
    expectNothingSigned();
  });

  it('order: needs no password for an encrypted wallet', async () => {
    getWalletConfig.mockReturnValue({ passwordHash: 'hash', defaultWallet: 'x' });
    const { cmds, text } = capture();
    await cmds.order([], mockApi(), { 'dry-run': true }, ORDER);
    expect(text()).toContain('Perp order plan — ETH');
    expect(exportWallet).not.toHaveBeenCalled();
    expectNothingSigned();
  });

  it('order: a Privy wallet whose id does not match its address fails the preview', async () => {
    showWallet.mockReturnValue({ name: 'x', evm: WALLET, provider: 'privy', privyWalletIds: { evm: 'pw-1' } });
    privyMocks.getWallet.mockResolvedValue({ id: 'pw-1', address: '0x' + '2'.repeat(40) });
    const { cmds } = capture();
    await expect(cmds.order([], mockApi(), { 'dry-run': true }, ORDER)).rejects.toThrow(/does not match/);
    expectNothingSigned();
  });

  it('order: a Privy wallet is never asked to sign', async () => {
    showWallet.mockReturnValue({ name: 'x', evm: WALLET, provider: 'privy', privyWalletIds: { evm: 'pw-1' } });
    const { cmds } = capture();
    await cmds.order([], mockApi({ approved: false }), { 'dry-run': true }, ORDER);
    expectNothingSigned();
  });

  it('close: a malformed entry for another coin does not switch off the ETH checks', async () => {
    const { cmds } = capture();
    // A long ETH position next to a BTC entry with an unreadable size.
    const api = mockApi({ positions: [{ coin: 'ETH', szi: '0.02' }, { coin: 'BTC', szi: 1e-7 }, { coin: 'SOL', szi: null }] });
    await expect(cmds.close([], api, { 'dry-run': true }, { ...CLOSE, side: 'buy' }))
      .rejects.toThrow(/Cannot close a long ETH position with --side buy/);
    expectNothingSigned();
  });

  it('close: a malformed entry for another coin still lets a dry run see no ETH position', async () => {
    const { cmds } = capture();
    await expect(cmds.close([], mockApi({ positions: [{ coin: 'BTC' }] }), { 'dry-run': true }, CLOSE))
      .rejects.toMatchObject({ code: 'NO_OPEN_POSITION' });
  });

  it('close: an entry with no coin name is skipped and does not switch off the ETH checks', async () => {
    const { cmds } = capture();
    const api = mockApi({ positions: [null, 'junk', { szi: '0.5' }, { coin: null, szi: '1' }, { coin: 'ETH', szi: '0.02' }] });
    await expect(cmds.close([], api, { 'dry-run': true }, { ...CLOSE, side: 'buy' }))
      .rejects.toThrow(/Cannot close a long ETH position with --side buy/);
  });

  it('close: the first ETH entry wins when the list has two', async () => {
    const { cmds, text } = capture();
    const api = mockApi({ positions: [{ coin: 'ETH', szi: '0.5' }, { coin: 'eth', szi: '0' }] });
    await cmds.close([], api, { 'dry-run': true }, CLOSE);
    expect(text()).toMatch(/Open position:\s+long 0\.5/);
  });

  it('close: a dry run for an unknown coin reports the unknown symbol, not "no position"', async () => {
    const { cmds } = capture();
    const err = await cmds.close([], mockApi({ positions: [] }), { 'dry-run': true }, { ...CLOSE, coin: 'ZZZZ' }).catch(e => e);
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.message).toMatch(/^Unknown perp symbol ZZZZ\./);
    expectNothingSigned();
  });

  it('close: a dry run screens a sanctioned wallet even when it has no position', async () => {
    const { cmds } = capture();
    const err = await cmds.close([], mockApi({ positions: [], sanctioned: true }), { 'dry-run': true }, CLOSE).catch(e => e);
    expect(err.code).toBe('SANCTIONED');
    expectNothingSigned();
  });

  it('close: the NO_OPEN_POSITION message says the data can lag a fresh fill', async () => {
    const { cmds } = capture();
    await expect(cmds.close([], mockApi({ positions: [] }), { 'dry-run': true }, CLOSE))
      .rejects.toThrow(/may not show it yet; retry in a few seconds/);
  });

  it('close: a zero-size ETH entry is no position, not a failed read', async () => {
    const { cmds } = capture();
    await expect(cmds.close([], mockApi({ positions: [{ coin: 'ETH', szi: '0.0' }] }), { 'dry-run': true }, CLOSE))
      .rejects.toMatchObject({ code: 'NO_OPEN_POSITION' });
    expectNothingSigned();
  });

  it('close: fails the preview when there is no open position to close', async () => {
    const { cmds, text } = capture();
    const api = mockApi({ positions: [{ coin: 'BTC', szi: '0.1' }] });
    await expect(cmds.close([], api, { 'dry-run': true }, CLOSE))
      .rejects.toMatchObject({ code: 'NO_OPEN_POSITION', message: expect.stringMatching(/No open ETH position to close/) });
    expectNothingSigned();
    expect(text()).not.toContain('DRY RUN');
  });

  it.each([
    ['a failed read', () => { throw new Error('positions down'); }],
    ['positions as an object', () => ({ positions: {} })],
    ['positions as a string', () => ({ positions: 'oops' })],
    ['no positions field', () => ({})],
    ['an ETH entry with no size', () => ({ positions: [{ coin: 'ETH' }] })],
    ['an ETH entry with an unreadable size', () => ({ positions: [{ coin: 'ETH', szi: 'abc' }] })],
  ])('close: %s still previews (Hyperliquid checks on submit)', async (_label, positionsResponse) => {
    const { cmds, text } = capture();
    const base = mockApi();
    const api = {
      request: vi.fn(async (endpoint, ...rest) => {
        if (endpoint.startsWith('/api/v1/perp/positions')) return positionsResponse();
        return base.request(endpoint, ...rest);
      }),
    };
    await cmds.close([], api, { 'dry-run': true }, CLOSE);
    expectNothingSigned();
    expect(text()).toMatch(/Open position:\s+could not be loaded/);
  });

  it('close: prints the plan and submits nothing', async () => {
    const { cmds, text } = capture();
    const api = mockApi({ positions: [{ coin: 'ETH', szi: '0.02', entryPx: '1950' }] });
    await cmds.close([], api, { 'dry-run': true }, CLOSE);
    expectNothingSigned();
    const out = text();
    expect(out).toContain('Perp close plan — ETH');
    expect(out).toMatch(/Side:\s+sell \(closes a long, reduce-only\)/);
    expect(out).toMatch(/Price:\s+2000 reference, worst fill 1940 \(3% slippage\)/);
    expect(out).toMatch(/Est\. notional:\s+~\$20\.00 at the reference price, ~\$19\.40 at the worst fill/);
    expect(out).toMatch(/Open position:\s+long 0\.02 @ 1950/);
  });

  it('shows the open position size exactly as the exchange reports it', async () => {
    const { cmds, text } = capture();
    const api = mockApi({ positions: [{ coin: 'ETH', szi: '-12345678.123456789', entryPx: '1950' }] });
    await cmds.leverage([], api, { 'dry-run': true }, LEVERAGE);
    expect(text()).toMatch(/Open position:\s+short 12345678\.123456789 @ 1950/);
  });

  it('reads the position side from the size string, even when a float would round it to zero', async () => {
    const { cmds, text } = capture();
    const tiny = `0.${'0'.repeat(330)}1`;
    const api = mockApi({ positions: [{ coin: 'ETH', szi: `-${tiny}`, entryPx: '1950' }] });
    await cmds.leverage([], api, { 'dry-run': true }, LEVERAGE);
    expect(text()).toMatch(new RegExp(`Open position:\\s+short ${tiny.replace('.', '\\.')} @ 1950`));
  });

  it('treats a zero position size as no position', async () => {
    for (const szi of ['0.000', '-0', '0']) {
      const { cmds, text } = capture();
      await cmds.leverage([], mockApi({ positions: [{ coin: 'ETH', szi, entryPx: '1950' }] }), { 'dry-run': true }, LEVERAGE);
      expect(text()).toMatch(/Open position:\s+none/);
    }
  });

  it('treats a malformed position size as a failed read, not as no position', async () => {
    for (const szi of ['12abc', '', undefined]) {
      const { cmds, text } = capture();
      await cmds.leverage([], mockApi({ positions: [{ coin: 'ETH', szi, entryPx: '1950' }] }), { 'dry-run': true }, LEVERAGE);
      expect(text()).toMatch(/Open position:\s+could not be loaded/);
    }
  });

  it('close: the direction check rejects the wrong side of a short', async () => {
    const { cmds } = capture();
    const api = mockApi({ positions: [{ coin: 'ETH', szi: '-0.02' }] });
    await expect(cmds.close([], api, { 'dry-run': true }, CLOSE))
      .rejects.toThrow(/Cannot close a short ETH position with --side sell/);
    expectNothingSigned();
  });

  it('describes the builder-fee approval as what a real run would do', async () => {
    const { cmds, text } = capture();
    await cmds.order([], mockApi({ approved: false }), { 'dry-run': true }, ORDER);
    expect(text()).toMatch(/Not yet approved: submitting signs and sends a one-time approval/);
    expect(text()).not.toMatch(/is signed and submitted first/);
  });

  it('close: the direction check still rejects the wrong side', async () => {
    const { cmds } = capture();
    const api = mockApi({ positions: [{ coin: 'ETH', szi: '0.02' }] });
    await expect(cmds.close([], api, { 'dry-run': true }, { ...CLOSE, side: 'buy' }))
      .rejects.toThrow(/Cannot close a long ETH position with --side buy/);
    expectNothingSigned();
  });

  it('cancel: prints the matching open order and submits nothing', async () => {
    const { cmds, text } = capture();
    const api = mockApi({ orders: [{ coin: 'ETH', side: 'B', sz: '0.01', limitPx: '1990', oid: 4242 }] });
    await cmds.cancel([], api, { 'dry-run': true }, CANCEL);
    expectNothingSigned();
    expect(text()).toContain('Perp cancel plan — ETH');
    expect(text()).toMatch(/Order id:\s+4242/);
    expect(text()).toMatch(/Order:\s+buy 0\.01 @ 1990/);
  });

  it('cancel: flags an order id that is not open', async () => {
    const { cmds, text } = capture();
    await cmds.cancel([], mockApi(), { 'dry-run': true }, CANCEL);
    expect(text()).toMatch(/Order:\s+not among the open ETH orders/);
    expectNothingSigned();
  });

  it('leverage: prints the plan and submits nothing', async () => {
    const { cmds, text } = capture();
    await cmds.leverage([], mockApi(), { 'dry-run': true }, LEVERAGE);
    expectNothingSigned();
    expect(text()).toContain('Perp leverage plan — ETH');
    expect(text()).toMatch(/Leverage:\s+5x/);
    expect(text()).toMatch(/Margin type:\s+isolated/);
    expect(text()).toMatch(/Asset maximum:\s+50x/);
  });

  it('leverage: the asset maximum check still applies', async () => {
    const { cmds } = capture();
    await expect(cmds.leverage([], mockApi(), { 'dry-run': true }, { ...LEVERAGE, leverage: '51' }))
      .rejects.toThrow(/exceeds the 50x maximum/);
    expectNothingSigned();
  });
});

describe('perp NANSEN_REQUIRE_CONFIRM (stdin is not a terminal)', () => {
  it.each([
    ['order', ORDER],
    ['close', CLOSE],
    ['cancel', CANCEL],
    ['leverage', LEVERAGE],
  ])('%s: refuses with CONFIRMATION_REQUIRED before any request or signature', async (name, options) => {
    const promptFn = vi.fn();
    const { cmds } = capture({ isTTY: false, promptFn, env: { NANSEN_REQUIRE_CONFIRM: '1' } });
    const api = mockApi({ positions: LONG_ETH });

    const err = await cmds[name]([], api, {}, options).catch(e => e);

    expect(err.code).toBe('CONFIRMATION_REQUIRED');
    expect(promptFn).not.toHaveBeenCalled();
    // No API request at all: any of them could pay for itself via x402.
    expect(api.request).not.toHaveBeenCalled();
    expect(exportWallet).not.toHaveBeenCalled();
    expectNothingSigned();
  });

  it('--yes still submits', async () => {
    const { cmds } = capture({ isTTY: false, env: { NANSEN_REQUIRE_CONFIRM: '1' } });
    await cmds.leverage([], mockApi(), { yes: true }, LEVERAGE);
    expect(submitExchange).toHaveBeenCalledTimes(1);
  });
});

describe('perp confirmation prompt (stdin is a terminal)', () => {
  it.each([
    ['order', ORDER, 'Submit this order to Hyperliquid?'],
    ['close', CLOSE, 'Submit this close order to Hyperliquid?'],
    ['cancel', CANCEL, 'Submit this cancel to Hyperliquid?'],
    ['leverage', LEVERAGE, 'Submit this leverage change to Hyperliquid?'],
  ])('%s: declining exits with CONFIRMATION_DECLINED and signs nothing', async (name, options, question) => {
    const promptFn = vi.fn(async () => 'n');
    const { cmds, errText, text } = capture({ isTTY: true, promptFn });
    const api = mockApi({ approved: false, positions: LONG_ETH });

    const err = await cmds[name]([], api, {}, options).catch(e => e);

    expect(err.code).toBe('CONFIRMATION_DECLINED');
    expect(promptFn).toHaveBeenCalledWith(`${question} [y/N] `);
    expectNothingSigned();
    // The plan is shown on the prompt's channel, not stdout.
    expect(errText()).toContain(`Perp ${name} plan — ETH`);
    expect(text()).not.toContain('plan — ETH');
    // A declined action never decrypts the wallet.
    expect(exportWallet).not.toHaveBeenCalled();
  });

  it('close with no position: the prompt plan warns that Hyperliquid will reject it', async () => {
    const promptFn = vi.fn(async () => 'n');
    const { cmds, errText } = capture({ isTTY: true, promptFn });
    const err = await cmds.close([], mockApi({ positions: [] }), {}, CLOSE).catch(e => e);
    expect(err.code).toBe('CONFIRMATION_DECLINED');
    expect(errText()).toMatch(/Warning:\s+no open ETH position in the positions data; Hyperliquid rejects a reduce-only close/);
    expectNothingSigned();
  });

  it('close with a position: the prompt plan has no warning', async () => {
    const promptFn = vi.fn(async () => 'n');
    const { cmds, errText } = capture({ isTTY: true, promptFn });
    await cmds.close([], mockApi({ positions: LONG_ETH }), {}, CLOSE).catch(() => {});
    expect(errText()).not.toContain('Warning');
  });

  it('loads the wallet key only after the user confirms', async () => {
    const promptFn = vi.fn(async () => {
      expect(exportWallet).not.toHaveBeenCalled();
      return 'yes';
    });
    const { cmds } = capture({ isTTY: true, promptFn });
    await cmds.leverage([], mockApi(), {}, LEVERAGE);
    expect(promptFn).toHaveBeenCalledTimes(1);
    expect(exportWallet).toHaveBeenCalledTimes(1);
    expect(submitExchange).toHaveBeenCalledTimes(1);
  });

  it('accepting the prompt signs and submits, approval first', async () => {
    const promptFn = vi.fn(async () => 'y');
    const { cmds } = capture({ isTTY: true, promptFn });
    await cmds.order([], mockApi({ approved: false }), {}, ORDER);
    expect(promptFn).toHaveBeenCalledTimes(1);
    expect(submitExchange.mock.calls.map(([c]) => c.action.type)).toEqual(['approveBuilderFee', 'order']);
  });

  it.each([
    ['--yes', { yes: true }, {}],
    ['-y', { y: true }, {}],
    ['NANSEN_YES=1', {}, { NANSEN_YES: '1' }],
  ])('%s skips the prompt', async (_label, flags, env) => {
    const promptFn = vi.fn(async () => 'n');
    const { cmds } = capture({ isTTY: true, promptFn, env });
    const api = mockApi();
    await cmds.order([], api, flags, ORDER);
    expect(promptFn).not.toHaveBeenCalled();
    expect(submitExchange).toHaveBeenCalledTimes(1);
    // No plan is built when nobody will read it.
    expect(called(api, '/api/v1/perp/positions')).toBe(false);
  });

  it('a terminal with no prompt available refuses instead of submitting', async () => {
    const { cmds } = capture({ isTTY: true });
    await expect(cmds.leverage([], mockApi(), {}, LEVERAGE))
      .rejects.toMatchObject({ code: 'CONFIRMATION_UNAVAILABLE' });
    expectNothingSigned();
  });
});

describe('perp off a terminal (agents, CI, pipes)', () => {
  it.each([
    ['order', ORDER],
    ['close', CLOSE],
    ['cancel', CANCEL],
    ['leverage', LEVERAGE],
  ])('%s proceeds without a prompt, as before', async (name, options) => {
    const promptFn = vi.fn(async () => 'n');
    const { cmds, text } = capture({ isTTY: false, promptFn });
    const api = mockApi({ positions: LONG_ETH });
    await cmds[name]([], api, {}, options);
    expect(promptFn).not.toHaveBeenCalled();
    expect(submitExchange).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain('plan — ETH');
    // The unprompted path makes no extra reads for a plan.
    if (name !== 'close') expect(called(api, '/api/v1/perp/positions')).toBe(false);
    expect(called(api, '/api/v1/perp/orders')).toBe(false);
  });

  it.each([
    ['a failed read', () => { throw new Error('positions down'); }],
    ['a malformed ETH entry', () => ({ positions: [{ coin: 'ETH', szi: 'abc' }] })],
  ])('a real close with %s still goes to Hyperliquid', async (_label, positionsResponse) => {
    const { cmds } = capture({ isTTY: false });
    const base = mockApi();
    const api = {
      request: vi.fn(async (endpoint, ...rest) => {
        if (endpoint.startsWith('/api/v1/perp/positions')) return positionsResponse();
        return base.request(endpoint, ...rest);
      }),
    };
    await cmds.close([], api, {}, CLOSE);
    expect(submitExchange).toHaveBeenCalledTimes(1);
  });

  it('a real close with no position in the positions data still goes to Hyperliquid', async () => {
    // The proxy's positions can lag a fill that just happened; only a dry run
    // fails on "no position". Hyperliquid holds the live state and decides.
    const { cmds } = capture({ isTTY: false });
    await cmds.close([], mockApi({ positions: [] }), {}, CLOSE);
    expect(submitExchange).toHaveBeenCalledTimes(1);
  });

  it('still reports a missing password before a metadata outage', async () => {
    getWalletConfig.mockReturnValue({ passwordHash: 'hash', defaultWallet: 'x' });
    const { cmds } = capture({ isTTY: false });
    const api = { request: vi.fn(async () => { throw new Error('proxy down'); }) };
    await expect(cmds.order([], api, {}, ORDER)).rejects.toMatchObject({ code: 'PASSWORD_REQUIRED' });
    expectNothingSigned();
  });
});

describe('perp guard wiring through the CLI command table', () => {
  it('nansen perp order asks the terminal user before submitting', async () => {
    const confirmationPromptFn = vi.fn(async () => 'no');
    const stderr = [];
    const cmds = buildCommands({
      log: () => {},
      isTTY: true,
      confirmationPromptFn,
      confirmationLog: m => stderr.push(m),
    });
    const err = await cmds.perp(['order'], mockApi(), {}, ORDER).catch(e => e);
    expect(err.code).toBe('CONFIRMATION_DECLINED');
    expect(confirmationPromptFn).toHaveBeenCalledTimes(1);
    expect(stderr.join('\n')).toContain('Perp order plan — ETH');
    expectNothingSigned();
  });

  it('nansen perp leverage --dry-run returns without submitting', async () => {
    const out = [];
    const cmds = buildCommands({ log: m => out.push(m) });
    await cmds.perp(['leverage'], mockApi(), { 'dry-run': true }, LEVERAGE);
    expect(out.join('\n')).toContain('Perp leverage plan — ETH');
    expectNothingSigned();
  });
});

// transfer and approve-builder-fee sign one action each (usdClassTransfer,
// approveBuilderFee). approve-builder-fee only signs when the fee is not yet
// approved, so these cases use approved: false unless they say otherwise.
describe('perp transfer and approve-builder-fee', () => {
  const COMMANDS = [
    ['transfer', TRANSFER, 'Perp transfer plan — USDC', 'Submit this transfer to Hyperliquid?', 'usdClassTransfer'],
    ['approve-builder-fee', APPROVE, 'Perp builder-fee approval plan', 'Submit this builder-fee approval to Hyperliquid?', 'approveBuilderFee'],
  ];

  it('transfer --dry-run prints the direction and the signed amount, and signs nothing', async () => {
    const { cmds, text } = capture();
    await cmds.transfer([], mockApi(), { 'dry-run': true }, { ...TRANSFER, amount: '12.50' });
    expectNothingSigned();
    expect(text()).toContain('Perp transfer plan — USDC');
    expect(text()).toMatch(/Direction:\s+Perps → Spot/);
    expect(text()).toMatch(/Amount:\s+12\.5 USDC/);
    expect(text()).toContain('DRY RUN — nothing was sent to Hyperliquid');
  });

  it('approve-builder-fee --dry-run prints the builder and the maximum rate, and signs nothing', async () => {
    const { cmds, text } = capture();
    await cmds['approve-builder-fee']([], mockApi({ approved: false }), { 'dry-run': true }, APPROVE);
    expectNothingSigned();
    expect(text()).toContain('Perp builder-fee approval plan');
    expect(text()).toMatch(new RegExp(`Builder:\\s+${BUILDER}`));
    expect(text()).toMatch(/Max fee rate:\s+0\.08% of the order value/);
    expect(text()).toContain('DRY RUN — nothing was sent to Hyperliquid');
  });

  it('approve-builder-fee --dry-run on an approved wallet says so and has nothing to preview', async () => {
    const { cmds, text } = capture();
    await cmds['approve-builder-fee']([], mockApi({ approved: true }), { 'dry-run': true }, APPROVE);
    expect(text()).toContain('Builder fee already approved');
    expect(text()).not.toContain('plan');
    expectNothingSigned();
  });

  it('transfer --dry-run still refuses an amount Hyperliquid cannot parse', async () => {
    const { cmds } = capture();
    await expect(cmds.transfer([], mockApi(), { 'dry-run': true }, { ...TRANSFER, amount: '1e21' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expectNothingSigned();
  });

  // The amount is signed as an 8-decimal string; an input that string can't
  // carry exactly is refused rather than signed as a different amount.
  it.each([
    ['0.000000019', '0.00000002'],
    ['12.345678901', '12.3456789'],
    ['9007199254740993', '9007199254740992'],
  ])('transfer refuses --amount %s, which would be signed as %s, before any request', async (amount, signed) => {
    for (const flags of [{ 'dry-run': true }, { yes: true }]) {
      const { cmds } = capture();
      const api = mockApi();
      const err = await cmds.transfer([], api, flags, { ...TRANSFER, amount }).catch(e => e);
      expect(err.code).toBe('INVALID_INPUT');
      expect(err.message).toContain(`signed as ${signed}`);
      expect(api.request).not.toHaveBeenCalled();
      expect(exportWallet).not.toHaveBeenCalled();
      expectNothingSigned();
    }
  });

  it.each([
    ['25', '25'],
    ['25.0', '25'],
    ['025', '25'],
    ['0.1', '0.1'],
    ['.5', '0.5'],
    ['12.50', '12.5'],
    ['0.00000001', '0.00000001'],
    ['12.34567890', '12.3456789'],
  ])('transfer --dry-run accepts --amount %s and plans %s USDC', async (amount, planned) => {
    const { cmds, text } = capture();
    await cmds.transfer([], mockApi(), { 'dry-run': true }, { ...TRANSFER, amount });
    expect(text()).toMatch(new RegExp(`Amount:\\s+${planned.replace('.', '\\.')} USDC`));
    expectNothingSigned();
  });

  it('transfer --dry-run refuses a testnet NANSEN_HL_API_URL, as a real run does', async () => {
    const prev = process.env.NANSEN_HL_API_URL;
    process.env.NANSEN_HL_API_URL = HL_TESTNET_API_URL;
    try {
      const { cmds } = capture();
      await expect(cmds.transfer([], mockApi(), { 'dry-run': true }, TRANSFER))
        .rejects.toMatchObject({ code: 'UNSUPPORTED_NETWORK' });
      expectNothingSigned();
    } finally {
      if (prev === undefined) delete process.env.NANSEN_HL_API_URL;
      else process.env.NANSEN_HL_API_URL = prev;
    }
  });

  it.each(COMMANDS)('%s --dry-run: a blocked wallet fails the preview', async (name, options) => {
    const { cmds } = capture();
    await expect(cmds[name]([], mockApi({ approved: false, sanctioned: true }), { 'dry-run': true }, options))
      .rejects.toMatchObject({ code: 'SANCTIONED' });
    expectNothingSigned();
  });

  it.each(COMMANDS)('%s --dry-run: needs no password for an encrypted wallet', async (name, options, title) => {
    getWalletConfig.mockReturnValue({ passwordHash: 'hash', defaultWallet: 'x' });
    const { cmds, text } = capture();
    await cmds[name]([], mockApi({ approved: false }), { 'dry-run': true }, options);
    expect(text()).toContain(title);
    expect(exportWallet).not.toHaveBeenCalled();
    expectNothingSigned();
  });

  it.each(COMMANDS)('%s: NANSEN_REQUIRE_CONFIRM refuses before any request or signature', async (name, options) => {
    const promptFn = vi.fn();
    const { cmds } = capture({ isTTY: false, promptFn, env: { NANSEN_REQUIRE_CONFIRM: '1' } });
    const api = mockApi({ approved: false });
    const err = await cmds[name]([], api, {}, options).catch(e => e);
    expect(err.code).toBe('CONFIRMATION_REQUIRED');
    expect(promptFn).not.toHaveBeenCalled();
    expect(api.request).not.toHaveBeenCalled();
    expect(exportWallet).not.toHaveBeenCalled();
    expectNothingSigned();
  });

  it.each(COMMANDS)('%s: NANSEN_REQUIRE_CONFIRM with --yes submits', async (name, options, _title, _question, type) => {
    const { cmds } = capture({ isTTY: false, env: { NANSEN_REQUIRE_CONFIRM: '1' } });
    await cmds[name]([], mockApi({ approved: false }), { yes: true }, options);
    expect(submitExchange.mock.calls.map(([c]) => c.action.type)).toEqual([type]);
  });

  it.each(COMMANDS)('%s: declining the terminal prompt exits with CONFIRMATION_DECLINED and signs nothing', async (name, options, title, question) => {
    const promptFn = vi.fn(async () => 'n');
    const { cmds, errText, text } = capture({ isTTY: true, promptFn });
    const err = await cmds[name]([], mockApi({ approved: false }), {}, options).catch(e => e);
    expect(err.code).toBe('CONFIRMATION_DECLINED');
    expect(promptFn).toHaveBeenCalledWith(`${question} [y/N] `);
    expect(errText()).toContain(title);
    expect(text()).not.toContain(title);
    expect(exportWallet).not.toHaveBeenCalled();
    expectNothingSigned();
  });

  it.each(COMMANDS)('%s: accepting the terminal prompt loads the key afterwards and submits once', async (name, options, _title, _question, type) => {
    const promptFn = vi.fn(async () => {
      expect(exportWallet).not.toHaveBeenCalled();
      return 'y';
    });
    const { cmds } = capture({ isTTY: true, promptFn });
    await cmds[name]([], mockApi({ approved: false }), {}, options);
    expect(promptFn).toHaveBeenCalledTimes(1);
    expect(exportWallet).toHaveBeenCalledTimes(1);
    expect(submitExchange.mock.calls.map(([c]) => c.action.type)).toEqual([type]);
  });

  it.each(COMMANDS)('%s: off a terminal it submits without a prompt, as before', async (name, options, title, _question, type) => {
    const promptFn = vi.fn(async () => 'n');
    const { cmds, text } = capture({ isTTY: false, promptFn });
    await cmds[name]([], mockApi({ approved: false }), {}, options);
    expect(promptFn).not.toHaveBeenCalled();
    expect(text()).not.toContain(title);
    expect(submitExchange.mock.calls.map(([c]) => c.action.type)).toEqual([type]);
  });

  it('approve-builder-fee on an approved wallet does not prompt or sign', async () => {
    const promptFn = vi.fn(async () => 'y');
    const { cmds, text } = capture({ isTTY: true, promptFn });
    await cmds['approve-builder-fee']([], mockApi({ approved: true }), {}, APPROVE);
    expect(text()).toContain('Builder fee already approved');
    expect(promptFn).not.toHaveBeenCalled();
    expectNothingSigned();
  });

  it('transfer signs with a nonce taken after the prompt is answered', async () => {
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const promptFn = vi.fn(async () => {
        now += 60 * 60 * 1000; // the user takes an hour to answer
        return 'y';
      });
      const { cmds } = capture({ isTTY: true, promptFn });
      await cmds.transfer([], mockApi(), {}, TRANSFER);
      const [{ action, nonce }] = submitExchange.mock.calls[0];
      expect(nonce).toBe(now);
      expect(action.nonce).toBe(now);
      expect(action.amount).toBe('500');
      expect(action.toPerp).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('nansen perp transfer --dry-run through the CLI command table returns without submitting', async () => {
    const out = [];
    const cmds = buildCommands({ log: m => out.push(m) });
    await cmds.perp(['transfer'], mockApi(), { 'dry-run': true }, TRANSFER);
    expect(out.join('\n')).toContain('Perp transfer plan — USDC');
    expectNothingSigned();
  });

  it('nansen perp approve-builder-fee asks the terminal user before submitting', async () => {
    const confirmationPromptFn = vi.fn(async () => 'no');
    const stderr = [];
    const cmds = buildCommands({ log: () => {}, isTTY: true, confirmationPromptFn, confirmationLog: m => stderr.push(m) });
    const err = await cmds.perp(['approve-builder-fee'], mockApi({ approved: false }), {}, APPROVE).catch(e => e);
    expect(err.code).toBe('CONFIRMATION_DECLINED');
    expect(stderr.join('\n')).toContain('Perp builder-fee approval plan');
    expectNothingSigned();
  });
});

// "The asset list loaded and the symbol is not in it" used to share
// META_UNAVAILABLE (retryable, "could not load") with a real outage, so a typo
// or a spot name told the user to retry an outage that never happened.
describe('perp unknown symbol vs metadata outage', () => {
  const COMMANDS = [
    ['order', ORDER],
    ['cancel', CANCEL],
    ['close', CLOSE],
    ['leverage', LEVERAGE],
  ];

  // Answers only the meta read; any other request (positions, builder fee,
  // screening) fails the test by throwing an unexpected endpoint.
  function metaOnlyApi(meta) {
    return {
      request: vi.fn(async (endpoint) => {
        if (endpoint.startsWith('/api/v1/perp/meta')) {
          if (meta instanceof Error) throw meta;
          return meta;
        }
        throw new Error(`unexpected endpoint ${endpoint}`);
      }),
    };
  }

  describe.each(COMMANDS)('%s', (name, base) => {
    beforeEach(() => showWallet.mockClear());

    it.each(['FOOBARX', 'PURR/USDC', '@107'])('rejects %s as an unknown symbol before the wallet lookup', async (symbol) => {
      const api = metaOnlyApi({ assets: [ETH] });
      const err = await capture().cmds[name]([], api, { 'dry-run': true }, { ...base, coin: symbol }).catch(e => e);
      expect(err.code).toBe('INVALID_INPUT');
      expect(err.message).toBe(`Unknown perp symbol ${symbol}. List the tradable symbols with: nansen perp meta --all`);
      expect(api.request).toHaveBeenCalledTimes(1);
      expect(api.request.mock.calls[0][0]).toBe('/api/v1/perp/meta');
      expect(showWallet).not.toHaveBeenCalled();
      expect(exportWallet).not.toHaveBeenCalled();
      expectNothingSigned();
    });

    it.each([
      ['the meta request fails', new Error('503 upstream')],
      ['the asset list is empty', { assets: [] }],
      ['the asset list is missing', {}],
      ['the matched asset has a malformed id', { assets: [{ ...ETH, asset_id: '1' }] }],
    ])('still reports META_UNAVAILABLE when %s', async (_label, meta) => {
      // Past the meta read the command needs the full mock (positions,
      // screening); the outage must still stop it before anything is signed.
      const full = mockApi({ positions: LONG_ETH });
      const api = {
        request: vi.fn(async (endpoint, ...rest) => {
          if (endpoint.startsWith('/api/v1/perp/meta')) {
            if (meta instanceof Error) throw meta;
            return meta;
          }
          return full.request(endpoint, ...rest);
        }),
      };
      const err = await capture().cmds[name]([], api, { 'dry-run': true }, base).catch(e => e);
      expect(err.code).toBe('META_UNAVAILABLE');
      expectNothingSigned();
    });
  });

  it('a lower-case known symbol still resolves', async () => {
    const { cmds, text } = capture();
    await cmds.order([], mockApi(), { 'dry-run': true }, { ...ORDER, coin: 'eth' });
    expect(text()).toContain('Perp order plan — ETH');
    expectNothingSigned();
  });

  it('ignores null and nameless entries in the asset list', async () => {
    const api = metaOnlyApi({ assets: [null, { asset_id: 9 }, ETH] });
    const err = await capture().cmds.order([], api, { 'dry-run': true }, { ...ORDER, coin: 'FOOBARX' }).catch(e => e);
    expect(err.code).toBe('INVALID_INPUT');
  });
});
