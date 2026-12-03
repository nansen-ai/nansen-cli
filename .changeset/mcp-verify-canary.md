---
"nansen-cli": patch
---

`nansen mcp verify` checks the key with `growth_chain_rank`, since `nansen_score_top_tokens` is being removed from the MCP server. It now reports when its check tool is missing instead of making the call.
