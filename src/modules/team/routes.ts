/**
 * Team module — outlet/brand managers renaming the staff below them.
 *
 *   GET   /team/users      — users the caller may edit (policy: user-edit-policy.ts).
 *   PATCH /team/users/:id  — rename one of them (name only; everything else stays OWNER-only).
 *
 * The caller's outlets always come from user_outlet_access, never from the request.
 */
import { Router } from "express";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../../db/client.js";
import { employees, userOutletAccess, users } from "../../db/schema.js";
import { requireAuth } from "../auth/middleware.js";
import { normalizeRole } from "../auth/roles.js";
import { forgetUserSessions } from "../auth/session-cache.js";
import { audit } from "../ems/audit.js";
import { isUuid, paramAsString, sendError, sendInternalError } from "../http-errors.js";
import { MANAGER_EDITOR_ROLES, canManagerEditUser } from "./user-edit-policy.js";

/** `.strict()` rejects role/email/status instead of silently ignoring them. */
const renameSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();

type Executor = Pick<DB, "select">;

function isManagerRole(role: string): boolean {
  const normalized = normalizeRole(role);
  return normalized !== null && (MANAGER_EDITOR_ROLES as readonly string[]).includes(normalized);
}

async function loadOutletIds(db: Executor, userId: string): Promise<string[]> {
  const rows = await db
    .select({ locationId: userOutletAccess.locationId })
    .from(userOutletAccess)
    .where(eq(userOutletAccess.userId, userId));
  return rows.map((r) => r.locationId);
}

export function createTeamRouter(db: DB): Router {
  const router = Router();

  // ── GET /team/users ───────────────────────────────────────────────────────
  // Bounded queries (no N+1): outlets -> candidate ids -> columns/outlets/employees in parallel.
  router.get("/team/users", requireAuth, async (req, res) => {
    const actor = req.user!;
    if (!isManagerRole(actor.role)) {
      sendError(res, 403, "FORBIDDEN", "Only outlet and brand managers can manage team members.");
      return;
    }
    try {
      const actorOutletIds = await loadOutletIds(db, actor.id);
      if (actorOutletIds.length === 0) {
        res.json([]);
        return;
      }

      const candidates = await db
        .selectDistinct({ userId: userOutletAccess.userId })
        .from(userOutletAccess)
        .where(inArray(userOutletAccess.locationId, actorOutletIds));
      const candidateIds = candidates.map((c) => c.userId).filter((id) => id !== actor.id);
      if (candidateIds.length === 0) {
        res.json([]);
        return;
      }

      const [userRows, outletRows, employeeRows] = await Promise.all([
        db
          .select({ id: users.id, name: users.name, role: users.role, status: users.status })
          .from(users)
          .where(inArray(users.id, candidateIds))
          .orderBy(asc(users.name)),
        db
          .select({ userId: userOutletAccess.userId, locationId: userOutletAccess.locationId })
          .from(userOutletAccess)
          .where(inArray(userOutletAccess.userId, candidateIds)),
        db
          .select({ userId: employees.userId, id: employees.id, fullName: employees.fullName })
          .from(employees)
          .where(inArray(employees.userId, candidateIds)),
      ]);

      const outletsByUser = new Map<string, string[]>();
      for (const row of outletRows) {
        const list = outletsByUser.get(row.userId) ?? [];
        list.push(row.locationId);
        outletsByUser.set(row.userId, list);
      }
      const employeeByUser = new Map(employeeRows.map((e) => [e.userId, { id: e.id, fullName: e.fullName }]));
      const actorParty = { id: actor.id, role: actor.role, outletIds: actorOutletIds };

      const editable = userRows
        .map((u) => ({ ...u, outletIds: outletsByUser.get(u.id) ?? [] }))
        .filter((u) => canManagerEditUser(actorParty, u))
        .map((u) => ({ ...u, employee: employeeByUser.get(u.id) ?? null }));
      res.json(editable);
    } catch (err) {
      sendInternalError(res, err, "team.users.list");
    }
  });

  // ── PATCH /team/users/:id ─────────────────────────────────────────────────
  // Duplicate-safe (idempotency rule 5b): the UPDATE only matches while the name differs, so of N
  // identical requests one changes the row and only that one audits and drops cached sessions.
  router.patch("/team/users/:id", requireAuth, async (req, res) => {
    const actor = req.user!;
    if (!isManagerRole(actor.role)) {
      sendError(res, 403, "FORBIDDEN", "Only outlet and brand managers can manage team members.");
      return;
    }
    const parsed = renameSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, "VALIDATION_ERROR", "Invalid user payload.", parsed.error.issues);
      return;
    }
    const targetId = paramAsString(req.params.id);
    if (!isUuid(targetId)) {
      sendError(res, 404, "NOT_FOUND", "User not found.");
      return;
    }
    const { name } = parsed.data;

    try {
      const outcome = await db.transaction(async (tx) => {
        const [target] = await tx
          .select({ id: users.id, name: users.name, role: users.role, status: users.status })
          .from(users)
          .where(eq(users.id, targetId))
          .limit(1);
        if (!target) return { kind: "missing" as const };

        // Policy is evaluated inside the transaction so a role/outlet change racing this edit is seen.
        const [targetOutletIds, actorOutletIds] = await Promise.all([
          loadOutletIds(tx, target.id),
          loadOutletIds(tx, actor.id),
        ]);
        const allowed = canManagerEditUser(
          { id: actor.id, role: actor.role, outletIds: actorOutletIds },
          { id: target.id, role: target.role, outletIds: targetOutletIds },
        );
        if (!allowed) return { kind: "forbidden" as const };

        const updated = await tx
          .update(users)
          .set({ name, updatedAt: new Date() })
          .where(and(eq(users.id, target.id), sql`${users.name} IS DISTINCT FROM ${name}`))
          .returning({ id: users.id });
        const changed = updated.length > 0;
        if (changed) {
          await audit(tx as unknown as DB, {
            actorUserId: actor.id,
            actorName: actor.name ?? null,
            sessionId: actor.sessionId ?? null,
            action: "team.user.rename",
            description: `Renamed user ${target.name} to ${name}`,
            entityType: "user",
            entityId: target.id,
            metadata: { fields: ["name"] },
          });
        }
        return { kind: "ok" as const, changed, target, targetOutletIds };
      });

      if (outcome.kind === "missing") {
        sendError(res, 404, "NOT_FOUND", "User not found.");
        return;
      }
      if (outcome.kind === "forbidden") {
        sendError(res, 403, "FORBIDDEN", "You cannot edit this user.");
        return;
      }

      // After commit, so a rolled-back change never evicts a still-correct cache entry.
      if (outcome.changed) forgetUserSessions(outcome.target.id);

      res.json({
        id: outcome.target.id,
        name,
        role: outcome.target.role,
        status: outcome.target.status,
        outletIds: outcome.targetOutletIds,
      });
    } catch (err) {
      sendInternalError(res, err, "team.users.rename");
    }
  });

  return router;
}
