---
"nansen-cli": minor
---

**Removed `nansen research token top-tokens`.** The Nansen API removed `POST /api/v1/nansen-score/top-tokens`, the only endpoint the command called, so it no longer returns results on any CLI version. `nansen research token top-tokens` (and the deprecated `nansen token top-tokens`) now fails with the usual unknown-subcommand error listing the remaining token subcommands. `nansen research token indicators` still returns the Nansen indicators for one token, and the `nansen-token-screener` skill no longer mentions top tokens.

This removes a published subcommand and its `schema.json` entry. It ships as a minor because it is released only after the endpoint is gone, as with the `web fetch` removal (#825) and the points leaderboard removal (#542).
