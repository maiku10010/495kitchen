import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const privateIdentifiers = ["tin", "sss", "philhealth", "pagibig", "insurancePolicy"] as const;
export type StaffFeedback = { day: string; category: string; note: string; actor: string; recordedAt: string };
export type StaffRecord = { payroll: Record<string, string>; feedback: StaffFeedback[] };

function key() {
  const value = process.env.STAFF_RECORDS_KEY;
  if (!value || !/^[a-f0-9]{64}$/i.test(value)) throw new Error("Staff records encryption is unavailable.");
  return Buffer.from(value, "hex");
}

export function sealStaffRecord(staffId: number, record: StaffRecord) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), nonce);
  cipher.setAAD(Buffer.from(`staff-record-v1:${staffId}`));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64");
}

export function openStaffRecord(staffId: number, value: unknown): StaffRecord {
  if (value == null) return { payroll: {}, feedback: [] };
  const buffer = Buffer.from(String(value), "base64");
  const cipher = createDecipheriv("aes-256-gcm", key(), buffer.subarray(0, 12));
  cipher.setAAD(Buffer.from(`staff-record-v1:${staffId}`));
  cipher.setAuthTag(buffer.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(buffer.subarray(28)), cipher.final()]).toString("utf8")) as StaffRecord;
}

export function maskedPayroll(payroll: StaffRecord["payroll"]) {
  const result = { ...payroll };
  for (const field of privateIdentifiers) {
    if (result[field]) result[field] = "••••" + (result[field].length > 4 ? result[field].slice(-4) : "");
  }
  return result;
}
