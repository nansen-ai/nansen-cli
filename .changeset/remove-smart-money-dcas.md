---
"nansen-cli": minor
---

**Removed `nansen research smart-money dcas` and the `nansen-dca-tracker` skill.** The Nansen API removed `POST /api/v1/smart-money/dcas`, the only endpoint the command called, so it no longer returns results on any CLI version. `nansen research smart-money dcas` now fails with the usual unknown-subcommand error listing the remaining smart-money subcommands. For Jupiter DCA orders on one token, use `nansen research token jup-dca --token <address>`.

This removes a published subcommand and its `schema.json` entry. It ships as a minor because it is released only after the endpoint is gone, as with the `web fetch` removal (#825) and the points leaderboard removal (#542).
