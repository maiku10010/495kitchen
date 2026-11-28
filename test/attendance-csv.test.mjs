import assert from "node:assert/strict";
import test from "node:test";
import { AttendanceCsvError, previewAttendanceCsv } from "../dist/attendance-csv.js";

const header = "User ID,Name,Department,Date,Clock In,Clock Out,Status";

test("preview keeps leading zeroes and scanner statuses, including in quoted CSV", () => {
  const result = previewAttendanceCsv("\uFEFF" + header + '\r\n001,"Cook, A",Ops,2026-11-28,07:58:12,17:02:45,Late\r\n');
  assert.deepEqual(result, {
    timeZone: "Asia/Manila",
    rows: [{
      record: 1, scannerUserId: "001", date: "2026-11-28",
      clockIn: "07:58:12", clockOut: "17:02:45", status: "Late", flags: [],
    }],
  });
});

test("preview flags both duplicates, missing punches, the 16-hour boundary, and ambiguous overnight punches", () => {
  const result = previewAttendanceCsv([
    header,
    "001,A,Ops,2026-11-28,01:00:00,17:00:00,Normal",
    "001,A,Ops,2026-11-28,01:00:00,,",
    "002,B,Ops,2026-11-28,22:00:00,06:00:00,Overtime In",
    "003,C,Ops,2026-02-30,24:00:00,08:00:00,",
  ].join("\n"));
  assert.deepEqual(result.rows.map(row => row.flags), [
    ["long_span", "duplicate_user_date"],
    ["missing_clock_out", "duplicate_user_date"],
    ["check_punch_order"],
    ["invalid_date", "invalid_clock_in"],
  ]);
});

test("preview rejects malformed CSV and unknown headers", () => {
  assert.throws(() => previewAttendanceCsv(header + '\n001,"Unclosed'), AttendanceCsvError);
  assert.throws(() => previewAttendanceCsv("ID,Date\n001,2026-11-28"), AttendanceCsvError);
});
