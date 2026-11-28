import type { Store } from "./store.js";

export type Branch = { id: string; name: string };
export type BranchAccess = {
  branches: Branch[];
  canViewAll: boolean;
  defaultBranchId: string | null;
};

export function validBranchId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value) && value !== "all";
}

export async function branchAccess(db: Store, username: string): Promise<BranchAccess> {
  const rows = await db.prepare(`
    SELECT a.access_role AS role, b.id, b.name
    FROM accounts a
    LEFT JOIN staff s ON s.id = a.staff_id
    LEFT JOIN branches b ON b.active = 1 AND (s.branch_id = b.id OR (a.staff_id IS NULL AND (a.access_role = 'admin' OR EXISTS (
      SELECT 1 FROM branch_memberships m WHERE m.account_id = a.id AND m.branch_id = b.id
    ))))
    WHERE a.username = ? ORDER BY LOWER(b.name), b.id
  `).all(username);
  const branches = rows.flatMap(row => typeof row.id === "string" ? [{ id: row.id, name: String(row.name) }] : []);
  const canViewAll = rows[0]?.role === "admin";
  return { branches, canViewAll, defaultBranchId: canViewAll ? "all" : branches[0]?.id ?? null };
}
