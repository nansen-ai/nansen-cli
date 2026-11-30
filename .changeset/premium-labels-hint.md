---
"nansen-cli": patch
---

`research token holders`, `token pnl`, `token perp-pnl-leaderboard` and `perp leaderboard` now say when `--premium-labels` would help: if the flag was not passed and a row comes back with a blank label, the response adds `_meta.hints` and prints one note on stderr. The request and the default are unchanged.
