# 495 Kitchen Operations API

Express and TypeScript API backed by Supabase Postgres through Prisma when configured, with SQLite available for local development.

## Connect to Supabase

The project `ygdyanogjkrnlheasvsd` has the `kitchen` migration applied. In the Supabase dashboard, open **Connect** and copy the **Session pooler** Postgres URI for the persistent Express server. Put the password-bearing URI in `DATABASE_URL` in the backend's ignored `.env` file. Use URL encoding for special characters in the password. The driver verifies TLS. For a certificate chain that needs an extra trust root, use Supabase's CA with `NODE_EXTRA_CA_CERTS` when starting Node.

Restart the backend after setting the connection string. Run the account creation command below using the same configuration to create a workspace account in Supabase. Existing local SQLite records and accounts are not copied into Postgres. Without `DATABASE_URL`, the API uses the local SQLite database.

Prisma models handle accounts and sessions. Operational queries use bound SQL through Prisma Client and keep the existing transaction rules. Builds generate Prisma Client automatically. The SQL files in `supabase/migrations` remain the schema migration history.

## Run locally

Use the [hosted workspace](https://495kitchen.vercel.app) for day-to-day work. The local API and frontend are a manual backup for a Vercel outage. Keep `DATABASE_URL` pointed at the same Supabase project and use the same `STAFF_RECORDS_KEY` in the backend's ignored `.env` so existing payroll records and feedback can be read and saved. This backup still needs Supabase to be reachable.

Use Node.js 22.13 or later for the API.

```powershell
npm.cmd install
npm.cmd run dev
```

For a new database only, create the first workspace account from a separate PowerShell 7 terminal in this project. When using the live Supabase database, sign in with your existing account.

```powershell
(Read-Host "Password (at least 12 characters)" -MaskInput) | npm.cmd run account:create -- owner
```

Run the sibling `495kitchenui` project with `npm.cmd run dev` and open `http://localhost:5173`. The frontend development proxy forwards `/api` to `http://127.0.0.1:3001`. Use `APP_ORIGIN` to configure a different exact frontend origin and `PORT` to change the API port. The API binds to loopback. For HTTPS origins the session cookie uses the `Secure` flag.

Without `DATABASE_URL`, the API uses `data/operations.sqlite` for isolated development. Set `DATABASE_PATH` consistently for the API and the account command when using a different SQLite file. Team records describe job roles and do not grant account access.

## Branches and access

The branch migration assigns existing records to **Main branch** (`main`) and preserves existing accounts as workspace administrators. Create additional branches using the same backend database configuration.

```powershell
npm.cmd run branch:create -- south "South branch"
(Read-Host "Password (at least 12 characters)" -MaskInput) | npm.cmd run account:create -- south-operator south
```

You can list multiple branch IDs after a username to grant access to those branches. Omit branch IDs to provision a workspace administrator with access to **All Branches**. Restrict administrator accounts to people who need access to the entire workspace. The app selector lists active branches the signed-in account can access.

The frontend preserves branch and page in the URL, for example `?page=activity&branch=south`. API reads accept `?branchId=south` or `?branchId=all`. Omitted read scope defaults to all active branches for administrators and the first assigned active branch for restricted accounts. A write requires a concrete branch. For compatibility, clients may omit the write scope when exactly one active branch is available to the account. Activity dates are inclusive calendar days in Asia/Manila.

Administrators can add, rename, activate, and deactivate branches from **Admin → Store Management**. Inactive branches are hidden from the selector and operational views. **Admin → Activity** includes store changes and retains archived-store events in the **All Branches** feed.

## Connect Loyverse sales

1. Set up a separate Loyverse account for testing. In Back Office, use **Settings → Stores** to create a store for each test location and **Settings → POS devices** to assign a device to each store. Activate the corresponding device in the POS app and ring up sample cash sales and a refund. Use a PHP account for this workspace.
2. In the same Back Office, open **Access Tokens**, add a token with an expiry, and save it as `LOYVERSE_ACCESS_TOKEN` in the backend's ignored `.env`. A personal access token grants account-wide access. Store it on the backend. [Loyverse token guide](https://help.loyverse.com/help/loyverse-api)
3. Run `npm.cmd run loyverse:stores` from the backend directory to list the Loyverse store IDs. Map each local branch ID to one unique Loyverse store ID in `.env`.

```dotenv
LOYVERSE_STORE_MAP='{"main":"FIRST_LOYVERSE_STORE_ID","south":"SECOND_LOYVERSE_STORE_ID"}'
```

Create missing local branches with the branch command above, then restart the API. Open **Sales** and switch between a branch and **All Branches**. Unlinked branches are shown separately from linked stores that returned zero sales.

Sales uses read-only Loyverse API calls. Date filters cover up to 31 inclusive Asia/Manila calendar days based on when receipts were created. Collected and refunded are based on Loyverse receipt totals, which may include taxes, tips, and surcharges. Net collected subtracts refunds, and cancelled receipts are excluded. Receipts and credentials stay on the backend. Successful per-store date-range queries are cached for one minute.

## Loyverse products and ingredient stock

Open **Admin → POS Products** and use **Import From Loyverse** to link existing sellable variants by reference, SKU, or an unambiguous exact item name. Other sellable variants at mapped stores are added as separate products. **Add Product** and **Save and Sync** publish the name, fixed price, and store availability to Loyverse. If publishing fails, the local change is saved and **Retry Sync** can recover it. A Loyverse credential must have item read/write, store read, and receipt read access.

Enter a measured **Branch Recipe** for each sellable variant at every applicable branch. Recipe quantities use the inventory unit shown next to the ingredient. For example, enter `0.018 kg` for 18 grams when the ingredient is stocked in kilograms. Record opening ingredient stock before enabling polling.

Set `LOYVERSE_INVENTORY_START_AT` in the backend environment to the opening-stock cutover in ISO 8601 format with a timezone (for example, `2026-11-28T09:00:00+08:00`) and restart the backend. The server polls Loyverse receipt updates every minute while running, including cancellations. **Check POS Receipts** runs the same poll on demand. It ignores receipts created before the cutover and keeps a separate durable checkpoint for each mapped store. Keep the cutover fixed after deductions start. Resolve unmapped items or missing recipes in **Receipts Needing Review**. Eligible receipts retry automatically on subsequent polls. Review invalid receipt payloads and store-mapping changes manually.

Each tracked sale line keeps the recipe used for its deduction. Refunds restore the matched quantities to the original sale branch. Voids restore the remaining deducted quantity after any prior refunds. Negative or below-minimum balances are logged in **Activity** while receipt processing continues. Stock movements show the receipt and product reference. [Loyverse API reference](https://developer.loyverse.com/docs/)

## API

| Method | Route | Purpose |
| --- | --- | --- |
| GET | /api/health | Check the HTTP server |
| POST | /api/auth/login | Sign in with username and password |
| GET | /api/auth/session | Read the current username and write token |
| POST | /api/auth/logout | Revoke the current session |
| GET | /api/branches | List active branches available to the caller and its default scope |
| GET | /api/workspace | Read inventory, movements, orders, staff, shifts, and activity |
| GET | /api/inventory/items | List items and stock balances |
| POST | /api/inventory/items | Create an item |
| PATCH, DELETE | /api/inventory/items/:id | Edit or remove an item |
| GET, POST | /api/inventory/movements | List or record stock movements |
| GET, POST | /api/purchase-orders | List or create purchase orders |
| GET, PATCH, DELETE | /api/purchase-orders/:id | Read, edit, or remove an order |
| POST | /api/purchase-orders/:id/approve | Approve a pending order |
| POST | /api/purchase-orders/:id/receive | Receive the outstanding quantity into stock |
| GET, POST | /api/staff | List or create team members |
| PATCH, DELETE | /api/staff/:id | Edit or remove a team member |
| GET, POST | /api/shifts | List or create shifts |
| GET, PATCH, DELETE | /api/shifts/:id | Read, edit, or remove a shift |
| GET | /api/activity | Administrator-only paginated activity with optional `q`, `from`, `to`, `page`, and `limit` |
| GET, POST | /api/admin/stores | List or add stores as an administrator |
| PATCH | /api/admin/stores/:id | Rename, activate, or deactivate a store as an administrator |
| GET, POST | /api/admin/pos/products | List or create POS products as an administrator |
| POST | /api/admin/pos/products/import | Import and link the Loyverse catalog |
| PATCH | /api/admin/pos/products/:id | Edit and sync an existing product |
| POST | /api/admin/pos/products/:id/publish | Retry publication |
| GET, PUT | /api/admin/pos/products/:id/recipe/:branch | Read or replace the ingredient recipe for one branch |
| POST | /api/admin/pos/receipts/sync | Run the configured receipt poll |
| GET | /api/sales | Read Loyverse receipt totals per linked branch with optional `from` and `to`, defaulting to today |
| GET | /api/sales/export/:format | Download scoped Sales totals, store coverage, and daily figures in `csv`, `xlsx`, or `pdf` using the same date filters |
| GET | /api/reports | Read the scoped purchase order summary by branch |
| GET | /api/reports/export/:format | Download that summary in `csv`, `xlsx`, or `pdf` |

| Resource | JSON fields for creation and editing |
| --- | --- |
| Inventory item | name, category, unit, minimum, optional cost in PHP |
| Stock movement | item ID as item, positive quantity, kind (Receive or Waste), reason |
| Purchase order | supplier, item ID as item, quantity, optional unitCost in PHP |
| Team member | name, role, optional salary in PHP and team |
| Shift | team member ID as staff, day in YYYY-MM-DD format, start and end in local 24-hour HH:mm format |

Record opening stock as a stock-in movement. Stock is derived from the movement history. Unknown costs remain null, and purchase totals use the cost recorded on the order. Only pending orders can be edited or removed. Staff with shifts and items referenced by movements or orders are protected from deletion.

Successful writes return { title, workspace } with the updated state. Errors return { error } with a 400, 404, or 409 status for invalid input, missing records, or workflow conflicts.

Operational requests require the session cookie. State-changing requests require the configured frontend `Origin` and, after sign-in, the `X-CSRF-Token` returned by the session endpoint. A new browser sign-in replaces the account's previous session immediately. An already signed-in browser must sign out before switching accounts.

Run `npm.cmd run test:security` to check access controls and session behavior against an isolated temporary database.

## Build and run

```powershell
npm.cmd run build
npm.cmd start
```
