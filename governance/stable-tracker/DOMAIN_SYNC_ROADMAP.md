# Life OS domain workspace and sync plan

Status: synthetic UI slice implemented; live connectors and personal finance/HealthKit data are proposed only.

## Current demo boundary

The browser preview now has a cross-domain Overview and separate Health, Finance and Career dashboards. Finance has Transactions, Budgets and Investments tables. Career has Skills, Projects & evidence and Opportunities tables. Finance and Career each own a separate synthetic browser-storage key; Health journal storage and its stable source pin remain separate. Finance arithmetic is a standalone module with unit tests. No public kernel contract, permission, database migration, bank connection, market feed, trade execution or personal-data activation was added.

## Canonical data model to implement before personal use

| Entity | Core fields | Why it matters |
| --- | --- | --- |
| Account | owner, institution alias, account kind, currency, opening balance, source | Reconciliation and privacy boundary |
| Transaction | stable source ID, date/time zone, amount in minor units, currency, flow kind, account, counterparty, group, category, subcategory, status, provenance | One ledger for income, expense, transfer and investment cash flow without double counting |
| Transfer link | source transaction, destination transaction, amount and currency | Two ledger legs, one internal movement |
| Budget | month, category, planned amount, rollover policy | Compare plan to recorded actual with coverage |
| Fund instrument | scheme code, ISIN, name, asset class, currency | Match holdings to authoritative prices |
| Fund lot | buy/sell date, units, price, fees, source, account | Reconstruct cost basis and returns |
| NAV observation | instrument ID, NAV, NAV date, source, fetched time, revision | Separate portfolio growth from contributions and show staleness |
| Debt/obligation | balance, rate, due date, minimum, source | Avoid calling invested wealth “available cash” |
| Career record | area, dated activity/evidence, outcome, next action, privacy level | Summaries based on evidence rather than daily streaks |

Current preview simplifies holdings to invested amount + units + manual dated NAV. It cannot calculate XIRR, taxes, dividends, cost-basis after sales, or a bank-reconciled net worth. These require lots and account reconciliation. Currency conversion and cross-currency totals remain unavailable until an exchange-rate provenance contract exists.

## Finance sync path

1. Import a **synthetic** bank CSV and mutual-fund statement in an isolated fixture; map into source-specific adapters. Show a review grid before committing any rows. De-duplicate by provider ID and a carefully scoped fallback fingerprint. Preserve original source and import revision.
2. Build owner-scoped Finance storage and a consent-based personal import flow. Keep financial documents and tokens outside the repo and the AI builder. Reconcile opening/closing balances and both transfer legs; surface unmatched entries.
3. Add a read-only NAV adapter using the official [AMFI NAV download](https://www.amfiindia.com/net-asset-value/nav-download). Identify by scheme code/ISIN, record NAV date and fetch time, reject stale or ambiguous matches, and let the owner confirm mapping. AMFI currently exposes latest NAV reports and history windows of up to 90 days at a time; this is a price source, not a holdings source.
4. Add investment analytics only after lots and price history are tested: contribution vs growth, XIRR with cash-flow timing, allocation, concentration, fee/tax awareness, goal distance and source coverage. Compare like-for-like currency and date ranges.
5. Let AI produce **read-only, cited decision briefs** from approved aggregates: “what changed, why, unknowns, scenarios.” Require user review for any personalized investment conclusion. No direct order placement or autonomous trades. [SEBI describes personalized investment guidance as the work of registered advisers](https://investor.sebi.gov.in/investment_advisor.html); that boundary needs a deliberate product and legal review.

## Apple Watch daily import path

The website cannot directly read Watch data. Build a small iPhone companion with [HealthKit entitlement and per-type authorization](https://developer.apple.com/documentation/healthkit/setting-up-healthkit), then sync a selected set of daily facts to the owner's private instance. Start with steps, active energy, resting energy, workouts, sleep duration and heart-rate summaries; consider resting heart rate and HRV only with careful source/coverage display. Read types separately and let the user turn each off.

Use [anchored HealthKit queries](https://developer.apple.com/documentation/healthkit/executing-anchored-object-queries) for additions and deletions, idempotent sample IDs, source device, local day/time zone, units, import version and coverage. HealthKit may merge multiple sources, so reconcile duplicates and corrections. Apple requires separate [background-delivery capability](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.healthkit.background-delivery); updates are not guaranteed to arrive at a strict minute. On-device authorization, local encrypted transport/storage, deletion propagation and restore rehearsal precede personal data.

HealthKit total energy and active energy must not be added as independent totals. The dashboard should show observed active/resting components, source and coverage; missing data is unknown, not zero. A wearable estimate is not a clinical measurement.

## LEGO boundaries

```mermaid
flowchart LR
  HK[iPhone HealthKit adapter] --> IV[Import review + provenance]
  CSV[Bank / statement adapters] --> IV
  NAV[AMFI NAV adapter] --> IV
  IV --> K[Stable identity, policy, schema, capability router]
  K --> H[Health data LEGO]
  K --> F[Finance ledger and portfolio LEGOs]
  K --> C[Career evidence LEGO]
  H --> V[Typed view composition]
  F --> V
  C --> V
  V --> U[Overview and domain views]
  V --> AI[Read-only AI brief with citations]
```

Each importer owns its source mapping and cannot mutate another domain. UI LEGOs receive typed read models and publish only owner-reviewed layout definitions. Personal data, source documents and tokens never enter candidate builder contexts. Kernel contract, policy and release changes remain human governed.

## Human-centered engagement

Prefer *returnability* over addictive loops. The dashboard should answer one useful question on opening, show coverage next to every trend, and offer one small next action. Keep completed evidence across breaks. Allow quiet days and notification controls. Celebrate actions within the user's control (logged a meal, reconciled a statement, practised a skill), not an unbroken streak or short-term weight/portfolio fluctuation. After a lapse, invite a normal restart without penalty or red debt badges.

This approach is consistent with evidence that autonomy-supportive interventions can improve health behavior, though effects are heterogeneous ([meta-analysis](https://pubmed.ncbi.nlm.nih.gov/31983293/)); research on dietary lapses links self-compassion with more adaptive responses ([study](https://pmc.ncbi.nlm.nih.gov/articles/PMC10543633/)). Product claims still require a user study: compare 4-week return rate, task completion and perceived pressure, with opt-out and well-being questions. Do not optimize raw time-in-app.

## Next acceptance gate

- Synthetic CSV/statement import with duplicate, reversal, transfer and owner-isolation negative cases.
- NAV adapter with scheme identity, stale-price warning and source/fetch timestamps.
- Reconciliation of cash flows to fund lots and separate contribution/growth charts.
- HealthKit companion prototype using synthetic HealthKit fixtures only; add/delete/revised sample replay.
- Personal-data design review for access, encryption, backup/restore, consent, AI exposure, retention and deletion.
- Desktop/mobile UX review with screenshots and a short usability study; compare dashboard information density with comprehension, not just visual fill.
