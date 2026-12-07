---
"nansen-cli": patch
---

`nansen research token indicators` accepts only the chains the Nansen API now serves for Nansen Score indicators: Ethereum, Solana, BNB (`bsc` works too), Base and Robinhood. Any other chain is rejected before a request is sent, so it costs no credits. `--help` and `nansen schema` list the five chains.
