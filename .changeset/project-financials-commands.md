---
"nansen-cli": minor
---

Add `nansen research project-financials projects|timeseries|ranking|summary` for the beta project financials API (`/api/v1beta1/project-financials/`): revenue, fees, earnings, TVL, treasury and other financials per project, from Token Terminal. These commands follow a v1beta1 API, so their options and output may change without notice. JSON output includes the response's `attribution`; table, CSV, stream and `--fields` output name the source on stderr. List options such as `--metrics fees,revenue` now check each comma-separated value against the allowed values.
