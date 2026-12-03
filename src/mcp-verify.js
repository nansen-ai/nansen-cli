import { transportFailure } from './api.js';
import { AuthError, assertUsableSelection } from './auth-credentials.js';
import { check, formatChecks, maskKey, resolveAuthConfig } from './doctor.js';
import { MCP_CLIENT_CONFIG } from './mcp-client-config.js';

export const DEFAULT_MCP_URL = MCP_CLIENT_CONFIG.endpoint;
// A paid public tool that costs 1 credit with `{ request: {} }`: its defaults
// query the spot chains only (one token-screener call; adding hyperliquid would
// add a second, perps call). Free tools and tools/list alone do not prove that
// a key works.
export const CANARY_TOOL = 'token_discovery_screener';

class McpRequestError extends Error {
  constructor(message, { status = null, rpcMessage = null } = {}) {
    super(message);
    this.name = 'McpRequestError';
    this.status = status;
    this.rpcMessage = rpcMessage;
  }
}

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d{1,2})';
const LOOPBACK_IPV4 = new RegExp(`^127\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}$`);

// IPv4-mapped IPv6 loopback (127.0.0.0/8). Node's URL canonicalizes
// ::ffff:127.x.x.x to ::ffff:7fNN:NNNN (the 127 becomes the 7f high byte), so
// match that form; non-loopback mapped addresses fall outside the 7f prefix.
const LOOPBACK_IPV4_MAPPED = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i;

function isLoopbackHostname(hostname) {
  if (!hostname) return false;
  const host = hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (host === 'localhost' || host === '::1') return true;
  if (LOOPBACK_IPV4_MAPPED.test(host)) return true;
  return LOOPBACK_IPV4.test(host);
}

/**
 * Classify a destination URL for the credential-disclosure guard: its origin
 * (for messaging), protocol, and whether the host is loopback.
 */
function classifyDestination(url) {
  try {
    const parsed = new URL(url);
    return { origin: parsed.origin, protocol: parsed.protocol, loopback: isLoopbackHostname(parsed.hostname) };
  } catch {
    // An unparseable URL never reaches an authenticated fetch (tools/list fails
    // first), so this is only for messaging; treat it as an unsafe destination.
    return { origin: url, protocol: null, loopback: false };
  }
}

function responseContentType(response) {
  return (
    response.headers?.get?.('content-type')
    || response.headers?.['content-type']
    || response.headers?.['Content-Type']
    || ''
  ).toLowerCase();
}

function responseText(message) {
  const content = [message?.result?.content, message?.content]
    .filter(Array.isArray)
    .flat()
    .map(item => item?.text)
    .filter(text => typeof text === 'string');
  const error = message?.error;
  const errorText = typeof error === 'string'
    ? error
    : [error?.message, error?.data].filter(value => typeof value === 'string').join(': ');
  return [...content, errorText].filter(Boolean).join('\n');
}

function parseResponseBody(body, contentType, requestId) {
  if (!contentType.includes('text/event-stream')) return JSON.parse(body);

  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const message = JSON.parse(data);
      // String compare: a proxy may re-serialize the JSON-RPC id as "1".
      if (String(message?.id) === String(requestId)) return message;
    } catch {
      // Ignore non-JSON SSE data and keep looking for the JSON-RPC message.
    }
  }

  throw new Error(`no JSON-RPC message with id ${requestId} in SSE response`);
}

/**
 * Send one stateless MCP JSON-RPC request and parse either JSON or SSE output.
 */
export async function mcpRequest(url, method, params, {
  apiKey,
  fetchFn = fetch,
  timeoutMs = 30_000,
} = {}) {
  const requestId = 1;
  const controller = new AbortController();
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (apiKey) headers[MCP_CLIENT_CONFIG.apiKeyHeader] = apiKey;

  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let body;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      // The canary carries NANSEN-API-KEY; undici forwards that custom header
      // across a cross-origin redirect, so refuse to follow one rather than
      // relay the key to whatever host the (possibly non-default) server points at.
      redirect: 'error',
      headers,
      signal: controller.signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
    });
    body = await response.text();
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    // Keep only the error code or name: undici quotes a rejected header value
    // (the API key) in its message, so the caught error is not attached.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(transportFailure(error));
  } finally {
    clearTimeout(timer);
  }

  let message;
  try {
    message = parseResponseBody(body, responseContentType(response), requestId);
  } catch (error) {
    throw new McpRequestError(
      `MCP server returned an unexpected response${response?.status ? ` (HTTP ${response.status})` : ''}: ${error.message}`,
      { status: response?.status || null },
    );
  }

  if (response?.status && (response.status < 200 || response.status >= 300)) {
    throw new McpRequestError(
      `MCP server returned HTTP ${response.status}${responseText(message) ? `: ${responseText(message)}` : ''}`,
      { status: response.status, rpcMessage: message },
    );
  }

  return message;
}

function errorReason(error) {
  if (error?.name === 'AbortError') return 'timed out';
  return error?.cause?.code || error?.message || 'request failed';
}

function errorText(error) {
  return error?.rpcMessage ? responseText(error.rpcMessage) : error?.message || 'request failed';
}

function authFailureCheck(message, httpStatus = null) {
  const text = responseText(message);
  const codes = [httpStatus, message?.error?.code, message?.result?.code].filter(Boolean).join(' ');
  const combined = `${codes} ${text}`;

  // Order matters, most-specific first. Rate limit before credits: rate-limit
  // texts often say "credit rate limit" and must stay a warn. Credits before
  // auth: the gateway maps 403 + "insufficient"/"credit" to CREDITS_EXHAUSTED,
  // and a zero-balance user must not be told their key was rejected — the
  // create/rotate remedy can itself fail on key-capped plans.
  if (/\b429\b|rate[- ]?limit|too many requests/i.test(combined)) {
    return check(
      'mcp-auth',
      'warn',
      `MCP data call was rate limited; the paid data path is not verified${text ? `: ${text}` : ''}`,
      'Retry the verification shortly.',
    );
  }
  if (/\b402\b|payment required|insufficient|credits?\b/i.test(combined)) {
    return check(
      'mcp-auth',
      'error',
      `MCP server reports insufficient credits${text ? `: ${text}` : ''}`,
      'Top up credits or check your Nansen plan.',
    );
  }
  if (/\b40[13]\b|unauthorized|forbidden|api[- ]key.*(?:required|invalid|reject)|header is required/i.test(combined)) {
    return check(
      'mcp-auth',
      'error',
      `MCP server rejected the API key${text ? `: ${text}` : ''}`,
      `Check the exact key in your MCP client's ${MCP_CLIENT_CONFIG.apiKeyHeader} header, or create/rotate it at ${MCP_CLIENT_CONFIG.apiKeyManageUrl}`,
    );
  }
  return check(
    'mcp-auth',
    'error',
    `MCP authenticated data call failed${text ? `: ${text}` : ''}`,
    'Check the MCP server response and retry.',
  );
}

function isRpcError(message) {
  return Boolean(message?.error) || message?.result?.isError === true || message?.isError === true;
}

function skippedAuth(message) {
  return check('mcp-auth', 'info', `Skipped authenticated data call: ${message}`);
}

function keySourceLabel(source) {
  if (source === 'env') return 'NANSEN_API_KEY env var';
  if (source === 'config') return 'config file';
  if (source === 'dev-config') return 'development config file';
  return '--api-key';
}

/**
 * The shared malformed-key message (same rule and wording as every other
 * command), or null when the key can be sent in a request header.
 */
function unsendableKeyMessage(apiKey, source) {
  try {
    assertUsableSelection({ kind: 'api-key', apiKey, source });
    return null;
  } catch (error) {
    if (error instanceof AuthError) return error.message;
    throw error;
  }
}

/**
 * Run the unauthenticated reachability check and the paid authenticated canary.
 * Every expected failure is represented as a check instead of escaping.
 */
export async function runMcpVerifyChecks({
  apiKey,
  url = DEFAULT_MCP_URL,
  env = process.env,
  fetchFn = fetch,
  timeoutMs = 30_000,
  devConfigPath,
  sendApiKey = false,
} = {}) {
  const checks = [];
  const auth = resolveAuthConfig(env, devConfigPath);
  // An explicitly passed key — even a bogus null — must never silently fall
  // back to the saved key: that would verify a key the caller never supplied.
  const explicitKey = apiKey !== undefined;
  const resolvedKey = explicitKey ? apiKey : auth.apiKey;
  const key = typeof resolvedKey === 'string' ? resolvedKey.trim() : '';
  const unsendableKey = key ? unsendableKeyMessage(key, explicitKey ? 'explicit' : auth.apiKeySource) : null;

  if (unsendableKey) {
    // fetch() would reject the header locally and the canary would report a
    // network failure. No masked fragment: its last characters can be the
    // line break or quote that makes the key unsendable.
    checks.push(check('mcp-api-key', 'error', unsendableKey));
  } else if (key) {
    checks.push(check('mcp-api-key', 'ok', `API key found (${maskKey(key)}, source: ${explicitKey ? '--api-key' : keySourceLabel(auth.apiKeySource)})`));
  } else {
    checks.push(check(
      'mcp-api-key',
      'error',
      'No API key available for the authenticated MCP data-path check',
      `Create an API key at ${MCP_CLIENT_CONFIG.apiKeyManageUrl}, then set NANSEN_API_KEY or save it with \`nansen login --human\``,
    ));
  }

  // A saved key is trusted for the default Nansen endpoint only. Forwarding it
  // to a caller-supplied URL requires explicit per-invocation consent, and no
  // key may travel in cleartext to a public host.
  let keyWithheld = null;
  if (key && !unsendableKey && url !== DEFAULT_MCP_URL) {
    const dest = classifyDestination(url);
    if (dest.protocol === 'http:' && !dest.loopback) {
      keyWithheld = check(
        'mcp-url',
        'error',
        `Refusing to send the API key over plain HTTP to a non-loopback host (${dest.origin})`,
        'Use an https:// URL. Plain HTTP is only permitted for localhost/loopback development.',
      );
    } else if (dest.protocol !== 'https:' && !(dest.protocol === 'http:' && dest.loopback)) {
      // Anything not provably secure — an unparseable URL or a non-http(s)
      // scheme — is refused rather than relied on to fail later in fetch.
      keyWithheld = check(
        'mcp-url',
        'error',
        `Refusing to send the API key to an unsupported MCP URL (${dest.origin})`,
        'Use an https:// URL, or a loopback http:// URL for local development.',
      );
    } else if (!explicitKey && !sendApiKey) {
      keyWithheld = check(
        'mcp-url',
        'error',
        `Saved API key withheld from custom MCP URL (${dest.origin})`,
        `Re-run with --send-api-key to authorize sending your saved key to ${dest.origin}, or pass --api-key <key> to supply one explicitly.`,
      );
    } else {
      checks.push(check('mcp-url', 'warn', `Sending the API key to custom MCP host: ${dest.origin}`));
    }
    if (keyWithheld) checks.push(keyWithheld);
  }

  let serverReady = false;
  let canaryListed = false;
  try {
    const message = await mcpRequest(url, 'tools/list', {}, { fetchFn, timeoutMs });
    if (isRpcError(message) || !Array.isArray(message?.result?.tools)) {
      const text = responseText(message);
      checks.push(check(
        'mcp-server',
        'error',
        `MCP tools/list failed${text ? `: ${text}` : ''}`,
        `Check the MCP server URL and network: ${url}`,
      ));
    } else {
      serverReady = true;
      canaryListed = message.result.tools.some(tool => tool?.name === CANARY_TOOL);
      checks.push(check(
        'mcp-server',
        'ok',
        `MCP server reachable: tools/list returned ${message.result.tools.length} tools (unauthenticated; reachability only)`,
      ));
    }
  } catch (error) {
    checks.push(check(
      'mcp-server',
      'error',
      `MCP server unreachable: ${errorReason(error)}`,
      `Check your network/proxy or try --url ${url}`,
    ));
  }

  if (!key) {
    checks.push(skippedAuth('no API key was provided'));
  } else if (unsendableKey) {
    checks.push(skippedAuth('the API key cannot be sent in a request header (see above)'));
  } else if (keyWithheld) {
    checks.push(skippedAuth('the API key was withheld from this custom URL (see above)'));
  } else if (!serverReady) {
    checks.push(skippedAuth('tools/list did not establish server reachability'));
  } else if (!canaryListed) {
    // A server that dropped the canary would answer "unknown tool", which reads
    // like a key problem. Say what is wrong and make no paid call.
    checks.push(check(
      'mcp-auth',
      'error',
      `The MCP server no longer lists \`${CANARY_TOOL}\`, the tool this nansen-cli version uses to check your key; the key is not verified`,
      'Update nansen-cli (npm install -g nansen-cli@latest, or npx -y nansen-cli@latest mcp verify) and run the check again.',
    ));
  } else {
    try {
      const message = await mcpRequest(
        url,
        'tools/call',
        { name: CANARY_TOOL, arguments: { request: {} } },
        { apiKey: key, fetchFn, timeoutMs },
      );
      if (isRpcError(message)) {
        checks.push(authFailureCheck(message));
      } else if (!Array.isArray(message?.result?.content)) {
        // A tools/call result always carries a content array; anything else
        // (e.g. a proxy echoing an unrelated payload) must not verify the key.
        checks.push(check(
          'mcp-auth',
          'error',
          'MCP data call returned a malformed tools/call result — the key is not verified',
          `Check the MCP server URL: ${url}`,
        ));
      } else {
        checks.push(check(
          'mcp-auth',
          'ok',
          'Authenticated MCP data call succeeded (~1 credit consumed).',
        ));
      }
    } catch (error) {
      const text = errorText(error);
      const message = error.rpcMessage || (error.status ? { error: { message: text } } : null);
      checks.push(message
        ? authFailureCheck(message, error.status)
        : check('mcp-auth', 'error', `MCP authenticated data call failed: ${errorReason(error)}`, 'Check your network/proxy or try the verification again.'));
    }
  }

  return checks;
}

export function formatMcpVerifyReport(checks, url, verified) {
  const lines = [`Nansen MCP verify — ${url}`, '', formatChecks(checks), ''];
  if (verified) {
    lines.push(`Verified: the supplied API key works against the MCP server's paid data path (~1 credit consumed). Ensure this same key is in your client's ${MCP_CLIENT_CONFIG.apiKeyHeader} header.`);
  } else {
    const errors = checks.filter(item => item.status === 'error').length;
    const warnings = checks.filter(item => item.status === 'warn').length;
    lines.push(`${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'} found; MCP setup is not verified.`);
  }
  return lines.join('\n');
}
