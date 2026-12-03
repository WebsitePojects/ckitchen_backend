import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { and, eq } from "drizzle-orm";
import { createApp } from "../../app.js";
import { createDb, type DB } from "../../db/client.js";
import { runMigrations } from "../../db/migrate.js";
import { auditLogs, employees, locations, userOutletAccess, users } from "../../db/schema.js";
import { hashPassword } from "../auth/service.js";
import { canManagerEditUser } from "./user-edit-policy.js";

const party = (id: string, role: string, outletIds: string[] = ["o1"]) => ({ id, role, outletIds });

describe("canManagerEditUser", () => {
  it.each([
    ["OUTLET_MANAGER edits KITCHEN_CREW", "OUTLET_MANAGER", "KITCHEN_CREW", true],
    ["OUTLET_MANAGER edits BRAND_MANAGER", "OUTLET_MANAGER", "BRAND_MANAGER", true],
    ["BRAND_MANAGER edits KITCHEN_CREW", "BRAND_MANAGER", "KITCHEN_CREW", true],
    ["legacy KITCHEN_STAFF target is crew", "BRAND_MANAGER", "KITCHEN_STAFF", true],
    ["BRAND_MANAGER cannot edit OUTLET_MANAGER", "BRAND_MANAGER", "OUTLET_MANAGER", false],
    ["OUTLET_MANAGER cannot edit an OUTLET_MANAGER peer", "OUTLET_MANAGER", "OUTLET_MANAGER", false],
    ["BRAND_MANAGER cannot edit a BRAND_MANAGER peer", "BRAND_MANAGER", "BRAND_MANAGER", false],
    ["nobody edits OWNER", "OUTLET_MANAGER", "OWNER", false],
    ["nobody edits HR", "OUTLET_MANAGER", "HR", false],
    ["nobody edits ACCOUNTING", "OUTLET_MANAGER", "ACCOUNTING", false],
    ["nobody edits WAREHOUSE_MAIN", "OUTLET_MANAGER", "WAREHOUSE_MAIN", false],
    ["KITCHEN_CREW actor", "KITCHEN_CREW", "KITCHEN_CREW", false],
    ["HR actor", "HR", "KITCHEN_CREW", false],
    ["OWNER actor (has /admin/users)", "OWNER", "KITCHEN_CREW", false],
    ["unknown actor role", "WIZARD", "KITCHEN_CREW", false],
    ["unknown target role", "OUTLET_MANAGER", "WIZARD", false],
    ["retired RIDER target", "OUTLET_MANAGER", "RIDER", false],
  ])("%s", (_label, actorRole, targetRole, expected) => {
    expect(canManagerEditUser(party("a", actorRole), party("t", targetRole))).toBe(expected);
  });

  it("denies when no outlet is shared", () => {
    expect(canManagerEditUser(party("a", "OUTLET_MANAGER", ["o1"]), party("t", "KITCHEN_CREW", ["o2"]))).toBe(false);
  });

  it("denies when either outlet list is empty", () => {
    expect(canManagerEditUser(party("a", "OUTLET_MANAGER", []), party("t", "KITCHEN_CREW", ["o1"]))).toBe(false);
    expect(canManagerEditUser(party("a", "OUTLET_MANAGER", ["o1"]), party("t", "KITCHEN_CREW", []))).toBe(false);
  });

  it("denies self-edit", () => {
    expect(canManagerEditUser(party("same", "OUTLET_MANAGER"), party("same", "KITCHEN_CREW"))).toBe(false);
  });
});

const pw = (label: string) => ({ email: `${label}-team@cloudkitchen.local`, password: `${label}-team-password` });
const OM = pw("om");
const CREW = pw("crew");
const HR = pw("hr");

describe("/team/users", () => {
  let app: Express;
  let db: DB;
  let omToken: string;
  let crewToken: string;
  let hrToken: string;
  const ids: Record<string, string> = {};

  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  const login = async (c: { email: string; password: string }) => {
    const res = await request(app).post("/api/v1/auth/login").send(c);
    if (res.status !== 200) throw new Error(`login ${c.email} failed: ${res.status}`);
    return res.body.token as string;
  };
  const renameAudits = async (entityId: string) =>
    db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, "team.user.rename"), eq(auditLogs.entityId, entityId)));
  const nameOf = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0]!.name;
  const patch = (id: string, body: unknown, token = omToken) =>
    request(app).patch(`/api/v1/team/users/${id}`).set(bearer(token)).send(body as object);

  beforeAll(async () => {
    db = createDb().db;
    await runMigrations(db);

    const seed = [
      ["om", "Outlet Manager", OM.email, OM.password, "OUTLET_MANAGER"],
      ["bm", "Brand Manager", "bm-team@cloudkitchen.local", "bm-team-password", "BRAND_MANAGER"],
      ["crew", "Crew Member", CREW.email, CREW.password, "KITCHEN_CREW"],
      ["crew2", "Alpha Crew", "crew2-team@cloudkitchen.local", "crew2-team-password", "KITCHEN_CREW"],
      ["far", "Far Crew", "far-team@cloudkitchen.local", "far-team-password", "KITCHEN_CREW"],
      ["peer", "Peer Manager", "peer-team@cloudkitchen.local", "peer-team-password", "OUTLET_MANAGER"],
      ["owner", "The Owner", "owner-team@cloudkitchen.local", "owner-team-password", "OWNER"],
      ["hr", "HR Person", HR.email, HR.password, "HR"],
    ] as const;
    for (const [key, name, email, password, role] of seed) {
      const [row] = await db
        .insert(users)
        .values({ name, email, passwordHash: await hashPassword(password), role })
        .returning({ id: users.id });
      ids[key] = row!.id;
    }

    const [shared, other] = await db
      .insert(locations)
      .values([
        { code: "TM1", name: "Team Outlet" },
        { code: "TM2", name: "Other Outlet" },
      ])
      .returning({ id: locations.id });
    const access = (key: string, locationId: string) => ({ userId: ids[key]!, locationId });
    await db.insert(userOutletAccess).values([
      access("om", shared!.id),
      access("bm", shared!.id),
      access("crew", shared!.id),
      access("crew2", shared!.id),
      access("peer", shared!.id),
      access("owner", shared!.id),
      access("hr", shared!.id),
      access("far", other!.id),
    ]);
    await db.insert(employees).values({
      userId: ids.crew!,
      employeeNo: "TEAM-001",
      fullName: "Crew Member Full",
      department: "KITCHEN",
    });

    app = createApp(db);
    omToken = await login(OM);
    crewToken = await login(CREW);
    hrToken = await login(HR);
  });

  describe("GET /team/users", () => {
    it("returns only in-scope editable users, sorted by name, with no email", async () => {
      const res = await request(app).get("/api/v1/team/users").set(bearer(omToken));
      expect(res.status).toBe(200);
      expect(res.body.map((u: { id: string }) => u.id)).toEqual([ids.crew2, ids.bm, ids.crew]);
      for (const row of res.body) {
        expect(row).not.toHaveProperty("email");
        expect(Object.keys(row).sort()).toEqual(["employee", "id", "name", "outletIds", "role", "status"]);
        expect(row.outletIds).toHaveLength(1);
      }
      const crew = res.body.find((u: { id: string }) => u.id === ids.crew);
      expect(crew.employee).toEqual({ id: expect.any(String), fullName: "Crew Member Full" });
      expect(res.body.find((u: { id: string }) => u.id === ids.crew2).employee).toBeNull();
    });

    it.each([
      ["crew", () => crewToken],
      ["hr", () => hrToken],
    ])("is 403 for %s", async (_label, token) => {
      const res = await request(app).get("/api/v1/team/users").set(bearer(token()));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN");
    });

    it("is 401 without a token", async () => {
      expect((await request(app).get("/api/v1/team/users")).status).toBe(401);
    });
  });

  describe("PATCH /team/users/:id", () => {
    it("renames an in-scope user with exactly one audit row", async () => {
      const res = await patch(ids.crew2!, { name: "  Alpha Renamed  " });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: ids.crew2, name: "Alpha Renamed", role: "KITCHEN_CREW", status: "ACTIVE" });
      expect(res.body.outletIds).toHaveLength(1);
      expect(await nameOf(ids.crew2!)).toBe("Alpha Renamed");
      const audits = await renameAudits(ids.crew2!);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorUserId: ids.om,
        entityType: "user",
        metadata: { fields: ["name"] },
        description: "Renamed user Alpha Crew to Alpha Renamed",
      });
    });

    it.each([
      ["crew", () => crewToken],
      ["hr", () => hrToken],
    ])("is 403 for %s actor and changes nothing", async (_label, token) => {
      const res = await patch(ids.bm!, { name: "Hacked" }, token());
      expect(res.status).toBe(403);
      expect(await nameOf(ids.bm!)).toBe("Brand Manager");
    });

    it.each([
      ["out-of-scope outlet", "far", "Far Crew"],
      ["OWNER", "owner", "The Owner"],
      ["OUTLET_MANAGER peer", "peer", "Peer Manager"],
      ["HR", "hr", "HR Person"],
    ])("is 403 for %s target and name is unchanged", async (_label, key, original) => {
      const res = await patch(ids[key]!, { name: "Hijacked" });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN");
      expect(await nameOf(ids[key]!)).toBe(original);
      expect(await renameAudits(ids[key]!)).toHaveLength(0);
    });

    it("is 403 for the actor's own id (self-edit goes through /me/profile)", async () => {
      expect((await patch(ids.om!, { name: "Me" })).status).toBe(403);
    });

    it.each([
      ["role", { name: "X", role: "OWNER" }],
      ["email", { name: "X", email: "evil@cloudkitchen.local" }],
      ["status", { name: "X", status: "BLOCKED" }],
    ])("rejects a body carrying %s with 400 and changes nothing", async (_field, body) => {
      const res = await patch(ids.crew!, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      const [row] = await db.select().from(users).where(eq(users.id, ids.crew!));
      expect(row).toMatchObject({ name: "Crew Member", role: "KITCHEN_CREW", status: "ACTIVE", email: CREW.email });
    });

    it.each([["empty", ""], ["whitespace", "   "], ["over 120 chars", "a".repeat(121)]])("rejects a %s name", async (_l, name) => {
      expect((await patch(ids.crew!, { name })).status).toBe(400);
    });

    it("is 404 for a malformed id and for a missing user", async () => {
      expect((await patch("not-a-uuid", { name: "X" })).status).toBe(404);
      expect((await patch("00000000-0000-0000-0000-000000000000", { name: "X" })).status).toBe(404);
    });

    it("is 200 with zero audit rows when the name is unchanged", async () => {
      const res = await patch(ids.bm!, { name: "Brand Manager" });
      expect(res.status).toBe(200);
      expect(await renameAudits(ids.bm!)).toHaveLength(0);
    });

    it("is 401 without a token", async () => {
      expect((await request(app).patch(`/api/v1/team/users/${ids.crew}`).send({ name: "X" })).status).toBe(401);
    });

    it("sequential double-fire writes one audit row", async () => {
      expect((await patch(ids.crew!, { name: "Crew Seq" })).status).toBe(200);
      expect((await patch(ids.crew!, { name: "Crew Seq" })).status).toBe(200);
      expect(await nameOf(ids.crew!)).toBe("Crew Seq");
      expect(await renameAudits(ids.crew!)).toHaveLength(1);
    });

    it("concurrent double-fire writes one audit row and never 500s", async () => {
      // PGlite serializes statements, so this cannot prove the race by itself; the conditional
      // UPDATE (WHERE name IS DISTINCT FROM new) is the real guard on a concurrent Postgres.
      const [a, b] = await Promise.all([patch(ids.bm!, { name: "BM Conc" }), patch(ids.bm!, { name: "BM Conc" })]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(await nameOf(ids.bm!)).toBe("BM Conc");
      expect(await renameAudits(ids.bm!)).toHaveLength(1);
    });
  });
});
