---
"nansen-cli": minor
---

`nansen perp` accepts `--wallet walletconnect` (alias `--wallet wc`) to sign Hyperliquid actions through a connected WalletConnect wallet (hardware or mobile) instead of a stored local/Privy key. Run `walletconnect connect` first; every order, cancel, close, leverage, transfer and builder-fee approval then shows a signature prompt in the wallet app. Read commands (`perp positions`, `orders`, `account`) also accept it. Deposits via `nansen bridge` are unchanged.
