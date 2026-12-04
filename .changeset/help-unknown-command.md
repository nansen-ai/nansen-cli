---
"nansen-cli": patch
---

`--help` after a research category or subcommand that does not exist (a typo, or a removed command such as `nansen research token top-tokens --help` or `nansen sm dcas --help`), or after an unknown top-level command such as `nansen pm --help`, now fails with the same `UNKNOWN_COMMAND` error and exit status `1` as running it, instead of printing the parent help with exit status `0`. Help for every existing command is unchanged. Other command groups (for example `wallet`, `trade`) still show their overview for an unknown subcommand with `--help`.
