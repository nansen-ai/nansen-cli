---
"nansen-cli": patch
---

`--help` after a command, research category or subcommand that does not exist (a typo, or a removed command such as `nansen research token top-tokens --help` or `nansen pm --help`) now fails with the same `UNKNOWN_COMMAND` error and exit status `1` as running it, instead of printing the parent help with exit status `0`. Help for every existing command is unchanged.
