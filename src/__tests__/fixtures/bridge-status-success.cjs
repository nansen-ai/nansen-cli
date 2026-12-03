// Answers `nansen bridge status` with a completed transfer and nothing else.
globalThis.fetch = async (url) => {
  const target = new URL(url);
  if (target.hostname === 'api.nansen.ai' && target.pathname === '/api/v1/perp/bridge/status') {
    return new Response(JSON.stringify({ status: 'success', raw_status: 'success' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  throw new Error(`Unexpected test endpoint ${url}`);
};
