---
"nansen-cli": patch
---

Add `--as-of-date <YYYY-MM-DD>` to `nansen research project-financials projects`, `ranking` and `summary`, sent as the API's new `as_of_date` cutoff, and refresh `src/api-endpoints.json` from the live API spec: those three routes now accept `as_of_date`, and the transaction lookup accepts `solana`.
