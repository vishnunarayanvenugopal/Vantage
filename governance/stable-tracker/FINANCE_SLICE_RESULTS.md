# Synthetic Finance and Career UI slice — 2026-11-20

## Result

**PASS for the synthetic browser slice.** This does not activate personal financial data, investment advice, market sync, HealthKit, owner-scoped Finance storage or a new kernel contract.

## Demonstration observed in the running browser

- `/tracker-demo#finance` showed Transactions, Budgets and Investments tables.
- Added a synthetic ₹500 Essentials/Groceries transaction dated 2026-11-20. It remained after reload.
- The Groceries budget displayed ₹10,000 plan, ₹8,100 actual and ₹1,900 remaining.
- Finance dashboard displayed ₹1,20,000 income, ₹43,400 expense, ₹15,000 investment purchase and ₹61,600 after these flows. Investment purchase was excluded from spending.
- A dated example NAV of ₹125.4000 on 120.5 units produced rounded current value ₹15,111 and displayed gain ₹611 over ₹14,500 invested. This is a valuation snapshot, not an annualized return.
- Overview displayed Health, Money and Career together with four equal-width summary cards. Career page showed Skills, Projects & evidence and Opportunities tables.

## Commands

| Command | Result |
| --- | --- |
| `pnpm build` | Exit 0 |
| `pnpm lint` | Exit 0 |
| `pnpm typecheck` | Exit 0 |
| `pnpm demo:health` | Exit 0; assertions passed |
| `pnpm verify:stable-tracker` | Exit 0; 15 files pinned |
| `pnpm test` in clean copy of source | Exit 0; 30 files, 286 tests passed |
| `pnpm evidence` | Exit 1; historical Phase 0.4 source fingerprint mismatch (`actual sha256:22b6d361…`, `expected sha256:395dd4eb…`) |

The full suite is run in a clean copy because generated files in the working directory exceed the existing impact-graph snapshot budget. The clean copy included the current public UI files, server source, finance test and stable pin. The tracker finance arithmetic tests cover flow separation, invalid amount/category/self-transfer, and unknown portfolio value without a dated NAV.

The Phase 0.4 evidence collector is a historical fingerprint guard. This slice did not rewrite its baseline or treat the current-source mismatch as a passing check.

## Boundaries and open issues

- Finance and Career browser modules are separate from the Health journal and use distinct synthetic local-storage keys. Their editable preview data is **not** an owner-scoped database or kernel-routed capability.
- The existing server-side Finance LEGO is read-only and synthetic. This browser slice does not call it; routing the UI through governed contracts is the next architecture gate.
- No real NAV fetch, statement import, account reconciliation, fund lots, XIRR, tax calculation, trade execution, Apple Health permission or real-data ingestion has been implemented.
- The source pin detects edits to 15 tracker files; it does not prove deployment isolation, rollback or branch-protection enforcement.

The [domain and sync roadmap](DOMAIN_SYNC_ROADMAP.md) defines the next acceptance gate.
