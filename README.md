# 495 Kitchen

Internal business management system for 495 Kitchen, using Nilo’s Gold as an architectural reference while adapting the domain to kitchen operations.

## Current status

Planning and demo stage. This repository currently documents the agreed direction; application features, database migrations, authentication, and integrations have not been implemented or deployed.

The business already uses Loyverse POS and has spreadsheets, but those spreadsheets are not yet available. Actual attendance procedures, pay rates, payroll policies, ingredient recipes, and purchasing rules are not yet confirmed. Build a reviewable demo using synthetic records and clearly labeled sample rules, then refine it with the owners.

Provisional locale: Philippines, PHP, Asia/Manila. Confirm before production use.

## Goal and scope

Support internal operations with persistent records, accurate server-side calculations, role-based access, approvals, and audit history.

| Module | Planned workflow |
| --- | --- |
| Dashboard | Low-stock alerts, upcoming shifts, pending approvals, draft payroll, and synchronization status |
| Inventory | Receive ingredients, packaging, and beverages; record usage, waste, returns, and traceable corrections |
| Supplier purchasing | Draft purchase order → owner approval → full or partial receipt → supplier payment tracking |
| Staff scheduling | Draft weekly shifts → assignments → overlap checks → publication → recorded changes |
| Attendance | Sample manual entries for the demo; actual capture method to be confirmed |
| Payroll | Attendance review → draft calculation → owner approval → payment recording |
| Approvals | Staff requests → owner review → revalidation → transactional application and audit history |
| Loyverse integration | Import sales and stock information to connect POS activity with operational records |

Customer ordering and replacing the existing POS are outside the initial agreed scope.

## Users and permissions

- **Owner:** manage staff accounts and pay rates, approve payroll and purchases, review costs and reports, and manage operational settings.
- **Staff:** view their own schedule and payroll information, perform explicitly permitted operational actions, and request corrections.
- Enforce permissions on the API. Staff must not gain access to another employee’s pay through URLs, exports, or API requests.

## Demo rules and unresolved decisions

- Use fictional staff, suppliers, sales, rates, and inventory. Label illustrative payroll calculations as demo only.
- Scheduled shifts are not proof of attendance. Missing attendance or pay rates must block payroll finalization rather than become zero.
- Support sample hourly/daily calculations for demonstration; the real pay basis, pay periods, breaks, overtime, holiday treatment, deductions, and statutory contributions remain unresolved.
- Preserve rates and calculation inputs used in approved payroll. Record payment separately from approval.
- Derive stock from a movement ledger. Normalize compatible units and require explicit conversions; never aggregate incompatible units.
- Preserve unknown costs as null. Known zero and unknown are different values.
- Keep purchase approval, delivery progress, and payment status independent.
- Prevent duplicate receipts, repeated approvals, or retries from duplicating stock or payments.
- Detect stale approval requests before applying changes over newer records.
- Record actor, reviewer where relevant, timestamps, reasons, and before/after values for significant changes.

Confirm with owners: actual roles, attendance method, pay policies, inventory categories, expiry/batch needs, recipes and yields, purchasing authority, supplier payment terms, and opening balances.

## Loyverse POS integration plan

495 Kitchen already uses **Loyverse POS**. Keep Loyverse as the sales source and connect its data to this system’s internal workflows.

### Available integration surfaces

Loyverse’s documented API includes items, variants, receipts, inventory levels, stores, employees, suppliers, and closed shifts. Relevant webhook events include `receipts.update`, `inventory_levels.update`, and `items.update`.

Inventory-level notifications communicate balances, not a complete explanation of every movement. Closed POS shifts must not be treated as employee attendance or payroll timecards. Do not assume purchase orders, detailed stock history, or timecards are available through the API; verify each required capability against current documentation and the account.

### Phased delivery

1. **Demo:** simulate incoming POS receipts with synthetic records. Show sales, ingredient mapping, expected consumption, low-stock alerts, and synchronization status. Clearly identify simulated data.
2. **Authorized read-only connection:** obtain owner-authorized API access, import items/store mappings and receipts, and reconcile current inventory. Keep all credentials on the backend.
3. **Reliable synchronization:** receive webhooks, validate authenticity where supported, queue processing durably, fetch authoritative records, deduplicate by stable external identities, and use periodic reconciliation to recover missed events.
4. **Recipe-based consumption:** map menu variants to approved ingredient quantities and units. Preserve recipe versions used for historical calculations. Handle modifiers, refunds, receipt updates, and cancellations explicitly before enabling automatic consumption.
5. **Optional writes:** consider updating Loyverse only after ownership of each stock balance and conflict-handling rules are agreed and tested.

### Prevent double deductions

First inspect how the business configures Loyverse stock and composite-item components. Decide which system owns each ingredient’s stock ledger. If Loyverse already deducts a component, importing the sale must not deduct that component a second time.

A fictional example: three meals at 200 g chicken per meal imply **600 g expected usage**. This is recipe-based consumption, not a measurement of actual usage. Waste, portion differences, spoilage, and physical counts need separate records and reconciliation.

### Authentication and configuration

- Loyverse supports personal access tokens and OAuth 2.0. Personal tokens grant broad access; prefer scoped OAuth read permissions when practical.
- Personal-token webhooks are documented as unsigned; OAuth-created webhooks support `X-Loyverse-Signature`. Use the appropriate verification strategy and do not treat unsigned notifications as authoritative instructions to mutate stock.
- Store tokens/secrets only in backend configuration or secure encrypted storage. Never put them in `VITE_` variables, source control, logs, or demo data.
- Plan for pagination, rate limits, retries, token expiration/revocation, out-of-order updates, offline POS delays, and observable last-successful-sync times.
- Confirm current API availability, account entitlements, and historical-data limits before promising coverage. Do not hard-code subscription prices into the application.

Official references:
- [Loyverse API documentation](https://developer.loyverse.com/docs/)
- [Creating API access tokens](https://help.loyverse.com/help/loyverse-api)
- [Connecting applications](https://help.loyverse.com/help/connect-apps-from-marketplace)
- [Current Loyverse pricing](https://loyverse.com/pricing)

## Proposed technical direction

Reuse engineering patterns from Nilo’s Gold, not its jewelry-specific fields or pricing formulas.

- React, TypeScript, Vite, Tailwind, and one consistent Radix/shadcn-style component system.
- Node.js 24 and TypeScript with Express REST/domain services; verify compatible dependency versions when scaffolding.
- Supabase PostgreSQL through Prisma and pg, using numeric/Decimal fields and transactional constraints.
- One authoritative SQL migration workflow with explicit runtime versus migration connections.
- Server-validated, revocable HttpOnly-cookie sessions; API authorization, CSRF protection, and sensitive-operation rate limits.
- Production browser requests use same-origin `/api`, with the API rewrite before the SPA fallback.
- Separate frontend and backend deployment boundaries, following the reference architecture; repository layout remains to be finalized.
- Server-authoritative totals, historical rates, idempotent operations, and durable integration processing.

## Implementation sequence

1. Define domain rules, permission matrix, status transitions, data model, and acceptance criteria.
2. Build supplier purchasing → partial receiving → stock ledger → usage/waste as a complete flow.
3. Build scheduling → attendance → draft payroll → approval → payment recording.
4. Add synthetic Loyverse synchronization, then the authorized live read-only adapter.
5. Verify owner/staff permissions, mobile usability, financial invariants, inventory concurrency, and production authentication.
6. Review with owners before configuring real business rules or importing data.

## Records and migration

Spreadsheet migration is deferred until files are available. Require reviewed column mappings, dry runs, duplicate detection, stable import identities, exact reconciliation totals, and a recoverable backup. Never infer missing payment history, attendance, or costs. Keep schema releases and data imports separate.

## Documentation and validation

Maintain `ARCHITECTURE.md`, `DOMAIN_RULES.md`, `DATA_MODEL_NOTES.md`, `LESSONS_LEARNED.md`, `DEPLOYMENT.md`, and `AGENTS.md` as implementation progresses. Add executable local setup instructions here once a runnable application exists.

Meaningful regression coverage should include partial deliveries/payments, unknown costs, independent statuses, repeated actions, stock corrections, approval paths, payroll privacy, session revocation, and database migration behavior. Use synthetic data and prevent real operational email during automated verification.

Commit source, migrations, example configuration, and lockfiles. Exclude secrets, dependencies, and generated build output. Report actual test and deployment results; a health endpoint alone does not establish working authenticated database flows.
