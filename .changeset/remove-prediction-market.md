---
"nansen-cli": minor
---

**Removed `nansen research prediction-market` (alias `pm`) and the four Polymarket skills.** The Nansen API removed every `/api/v1/prediction-market/*` endpoint, so these commands no longer return results on any CLI version. All 12 subcommands are gone, as are the deprecated top-level `nansen prediction-market` and `nansen pm`. They now fail with the usual unknown-command error, without making a request. The skills `nansen-prediction-markets`, `nansen-polymarket-deep-dive`, `nansen-polymarket-insider-scan` and `nansen-polymarket-trader-profile` are deleted.

This removes a published command and its `schema.json` entries. It ships as a minor because it is released only after the endpoints are gone, as with the `web fetch` removal (#825) and the points leaderboard removal (#542).
