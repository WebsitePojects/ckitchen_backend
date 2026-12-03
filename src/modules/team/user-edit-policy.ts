/**
 * Who may edit whom — the manager path (client rule: "owner, outlet manager, brand manager and
 * each person themselves can edit a user's details"). OWNER keeps /admin/users and everyone edits
 * themselves through /me/profile, so this policy only answers the manager-edits-someone-below case.
 *
 * What a manager may change is deliberately narrow (the display name; see team/routes.ts).
 * Email, role, outlets, password and block/unblock stay OWNER-only: the email is the sign-in
 * identity (changing it lets a manager take over the account by Clerk email-linking) and role /
 * outlet access are privilege escalation.
 */
import { HQ_ALL_SCOPE_ROLES, normalizeRole } from "../auth/roles.js";

export const MANAGER_EDITOR_ROLES = ["OUTLET_MANAGER", "BRAND_MANAGER"] as const;

/** Higher rank edits lower rank. Every role not listed ranks 0 (plain outlet-scoped staff). */
const MANAGER_RANK: Readonly<Record<string, number>> = { OUTLET_MANAGER: 2, BRAND_MANAGER: 1 };

export interface EditPolicyParty {
  id: string;
  role: string;
  outletIds: readonly string[];
}

/** Fails closed: an unrecognized or retired role on either side denies the edit. */
export function canManagerEditUser(actor: EditPolicyParty, target: EditPolicyParty): boolean {
  const actorRole = normalizeRole(actor.role);
  const targetRole = normalizeRole(target.role);
  if (!actorRole || !targetRole) return false;
  if (!(MANAGER_EDITOR_ROLES as readonly string[]).includes(actorRole)) return false;
  // Self-edit has its own endpoint (/me/profile); keeping it out of here avoids two paths to audit.
  if (actor.id === target.id) return false;
  // HQ all-scope roles (OWNER, HR, ACCOUNTING, WAREHOUSE_MAIN) are not outlet staff.
  if (HQ_ALL_SCOPE_ROLES.has(targetRole)) return false;
  if ((MANAGER_RANK[targetRole] ?? 0) >= MANAGER_RANK[actorRole]) return false;

  const actorOutlets = new Set(actor.outletIds);
  return target.outletIds.some((outletId) => actorOutlets.has(outletId));
}
