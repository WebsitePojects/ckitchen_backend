import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { and, eq } from "drizzle-orm";
import { createApp } from "../../app.js";
import { createDb, type DB } from "../../db/client.js";
import { runMigrations } from "../../db/migrate.js";
import { auditLogs, locations, userOutletAccess, users } from "../../db/schema.js";
import { hashPassword } from "../auth/service.js";

const OWNER = { email: "owner-profile@cloudkitchen.local", password: "owner-profile-password" };
const CREW = { email: "crew-profile@cloudkitchen.local", password: "crew-profile-password" };
const OTHER = { email: "other-profile@cloudkitchen.local", password: "other-profile-password" };

async function login(app: Express, c: { email: string; password: string }): Promise<string> {
  const res = await request(app).post("/api/v1/auth/login").send(c);
  if (res.status !== 200) throw new Error(`login ${c.email} failed: ${res.status}`);
  return res.body.token as string;
}

describe("/me/profile and /me/activity", () => {
  let app: Express;
  let db: DB;
  let ownerToken: string;
  let crewToken: string;
  let otherToken: string;
  let crewId: string;
  let otherId: string;

  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  const updateAudits = async (userId: string) =>
    db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.actorUserId, userId), eq(auditLogs.action, "me.profile.update")));

  beforeAll(async () => {
    db = createDb().db;
    await runMigrations(db);
    const inserted = await db
      .insert(users)
      .values([
        { name: "Owner", email: OWNER.email, passwordHash: await hashPassword(OWNER.password), role: "OWNER" },
        { name: "Crew", email: CREW.email, passwordHash: await hashPassword(CREW.password), role: "KITCHEN_CREW" },
        { name: "Other", email: OTHER.email, passwordHash: await hashPassword(OTHER.password), role: "KITCHEN_CREW" },
      ])
      .returning({ id: users.id, email: users.email });
    crewId = inserted.find((u) => u.email === CREW.email)!.id;
    otherId = inserted.find((u) => u.email === OTHER.email)!.id;

    const [loc] = await db.insert(locations).values({ code: "PRF1", name: "Profile Outlet" }).returning({ id: locations.id });
    await db.insert(userOutletAccess).values({ userId: crewId, locationId: loc!.id });

    app = createApp(db);
    ownerToken = await login(app, OWNER);
    crewToken = await login(app, CREW);
    otherToken = await login(app, OTHER);
  });

  describe("GET /me/profile", () => {
    it("is 401 without a token", async () => {
      expect((await request(app).get("/api/v1/me/profile")).status).toBe(401);
    });

    it("returns the caller's own data and no secret fields", async () => {
      const res = await request(app).get("/api/v1/me/profile").set(bearer(crewToken));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: crewId, name: "Crew", email: CREW.email, role: "KITCHEN_CREW", status: "ACTIVE" });
      expect(res.body.outlets).toEqual([expect.objectContaining({ code: "PRF1", name: "Profile Outlet" })]);
      expect(res.body.employee).toBeNull();
      expect(res.body.lastLoginAt).toEqual(expect.any(String));
      expect(res.body).not.toHaveProperty("passwordHash");
      expect(res.body).not.toHaveProperty("password_hash");
      expect(res.body).not.toHaveProperty("clerkUserId");
      expect(res.body).not.toHaveProperty("clerk_user_id");
    });
  });

  describe("PATCH /me/profile", () => {
    it("changes the name, visible to GET and /admin/users, with exactly one audit row", async () => {
      const res = await request(app).patch("/api/v1/me/profile").set(bearer(otherToken)).send({ name: "  Renamed Other  " });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe("Renamed Other");

      const get = await request(app).get("/api/v1/me/profile").set(bearer(otherToken));
      expect(get.body.name).toBe("Renamed Other");

      const admin = await request(app).get("/api/v1/admin/users").set(bearer(ownerToken));
      expect(admin.body.find((u: { id: string }) => u.id === otherId).name).toBe("Renamed Other");

      const audits = await updateAudits(otherId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ entityType: "user", entityId: otherId, metadata: { fields: ["name"] } });
    });

    it.each([
      ["role", { name: "X", role: "OWNER" }],
      ["email", { name: "X", email: "evil@cloudkitchen.local" }],
      ["status", { name: "X", status: "BLOCKED" }],
      ["id of another user", { name: "X", id: "00000000-0000-0000-0000-000000000000" }],
    ])("rejects a body carrying %s and changes nothing", async (_label, body) => {
      const res = await request(app).patch("/api/v1/me/profile").set(bearer(crewToken)).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      const [row] = await db.select().from(users).where(eq(users.id, crewId));
      expect(row).toMatchObject({ name: "Crew", role: "KITCHEN_CREW", email: CREW.email, status: "ACTIVE" });
      expect(await updateAudits(crewId)).toHaveLength(0);
    });

    it.each([
      ["empty", ""],
      ["whitespace", "   "],
      ["over 120 chars", "a".repeat(121)],
    ])("rejects a %s name", async (_label, name) => {
      const res = await request(app).patch("/api/v1/me/profile").set(bearer(crewToken)).send({ name });
      expect(res.status).toBe(400);
    });

    it("is 401 without a token", async () => {
      expect((await request(app).patch("/api/v1/me/profile").send({ name: "X" })).status).toBe(401);
    });

    it("sequential double-fire writes one audit row", async () => {
      const send = () => request(app).patch("/api/v1/me/profile").set(bearer(crewToken)).send({ name: "Crew Seq" });
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(200);
      expect(await updateAudits(crewId)).toHaveLength(1);
    });

    it("concurrent double-fire writes one audit row", async () => {
      // PGlite serializes statements, so this cannot prove the race by itself; the conditional
      // UPDATE (WHERE name IS DISTINCT FROM new) is the real guard on a concurrent Postgres.
      const send = () => request(app).patch("/api/v1/me/profile").set(bearer(ownerToken)).send({ name: "Owner Conc" });
      const [a, b] = await Promise.all([send(), send()]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const [owner] = await db.select().from(users).where(eq(users.email, OWNER.email));
      expect(await updateAudits(owner!.id)).toHaveLength(1);
    });
  });

  describe("GET /me/activity", () => {
    beforeAll(async () => {
      const now = Date.now();
      await db.insert(auditLogs).values(
        Array.from({ length: 5 }, (_, i) => ({
          actorUserId: otherId,
          action: `test.activity.${i}`,
          description: `row ${i}`,
          metadata: { secret: "do-not-leak" },
          createdAt: new Date(now + i * 1000),
        })),
      );
    });

    it("returns only the caller's rows, newest first, without metadata", async () => {
      const res = await request(app).get("/api/v1/me/activity").set(bearer(otherToken));
      expect(res.status).toBe(200);
      expect(res.body.length).toBeGreaterThanOrEqual(5);
      expect(res.body[0].action).toBe("test.activity.4");
      for (const row of res.body) {
        expect(Object.keys(row).sort()).toEqual(["action", "createdAt", "description", "entityId", "entityType", "id"]);
      }
      const crewRes = await request(app).get("/api/v1/me/activity").set(bearer(crewToken));
      expect(crewRes.body.some((r: { action: string }) => r.action.startsWith("test.activity"))).toBe(false);
    });

    it("respects limit", async () => {
      const res = await request(app).get("/api/v1/me/activity?limit=2").set(bearer(otherToken));
      expect(res.body).toHaveLength(2);
    });

    it.each(["0", "500", "abc"])("rejects limit=%s", async (limit) => {
      const res = await request(app).get(`/api/v1/me/activity?limit=${limit}`).set(bearer(otherToken));
      expect(res.status).toBe(400);
    });

    it("is 401 without a token", async () => {
      expect((await request(app).get("/api/v1/me/activity")).status).toBe(401);
    });
  });
});
