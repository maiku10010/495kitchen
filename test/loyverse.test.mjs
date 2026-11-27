import assert from "node:assert/strict";
import test from "node:test";
import { createLoyverseClient, LoyverseError, salesPeriod } from "../dist/loyverse.js";
import { salesReportExport } from "../dist/reports.js";

const branches = [{ id: "main", name: "Main branch" }, { id: "south", name: "South branch" }, { id: "east", name: "East branch" }];
const config = { token: "test-only", mapping: '{"main":"store-main","south":"store-south"}' };
const period = salesPeriod("2026-11-27", "2026-11-28");
const sale = { store_id: "store-main", receipt_number: "1-001", receipt_type: "SALE",
  total_money: 120.5, created_at: "2026-11-26T16:00:00.000Z", cancelled_at: null };

test("Loyverse sales follows cursors, isolates stores and uses Manila calendar days", async () => {
  const requests = [];
  const client = createLoyverseClient(config, async (input, options) => {
    const url = new URL(input);
    requests.push(url);
    assert.equal(url.origin, "https://api.loyverse.com");
    assert.equal(options.headers.Authorization, "Bearer test-only");
    assert.equal(options.redirect, "error");
    assert.equal(url.searchParams.get("limit"), "250");
    const store = url.searchParams.get("store_id");
    if (url.pathname.endsWith("/stores")) {
      assert.equal(store, null);
      return Response.json({ stores: [{ id: "store-main", name: "Main store" }, { id: "retired", name: "Old", deleted_at: "2026-11-27" }] });
    }
    assert.equal(url.searchParams.get("created_at_min"), "2026-11-26T15:59:59.999Z");
    assert.equal(url.searchParams.get("created_at_max"), "2026-11-28T16:00:00.000Z");
    if (store === "store-south") {
      return Response.json({ receipts: [{ ...sale, receipt_number: "2-001", store_id: store, total_money: 80.75 }] });
    }
    assert.equal(store, "store-main");
    if (url.searchParams.has("cursor")) {
      assert.equal(url.searchParams.get("cursor"), "second-page");
      return Response.json({ receipts: [
        sale,
        { ...sale, receipt_number: "1-002", receipt_type: "REFUND", total_money: -20.25, created_at: "2026-11-27T16:00:00.000Z" },
        { ...sale, receipt_number: "1-003", cancelled_at: "2026-11-27T02:00:00.000Z" },
        { ...sale, receipt_number: "1-004", created_at: "2026-11-28T16:00:00.000Z" },
      ] });
    }
    return Response.json({ cursor: "second-page", receipts: [sale, { ...sale, store_id: "unrelated-store", receipt_number: "foreign" }] });
  });

  const [main, concurrent] = await Promise.all([client.sales([branches[0]], period), client.sales([branches[0]], period)]);
  assert.deepEqual(main, concurrent);
  assert.deepEqual(main.totals, { collected: 120.5, refunded: 20.25, net: 100.25, sales: 1, refunds: 1 });
  assert.deepEqual(requests.map(url => url.searchParams.get("store_id")), ["store-main", "store-main"]);
  const report = await client.sales(branches, period);
  assert.equal(report.linked, 2);
  assert.deepEqual(report.totals, { collected: 201.25, refunded: 20.25, net: 181, sales: 2, refunds: 1 });
  assert.equal(report.branches[2].totals, null);
  assert.deepEqual(report.daily.map(day => [day.day, day.net]), [["2026-11-27", 201.25], ["2026-11-28", -20.25]]);
  assert.deepEqual(await client.stores(), [{ id: "store-main", name: "Main store" }]);
  assert.equal(requests.length, 4);
  const csv = (await salesReportExport("csv", report, "All Branches")).content.toString("utf8");
  assert.match(csv, /"All Branches Total",2,1,201\.25,20\.25,181,"2026-11-27","2026-11-28","2 of 3 Stores Linked"/);
  assert.match(csv, /"East branch","","","","","","2026-11-27","2026-11-28","Unlinked"/);
  assert.match(csv, /"2026-11-28",0,1,0,20\.25,-20\.25/);
  const excel = await salesReportExport("xlsx", main, "Main branch");
  const pdf = await salesReportExport("pdf", main, "Main branch");
  assert.equal(excel.content.subarray(0, 2).toString(), "PK");
  assert.equal(pdf.content.subarray(0, 5).toString(), "%PDF-");
});

test("Loyverse rejects invalid date ranges and duplicate store mappings without calling upstream", async () => {
  assert.throws(() => salesPeriod("2026-11-31", "2026-12-01"), LoyverseError);
  assert.throws(() => salesPeriod("2026-11-27", "2027-01-01"), LoyverseError);
  assert.throws(() => salesPeriod("2026-11-28", "2026-11-27"), LoyverseError);
  assert.equal(salesPeriod(undefined, undefined, Date.parse("2026-11-26T16:15:00Z")).from, "2026-11-27");
  const never = () => assert.fail("Upstream should not be called");
  const missing = await createLoyverseClient({}, never).sales(branches, period);
  assert.equal(missing.totals, null);
  assert.equal(missing.configured, false);
  await assert.rejects(createLoyverseClient({ token: "test-only", mapping: '{"main":"same","south":"same"}' }, never).sales(branches, period),
    error => error.status === 503);
});

test("Loyverse rate limiting produces a retryable error, never an incomplete total", async () => {
  const client = createLoyverseClient(config, async input => new URL(input).searchParams.has("cursor")
    ? new Response(null, { status: 429 })
    : Response.json({ receipts: [sale], cursor: "next" }));
  await assert.rejects(client.sales([branches[0]], period), error => error.status === 503 && /rate limiting/.test(error.message));
});
