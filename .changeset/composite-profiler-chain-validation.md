---
"nansen-cli": patch
---

`research profiler batch`, `trace` and `compare` now reject an unsupported `--chain` (a typo or a retired chain such as `sonic`) before sending any request, like the other research commands. They accept the chains every endpoint they call accepts; for `batch`, adding `pnl` to `--include` narrows the list (for example, `tron` works with the default sections but not with `pnl`).
