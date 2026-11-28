export class AttendanceCsvError extends Error {}

function readRecords(csv: string): string[][] {
  const source = csv.replace(/^\uFEFF/, "");
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\r|\n|$)/y;
  const records: string[][] = [];
  let record: string[] = [];
  while (field.lastIndex < source.length) {
    const match = field.exec(source);
    if (!match) throw new AttendanceCsvError("Invalid CSV quoting.");
    const [, quoted, plain, delimiter] = match;
    record.push(quoted === undefined ? plain : quoted.replaceAll('""', '"'));
    if (delimiter !== ",") {
      if (record.length > 1 || record[0].trim()) records.push(record);
      record = [];
    }
  }
  if (record.length) records.push([...record, ""]);
  return records;
}

function validDate(value: string): boolean {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function seconds(value: string): number | null {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value)) return null;
  const [hour, minute, second] = value.split(":").map(Number);
  return hour * 3600 + minute * 60 + second;
}

export function previewAttendanceCsv(csv: string) {
  const [header, ...records] = readRecords(csv);
  const columns = header?.map(value => value.trim().toLowerCase()) ?? [];
  const required = ["user id", "date", "clock in", "clock out", "status"];
  if (new Set(columns).size !== columns.length || required.some(name => !columns.includes(name))) {
    throw new AttendanceCsvError("Expected unique CSV headers including User ID, Date, Clock In, Clock Out, and Status.");
  }
  if (!records.length) throw new AttendanceCsvError("The CSV contains no attendance records.");
  const [userColumn, dateColumn, inColumn, outColumn, statusColumn] = required.map(name => columns.indexOf(name));
  const counts = new Map<string, number>();
  const rows = records.map((record, index) => {
    if (record.length !== columns.length) throw new AttendanceCsvError(`Record ${index + 1} has the wrong number of columns.`);
    const scannerUserId = record[userColumn].trim();
    const date = record[dateColumn].trim();
    const clockIn = record[inColumn].trim();
    const clockOut = record[outColumn].trim();
    const status = record[statusColumn].trim();
    const flags: string[] = [];
    const validDay = validDate(date);
    if (!scannerUserId) flags.push("missing_user_id");
    if (!validDay) flags.push("invalid_date");
    const start = seconds(clockIn);
    const end = seconds(clockOut);
    if (start === null) flags.push(clockIn ? "invalid_clock_in" : "missing_clock_in");
    if (end === null) flags.push(clockOut ? "invalid_clock_out" : "missing_clock_out");
    if (start !== null && end !== null) {
      if (end <= start) flags.push("check_punch_order");
      if (end - start >= 16 * 3600) flags.push("long_span");
    }
    const key = scannerUserId && validDay ? JSON.stringify([scannerUserId, date]) : null;
    if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
    return { key, record: index + 1, scannerUserId, date, clockIn, clockOut, status, flags };
  });
  return {
    timeZone: "Asia/Manila",
    rows: rows.map(({ key, ...row }) => {
      if (key !== null && (counts.get(key) ?? 0) > 1) row.flags.push("duplicate_user_date");
      return row;
    }),
  };
}
