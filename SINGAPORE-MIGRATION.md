# 495 Kitchen Singapore cutover

Production currently has one application schema, `kitchen`, with 18 tables. The source is Seoul (`ap-northeast-2`). The approved budget is $0. A second active Supabase project is required for a side-by-side migration. The organization owner has reached the free project's two-active-project limit.

## Hosting decision

Keep the React static assets on Vercel's CDN. Run the Express function in `sin1` and use a Singapore Supabase primary for all authoritative reads and writes once a slot is available. Supabase Free uses shared compute and may pause a low-activity project after seven days. Normal daily operations are a better fit than long idle periods. No latency guarantee has been measured for this application. [Supabase regions](https://supabase.com/docs/guides/platform/regions) · [Free project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)

Neon offers Singapore PostgreSQL and preserves most application SQL. Free compute sleeps after five idle minutes and typically needs a few hundred milliseconds to reactivate. Evaluate it if keeping PostgreSQL matters more than idle wake-up time. [Regions](https://neon.com/docs/introduction/regions) · [Scale to zero](https://neon.com/docs/introduction/scale-to-zero)

Turso Cloud offers a Singapore primary and describes its AWS architecture as avoiding database cold starts. It is the strongest alternative to benchmark for intermittent traffic. Moving requires a remote SQLite adapter and transaction, concurrency and reconciliation tests. D1 also requires a SQLite port. Its APAC placement hint cannot guarantee Singapore, and read replicas require its Sessions API. [Turso Singapore](https://turso.tech/blog/turso-cloud-now-runs-in-singapore-and-frankfurt) · [Turso architecture](https://turso.tech/what-is-turso) · [D1 placement](https://developers.cloudflare.com/d1/configuration/data-location/) · [D1 replication](https://developers.cloudflare.com/d1/best-practices/read-replication/)

## Database move

1. Free an eligible slot or use another authorized free organization. Provision a **specific** `ap-southeast-1` project and confirm its region and price. Keep Seoul serving production during rehearsal.
2. Inventory application roles, grants, RLS, constraints, sequences, triggers, migration versions, provider-managed services and integration endpoints. The audit found zero application views, custom triggers on application/public tables, Supabase Auth users and Storage buckets. Login uses kitchen.accounts and kitchen.sessions. The backend polls Loyverse. Check external webhook registrations in the provider dashboard separately.
3. Set libpq connection variables privately for each operation using the respective project's TLS-verified session pooler. Run `pg_dump -Fc -n kitchen -n supabase_migrations -f rehearsal.dump` against Seoul. Protect the archive as production data. Follow the tested data-only restore below on a fresh target. Verify roles, grants, RLS and migration versions against Seoul.
4. Compare counts and deterministic primary-key-ordered row checksums for every table. Check identity sequence next values, branch memberships, order and stock totals by branch/item/unit, recipe quantities, receipt deduplication keys and sync checkpoints. Exercise account login, branch isolation, transaction rollback and a reversible stock transaction on staging. Test the Singapore pooler with certificate verification enabled.
5. Agree a short maintenance window. Gate every writer including API mutations, sessions, background polling and administrative scripts. Drain in-flight transactions. Take a final consistent dump and restore into a fresh target schema, repeating reconciliation. Keep exactly one destination writable. Never restore a rehearsal snapshot over newer production writes.
6. Set the backend's production DATABASE_URL to the Singapore pooler and redeploy. Keep APP_ORIGIN and the frontend same-origin rewrite pointed at the existing public app domains. Verify function region, database project ref and region, health through both domains, authenticated reads and writes, and POS mappings. Re-enable polling with its existing checkpoint and cutover setting. Update any external callback that actually contains the old project hostname.
7. Before accepting writes, rollback can route traffic to the frozen Seoul source. After Singapore accepts writes, freeze it and reconcile those new commits back into Seoul before routing back. Keep the source and protected backups until reconciliation and owner acceptance.

## Schema and performance

### Tested restore procedure

The Seoul archive contains provider-specific column metadata that stock PostgreSQL rejects during schema restoration. Apply the six versioned repository migrations through `20261127180216` on the empty destination first. The CLI records each version. The resulting schema has real foreign keys and some seeded inventory, branches and activity. On the fresh, offline staging destination only, clear the generated seed rows across all 18 kitchen tables together before loading the archive. Stop if the destination already contains business data.

Use `pg_restore -l rehearsal.dump` to build an ordered list. Take exactly one `TABLE DATA kitchen` entry for each table in the order below, followed by every `SEQUENCE SET kitchen` entry. Save the original TOC lines as `kitchen-data.list`. This order puts parent rows in place before their children. Run `pg_restore --use-list=kitchen-data.list --data-only --schema=kitchen --single-transaction --exit-on-error --no-owner --no-privileges -d postgres rehearsal.dump` against that destination.

    branches, accounts, branch_memberships, sessions, items, staff, orders, shifts,
    pos_products, pos_product_branches, loyverse_product_mappings, product_recipes,
    loyverse_receipts, loyverse_receipt_lines, loyverse_receipt_review,
    loyverse_receipt_cursors, movements, activity

The November 28 rehearsal restored all 18 tables, including 306 inventory rows, into disposable PostgreSQL 18 with zero unvalidated constraints. Repeat reconciliation against a fresh write-frozen source snapshot at cutover. A table-count check alone cannot detect changed balances or newer writes.

Keep Supabase-managed schemas under provider control. The app already separates branches, accounts, branch memberships, staff, shifts, purchasing, stock movements, recipes, POS mappings and receipt reconciliation. Existing names such as items, orders, movements and activity have live consumers. For a later naming migration, map them to inventory_items, purchase_orders, stock_movements and activity_logs. Preserve non-ingredient item history. Use a versioned transaction with ALTER TABLE ... RENAME TO, update Prisma mappings, raw SQL qualification, reports and maintenance scripts, and run both PostgreSQL and SQLite tests before switching callers. Retire compatibility objects only after confirming zero remaining consumers.

The branch_read_indexes migration adds branch/item coverage for balance aggregation, time/id ordering for all-branch stock history, a partial pending-orders index and an all-branch daily roster index. Existing indexes continue to support branch-specific history, branch membership and recipe lookup. Recheck EXPLAIN (ANALYZE, BUFFERS) against representative row counts as the ledger grows.

Dashboard totals use database aggregates. The initial overview omits movement history, salaries and purchase lists. Reports and sales can load independently. History pages request 50 entries plus a lookahead row. The client keeps up to 12 authorized view snapshots per signed-in session, renders a cached selection immediately, revalidates on navigation/focus and invalidates after writes. Measure first authenticated overview and repeat branch switches separately from Manila, with cold and warm function instances, recording p50/p95, transferred bytes and time until usable data. A health check alone does not measure these paths.
