/**
 * "Me" module — self-scoped endpoints any logged-in user may call about their
 * OWN account (as opposed to /admin/*, which is OWNER-only and acts on others).
 *
 * Endpoints (mounted under /api/v1):
 *   GET /me/permissions — the caller's own effective page access, derived from
 *                          the persisted role_page_access matrix (falls back to
 *                          the code-defined defaults for an unseeded DB).
 *   GET   /me/profile   — the caller's own account details (+ outlets, linked employee).
 *   PATCH /me/profile   — change the caller's own display NAME (nothing else: role,
 *                          email, status and outlet access decide what a person can see
 *                          or do, so they stay OWNER-only under /admin).
 *   GET   /me/activity  — the caller's own recent audit trail (no metadata/ip/UA).
 *
 * This closes the loop on the admin RBAC matrix (W5): editing the matrix now
 * has a runtime effect because the frontend nav/route-guard consumes this
 * endpoint. Safety: this route is intentionally requireAuth-only (NOT
 * OWNER-gated) — every user is entitled to read their own effective access.
 * The frontend treats a failed/slow/empty fetch as "fall back to the
 * code-defined defaults" (fail OPEN) so a bug here can never lock anyone out;
 * see ckitchen_frontend/src/context/PermissionsContext.tsx.
 */
import { Router } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../../db/client.js";
import { auditLogs, employees, locations, rolePageAccess, userOutletAccess, userSessions, users } from "../../db/schema.js";
import { requireAuth } from "../auth/middleware.js";
import { forgetUserSessions } from "../auth/session-cache.js";
import { audit } from "../ems/audit.js";
import { sendError, sendInternalError } from "../http-errors.js";
import { normalizeRole } from "../auth/roles.js";
import { PAGE_KEYS, defaultAllowed } from "../admin/rbac-defaults.js";
import { disabledPages } from "../business-modules/routes.js";

/**
 * `.strict()` is the security control here: a body carrying role/email/status/id is
 * rejected instead of silently ignored, so a future field can never become self-editable
 * by accident.
 */
const updateProfileSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();

const MAX_ACTIVITY_LIMIT = 200;
const activityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_ACTIVITY_LIMIT).default(100),
});

/** Own-account view. Explicit column list: password_hash / clerk_user_id must never leave the server. */
async function loadProfile(db: DB, userId: string) {
  const [userRows, lastLogin, outlets, employeeRows] = await Promise.all([
    db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        status: users.status,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
    // Aggregated in SQL: the session table grows with every sign-in.
    db
      .select({ loginAt: sql<Date | null>`max(${userSessions.loginAt})`.mapWith((v) => (v ? new Date(v) : null)) })
      .from(userSessions)
      .where(eq(userSessions.userId, userId)),
    db
      .select({ id: locations.id, code: locations.code, name: locations.name })
      .from(userOutletAccess)
      .innerJoin(locations, eq(locations.id, userOutletAccess.locationId))
      .where(eq(userOutletAccess.userId, userId))
      .orderBy(locations.name),
    db
      .select({ id: employees.id, fullName: employees.fullName, position: employees.position, photoUrl: employees.photoUrl })
      .from(employees)
      .where(eq(employees.userId, userId))
      .limit(1),
  ]);

  const user = userRows[0];
  if (!user) return null;
  return { ...user, lastLoginAt: lastLogin[0]?.loginAt ?? null, outlets, employee: employeeRows[0] ?? null };
}

export function createMeRouter(db: DB): Router {
  const router = Router();

  // ── GET /me/permissions ───────────────────────────────────────────────────
  // Actor role is derived from the verified JWT (req.user), never a client
  // param — security.md "authorization enforced server-side, never trust the
  // client". Returns { pages: string[] } = the pageKeys this caller may see.
  router.get("/me/permissions", requireAuth, async (req, res) => {
    const role = normalizeRole(req.user!.role);

    // Unknown/retired role (e.g. RIDER) — normalizes to null, grants nothing.
    if (!role) {
      res.json({ pages: [] });
      return;
    }

    // Pages of modules the owner switched off are hidden for EVERY role, owner included
    // (the owner re-enables them under Settings, which can never be switched off).
    const off = await disabledPages(db);

    // OWNER is always full access — never restricted by the role matrix.
    if (role === "OWNER") {
      res.json({ pages: PAGE_KEYS.filter((p) => !off.has(p)), disabled_pages: [...off] });
      return;
    }

    const rows = await db
      .select({ pageKey: rolePageAccess.pageKey, allowed: rolePageAccess.allowed })
      .from(rolePageAccess)
      .where(eq(rolePageAccess.role, role));

    // Per-page merge, same convention as the admin matrix read (loadRbacEntries):
    // a persisted row always wins; a page with no row yet (shipped after the table
    // was seeded, e.g. /pos) uses the code default. Without this, every page added
    // after go-live was silently denied to every non-OWNER role.
    const persisted = new Map(rows.map((r) => [r.pageKey, r.allowed]));
    const pages = PAGE_KEYS.filter(
      (pageKey) => !off.has(pageKey) && (persisted.get(pageKey) ?? defaultAllowed(role, pageKey)),
    );
    res.json({ pages, disabled_pages: [...off] });
  });

  // ── GET /me/profile ───────────────────────────────────────────────────────
  router.get("/me/profile", requireAuth, async (req, res) => {
    try {
      const profile = await loadProfile(db, req.user!.id);
      if (!profile) {
        sendError(res, 404, "NOT_FOUND", "Account not found.");
        return;
      }
      res.json(profile);
    } catch (err) {
      sendInternalError(res, err, "me.profile.get");
    }
  });

  // ── PATCH /me/profile ─────────────────────────────────────────────────────
  // Identity comes only from req.user. Duplicate-safe (idempotency rule 5b): the UPDATE only
  // matches while the name differs, so of N identical requests exactly one changes the row,
  // and only that one writes the audit row and drops the cached identities.
  router.patch("/me/profile", requireAuth, async (req, res) => {
    const parsed = updateProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, "VALIDATION_ERROR", "Invalid profile payload.", parsed.error.issues);
      return;
    }
    const me = req.user!;
    const { name } = parsed.data;

    try {
      const changed = await db.transaction(async (tx) => {
        const updated = await tx
          .update(users)
          .set({ name, updatedAt: new Date() })
          .where(and(eq(users.id, me.id), sql`${users.name} IS DISTINCT FROM ${name}`))
          .returning({ id: users.id });
        if (updated.length === 0) return false;

        await audit(tx as unknown as DB, {
          actorUserId: me.id,
          actorName: name,
          sessionId: me.sessionId ?? null,
          action: "me.profile.update",
          description: "Changed own display name",
          entityType: "user",
          entityId: me.id,
          metadata: { fields: ["name"] },
        });
        return true;
      });

      // After commit, so a rolled-back change never evicts a still-correct cache entry.
      if (changed) forgetUserSessions(me.id);

      const profile = await loadProfile(db, me.id);
      if (!profile) {
        sendError(res, 404, "NOT_FOUND", "Account not found.");
        return;
      }
      res.json(profile);
    } catch (err) {
      sendInternalError(res, err, "me.profile.update");
    }
  });

  // ── GET /me/activity ──────────────────────────────────────────────────────
  // Own rows only (actor = req.user). Projection is explicit: metadata, ip and user-agent can
  // hold other people's data or internals and are not part of a personal activity feed.
  router.get("/me/activity", requireAuth, async (req, res) => {
    const parsed = activityQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendError(res, 400, "VALIDATION_ERROR", "Invalid query parameters.", parsed.error.issues);
      return;
    }
    try {
      const rows = await db
        .select({
          id: auditLogs.id,
          createdAt: auditLogs.createdAt,
          action: auditLogs.action,
          description: auditLogs.description,
          entityType: auditLogs.entityType,
          entityId: auditLogs.entityId,
        })
        .from(auditLogs)
        .where(eq(auditLogs.actorUserId, req.user!.id))
        .orderBy(desc(auditLogs.createdAt))
        .limit(parsed.data.limit);
      res.json(rows);
    } catch (err) {
      sendInternalError(res, err, "me.activity");
    }
  });

  return router;
}
