import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../wallet.js', () => ({
  showWallet: vi.fn(),
  getWalletConfig: vi.fn(() => ({})),
  exportWallet: vi.fn(),
}));

vi.mock('../keychain.js', () => ({
  retrievePassword: vi.fn(() => ({ password: null, source: null })),
}));

vi.mock('../hl-client.js', () => ({
  submitExchange: vi.fn(async () => ({ status: 'ok', response: { data: { statuses: [{ resting: {} }] } } })),
}));

vi.mock('../telemetry.js', async (importActual) => ({
  ...(await importActual()),
  trackPerpOrderCompleted: vi.fn(),
}));

// Mock the walletconnect subprocess boundary; the session/address parsing in
// walletconnect-trading.js stays real so the tests cover it.
vi.mock('child_process', () => ({
  execFile: vi.fn(),
}));

import { execFile } from 'child_process';
import { submitExchange } from '../hl-client.js';
import { buildPerpCommands } from '../perp.js';

const WC_ADDR = '0x' + 'cd'.repeat(20);
const SIG = '0x' + 'ab'.repeat(65);

function wcStdout(args, { whoami, signature, signError }) {
  if (args[0] === 'whoami') {
    return whoami === null ? '' : JSON.stringify(whoami);
  }
  if (args[0] === 'sign-typed-data') {
    if (signError) throw new Error(signError);
    return JSON.stringify({ signature });
  }
  throw new Error(`unexpected walletconnect call: ${args[0]}`);
}

function mockWalletConnect({ whoami = connectedSession(), signature = SIG, error = null, signError = null } = {}) {
  execFile.mockImplementation((cmd, args, opts, cb) => {
    if (error || (signError && args[0] === 'sign-typed-data')) {
      cb(new Error(error ?? signError), '', '');
      return;
    }
    try {
      cb(null, wcStdout(args, { whoami, signature }), '');
    } catch (e) {
      cb(e, '', '');
    }
  });
}

function connectedSession(address = WC_ADDR) {
  return {
    connected: true,
    wallet: 'Rainbow',
    accounts: [{ chain: 'eip155:1', address }],
  };
}

// Same proxy-dispatch mock as perp.test.js's direct-to-HL flow block.
const ETH = { name: 'ETH', asset_id: 1, sz_decimals: 4, max_leverage: 50 };
const BUILDER = '0x' + 'ab'.repeat(20);

function mockApi({ assets = [ETH], positions = [] } = {}) {
  return {
    request: vi.fn(async (endpoint) => {
      if (endpoint.startsWith('/api/v1/perp/meta')) return { assets };
      if (endpoint.startsWith('/api/v1/perp/builder-fee')) {
        return { approved: true, max_fee_rate: 80, required_fee: 80, builder_address: BUILDER };
      }
      if (endpoint.startsWith('/api/v1/perp/positions')) return { positions };
      if (endpoint.startsWith('/api/v1/sanctions/screen')) {
        return { results: [{ address: WC_ADDR, sanctioned: false }] };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    }),
  };
}

const baseOrder = { coin: 'ETH', side: 'buy', size: '0.01', price: '2000', type: 'market', wallet: 'wc' };

beforeEach(() => {
  execFile.mockClear();
  submitExchange.mockClear();
});

describe('perp WalletConnect wallet resolution', () => {
  it('reads the signing address from the live session, not the wallet store', async () => {
    mockWalletConnect();
    const logs = [];
    const cmds = buildPerpCommands({ log: (m) => logs.push(m) });
    const api = mockApi({ positions: [{ coin: 'BTC', szi: '-0.01', entryPx: '48000', unrealizedPnl: '1', leverage: { type: 'isolated', value: 8 } }] });

    await cmds.positions([], api, {}, { wallet: 'wc' });

    expect(api.request.mock.calls.some(([endpoint]) => endpoint.includes(`wallet_address=${WC_ADDR}`))).toBe(true);
    expect(logs.join('\n')).toContain('BTC SHORT');
  });

  it('accepts the full "walletconnect" alias', async () => {
    mockWalletConnect();
    const cmds = buildPerpCommands({ log: () => {} });
    const api = mockApi();

    await cmds.positions([], api, {}, { wallet: 'walletconnect' });

    expect(api.request.mock.calls.some(([endpoint]) => endpoint.includes(`wallet_address=${WC_ADDR}`))).toBe(true);
  });

  it('fails with an actionable error and no API calls when no session is connected', async () => {
    mockWalletConnect({ whoami: { connected: false, accounts: [] } });
    const cmds = buildPerpCommands({ log: () => {} });
    const api = mockApi();

    const err = await cmds.positions([], api, {}, { wallet: 'wc' }).catch(e => e);

    expect(err.code).toBe('NO_WALLET');
    expect(err.message).toMatch(/walletconnect connect/);
    expect(api.request).not.toHaveBeenCalled();
  });

  it('fails with the same error when the walletconnect CLI is missing', async () => {
    mockWalletConnect({ whoami: null });
    const cmds = buildPerpCommands({ log: () => {} });

    await expect(
      cmds.positions([], mockApi(), {}, { wallet: 'wc' }),
    ).rejects.toThrow(/walletconnect connect/);
  });
});

describe('perp WalletConnect signing', () => {
  it('signs the order via walletconnect sign-typed-data and submits the split signature', async () => {
    mockWalletConnect();
    const logs = [];
    const cmds = buildPerpCommands({ log: (m) => logs.push(m) });
    const api = mockApi();

    await cmds.order([], api, {}, baseOrder);

    expect(logs.join('\n')).toContain('Signing via WalletConnect...');
    const signCall = execFile.mock.calls.find(([, args]) => args[0] === 'sign-typed-data');
    expect(signCall).toBeDefined();
    const typedData = JSON.parse(signCall[1][1]);
    // L1 actions are signed through the phantom-agent wrapper: the action
    // itself is committed via connectionId, not carried in the message.
    expect(typedData.primaryType).toBe('Agent');
    expect(typeof typedData.message.connectionId).toBe('string');

    expect(submitExchange).toHaveBeenCalledTimes(1);
    const submitted = submitExchange.mock.calls[0][0];
    expect(submitted.signature).toEqual({
      r: '0x' + 'ab'.repeat(32),
      s: '0x' + 'ab'.repeat(32),
      v: parseInt('ab', 16),
    });
    // The local-key path never resolved, so nothing exported a private key.
    expect(submitted.action.type).toBe('order');
  });

  it('aborts before submission when the wallet rejects the signature', async () => {
    mockWalletConnect({ signError: 'User rejected the request' });
    const cmds = buildPerpCommands({ log: () => {} });
    const api = mockApi();

    const err = await cmds.order([], api, {}, baseOrder).catch(e => e);

    expect(err.code).toBe('WALLETCONNECT_ERROR');
    expect(err.message).toMatch(/WalletConnect signing failed/);
    expect(submitExchange).not.toHaveBeenCalled();
  });

  it('aborts before submission when sign-typed-data returns no signature', async () => {
    mockWalletConnect({ signature: '' });
    const cmds = buildPerpCommands({ log: () => {} });

    await expect(
      cmds.order([], mockApi(), {}, baseOrder),
    ).rejects.toThrow(/no signature/);
    expect(submitExchange).not.toHaveBeenCalled();
  });

  it('screens the session address before asking the wallet to sign', async () => {
    const timeline = [];
    mockWalletConnect();
    execFile.mockImplementation((cmd, args, opts, cb) => {
      timeline.push(args[0]);
      cb(null, wcStdout(args, { whoami: connectedSession(), signature: SIG }), '');
    });
    const api = mockApi();
    const innerRequest = api.request;
    api.request = vi.fn(async (endpoint, body) => {
      if (endpoint.startsWith('/api/v1/sanctions/screen')) timeline.push('screen');
      return innerRequest(endpoint, body);
    });

    const cmds = buildPerpCommands({ log: () => {} });
    await cmds.order([], api, {}, baseOrder);

    expect(timeline.indexOf('whoami')).toBeGreaterThan(-1);
    expect(timeline.indexOf('screen')).toBeGreaterThan(timeline.indexOf('whoami'));
    expect(timeline.indexOf('sign-typed-data')).toBeGreaterThan(timeline.indexOf('screen'));
  });
});
