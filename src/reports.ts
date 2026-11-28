import { buffer } from "node:stream/consumers";
import type { Branch } from "./branches.js";
import type { SQLInputValue } from "./store.js";
import type { createLoyverseClient } from "./loyverse.js";

type Counts = { orders: number; pending: number; approved: number; received: number; unpriced: number; knownCost: number };
type Report = {
  scope: string;
  totals: Counts;
  rows: Array<Branch & Counts>;
};

function counts(): Counts {
  return { orders: 0, pending: 0, approved: 0, received: 0, unpriced: 0, knownCost: 0 };
}

export function orderReport(selected: string, branches: Branch[], aggregates: Record<string, SQLInputValue>[]): Report {
  const byId = new Map(aggregates.map(row => [row.branchId, row]));
  const totals = counts();
  const keys = Object.keys(totals) as (keyof Counts)[];
  const rows = branches.map(branch => {
    const row = byId.get(branch.id);
    const values = counts();
    for (const key of keys) {
      values[key] = Number(row?.[key] ?? 0);
      totals[key] += values[key];
    }
    values.knownCost /= 100;
    return { ...branch, ...values };
  });
  totals.knownCost /= 100;
  return { scope: selected === "all" ? "All Branches" : branches[0].name, totals, rows };
}

const mime = {
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
};
export type ReportFormat = keyof typeof mime;
type Cell = string | number;
type ExportTable = {
  title: string;
  scope: string;
  headings: string[];
  rows: Cell[][];
  widths: number[];
  currencyColumns: number[];
};

function reportRow(name: string, row: Counts) {
  return [name, row.orders, row.pending, row.approved, row.received, row.unpriced, row.knownCost];
}

function csvCell(value: string | number) {
  if (typeof value === "number") return String(value);
  const safe = /^[\s]*[=+\-@]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function reportExport(format: ReportFormat, report: Report, range?: { from: string; to: string }) {
  const rows = [reportRow(`${report.scope} Total`, report.totals), ...report.rows.map(row => reportRow(row.name, row))];
  return tableExport(format, {
    title: "Purchase Orders",
    scope: range ? `${report.scope} | ${range.from} to ${range.to}` : report.scope,
    headings: ["Branch", "Orders", "Pending", "Approved", "Received", "Unpriced", "Known Purchase Value (PHP)", ...(range ? ["From", "To"] : [])],
    rows: range ? rows.map(row => [...row, range.from, range.to]) : rows,
    widths: [36, 12, 12, 12, 12, 12, 30, ...(range ? [14, 14] : [])],
    currencyColumns: [6],
  });
}

type SalesReport = Awaited<ReturnType<ReturnType<typeof createLoyverseClient>["sales"]>>;

export function salesReportExport(format: ReportFormat, sales: SalesReport, scope: string) {
  function row(label: string, totals: SalesReport["totals"]): Cell[] {
    const values = totals ? [totals.sales, totals.refunds, totals.collected, totals.refunded, totals.net] : ["", "", "", "", ""];
    return [label, ...values, sales.from, sales.to, totals ? "Linked" : "Unlinked"];
  }
  const rows = [
    row(`${scope} Total`, sales.totals),
    ...sales.branches.map(branch => row(branch.name, branch.totals)),
    ...sales.daily.map(day => row(day.day, day)),
  ];
  rows[0][8] = `${sales.linked} of ${sales.branches.length} Stores Linked`;
  return tableExport(format, {
    title: "Loyverse Sales",
    scope: `${scope} | ${sales.from} to ${sales.to}`,
    headings: ["Branch or Day", "Sales Receipts", "Refund Receipts", "Collected (PHP)", "Refunded (PHP)", "Net Collected (PHP)", "From", "To", "Coverage"],
    rows,
    widths: [38, 15, 16, 19, 19, 22, 14, 14, 27],
    currencyColumns: [3, 4, 5],
  });
}

async function tableExport(format: ReportFormat, table: ExportTable) {
  let content: Buffer;
  if (format === "csv") {
    content = Buffer.from("\uFEFF" + [table.headings, ...table.rows].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n");
  } else if (format === "xlsx") {
    const { default: writeExcelFile } = await import("write-excel-file/node");
    const values = [table.headings, ...table.rows].map((row, index) => row.map((value, column) => ({
      value,
      ...(index < 2 ? { fontWeight: "bold" as const } : {}),
      ...(table.currencyColumns.includes(column) && typeof value === "number" ? { format: '"PHP " #,##0.00' } : {}),
    })));
    content = await writeExcelFile(values, {
      sheet: table.title,
      columns: table.widths.map(width => ({ width })),
    }).toBuffer();
  } else {
    const { default: PDFDocument } = await import("pdfkit");
    const document = new PDFDocument({ size: "A4", margin: 48 });
    const output = buffer(document);
    document.font("Helvetica-Bold").fontSize(20).fillColor("#263f36").text("495 Kitchen | " + table.title);
    document.font("Helvetica").fontSize(12).fillColor("#222421").text(table.scope).moveDown();
    for (const row of table.rows) {
      const [name, ...values] = row;
      if (document.y > document.page.height - 108) document.addPage();
      document.font("Helvetica-Bold").fontSize(13).text(String(name));
      const details = values.flatMap((value, index) => {
        if (value === "") return [];
        const key = index + 1;
        const displayed = typeof value === "number" && table.currencyColumns.includes(key) ? value.toFixed(2) : value;
        return [`${table.headings[key]}: ${displayed}`];
      });
      document.font("Helvetica").fontSize(10).text(details.join("   ")).moveDown();
    }
    document.end();
    content = await output;
  }
  return { content, contentType: mime[format] };
}
