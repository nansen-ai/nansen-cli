---
"nansen-cli": patch
---

`perp order`, `cancel`, `close` and `leverage` now reject a symbol that is not a Hyperliquid perp (a typo, or a spot name such as `PURR/USDC` or `@107`) with `INVALID_INPUT` "Unknown perp symbol ...", before any wallet lookup. `META_UNAVAILABLE` now means only that the asset metadata could not be loaded.
