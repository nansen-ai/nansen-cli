---
"nansen-cli": patch
---

`nansen send` now times out an RPC request that gets no answer after 30 seconds, instead of waiting forever, and names the RPC method in the error.
