# 495 Kitchen prototype

React + TypeScript owner workspace with fictional operational records.

## Run locally

Start the backend in one terminal:

```powershell
cd "C:\Users\mykpa\Documents\Personal Project\495kitchen"
npm.cmd run dev
```

Start the frontend in a second terminal:

```powershell
cd "C:\Users\mykpa\Documents\Personal Project\495kitchenui\frontend"
npm.cmd install
npm.cmd run dev
```

Open the URL printed by Vite (normally http://localhost:5173).
The Vite development proxy forwards /api to http://127.0.0.1:3001.
The workspace uses the supplied 495 Kitchen logo and a reference-inspired warm palette.
The demo remains usable without the backend.

## Included workflows

- Overview: simulated sales chart, stock alerts, approval counts, roster, activity.
- Inventory: search, low-stock filter, receipts and waste, nonnegative stock checks.
- Purchasing: new orders, owner approval, receipt of remaining quantities into stock.
  A seeded partially received order illustrates delivery progress. Payment is separate.
- Schedule: add/remove same-day shifts with overlap and start/end checks.
- Payroll: fictional reviewed attendance times sample hourly rates; separate approval
  and demo payment recording. No money moves.
- Activity: local history of demo actions. Reset demo restores original sample data.

## Prototype boundaries

All operational data is fictional and saved only in this browser's localStorage.
The API connection checks HTTP health only. There is no operational database,
authentication, server authorization, cross-device synchronization, or live Loyverse
connection. Sales are fixed examples. Payroll excludes overtime, holidays, breaks,
deductions, and statutory contributions; these rules require owner review.
Do not enter real payroll, staff, or other sensitive business data in this prototype.
Purchase unit costs and payroll inputs are fixed sample values.
Google Fonts is optional; system fonts provide a fallback when offline.

## Build

```powershell
npm.cmd run build
```

Browser checks completed: purchase creation, approval, receiving and stock update,
persistence after reload, payroll approval/payment, overlapping shift rejection,
shift creation, reset, and the 390px mobile dashboard. No browser console errors
were observed during the checked workflows.
