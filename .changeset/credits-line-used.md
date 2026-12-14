---
"nansen-cli": patch
---

The `Credits:` line after a research call now reports the credits actually deducted (`x-nansen-credits-used`) instead of the listed price. When the two differ, for example on a rejected request that is not charged, it names the listed price too: `Credits: 0 (this call; listed price 1)`.
