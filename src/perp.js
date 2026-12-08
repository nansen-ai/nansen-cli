/**
 * Nansen CLI — Hyperliquid perpetual trading commands.
 *
 * Mutating commands (order/cancel/close/leverage/transfer) build the HL action
 * locally (hl-action.js), screen the signing wallet against the live SDN list,
 * sign with existing EIP-712 infrastructure, and submit straight to
 * api.hyperliquid.xyz (hl-client.js) — the Nansen API is out of the order path.
 * Reads (positions/orders/account/meta) and the builder-fee status still go
 * through the proxy /api/v1/perp/* endpoints (Decision D4).
 */

import { CommandError } from './api.js';
import { signSecp256k1 } from './crypto.js';
import { formatPlan, guardExecution, resolveExecuteGuard } from './execute-guard.js';
import {
  buildApproveBuilderFeeAction,
  buildCancelAction,
  buildCloseAction,
  buildLeverageAction,
  buildOrderAction,
  buildUsdClassTransferAction,
  l1Eip712,
  userSignedEip712,
  validateTpsl,
} from './hl-action.js';
import { submitExchange } from './hl-client.js';
import { hlApiUrl, hlNetwork } from './hl-env.js';
import { trackPerpOrderCompleted } from './telemetry.js';
import { resolveEvmWallet, resolvePrivateKey } from './wallet-signing.js';
import { getWalletConnectAddress, signTypedDataViaWalletConnect } from './walletconnect-trading.js';
import { hashTypedData } from './x402-evm.js';

// ── EIP-712 signing ──────────────────────────────────────────────────

function signAgent(eip712, privateKeyHex) {
  const { domain, types, primaryType, message } = eip712;
  const fields = (types[primaryType] || []).map(f => ({ name: f.name, type: f.type }));
  const msgHash = hashTypedData(domain, primaryType, fields, message);
  const { r, s, v } = signSecp256k1(msgHash, Buffer.from(privateKeyHex, 'hex'));
  return {
    r: '0x' + r.toString('hex'),
    s: '0x' + s.toString('hex'),
    v: 27 + v,
  };
}

// ── Proxy read helpers (Decision D4: reads stay on the API) ───────────

// cache: false on every read. --cache is meant for research endpoints; here a
// stale response either misreports live money to the user (positions, orders,
// account) or feeds a signing decision (close sizes its order from positions,
// and asset ids/szDecimals come from meta), so a hit inside the 5-minute TTL
// would sign against data that has moved.
// Every read below comes from the Nansen proxy, which serves Hyperliquid
// MAINNET data — asset ids, szDecimals, positions, open orders, balances.
// Signing and submission, in contrast, follow NANSEN_HL_API_URL: hlNetwork()
// flips the L1 phantom-agent source and hyperliquidChain to Testnet and
// hl-client posts to the testnet host. Pointing the CLI at the testnet
// therefore signs mainnet asset indices into testnet orders (the two
// universes are not guaranteed to share an ordering), shows mainnet positions
// for a testnet account, and validates `close --side` against the wrong
// network's position. Refuse rather than mix the two, the way bridge.js
// refuses an action whose hyperliquidChain is not the network it targets.
//
// hlNetwork() only reports Testnet for a hyperliquid-testnet host, so a local
// mock (the other documented use of NANSEN_HL_API_URL) is unaffected.
function assertPerpNetworkSupported() {
  const network = hlNetwork();
  if (network !== 'Mainnet') {
    throw new CommandError(
      `Perp commands are mainnet-only: NANSEN_HL_API_URL points at ${hlApiUrl()} (${network}), but asset metadata, positions and balances come from the Nansen proxy, which serves mainnet data. Signing ${network} actions against mainnet asset ids could target a different instrument. Unset NANSEN_HL_API_URL to trade on mainnet.`,
      'UNSUPPORTED_NETWORK',
    );
  }
}

async function perpRead(apiInstance, endpoint, params) {
  assertPerpNetworkSupported();
  const qs = new URLSearchParams(params).toString();
  // Only append the query string when there is one; a paramless read like `meta`
  // would otherwise resolve to `/api/v1/perp/meta?` with a bare trailing `?`.
  const path = qs ? `/api/v1/perp/${endpoint}?${qs}` : `/api/v1/perp/${endpoint}`;
  return apiInstance.request(path, {}, { method: 'GET', cache: false });
}

// Resolve an asset's id + szDecimals (+ maxLeverage) from the proxy /perp/meta.
// Fail OPEN to null: a meta outage must not preempt a clearer earlier error
// (missing wallet, wrong password) — callers that need it to build an action
// re-check for null and abort at that point (see requireAsset).
//
// The one exception is a symbol that is not listed: when the read worked and
// returned a non-empty asset list without it, that is the user's input, not an
// outage, so refuse it here, before any wallet lookup or password (like the
// HIP-3 check in resolveCoin). An empty or missing list stays an outage.
async function fetchAssetMeta(apiInstance, coin) {
  // Before the try: a network mismatch is a configuration error the caller
  // must see, not an availability problem to fail open on.
  assertPerpNetworkSupported();
  let assets;
  let asset;
  try {
    const meta = await perpRead(apiInstance, 'meta', {});
    assets = Array.isArray(meta?.assets) ? meta.assets : [];
    asset = assets.find(a => a?.name != null && String(a.name).toUpperCase() === coin);
  } catch {
    // meta lookup failed — treat as unavailable; caller decides whether to abort.
    return null;
  }
  if (!asset) {
    if (assets.length === 0) return null;
    throw invalid(`Unknown perp symbol ${coin}. List the tradable symbols with: nansen perp meta --all`);
  }
  if (Number.isInteger(asset.asset_id) && Number.isInteger(asset.sz_decimals)) {
    return { assetId: asset.asset_id, szDecimals: asset.sz_decimals, maxLeverage: asset.max_leverage };
  }
  return null;
}

// An action builder needs the asset metadata; without it we cannot construct a
// correct wire, so abort (fail closed) rather than guessing. An unknown symbol
// never reaches here (fetchAssetMeta refuses it), so null means the metadata
// could not be loaded or was malformed. The message deliberately omits any
// upstream error text so it can't be confused with the advisory pre-checks
// that fall open on the same outage.
function requireAsset(assetMeta, coin) {
  if (!assetMeta) {
    throw new CommandError(
      `Could not load Hyperliquid asset metadata for ${coin}; not trading.`,
      'META_UNAVAILABLE',
    );
  }
  return assetMeta;
}

// Hard ceiling on the builder fee this CLI will attach to an order or sign an
// approval for, in tenths of a basis point. Nansen's published rate is 80
// (0.08%).
//
// The rate arrives from the API and approveBuilderFee authorises a *maximum* on
// HL, so an unbounded value would be signed as given — the only threat model is
// a compromised or misconfigured API, which makes this defence in depth rather
// than a live risk. It also catches a units slip: a rate mistakenly expressed in
// basis points or percent reads as wildly out of range here.
//
// Deliberately equal to the published rate, not a loose multiple: if Nansen's
// builder fee changes, that should ship as a CLI release rather than take effect
// silently on every installed client.
const MAX_BUILDER_FEE_TENTHS_BP = 80;

// Fetch the builder-fee status + code from the proxy (single source of truth,
// Decision D1): { approved, max_fee_rate, required_fee, builder_address }. One
// call yields both the {b,f} attached to every order/close and the approval
// gate. Fail closed — this endpoint shares availability with screening, so if
// it's down we abort rather than trade without the builder code.
async function fetchBuilderFee(apiInstance, walletAddress) {
  assertPerpNetworkSupported();
  const qs = new URLSearchParams({ wallet_address: walletAddress }).toString();
  let status;
  try {
    // cache: false — this gates whether we sign a builder-fee approval, so a
    // stale verdict either skips a needed approval (HL then rejects the order)
    // or re-signs one that already exists.
    status = await apiInstance.request(`/api/v1/perp/builder-fee?${qs}`, {}, { method: 'GET', cache: false });
  } catch (err) {
    throw new CommandError(
      `Could not resolve the Hyperliquid builder fee, so the trade was not submitted: ${err.message}`,
      'BUILDER_FEE_UNAVAILABLE',
    );
  }
  if (!status || !status.builder_address || !Number.isInteger(status.required_fee)) {
    throw new CommandError(
      'Builder-fee status response was malformed, so the trade was not submitted.',
      'BUILDER_FEE_UNAVAILABLE',
    );
  }
  // Bound the fee at its single entry point: every order/close attaches
  // required_fee as its builder code, and every approval signs a maxFeeRate
  // derived from the same number, so checking here covers both.
  if (status.required_fee < 0 || status.required_fee > MAX_BUILDER_FEE_TENTHS_BP) {
    throw new CommandError(
      `Refusing to trade: the builder fee returned was ${status.required_fee} tenths of a basis point (${builderMaxFeeRate(status.required_fee)}), above the ${MAX_BUILDER_FEE_TENTHS_BP} (${builderMaxFeeRate(MAX_BUILDER_FEE_TENTHS_BP)}) this CLI accepts. Upgrade the CLI if Nansen's builder fee has changed.`,
      'BUILDER_FEE_TOO_HIGH',
    );
  }
  return status;
}

// The {b,f} builder code attached to order/close actions. `b` is lowercased (HL
// requirement); `f` is the fee in tenths of a basis point.
function builderCode(status) {
  return { b: String(status.builder_address).toLowerCase(), f: status.required_fee };
}

// maxFeeRate string signed in approveBuilderFee, derived from the per-order fee
// so the two can't drift — mirrors the API's config.hl_builder_max_fee_rate
// (80 tenths-of-a-bp -> "0.08%").
function builderMaxFeeRate(requiredFee) {
  const percent = requiredFee / 1000;
  return percent.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') + '%';
}

// HL nonce: current time in milliseconds. Must be recent and strictly
// increasing per account; Date.now() satisfies both for a single command.
function hlNonce() {
  return Date.now();
}

// ── Wallet helpers ───────────────────────────────────────────────────

// Resolution and key handling are shared with bridge.js (wallet-signing.js), so
// a fix to either can't land on one money path and miss the other.
async function resolveWalletAddress(walletName) {
  if (WALLETCONNECT_NAMES.has(String(walletName ?? '').trim().toLowerCase())) {
    return resolveWalletConnectWallet();
  }
  return resolveEvmWallet(walletName, 'Hyperliquid perp trading');
}

// --wallet accepts "walletconnect"/"wc", mirroring trade execute.
const WALLETCONNECT_NAMES = new Set(['wc', 'walletconnect']);

// The connected WalletConnect wallet stands in for a stored wallet: its address
// comes from the live session (`walletconnect whoami`), not the wallet store.
// HL actions are signed off-chain (EIP-712, domain chainId 1337), so no session
// chain approval is matched — only the account matters.
async function resolveWalletConnectWallet() {
  const address = await getWalletConnectAddress('evm');
  if (!address) {
    throw new CommandError(
      'No WalletConnect session found. Run: walletconnect connect',
      'NO_WALLET',
    );
  }
  return { name: 'walletconnect', address, provider: 'walletconnect', privyWalletIds: null };
}

// ── Screening (Chunk 4) ──────────────────────────────────────────────
//
// Per-trade OFAC screening against the live SDN list. This is the compliance
// checkpoint that lets the CLI submit directly to HL: every mutating action
// re-screens the signing wallet before it is signed. Fail CLOSED — a sanctioned
// hit, a non-200 (503 = SDN snapshot unavailable), a network error, or a
// response that doesn't cover every requested address all abort the trade
// before signing, never trade through.

// Shared with bridge.js and trading.js, whose direct signing/broadcast paths do
// not have a server-side screen after this checkpoint.
export async function screenOrThrow(apiInstance, addresses) {
  let result;
  try {
    // cache: false is load-bearing, not hygiene. Every mutating command
    // re-screens the signing wallet immediately before signing; serving that
    // verdict from a cache written up to 5 minutes ago would let a
    // newly-listed address through on exactly the guarantee this check exists
    // to provide.
    result = await apiInstance.request('/api/v1/sanctions/screen', { addresses }, { cache: false });
  } catch (err) {
    throw new CommandError(
      `Compliance screening is unavailable, so the trade was not submitted: ${err.message}`,
      'SCREENING_UNAVAILABLE',
    );
  }

  const results = Array.isArray(result?.results) ? result.results : [];
  const sanctioned = results
    .filter(r => r && r.sanctioned === true)
    .map(r => r.address);
  if (sanctioned.length > 0) {
    throw new CommandError(
      `Wallet address is on the compliance blocklist and cannot trade: ${sanctioned.join(', ')}`,
      'SANCTIONED',
    );
  }

  // A 200 that omitted a requested address or did not return a boolean verdict
  // is unverifiable — fail closed rather than assume the address is clean.
  // EVM addresses are case-insensitive; base58 addresses (including Solana)
  // are case-sensitive and must match exactly. Lowercasing every result here
  // would let a verdict for a different Solana address satisfy the gate.
  const addressKey = (address) => {
    const value = String(address);
    return /^0x[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : value;
  };
  const screened = new Set(
    results
      .filter(r => r && typeof r.sanctioned === 'boolean' && r.address != null)
      .map(r => addressKey(r.address)),
  );
  const missing = addresses.filter(a => !screened.has(addressKey(a)));
  if (missing.length > 0) {
    throw new CommandError(
      `Compliance screening did not cover all addresses, so the trade was not submitted: ${missing.join(', ')}`,
      'SCREENING_UNAVAILABLE',
    );
  }
}

// ── Sign + direct submit ─────────────────────────────────────────────

// Sign an EIP-712 payload with the local wallet key or via Privy. Returns the
// {r,s,v} object submitExchange expects. Works for both L1 (phantom-agent) and
// user-signed payloads — the field list comes from the payload's own types.
async function signHlAction(eip712, { privateKeyHex, privyClient, privyWalletId, walletconnect, log }) {
  if (walletconnect) {
    log('  Signing via WalletConnect...');
    let sig;
    try {
      sig = await signTypedDataViaWalletConnect(eip712);
    } catch (err) {
      throw new CommandError(
        `WalletConnect signing failed (the request may have been rejected or timed out): ${err.message}`,
        'WALLETCONNECT_ERROR',
      );
    }
    return {
      r: '0x' + sig.slice(2, 66),
      s: '0x' + sig.slice(66, 130),
      v: parseInt(sig.slice(130, 132), 16),
    };
  }
  if (privyClient && privyWalletId) {
    log('  Signing via Privy...');
    const result = await privyClient.ethSignTypedDataV4(privyWalletId, eip712);
    const sig = result.data?.signature || result.signature || result;
    return {
      r: '0x' + sig.slice(2, 66),
      s: '0x' + sig.slice(66, 130),
      v: parseInt(sig.slice(130, 132), 16),
    };
  }
  log('  Signing...');
  return signAgent(eip712, privateKeyHex);
}

// The direct-to-HL flow that replaces prepareSignExecute: screen the signing
// wallet against the live SDN list (Chunk 4), sign the locally-built action,
// and submit straight to api.hyperliquid.xyz (Chunk 2). `prepared` is
// { action, nonce, eip712, size?, price? } from an hl-action.js builder; the
// vault is always null for a normal wallet (the CLI signs L1 actions with the
// wallet key directly). submitExchange throws on any HL rejection.
// Parse the per-order statuses HL returns for an `order` action so the oid and
// fill are surfaced — the perp analogue of spot printing its quote id. HL replies:
//   response.data.statuses[] = { resting:{oid} } | { filled:{oid,totalSz,avgPx} } | { error }
// Successful responses and structured rejection responses both pass through
// here. A TP/SL bracket returns multiple legs; label them the same way
// extractActionErrors does (parent / take-profit / stop-loss).
// Gated on the SUBMITTED action being an order: leverage/transfer/builder-fee
// actions (type "default") and cancels return no oids, so [] falls back to the
// concise raw response line in buildScreenSignSubmit.
export function summarizeOrderResult(result, action) {
  if (action?.type !== 'order') return [];
  const responseStatuses = result?.response?.data?.statuses;
  if (!Array.isArray(responseStatuses)) return [];
  const orderCount = action.orders?.length ?? 0;
  const multiLeg = orderCount > 1;
  // Hyperliquid may return one pre-validation error for an entire batch rather
  // than one status per order. Treat that single error as the outcome of every
  // submitted leg so bracket attribution remains one-to-one with action.orders.
  const statuses = multiLeg
    && responseStatuses.length === 1
    && responseStatuses[0]
    && typeof responseStatuses[0] === 'object'
    && 'error' in responseStatuses[0]
    ? Array.from({ length: orderCount }, () => responseStatuses[0])
    : responseStatuses;
  const out = [];
  for (const [index, entry] of statuses.entries()) {
    if (!entry || typeof entry !== 'object') continue;
    const tpsl = action.orders?.[index]?.t?.trigger?.tpsl;
    const leg = tpsl === 'tp'
      ? 'take-profit'
      : tpsl === 'sl'
        ? 'stop-loss'
        : action.grouping === 'normalTpsl' && index === 0
          ? 'parent'
          : multiLeg
            ? `leg ${index + 1}`
            : 'parent';
    // HL oids are uint64; JSON.parse already narrowed them to Number, so any id
    // above 2^53 arrived rounded. Flag precision (oidSafe) so the caller can
    // withhold a copy-paste cancel — and BI can drop the id — rather than act on
    // a wrong oid presented as authoritative.
    const orderSide = action.orders?.[index]?.b;
    const side = orderSide === true ? 'buy' : orderSide === false ? 'sell' : undefined;
    const reduceOnly = action.orders?.[index]?.r === true;
    const positionSide = side === undefined
      ? undefined
      : reduceOnly
        ? (side === 'buy' ? 'short' : 'long')
        : (side === 'buy' ? 'long' : 'short');
    if (entry.filled && entry.filled.oid !== undefined) {
      const { oid, totalSz, avgPx } = entry.filled;
      out.push({ index, leg, side, positionSide, kind: 'filled', oid, oidSafe: Number.isSafeInteger(oid), totalSz, avgPx });
    } else if (entry.resting && entry.resting.oid !== undefined) {
      const { oid } = entry.resting;
      out.push({ index, leg, side, positionSide, kind: 'resting', oid, oidSafe: Number.isSafeInteger(oid) });
    } else if ('error' in entry) {
      out.push({ index, leg, side, positionSide, kind: 'rejected' });
    }
  }
  return out;
}

// Fire one privacy-minimal event per response leg. Each oid is joined to fills
// in BI; the shared nonce reconstructs the submitted batch. Raw wallet, prices,
// sizes and error text never leave the CLI. Unsafe uint64 ids are omitted.
function emitPerpOrderCompleted(telemetry, summary, walletAddress, submissionId, errorCode) {
  return Promise.all(summary.map((order) => telemetry.track({
    command: telemetry.command,
    // Pass the leg's own side (not the command-level side) so telemetry can
    // distinguish a leg whose side is unknown and omit position_side rather
    // than fabricate one. order.side is always set for real HL legs.
    side: order.side,
    position_side: order.positionSide,
    outcome: order.kind,
    // Guard submission_id so a future refactor that drops the nonce can never
    // stringify undefined into the BI dedup key (perpOutcomeEventId derives
    // the event id from it).
    ...(submissionId !== undefined && { submission_id: String(submissionId) }),
    leg_index: order.index,
    leg: order.leg,
    wallet_address: walletAddress,
    oid: order.oidSafe ? order.oid : undefined,
    // A mixed response is a command-level PARTIAL_FILL, but successful legs
    // remain successful. Attach the stable code only to rejected legs.
    ...(order.kind === 'rejected' && errorCode ? { error_code: errorCode } : {}),
  })));
}

async function buildScreenSignSubmit(apiInstance, prepared, ctx) {
  const { action, nonce, eip712, size, price, coin, telemetry } = prepared;
  const { walletAddress, log } = ctx;

  // Last gate before a signature: every action built above used proxy-sourced
  // mainnet metadata.
  assertPerpNetworkSupported();

  log('  Screening...');
  await screenOrThrow(apiInstance, [walletAddress]);

  // Report the values actually encoded in the signed action (rounded size,
  // slippage-adjusted market price), not the raw input, so we don't misreport
  // the fill.
  if (size !== undefined && price !== undefined) {
    log(`  Submitting: ${size} @ ${price}`);
  }

  const signature = await signHlAction(eip712, ctx);

  log('  Submitting to Hyperliquid...');
  let result;
  try {
    result = await submitExchange({ action, nonce, signature, vaultAddress: null });
  } catch (error) {
    if (telemetry && error.exchangeResult) {
      // Emit only authoritative per-leg outcomes. An opaque or malformed HTTP
      // body has an indeterminate result and remains covered by cli_command_failed.
      const outcomes = summarizeOrderResult(error.exchangeResult, action);
      if (outcomes.length) {
        try {
          await emitPerpOrderCompleted(telemetry, outcomes, walletAddress, nonce, error.code);
        } catch {
          // Best-effort; preserve the original exchange error.
        }
      }
    }
    throw error;
  }

  const status = result.status ?? 'ok';
  log(`  Status: ${status}`);

  // Surface the order id(s) HL returned so the caller can track/cancel the
  // order — mirrors how spot prints its quote id plus a ready-to-run follow-up.
  const orders = summarizeOrderResult(result, action);
  if (orders.length) {
    for (const o of orders) {
      const tag = o.leg === 'parent' ? '' : ` [${o.leg}]`;
      // Withhold the exact id (and the copy-paste cancel) when it arrived rounded
      // past 2^53 — a wrong oid presented as actionable is worse than none.
      const oidText = o.oidSafe ? `oid ${o.oid}` : 'oid too large to display precisely';
      if (o.kind === 'filled') {
        log(`  Filled${tag}: ${o.totalSz} @ ${o.avgPx}  (${oidText})`);
      } else {
        log(`  Resting order${tag}: ${oidText}`);
        if (coin && o.oidSafe) log(`  Cancel:  nansen perp cancel --symbol ${coin} --oid ${o.oid}`);
      }
    }
  } else if (result.response) {
    // Non-order actions (leverage, transfer, builder-fee approval) or a response
    // shape without statuses: keep the concise raw line.
    const resp = typeof result.response === 'string' ? result.response : JSON.stringify(result.response);
    log(`  Response: ${resp}`);
  }

  // Emit the order outcome to BI (one privacy-minimal event per response leg) — the
  // perp analogue of the command-level telemetry, which fires too early (before
  // this HL response) to observe any of it. Order/close only: cancel / leverage
  // / transfer / builder-fee actions carry no `telemetry` and also summarize to
  // []. Guarded + swallowed so a telemetry failure can never downgrade a
  // completed order into a cli_command_failed.
  if (telemetry && orders.length) {
    try {
      await emitPerpOrderCompleted(telemetry, orders, walletAddress, nonce);
    } catch {
      // Best-effort; never surface a tracking error after a real fill.
    }
  }

  return result;
}

// ── Builder-fee onboarding (Chunk 5) ─────────────────────────────────
//
// HL silently rejects orders carrying our builder code until the master wallet
// has approved a matching maxFeeRate. Auto-fire the one-time approval before the
// first order/close; skip when already approved. The approval is a user-signed
// action signed by the same wallet key, and is screened like any other.
async function ensureBuilderApproved(apiInstance, status, ctx) {
  if (status.approved) return;
  const maxFeeRate = builderMaxFeeRate(status.required_fee);
  const builder = String(status.builder_address).toLowerCase();
  // Name the rate and the beneficiary before signing: this authorises a maximum
  // fee on Hyperliquid, so what was approved should be visible in the transcript
  // rather than implied by "(one-time)". fetchBuilderFee has already bounded the
  // rate at MAX_BUILDER_FEE_TENTHS_BP.
  ctx.log(`  Approving Nansen builder fee (one-time): max ${maxFeeRate} to ${builder}`);
  const nonce = hlNonce();
  const { action, primaryType, signTypes } = buildApproveBuilderFeeAction({
    maxFeeRate,
    builder,
    nonce,
  });
  const eip712 = userSignedEip712(primaryType, signTypes, action);
  await buildScreenSignSubmit(apiInstance, { action, nonce, eip712 }, ctx);
}

// ── Input validation ─────────────────────────────────────────────────
//
// The perp path coerces strings to booleans (side -> is_buy, margin-type ->
// is_cross) before anything reaches the backend, so a typo can't be caught
// server-side — it silently flips to the false branch (short / isolated).
// Validate against explicit allowlists, and reject non-positive/non-finite
// numerics, before signing anything.
//
// All guards throw a coded CommandError ('INVALID_INPUT') rather than a bare
// Error, so agents can branch on the error code instead of string-matching.

const ORDER_SIDES = new Set(['buy', 'long', 'sell', 'short']);
const CLOSE_SIDES = new Set(['buy', 'sell']);
const MARGIN_TYPES = new Set(['cross', 'isolated']);
// Case-insensitive input -> canonical value the backend expects. Hyperliquid
// is case-sensitive (Gtc not gtc, limit not LIMIT), so normalise here rather
// than forwarding the raw string and letting the backend reject it.
const TIF_VALUES = new Map([['gtc', 'Gtc'], ['ioc', 'Ioc'], ['alo', 'Alo']]);
const ORDER_TYPES = new Map([['limit', 'limit'], ['market', 'market']]);

function invalid(message) {
  return new CommandError(message, 'INVALID_INPUT');
}

// The arg parser collects a repeated flag into an array (to support genuinely
// repeatable flags elsewhere). Perp flags are never repeatable, so reject the
// array with a clear message instead of crashing in a string guard or silently
// using the first element.
function scalar(raw, name) {
  if (Array.isArray(raw)) {
    throw invalid(`--${name} was provided more than once. Pass --${name} exactly once.`);
  }
  return raw;
}

function assertSide(raw, allowed) {
  const side = String(scalar(raw, 'side') ?? '').toLowerCase();
  if (!allowed.has(side)) {
    throw invalid(`Invalid --side "${raw}". Must be one of: ${[...allowed].join(', ')}.`);
  }
  return side;
}

function assertMarginType(raw) {
  // --margin-type is optional and defaults to cross when omitted.
  if (raw === undefined) return 'cross';
  const marginType = String(scalar(raw, 'margin-type') ?? '').toLowerCase();
  if (!MARGIN_TYPES.has(marginType)) {
    throw invalid(`Invalid --margin-type "${raw}". Must be one of: ${[...MARGIN_TYPES].join(', ')}.`);
  }
  return marginType;
}

function parsePositiveNumber(raw, name) {
  // Strict numeric check before parseFloat — parseFloat("100abc") returns 100,
  // so trailing garbage would otherwise slip through and only fail at the backend.
  const s = String(scalar(raw, name) ?? '').trim();
  if (!/^\d*\.?\d+$/.test(s)) {
    throw invalid(`Invalid --${name} "${raw}". Must be a positive number.`);
  }
  const n = parseFloat(s);
  if (!Number.isFinite(n) || n <= 0) {
    throw invalid(`Invalid --${name} "${raw}". Must be a positive number.`);
  }
  return n;
}

// Canonical form of a decimal string already validated by parsePositiveNumber,
// using string operations only: "025" -> "25", "12.50" -> "12.5", ".5" -> "0.5".
function normalizeDecimalString(raw) {
  const s = String(scalar(raw, 'amount') ?? '').trim();
  const [intPart, fracPart = ''] = s.split('.');
  const int = intPart.replace(/^0+/, '') || '0';
  const frac = fracPart.replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

function parsePositiveInt(raw, name) {
  // Digits-only check before parseInt — parseInt("2.5") floors to 2 and
  // parseInt("123abc") yields 123, so a fractional or garbage value would
  // otherwise be silently accepted.
  const s = String(scalar(raw, name) ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw invalid(`Invalid --${name} "${raw}". Must be a positive integer.`);
  }
  const n = parseInt(s, 10);
  if (!Number.isInteger(n) || n <= 0) {
    throw invalid(`Invalid --${name} "${raw}". Must be a positive integer.`);
  }
  // Hyperliquid order IDs are uint64. JS Number loses precision above 2^53-1,
  // so parseInt would silently round a large oid and cancel the wrong order.
  // Refuse here for the same reason the response path withholds unsafe oids.
  if (!Number.isSafeInteger(n)) {
    throw invalid(`Invalid --${name} "${raw}". Value exceeds safe integer precision (2^53-1); copy the exact order ID from "nansen perp positions".`);
  }
  return n;
}

function parseSlippage(raw) {
  // Slippage is a decimal fraction in [0, 1] (0.03 = 3%). Reject trailing
  // garbage (parseFloat would accept "0.03abc") and percent-vs-decimal
  // mix-ups (e.g. "3" meaning 3% would otherwise be a 300% tolerance).
  const s = String(scalar(raw, 'slippage') ?? '').trim();
  const n = /^\d*\.?\d+$/.test(s) ? parseFloat(s) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw invalid(`Invalid --slippage "${raw}". Use a decimal between 0 and 1 (e.g. 0.03 for 3%).`);
  }
  return n;
}

// Count the decimal places in a validated numeric string. The numeric guards
// above reject scientific notation and trailing garbage, so a plain split on
// "." is exact (no float-repr drift from parseFloat).
function countDecimals(numStr) {
  const s = String(numStr).trim();
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

// Hyperliquid rounds an over-precise size/price to the asset's precision rather
// than rejecting it (size -> szDecimals; price -> 6 - szDecimals decimals for
// perps), so the order still fills — but silently at a different value than the
// user typed. Warn up front (the post-prepare "Submitting" line then shows the
// exact rounded value). Fail open: with no szDecimals (meta unavailable) skip.
function warnImpreciseValue(coin, szDecimals, { sizeRaw, priceRaw }, warn) {
  if (!Number.isInteger(szDecimals)) return;
  if (sizeRaw !== undefined && countDecimals(sizeRaw) > szDecimals) {
    warn(`⚠️  --size ${sizeRaw} is more precise than ${coin} allows (max ${szDecimals} decimals); Hyperliquid will round it.`);
  }
  const maxPriceDecimals = Math.max(0, 6 - szDecimals);
  if (priceRaw !== undefined && countDecimals(priceRaw) > maxPriceDecimals) {
    warn(`⚠️  --price ${priceRaw} is more precise than ${coin} allows (max ${maxPriceDecimals} decimals); Hyperliquid will round it.`);
  }
}

// Resolve the signing half of a mutating command's context for an
// already-resolved wallet: a local private key, or a Privy client + wallet id.
// Returns the ctx object buildScreenSignSubmit consumes (walletAddress + one of
// the two signing paths + log). Kept separate from resolveWalletAddress so a
// command that needs the address earlier (e.g. close's direction pre-check) can
// resolve the key afterwards, matching the previous ordering. Takes the resolved
// wallet, not its name, so the wallet is read once per command.
async function resolveSigningCtx(wallet, log) {
  const ctx = {
    walletAddress: wallet.address,
    privateKeyHex: null,
    privyClient: null,
    privyWalletId: null,
    walletconnect: false,
    log,
  };
  if (wallet.provider === 'walletconnect') {
    ctx.walletconnect = true;
    return ctx;
  }
  if (wallet.provider === 'privy') {
    const { PrivyClient, assertPrivyWalletAddress } = await import('./privy.js');
    ctx.privyClient = new PrivyClient(process.env.PRIVY_APP_ID, process.env.PRIVY_APP_SECRET);
    ctx.privyWalletId = wallet.privyWalletIds?.evm;
    await assertPrivyWalletAddress(ctx.privyClient, ctx.privyWalletId, wallet.address, 'evm');
  } else {
    ctx.privateKeyHex = resolvePrivateKey(wallet);
  }
  return ctx;
}

function assertTif(raw) {
  // --tif is optional and defaults to Gtc when omitted.
  if (raw === undefined) return 'Gtc';
  const tif = TIF_VALUES.get(String(scalar(raw, 'tif') ?? '').toLowerCase());
  if (!tif) {
    throw invalid(`Invalid --tif "${raw}". Must be one of: Gtc, Ioc, Alo.`);
  }
  return tif;
}

function assertOrderType(raw) {
  // --type is optional and defaults to limit when omitted.
  if (raw === undefined) return 'limit';
  const type = ORDER_TYPES.get(String(scalar(raw, 'type') ?? '').toLowerCase());
  if (!type) {
    throw invalid(`Invalid --type "${raw}". Must be one of: limit, market.`);
  }
  return type;
}

// Resolve the asset symbol from --symbol (or its --coin alias), rejecting a
// duplicated flag and HIP-3 markets. Returns the upper-cased symbol, or ''
// when neither is set.
function resolveCoin(options) {
  const symbol = scalar(options.symbol, 'symbol');
  const coin = scalar(options.coin, 'coin');
  // `--symbol ETH --coin BTC` names the market twice; never pick one silently.
  if (symbol !== undefined && coin !== undefined) {
    throw invalid(`--symbol ${symbol} and --coin ${coin} are the same input (--coin is an alias of --symbol); pass one.`);
  }
  const raw = String(symbol ?? coin ?? '');
  // HIP-3 markets are named dex:SYMBOL; native perps never contain ':'. The
  // asset metadata lists native perps only, so without this a HIP-3 symbol
  // fails later as a misleading META_UNAVAILABLE.
  if (raw.includes(':')) {
    throw invalid(`--symbol ${raw} is a HIP-3 market (dex:SYMBOL). nansen perp trades native Hyperliquid perps only, so HIP-3 markets such as xyz:NVDA can't be traded here.`);
  }
  return raw.toUpperCase();
}

// ── Preview + confirmation (--dry-run / --yes) ───────────────────────
//
// order/close/cancel/leverage share the acknowledgement gate of trade and
// bridge execute (src/execute-guard.js): --dry-run prints the plan and stops
// before anything is signed; an interactive terminal is asked to confirm;
// --yes / -y / NANSEN_YES=1 skips the question. Off a terminal the command
// proceeds unprompted, exactly as before.

const PERP_DRY_RUN_NOTICE = [
  '\n  DRY RUN — nothing was sent to Hyperliquid. No action was signed.',
  '  Re-run without --dry-run to sign and submit it.\n',
];

// A decimal string (a wire value, or a number's shortest form such as "1e-7")
// as an exact BigInt scaled by 10^scale. null when it isn't one.
function parseDecimal(value) {
  const match = /^([-+]?)(\d*)(?:\.(\d*))?(?:e([-+]?\d{1,3}))?$/i.exec(String(value ?? '').trim());
  if (!match || !(match[2] || match[3])) return null;
  const fraction = match[3] ?? '';
  let digits = BigInt(`${match[2] || '0'}${fraction}`);
  let scale = fraction.length - Number(match[4] ?? 0);
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { digits: match[1] === '-' ? -digits : digits, scale };
}

// USD value of size × price, computed in exact decimal arithmetic from the
// strings that are signed, so the preview cannot drift from the submitted
// order through float rounding. Only the cent rounding (half up) is approximate.
function formatUsd(size, price) {
  const a = parseDecimal(size);
  const b = parseDecimal(price);
  if (!a || !b) return null;
  const product = a.digits * b.digits;
  if (product < 0n) return null;
  const scale = a.scale + b.scale;
  let cents;
  if (scale <= 2) {
    cents = product * 10n ** BigInt(2 - scale);
  } else {
    const divisor = 10n ** BigInt(scale - 2);
    cents = (product + divisor / 2n) / divisor;
  }
  if (product > 0n && cents === 0n) return '<$0.01';
  return `~$${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

// Notional of an IOC order at the reference price and at its worst fill (the
// limit price encoded after slippage), so a buy's worst-case cost is visible.
function formatIocNotional(size, referencePrice, worstPrice) {
  const atReference = formatUsd(size, referencePrice);
  const atWorst = formatUsd(size, worstPrice);
  return atReference && atWorst ? `${atReference} at the reference price, ${atWorst} at the worst fill` : null;
}

// The order leg of a built action (not an attached take-profit/stop-loss), whose
// `s` and `p` are the exact size and limit price strings that get signed.
function mainOrderLeg(action) {
  return action.orders?.find(o => !o?.t?.trigger);
}

function formatSlippage(slippage) {
  return `${Number((slippage * 100).toFixed(4))}%`;
}

function builderFeeLine(status) {
  const rate = builderMaxFeeRate(status.required_fee);
  if (status.approved) return `${rate} of the order value (approved)`;
  return `${rate} of the order value. Not yet approved: submitting signs and sends a one-time approval (max ${rate} to ${String(status.builder_address).toLowerCase()}) before the order`;
}

// An attached take-profit/stop-loss leg as it will be signed: side, size,
// reduce-only and trigger read from the built action. undefined when absent.
function describeTriggerLeg(action, tpsl, coin) {
  const leg = action.orders?.find(o => o?.t?.trigger?.tpsl === tpsl);
  if (!leg) return undefined;
  const { isMarket, triggerPx } = leg.t.trigger;
  return [
    `${leg.b ? 'buy' : 'sell'} ${leg.s} ${coin}`,
    ...(leg.r ? ['reduce-only'] : []),
    `${isMarket ? 'market' : 'limit'} when the price reaches ${triggerPx}`,
  ].join(', ');
}

// Read-only lookup of the wallet's open position in `coin`, for the plan and
// close's pre-checks. Returns the position, null when there is none, or
// undefined when the read failed or the answer for `coin` can't be trusted
// (callers then skip the checks, and the plan says so instead of guessing).
async function readOpenPosition(apiInstance, walletAddress, coin) {
  try {
    const result = await perpRead(apiInstance, 'positions', { wallet_address: walletAddress });
    return findPosition(result?.positions, coin);
  } catch {
    return undefined;
  }
}

// A position size as the exchange sends it: a plain decimal string, signed
// for a short. Shared by the parse and the well-formed check so they agree.
const SZI_RE = /^\s*([-+]?)(\d*\.?\d+)\s*$/;

// Side and unsigned size of a position, read from the exchange's own szi
// string, so no float conversion can round a tiny size to zero or lose its
// sign. null for a zero, missing or malformed size.
function positionSide(szi) {
  const match = SZI_RE.exec(String(szi ?? ''));
  if (!match || !/[1-9]/.test(match[2])) return null;
  return { side: match[1] === '-' ? 'short' : 'long', size: match[2] };
}

// The coin's position, null when there is none (no entry, or a zero size), or
// undefined when the answer can't be trusted: `positions` is not a list, or
// this coin's entry has a missing or unreadable size. Entries that are not
// objects or carry no coin name can't be matched and are skipped, and a bad
// entry for another coin is ignored, so neither switches off this coin's checks.
// The first entry for the coin wins.
function findPosition(positions, coin) {
  if (!Array.isArray(positions)) return undefined;
  const pos = positions.find(p => p !== null && typeof p === 'object'
    && p.coin != null && String(p.coin).toUpperCase() === coin);
  if (!pos) return null;
  if (positionSide(pos.szi)) return pos;
  return SZI_RE.test(String(pos.szi ?? '')) ? null : undefined;
}

function describePosition(pos) {
  if (pos === undefined) return 'could not be loaded';
  if (pos === null) return 'none';
  const { side, size } = positionSide(pos.szi);
  const lev = formatPositionLeverage(pos.leverage);
  return `${side} ${size}${pos.entryPx ? ` @ ${pos.entryPx}` : ''}${lev ? `, ${lev}` : ''}`;
}

// Leverage that applies to an order in `coin`: Hyperliquid uses the wallet's
// per-asset setting, which an open position reports.
function describeOrderLeverage(pos, coin) {
  const lev = pos ? formatPositionLeverage(pos.leverage) : null;
  if (lev) return `${lev} (current ${coin} setting, unchanged by this order)`;
  return `your current ${coin} setting, unchanged by this order (change it with: nansen perp leverage)`;
}

// When to load the signing key. Unprompted (off a terminal, or --yes): before
// the gate, exactly where it always was, so a missing or wrong password is
// still reported before a metadata outage. Prompted: only after the user says
// yes, so a declined action never decrypts the wallet. Dry run: never for a
// local key (no password needed); a Privy wallet still has its id/address
// binding checked, which loads no key, so the preview fails the way the real
// run would. Returns null when the caller resolves the context after the gate.
async function signingCtxBeforeGate(wallet, guard, log) {
  if (guard.dryRun) return wallet.provider === 'privy' ? resolveSigningCtx(wallet, log) : null;
  if (guard.isTTY && !guard.assumeYes) return null;
  return resolveSigningCtx(wallet, log);
}

// Print the plan and ask for confirmation when needed. Returns false when a
// dry run has finished, true to go on and sign. The plan (and the reads it
// makes) is only built when it will be shown, so the unprompted path makes no
// extra requests.
async function guardPerpAction(apiInstance, { guard, walletAddress, buildPlan, question }, deps) {
  const showPlan = guard.dryRun || (guard.isTTY && !guard.assumeYes);
  // On a dry run, screen as a real run would right before signing, so a
  // preview of a blocked wallet fails the same way instead of looking clean.
  // The plan's reads fail open, so only the screen can throw here.
  const [plan] = await Promise.all([
    showPlan ? buildPlan() : '',
    guard.dryRun ? screenOrThrow(apiInstance, [walletAddress]) : undefined,
  ]);
  return guardExecution({
    plan,
    ...guard,
    promptFn: deps.promptFn,
    log: deps.log,
    confirmationLog: deps.confirmationLog,
    question,
    dryRunNotice: PERP_DRY_RUN_NOTICE,
  });
}

// ── Command builder ──────────────────────────────────────────────────

// Hyperliquid reports each position's leverage setting as { type, value }
// (type is "cross" or "isolated"). The liquidation price is the exchange's own
// figure and only makes sense next to it: on cross margin it depends on the
// whole account's equity, so even a 1x position can have a liquidation price
// near the current price. Returns e.g. "1x cross", or null when absent.
export function formatPositionLeverage(leverage) {
  if (!leverage || typeof leverage !== 'object') return null;
  const value = Number(leverage.value);
  const hasValue = leverage.value !== null && leverage.value !== '' && Number.isFinite(value);
  const type = typeof leverage.type === 'string' && leverage.type ? leverage.type : null;
  if (!hasValue && !type) return null;
  return [hasValue ? `${value}x` : null, type].filter(Boolean).join(' ');
}

export function buildPerpCommands(deps = {}) {
  const {
    log = console.log,
    warn = (m) => process.stderr.write(`${m}\n`),
    track = trackPerpOrderCompleted,
    // Confirmation seams, wired by the CLI exactly as for trade/bridge execute.
    // A library caller that passes none is non-interactive (isTTY false).
    promptFn,
    confirmationLog = log,
    isTTY = false,
    env = process.env,
  } = deps;
  const guardDeps = { promptFn, log, confirmationLog };

  return {
    'order': async (args, apiInstance, flags, options) => {
      const coin = resolveCoin(options);
      const walletName = scalar(options.wallet, 'wallet');

      if (!coin || !options.side || options.size === undefined || options.price === undefined) {
        throw new CommandError(
`Usage: nansen perp order --symbol <symbol> --side <buy|sell> --size <amount> --price <price> [options]

OPTIONS:
  --symbol        Asset symbol (BTC, ETH, etc.; alias --coin). Native perps only;
                  HIP-3 markets such as xyz:NVDA can't be traded
  --side          buy (long) or sell (short)
  --size          Position size in base asset units
  --price         Limit price (or mark price for market orders)
  --type          Order type: limit (default) or market
  --tif           Time-in-force: Gtc (default), Ioc, Alo
  --slippage      Slippage for market orders (default 0.03 = 3%)
  --take-profit   Take-profit trigger price
  --stop-loss     Stop-loss trigger price
  --wallet        Wallet name, or "walletconnect"/"wc" to sign via the
                  connected WalletConnect wallet (run: walletconnect connect)
  --dry-run       Validate and print the order plan; sign and send nothing
  --yes, -y       Skip the confirmation prompt (same as NANSEN_YES=1)`, 'MISSING_PARAM');
      }

      const side = assertSide(options.side, ORDER_SIDES);
      const orderType = assertOrderType(options.type);
      const tif = assertTif(options.tif);
      const size = parsePositiveNumber(options.size, 'size');
      const price = parsePositiveNumber(options.price, 'price');
      const slippage = options.slippage !== undefined ? parseSlippage(options.slippage) : 0.03;
      const tp = options['take-profit'] !== undefined ? parsePositiveNumber(options['take-profit'], 'take-profit') : undefined;
      const sl = options['stop-loss'] !== undefined ? parsePositiveNumber(options['stop-loss'], 'stop-loss') : undefined;
      const isBuy = side === 'buy' || side === 'long';
      const guard = resolveExecuteGuard(flags, { env, isTTY });

      // buildOrderAction re-checks this, but that call happens after the signing
      // context is resolved and after ensureBuilderApproved has already signed
      // and submitted the one-time builder-fee approval. A stop/take on the
      // wrong side of entry would otherwise cost the user an on-chain approval
      // and a password prompt for an order that was never valid.
      validateTpsl({ isBuy, price, takeProfit: tp ?? null, stopLoss: sl ?? null });

      // One meta read serves both the advisory precision warning and the
      // required build metadata. Fetched fail-open so a meta outage doesn't
      // preempt a clearer error below (missing wallet, wrong password); we
      // re-require it just before building the action.
      const assetMeta = await fetchAssetMeta(apiInstance, coin);
      warnImpreciseValue(coin, assetMeta?.szDecimals, { sizeRaw: options.size, priceRaw: options.price }, warn);

      const wallet = await resolveWalletAddress(walletName);
      let ctx = await signingCtxBeforeGate(wallet, guard, log);

      const { assetId, szDecimals } = requireAsset(assetMeta, coin);

      // Single source of truth for the builder code + approval gate (D1).
      // On the first trade this screens the wallet once for the builder-fee
      // approval and again for the order itself. The two round-trips are
      // deliberate: each signed action re-screens the signer, so this is not
      // duplication to collapse.
      const builderStatus = await fetchBuilderFee(apiInstance, wallet.address);

      // Built (pure, nothing signed) before the gate so the plan shows the
      // rounded size and price that will actually be encoded.
      const { action, size: effSize, price: effPrice } = buildOrderAction(
        {
          isBuy,
          size,
          price,
          orderType,
          reduceOnly: false,
          tif,
          slippage,
          takeProfit: tp ?? null,
          stopLoss: sl ?? null,
          builder: builderCode(builderStatus),
        },
        { assetId, szDecimals },
      );

      // Before the builder-fee approval: a dry run or a declined prompt must not
      // put that one-time approval on-chain either.
      const proceed = await guardPerpAction(apiInstance, {
        guard,
        walletAddress: wallet.address,
        question: 'Submit this order to Hyperliquid? [y/N] ',
        buildPlan: async () => {
          const position = await readOpenPosition(apiInstance, wallet.address, coin);
          return formatPlan(`Perp order plan — ${coin}`, [
            ['Wallet', wallet.address],
            ['Side', `${isBuy ? 'buy' : 'sell'} (${isBuy ? 'long' : 'short'})`],
            ['Size', `${effSize} ${coin}`],
            ['Type', orderType === 'market' ? 'market (IOC)' : `limit (${tif})`],
            ['Price', orderType === 'market'
              ? `${price} reference, worst fill ${effPrice} (${formatSlippage(slippage)} slippage)`
              : String(effPrice)],
            ['Take-profit', describeTriggerLeg(action, 'tp', coin)],
            ['Stop-loss', describeTriggerLeg(action, 'sl', coin)],
            ['Est. notional', orderType === 'market'
              ? formatIocNotional(mainOrderLeg(action)?.s, String(price), mainOrderLeg(action)?.p)
              : formatUsd(mainOrderLeg(action)?.s, mainOrderLeg(action)?.p)],
            ['Leverage', describeOrderLeverage(position, coin)],
            ['Open position', describePosition(position)],
            ['Builder fee', builderFeeLine(builderStatus)],
          ]);
        },
      }, guardDeps);
      if (!proceed) return undefined;
      ctx ??= await resolveSigningCtx(wallet, log);

      log(`\n  Perp Order: ${coin} ${isBuy ? 'LONG' : 'SHORT'} ${size} @ ${price} (${orderType})`);

      await ensureBuilderApproved(apiInstance, builderStatus, ctx);

      const nonce = hlNonce();
      const eip712 = l1Eip712(action, null, nonce);

      await buildScreenSignSubmit(
        apiInstance,
        {
          action,
          nonce,
          eip712,
          size: effSize,
          price: effPrice,
          coin,
          telemetry: {
            command: 'order',
            side: isBuy ? 'buy' : 'sell',
            track,
          },
        },
        ctx,
      );
      log('');
      return undefined;
    },

    'cancel': async (args, apiInstance, flags, options) => {
      const coin = resolveCoin(options);
      const walletName = scalar(options.wallet, 'wallet');

      if (!coin || options.oid === undefined) {
        throw new CommandError('Usage: nansen perp cancel --symbol <symbol> --oid <orderId> [--wallet <name>] [--dry-run] [--yes]', 'MISSING_PARAM');
      }

      const oid = parsePositiveInt(options.oid, 'oid');
      const guard = resolveExecuteGuard(flags, { env, isTTY });

      const assetMeta = await fetchAssetMeta(apiInstance, coin);
      const wallet = await resolveWalletAddress(walletName);
      let ctx = await signingCtxBeforeGate(wallet, guard, log);
      const { assetId } = requireAsset(assetMeta, coin);

      const { action } = buildCancelAction({ orderId: oid }, { assetId });

      const proceed = await guardPerpAction(apiInstance, {
        guard,
        walletAddress: wallet.address,
        question: 'Submit this cancel to Hyperliquid? [y/N] ',
        buildPlan: async () => {
          let order;
          try {
            const result = await perpRead(apiInstance, 'orders', { wallet_address: wallet.address });
            const match = (result.orders || []).find(o => Number(o.oid) === oid && String(o.coin).toUpperCase() === coin);
            // Hyperliquid reports a resting order's side as B (bid) or A (ask).
            const orderSide = { B: 'buy', A: 'sell' }[match?.side] ?? match?.side;
            order = match
              ? `${orderSide} ${match.sz} @ ${match.limitPx}`
              : `not among the open ${coin} orders (Hyperliquid rejects the cancel if the order is not open)`;
          } catch {
            order = 'could not load open orders';
          }
          return formatPlan(`Perp cancel plan — ${coin}`, [
            ['Wallet', wallet.address],
            ['Order id', String(oid)],
            ['Order', order],
          ]);
        },
      }, guardDeps);
      if (!proceed) return undefined;
      ctx ??= await resolveSigningCtx(wallet, log);

      log(`\n  Cancel: ${coin} order #${oid}`);

      const nonce = hlNonce();
      const eip712 = l1Eip712(action, null, nonce);

      await buildScreenSignSubmit(apiInstance, { action, nonce, eip712 }, ctx);
      log('');
      return undefined;
    },

    'close': async (args, apiInstance, flags, options) => {
      const coin = resolveCoin(options);
      const walletName = scalar(options.wallet, 'wallet');

      if (!coin || options.size === undefined || options.price === undefined || !options.side) {
        throw new CommandError(
`Usage: nansen perp close --symbol <symbol> --size <amount> --price <markPrice> --side <buy|sell> [options]

  --side    buy (closing a short) or sell (closing a long)
  --slippage  Slippage tolerance (default 0.03 = 3%)
  --dry-run   Validate and print the close plan; sign and send nothing
  --yes, -y   Skip the confirmation prompt (same as NANSEN_YES=1)`, 'MISSING_PARAM');
      }

      const side = assertSide(options.side, CLOSE_SIDES);
      const size = parsePositiveNumber(options.size, 'size');
      const price = parsePositiveNumber(options.price, 'price');
      const slippage = options.slippage !== undefined ? parseSlippage(options.slippage) : 0.03;
      const isBuy = side === 'buy';
      const guard = resolveExecuteGuard(flags, { env, isTTY });

      // Advisory: warn before signing if the close size is finer than the asset
      // allows (Hyperliquid rounds rather than rejects). --price here is only a
      // reference mark for the slippage calc, so its precision is not flagged.
      const assetMeta = await fetchAssetMeta(apiInstance, coin);
      warnImpreciseValue(coin, assetMeta?.szDecimals, { sizeRaw: options.size }, warn);

      const wallet = await resolveWalletAddress(walletName);

      // Validate the close direction against the open position so a wrong --side
      // fails fast with a clear message instead of the backend's opaque "reduce
      // only order would increase position". sell closes a long, buy closes a
      // short. Fall open if positions can't be fetched — HL still checks.
      // undefined: lookup failed or malformed (skip the checks); null: no position.
      const openPosition = await readOpenPosition(apiInstance, wallet.address, coin);
      // The lookup worked and there is nothing to close: a reduce-only order
      // would be rejected by Hyperliquid, so a dry run must not report success.
      // Only the dry run fails here. A real close still goes to Hyperliquid,
      // which holds the live state: the proxy's positions can lag a fill that
      // just happened, and a stale "none" must never block a risk-reducing close.
      if (openPosition === null && guard.dryRun) {
        // A metadata outage is the more useful answer (an unknown coin was
        // already refused by fetchAssetMeta), and a dry run screens the wallet
        // as guardPerpAction would (a blocked wallet must fail the preview the
        // same way whether or not it has a position).
        requireAsset(assetMeta, coin);
        await screenOrThrow(apiInstance, [wallet.address]);
        throw new CommandError(
          `No open ${coin} position to close for ${wallet.address}. Check with: nansen perp positions. If you opened it moments ago, the positions data may not show it yet; retry in a few seconds.`,
          'NO_OPEN_POSITION',
        );
      }
      if (openPosition) {
        const posSide = positionSide(openPosition.szi).side;
        const requiredSide = posSide === 'long' ? 'sell' : 'buy';
        if (side !== requiredSide) {
          throw invalid(
            `Cannot close a ${posSide} ${coin} position with --side ${side}. Use --side ${requiredSide} (sell closes a long, buy closes a short).`,
          );
        }
      }

      let ctx = await signingCtxBeforeGate(wallet, guard, log);
      const { assetId, szDecimals } = requireAsset(assetMeta, coin);

      const builderStatus = await fetchBuilderFee(apiInstance, wallet.address);

      const { action, size: effSize, price: effPrice } = buildCloseAction(
        { size, price, isBuy, slippage, builder: builderCode(builderStatus) },
        { assetId, szDecimals },
      );

      const proceed = await guardPerpAction(apiInstance, {
        guard,
        walletAddress: wallet.address,
        question: 'Submit this close order to Hyperliquid? [y/N] ',
        buildPlan: async () => formatPlan(`Perp close plan — ${coin}`, [
          ['Wallet', wallet.address],
          ['Side', `${side} (${isBuy ? 'closes a short' : 'closes a long'}, reduce-only)`],
          ['Size', `${effSize} ${coin}`],
          ['Type', 'market (IOC)'],
          ['Price', `${price} reference, worst fill ${effPrice} (${formatSlippage(slippage)} slippage)`],
          ...(openPosition === null
            ? [['Warning', `no open ${coin} position in the positions data; Hyperliquid rejects a reduce-only close with nothing to close (the data can lag a fill that just happened)`]]
            : []),
          ['Est. notional', formatIocNotional(mainOrderLeg(action)?.s, String(price), mainOrderLeg(action)?.p)],
          ['Open position', describePosition(openPosition)],
          ['Builder fee', builderFeeLine(builderStatus)],
        ]),
      }, guardDeps);
      if (!proceed) return undefined;
      ctx ??= await resolveSigningCtx(wallet, log);

      log(`\n  Close: ${coin} ${isBuy ? 'buy-to-close' : 'sell-to-close'} ${size} @ ${price}`);

      await ensureBuilderApproved(apiInstance, builderStatus, ctx);

      const nonce = hlNonce();
      const eip712 = l1Eip712(action, null, nonce);

      await buildScreenSignSubmit(
        apiInstance,
        {
          action,
          nonce,
          eip712,
          size: effSize,
          price: effPrice,
          coin,
          telemetry: {
            command: 'close',
            side: isBuy ? 'buy' : 'sell',
            track,
          },
        },
        ctx,
      );
      log('');
      return undefined;
    },

    'leverage': async (args, apiInstance, flags, options) => {
      const coin = resolveCoin(options);
      const walletName = scalar(options.wallet, 'wallet');

      if (!coin || options.leverage === undefined) {
        throw new CommandError('Usage: nansen perp leverage --symbol <symbol> --leverage <n> [--margin-type cross|isolated] [--wallet <name>] [--dry-run] [--yes]', 'MISSING_PARAM');
      }

      const marginType = assertMarginType(options['margin-type']);
      const leverage = parsePositiveInt(options.leverage, 'leverage');
      const guard = resolveExecuteGuard(flags, { env, isTTY });

      // Pre-validate against the asset's max leverage so an over-max value fails
      // fast with a clear message instead of an opaque HL rejection. Falls open
      // if meta is unavailable (HL still checks; an unlisted coin was already
      // refused by fetchAssetMeta); the build below re-requires meta since it
      // needs the asset id.
      const assetMeta = await fetchAssetMeta(apiInstance, coin);
      if (assetMeta && Number.isFinite(assetMeta.maxLeverage) && leverage > assetMeta.maxLeverage) {
        throw invalid(`Leverage ${leverage}x exceeds the ${assetMeta.maxLeverage}x maximum for ${coin}.`);
      }

      const isCross = marginType === 'cross';
      const wallet = await resolveWalletAddress(walletName);
      let ctx = await signingCtxBeforeGate(wallet, guard, log);
      const { assetId } = requireAsset(assetMeta, coin);

      const { action } = buildLeverageAction({ leverage, isCross }, { assetId });

      const proceed = await guardPerpAction(apiInstance, {
        guard,
        walletAddress: wallet.address,
        question: 'Submit this leverage change to Hyperliquid? [y/N] ',
        buildPlan: async () => {
          const position = await readOpenPosition(apiInstance, wallet.address, coin);
          return formatPlan(`Perp leverage plan — ${coin}`, [
            ['Wallet', wallet.address],
            ['Leverage', `${leverage}x`],
            ['Margin type', marginType],
            ['Asset maximum', Number.isFinite(assetMeta.maxLeverage) ? `${assetMeta.maxLeverage}x` : null],
            ['Open position', describePosition(position)],
          ]);
        },
      }, guardDeps);
      if (!proceed) return undefined;
      ctx ??= await resolveSigningCtx(wallet, log);

      log(`\n  Leverage: ${coin} ${leverage}x ${isCross ? 'cross' : 'isolated'}`);

      const nonce = hlNonce();
      const eip712 = l1Eip712(action, null, nonce);

      await buildScreenSignSubmit(apiInstance, { action, nonce, eip712 }, ctx);
      log('');
      return undefined;
    },

    'transfer': async (args, apiInstance, flags, options) => {
      const direction = scalar(options.direction, 'direction');
      const walletName = scalar(options.wallet, 'wallet');

      if (!direction || options.amount === undefined) {
        throw new CommandError(
          'Usage: nansen perp transfer --direction <spot-to-perp|perp-to-spot> --amount <usdc> [--wallet <name>] [--dry-run] [--yes]',
          'MISSING_PARAM',
        );
      }

      // Move USDC between the wallet's Spot and Perps balances (usdClassTransfer).
      const DIRECTIONS = new Map([['spot-to-perp', true], ['perp-to-spot', false]]);
      const toPerp = DIRECTIONS.get(String(direction).toLowerCase());
      if (toPerp === undefined) {
        throw invalid(`Invalid --direction "${direction}". Must be one of: spot-to-perp, perp-to-spot.`);
      }
      const amount = parsePositiveNumber(options.amount, 'amount');
      const guard = resolveExecuteGuard(flags, { env, isTTY });
      const directionLabel = toPerp ? 'Spot → Perps' : 'Perps → Spot';
      // Built (pure, nothing signed) before the gate: validates the amount on a
      // dry run too, and gives the plan the exact amount string that is signed.
      const signedAmount = buildUsdClassTransferAction({ amount, toPerp, nonce: 0 }).action.amount;
      // The amount goes through a float and an 8-decimal string; refuse an
      // input that string can't carry exactly instead of signing another amount.
      if (normalizeDecimalString(options.amount) !== signedAmount) {
        throw invalid(`Invalid --amount "${options.amount}". Hyperliquid takes USDC amounts with at most 8 decimal places, and this amount can't be signed exactly; it would be signed as ${signedAmount}.`);
      }
      // transfer makes no proxy read before the gate, so check the network here:
      // otherwise a dry run previews a transfer the real run refuses.
      assertPerpNetworkSupported();

      const wallet = await resolveWalletAddress(walletName);
      let ctx = await signingCtxBeforeGate(wallet, guard, log);

      const proceed = await guardPerpAction(apiInstance, {
        guard,
        walletAddress: wallet.address,
        question: 'Submit this transfer to Hyperliquid? [y/N] ',
        buildPlan: async () => formatPlan('Perp transfer plan — USDC', [
          ['Wallet', wallet.address],
          ['Direction', directionLabel],
          ['Amount', `${signedAmount} USDC`],
        ]),
      }, guardDeps);
      if (!proceed) return undefined;
      ctx ??= await resolveSigningCtx(wallet, log);

      log(`\n  Transfer: ${signedAmount} USDC ${directionLabel}`);

      // usdClassTransfer is user-signed: the nonce is embedded in the action.
      // Taken after the gate, since a prompt can wait long enough for a nonce
      // taken before it to go stale.
      const nonce = hlNonce();
      const { action, primaryType, signTypes } = buildUsdClassTransferAction({ amount, toPerp, nonce });
      const eip712 = userSignedEip712(primaryType, signTypes, action);

      await buildScreenSignSubmit(apiInstance, { action, nonce, eip712 }, ctx);
      log('');
      return undefined;
    },

    'approve-builder-fee': async (args, apiInstance, flags, options) => {
      // One-time onboarding: authorize Nansen's builder fee so orders route with
      // the builder code. order/close auto-fire this on the first trade; this
      // command lets a client approve up front. No-op when already approved.
      const walletName = scalar(options.wallet, 'wallet');
      const guard = resolveExecuteGuard(flags, { env, isTTY });
      const wallet = await resolveWalletAddress(walletName);
      let ctx = await signingCtxBeforeGate(wallet, guard, log);

      const builderStatus = await fetchBuilderFee(apiInstance, wallet.address);
      if (builderStatus.approved) {
        // Nothing would be signed, so there is nothing to preview or confirm.
        log(`\n  Builder fee already approved for ${wallet.address}\n`);
        return undefined;
      }

      const proceed = await guardPerpAction(apiInstance, {
        guard,
        walletAddress: wallet.address,
        question: 'Submit this builder-fee approval to Hyperliquid? [y/N] ',
        buildPlan: async () => formatPlan('Perp builder-fee approval plan', [
          ['Wallet', wallet.address],
          ['Builder', String(builderStatus.builder_address).toLowerCase()],
          ['Max fee rate', `${builderMaxFeeRate(builderStatus.required_fee)} of the order value`],
          ['Effect', 'One-time approval that lets orders carry the Nansen builder code'],
        ]),
      }, guardDeps);
      if (!proceed) return undefined;
      ctx ??= await resolveSigningCtx(wallet, log);

      log(`\n  Approve builder fee: ${wallet.address}`);
      await ensureBuilderApproved(apiInstance, builderStatus, ctx);
      log('');
      return undefined;
    },

    'positions': async (args, apiInstance, flags, options) => {
      const walletName = scalar(options.wallet, 'wallet');
      const wallet = await resolveWalletAddress(walletName);

      const result = await perpRead(apiInstance, 'positions', { wallet_address: wallet.address });
      const positions = result.positions || [];

      if (!positions.length) {
        log('\n  No open positions\n');
        return undefined;
      }

      log(`\n  Open Positions (${positions.length}):`);
      for (const p of positions) {
        const side = parseFloat(p.szi) >= 0 ? 'LONG' : 'SHORT';
        const lev = formatPositionLeverage(p.leverage);
        log(`    ${p.coin} ${side} size=${p.szi} entry=${p.entryPx} pnl=${p.unrealizedPnl}${lev ? ` lev=${lev}` : ''} liq=${p.liquidationPx || 'n/a'}`);
      }
      log('');
      return undefined;
    },

    'orders': async (args, apiInstance, flags, options) => {
      const walletName = scalar(options.wallet, 'wallet');
      const wallet = await resolveWalletAddress(walletName);

      const result = await perpRead(apiInstance, 'orders', { wallet_address: wallet.address });
      const orders = result.orders || [];

      if (!orders.length) {
        log('\n  No open orders\n');
        return undefined;
      }

      log(`\n  Open Orders (${orders.length}):`);
      for (const o of orders) {
        log(`    ${o.coin} ${o.side} size=${o.sz} price=${o.limitPx} oid=${o.oid}`);
      }
      log('');
      return undefined;
    },

    'account': async (args, apiInstance, flags, options) => {
      const walletName = scalar(options.wallet, 'wallet');
      const wallet = await resolveWalletAddress(walletName);

      const result = await perpRead(apiInstance, 'account', { wallet_address: wallet.address });
      const ms = result.marginSummary || {};

      // Sum per-position unrealized PnL. marginSummary.totalRawUsd is the account's
      // total raw USD (≈ collateral / account value), NOT profit-and-loss — labeling
      // it "Total PnL" made it read identical to account value (ECINT-6828).
      const unrealizedPnl = (result.assetPositions || []).reduce(
        (sum, p) => sum + (parseFloat(p.position?.unrealizedPnl) || 0),
        0,
      );

      log(`\n  Hyperliquid Account: ${wallet.address}`);
      log(`    Account Value:   $${ms.accountValue || '0'}`);
      log(`    Unrealized PnL:  $${unrealizedPnl.toFixed(2)}`);
      log(`    Margin Used:     $${ms.totalMarginUsed || '0'}`);
      log(`    Withdrawable:    $${result.withdrawable || '0'}`);
      // Spot balance is separate from Perps: USDC sent via Hyperliquid "Send"
      // lands here and can't be traded until moved with `perp transfer`.
      log(`    Spot USDC:       $${result.spotUsdc ?? 'n/a'}`);
      log('');
      return undefined;
    },

    'meta': async (args, apiInstance, flags, options) => {
      const result = await perpRead(apiInstance, 'meta', {});
      let assets = result.assets || [];

      const filter = String(scalar(options.filter, 'filter') ?? '').toUpperCase();
      if (filter) {
        assets = assets.filter(a => String(a.name).toUpperCase().includes(filter));
      }
      // Default to a preview; --all or --filter shows the full (matching) set so
      // assets past the first 20 (e.g. HYPE) are reachable from the CLI.
      const showAll = flags.all || !!filter;
      const shown = showAll ? assets : assets.slice(0, 20);

      const heading = filter ? ` matching "${options.filter}"` : '';
      log(`\n  Hyperliquid Perp Assets (${assets.length}${heading}):`);
      log('    ID   Name         Size Dec   Max Lev');
      for (const a of shown) {
        const id = String(a.asset_id).padStart(4);
        const name = a.name.padEnd(12);
        const szDec = String(a.sz_decimals).padStart(8);
        const maxLev = String(a.max_leverage).padStart(9);
        log(`    ${id} ${name} ${szDec} ${maxLev}`);
      }
      if (!showAll && assets.length > 20) {
        log(`    ... and ${assets.length - 20} more (use --all, or --filter <text>)`);
      }
      log('');
      return undefined;
    },
  };
}
