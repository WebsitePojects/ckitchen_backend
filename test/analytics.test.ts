/**
 * Task 9 — Analytics Tests (CK1-API-003 §9)
 *
 * Fixtures: 2 brands, 1 shared ingredient, 2 menu items with recipes, 4 orders
 * spread across aggregators and hours, placed on 2026-01-15 (UTC).
 *
 * All known-number assertions are derived from hand-computed values:
 *
 *   Ingredient: Chicken — unit_cost = 0.05 /g
 *
 *   Menu A (Tokyo House): Teriyaki Chicken — price=200, recipe=200g chicken
 *     → recipe_cost per unit = 200 * 0.05 = 10.00
 *     → margin per unit      = 200 - 10   = 190.00
 *
 *   Menu B (Seoul Bowl): Korean Chicken Bowl — price=150, recipe=150g chicken
 *     → recipe_cost per unit = 150 * 0.05 = 7.50
 *     → margin per unit      = 150 - 7.50 = 142.50
 *
 *   Orders on 2026-01-15 (UTC):
 *     O-A1  10:00 UTC  Tokyo House  FOODPANDA  1×Teriyaki  total=200
 *     O-A2  10:30 UTC  Tokyo House  GRABFOOD   1×Teriyaki  total=200
 *     O-A3  10:15 UTC  Tokyo House  OTHER      1×Teriyaki  total=200
 *     O-B1  14:00 UTC  Seoul Bowl   FOODPANDA  1×Korean    total=150
 *
 *   Brand analytics (2026-01-15):
 *     Tokyo House  revenue=600  orders=3  avg=200  → ranked 1st (top)
 *     Seoul Bowl   revenue=150  orders=1  avg=150  → ranked 2nd (weakest)
 *
 *   Orders-by-hour (2026-01-15):
 *     hour=18 Manila (10:00 UTC) → 3 orders
 *     hour=22 Manila (14:00 UTC) → 1 order
 *   Hours are business-local (Asia/Manila, UTC+8) since the business-time fix.
 *
 *   Aggregators (2026-01-15):
 *     FOODPANDA  orders=2  revenue=350
 *     GRABFOOD   orders=1  revenue=200
 *     OTHER      orders=1  revenue=200
 *
 *   Margins (2026-01-15):
 *     Tokyo House  revenue=600  recipe_cost_total=30.00  margin=570.00
 *     Seoul Bowl   revenue=150  recipe_cost_total=7.50   margin=142.50
 */
import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../src/app.js";
import { createDb, type DB } from "../src/db/client.js";
import { seed } from "../src/db/seed.js";
import { sql } from "drizzle-orm";
import { getBrandsAnalytics } from "../src/modules/analytics/service.js";

// ---------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------

let app: Express;
let db: DB;
let adminToken: string;
let accountantToken: string;
let kitchenToken: string;

let brandAId: string; // Tokyo House
let brandBId: string; // Seoul Bowl
let menuAId: string;  // Teriyaki Chicken
let menuBId: string;  // Korean Chicken Bowl

const TEST_DATE = "2026-01-15";
const FROM = "2026-01-15T00:00:00.000Z";
const TO = "2026-01-15T23:59:59.999Z";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function login(email: string, password: string): Promise<string> {
  const res = await request(app).post("/api/v1/auth/login").send({ email, password });
  expect(res.status, `login failed for ${email}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body.token as string;
}

// ---------------------------------------------------------------------------
// One-time fixture setup
// ---------------------------------------------------------------------------

beforeAll(async () => {
  // ── 1. Fresh in-memory DB + migrations + seed ────────────────────────────
  const created = createDb();
  db = created.db;
  await seed(db);
  app = createApp(db);

  // ── 2. Tokens ────────────────────────────────────────────────────────────
  adminToken = await login("admin@cloudkitchen.local", "admin123");
  accountantToken = await login("accountant@cloudkitchen.local", "password123");
  kitchenToken = await login("kitchen_staff@cloudkitchen.local", "password123");

  // ── 3. Resolve Grill station (from seed) ────────────────────────────────
  const stRes = await request(app)
    .get("/api/v1/stations")
    .set("Authorization", `Bearer ${adminToken}`);
  expect(stRes.status).toBe(200);
  const grillStation = (stRes.body as Array<{ id: string; name: string }>).find(
    (s) => s.name === "Grill",
  );
  expect(grillStation, "Grill station missing from seed").toBeTruthy();
  const grillStationId = grillStation!.id;

  // ── 4. Create ingredient: Chicken (unit_cost = 0.05) ────────────────────
  const ingRes = await request(app)
    .post("/api/v1/ingredients")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ name: "AN_Chicken", unit: "g", unit_cost: "0.05", low_stock_threshold: "100" });
  expect(ingRes.status).toBe(201);
  const chickenId = ingRes.body.id as string;

  // ── 5. Brand A: Tokyo House ──────────────────────────────────────────────
  const brandARes = await request(app)
    .post("/api/v1/brands")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ name: "AN_Tokyo House", color: "#FF0000" });
  expect(brandARes.status).toBe(201);
  brandAId = brandARes.body.id as string;

  // Accounts: FP + GF + OTHER
  for (const agg of ["FOODPANDA", "GRABFOOD", "OTHER"] as const) {
    const accRes = await request(app)
      .post(`/api/v1/brands/${brandAId}/accounts`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ aggregator: agg, external_merchant_id: `A-${agg}`, credential_ref: `ref-a-${agg}` });
    expect(accRes.status).toBe(201);
  }

  // Menu item A: Teriyaki Chicken, price=200
  const menuARes = await request(app)
    .post(`/api/v1/brands/${brandAId}/menu`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ name: "AN_Teriyaki Chicken", price: "200", station_id: grillStationId });
  expect(menuARes.status).toBe(201);
  menuAId = menuARes.body.id as string;

  // Recipe: 200g chicken → recipe_cost = 200*0.05 = 10.00
  const recipeARes = await request(app)
    .put(`/api/v1/menu/${menuAId}/recipe`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ lines: [{ ingredient_id: chickenId, portion_qty: 200, unit: "g" }] });
  expect(recipeARes.status).toBe(200);

  // ── 6. Brand B: Seoul Bowl ───────────────────────────────────────────────
  const brandBRes = await request(app)
    .post("/api/v1/brands")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ name: "AN_Seoul Bowl", color: "#0000FF" });
  expect(brandBRes.status).toBe(201);
  brandBId = brandBRes.body.id as string;

  // Account: FP
  const accBRes = await request(app)
    .post(`/api/v1/brands/${brandBId}/accounts`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ aggregator: "FOODPANDA", external_merchant_id: "B-FP", credential_ref: "ref-b-fp" });
  expect(accBRes.status).toBe(201);

  // Menu item B: Korean Chicken Bowl, price=150
  const menuBRes = await request(app)
    .post(`/api/v1/brands/${brandBId}/menu`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ name: "AN_Korean Chicken Bowl", price: "150", station_id: grillStationId });
  expect(menuBRes.status).toBe(201);
  menuBId = menuBRes.body.id as string;

  // Recipe: 150g chicken → recipe_cost = 150*0.05 = 7.50
  const recipeBRes = await request(app)
    .put(`/api/v1/menu/${menuBId}/recipe`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ lines: [{ ingredient_id: chickenId, portion_qty: 150, unit: "g" }] });
  expect(recipeBRes.status).toBe(200);

  // ── 7. Ingest 4 orders on 2026-01-15 ────────────────────────────────────
  // O-A1: Tokyo House, FOODPANDA, 10:00 UTC, 1×Teriyaki → total=200
  const oa1 = await request(app)
    .post("/api/v1/ingest/order")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      brand_id: brandAId,
      aggregator: "FOODPANDA",
      external_ref: "AN-A1",
      placed_at: "2026-01-15T10:00:00.000Z",
      items: [{ menu_item_id: menuAId, qty: 1 }],
    });
  expect(oa1.status).toBe(201);

  // O-A2: Tokyo House, GRABFOOD, 10:30 UTC, 1×Teriyaki → total=200
  const oa2 = await request(app)
    .post("/api/v1/ingest/order")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      brand_id: brandAId,
      aggregator: "GRABFOOD",
      external_ref: "AN-A2",
      placed_at: "2026-01-15T10:30:00.000Z",
      items: [{ menu_item_id: menuAId, qty: 1 }],
    });
  expect(oa2.status).toBe(201);

  // O-A3: Tokyo House, OTHER, 10:15 UTC, 1×Teriyaki → total=200
  // S4: this fixture never stocks the KITCHEN, and OTHER (walk-in) orders now
  // 409 on shortfall — allow_oversell keeps the analytics math identical.
  const oa3 = await request(app)
    .post("/api/v1/ingest/order")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      brand_id: brandAId,
      aggregator: "OTHER",
      external_ref: "AN-A3",
      placed_at: "2026-01-15T10:15:00.000Z",
      allow_oversell: true,
      items: [{ menu_item_id: menuAId, qty: 1 }],
    });
  expect(oa3.status).toBe(201);

  // O-B1: Seoul Bowl, FOODPANDA, 14:00 UTC, 1×Korean Bowl → total=150
  const ob1 = await request(app)
    .post("/api/v1/ingest/order")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      brand_id: brandBId,
      aggregator: "FOODPANDA",
      external_ref: "AN-B1",
      placed_at: "2026-01-15T14:00:00.000Z",
      items: [{ menu_item_id: menuBId, qty: 1 }],
    });
  expect(ob1.status).toBe(201);
}, 60_000);

// ---------------------------------------------------------------------------
// GET /analytics/brands
// ---------------------------------------------------------------------------

describe("GET /api/v1/analytics/brands", () => {
  it("returns 200 array ranked top→weak for SUPER_ADMIN", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/brands")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it("Tokyo House ranks first (higher revenue) in date range", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/brands")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ brand_id: string; name: string; revenue: number; order_count: number; avg_order_value: number; is_weakest: boolean }>;

    // Filter to our test brands (seed + other tests might add brands in other test files,
    // but this is a fresh DB so only our brands exist)
    const tokyoEntry = body.find((b) => b.brand_id === brandAId);
    const seoulEntry = body.find((b) => b.brand_id === brandBId);

    expect(tokyoEntry, "Tokyo House not found in response").toBeTruthy();
    expect(seoulEntry, "Seoul Bowl not found in response").toBeTruthy();

    // Revenue numbers
    expect(Number(tokyoEntry!.revenue)).toBeCloseTo(600, 2);
    expect(Number(tokyoEntry!.order_count)).toBe(3);
    expect(Number(tokyoEntry!.avg_order_value)).toBeCloseTo(200, 2);

    expect(Number(seoulEntry!.revenue)).toBeCloseTo(150, 2);
    expect(Number(seoulEntry!.order_count)).toBe(1);
    expect(Number(seoulEntry!.avg_order_value)).toBeCloseTo(150, 2);

    // Tokyo House must be ranked BEFORE Seoul Bowl
    const tokyoIdx = body.findIndex((b) => b.brand_id === brandAId);
    const seoulIdx = body.findIndex((b) => b.brand_id === brandBId);
    expect(tokyoIdx).toBeLessThan(seoulIdx);
  });

  it("flags the weakest brand (lowest revenue) with is_weakest=true", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/brands")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ brand_id: string; is_weakest: boolean }>;

    // Only one brand should be flagged is_weakest
    const weakestEntries = body.filter((b) => b.is_weakest === true);
    expect(weakestEntries).toHaveLength(1);

    // The weakest should be Seoul Bowl (lowest revenue 150)
    expect(weakestEntries[0].brand_id).toBe(brandBId);
  });

  it("returns 200 for ACCOUNTANT role", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/brands")
      .set("Authorization", `Bearer ${accountantToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
  });

  it("returns 403 for KITCHEN_STAFF", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/brands")
      .set("Authorization", `Bearer ${kitchenToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("returns 401 for unauthenticated request", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/brands")
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// GET /analytics/orders-by-hour
// ---------------------------------------------------------------------------

describe("GET /api/v1/analytics/orders-by-hour", () => {
  it("returns 200 array for SUPER_ADMIN with ?date param", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE });

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it("returns Manila hour=18 with order_count=3 (Tokyo House orders at 10:00/10:15/10:30 UTC)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ hour: number; order_count: number }>;

    const hour10 = body.find((h) => Number(h.hour) === 18);
    expect(hour10, "Hour 10 not found in response").toBeTruthy();
    expect(Number(hour10!.order_count)).toBe(3);
  });

  it("returns Manila hour=22 with order_count=1 (Seoul Bowl order at 14:00 UTC)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ hour: number; order_count: number }>;

    const hour14 = body.find((h) => Number(h.hour) === 22);
    expect(hour14, "Hour 14 not found in response").toBeTruthy();
    expect(Number(hour14!.order_count)).toBe(1);
  });

  it("only returns hours with actual orders (sparse, not 24 hours)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ hour: number; order_count: number }>;

    // Only hours 10 and 14 have orders in this fresh DB
    const allHours = body.map((h) => Number(h.hour));
    expect(allHours).toContain(18);
    expect(allHours).toContain(22);
    expect(body).toHaveLength(2);
  });

  it("returns 400 when ?date is missing", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("returns 403 for KITCHEN_STAFF", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour")
      .set("Authorization", `Bearer ${kitchenToken}`)
      .query({ date: TEST_DATE });

    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// GET /analytics/aggregators
// ---------------------------------------------------------------------------

describe("GET /api/v1/analytics/aggregators", () => {
  it("returns 200 array with aggregator splits for SUPER_ADMIN", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/aggregators")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it("FOODPANDA has 2 orders and revenue=350 (orders A1 + B1)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/aggregators")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ aggregator: string; order_count: number; revenue: number }>;

    const fp = body.find((a) => a.aggregator === "FOODPANDA");
    expect(fp, "FOODPANDA not found").toBeTruthy();
    expect(Number(fp!.order_count)).toBe(2);
    expect(Number(fp!.revenue)).toBeCloseTo(350, 2);
  });

  it("GRABFOOD has 1 order and revenue=200 (order A2)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/aggregators")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    const body = res.body as Array<{ aggregator: string; order_count: number; revenue: number }>;
    const gf = body.find((a) => a.aggregator === "GRABFOOD");
    expect(gf, "GRABFOOD not found").toBeTruthy();
    expect(Number(gf!.order_count)).toBe(1);
    expect(Number(gf!.revenue)).toBeCloseTo(200, 2);
  });

  it("OTHER has 1 order and revenue=200 (order A3)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/aggregators")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    const body = res.body as Array<{ aggregator: string; order_count: number; revenue: number }>;
    const other = body.find((a) => a.aggregator === "OTHER");
    expect(other, "OTHER not found").toBeTruthy();
    expect(Number(other!.order_count)).toBe(1);
    expect(Number(other!.revenue)).toBeCloseTo(200, 2);
  });

  it("total order_count across all aggregators sums to 4", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/aggregators")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    const body = res.body as Array<{ aggregator: string; order_count: number }>;
    const total = body.reduce((sum, a) => sum + Number(a.order_count), 0);
    expect(total).toBe(4);
  });

  it("returns 200 for ACCOUNTANT role", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/aggregators")
      .set("Authorization", `Bearer ${accountantToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
  });

  it("returns 403 for KITCHEN_STAFF", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/aggregators")
      .set("Authorization", `Bearer ${kitchenToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// GET /analytics/margins
// ---------------------------------------------------------------------------

describe("GET /api/v1/analytics/margins", () => {
  it("returns 200 array for SUPER_ADMIN", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/margins")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it("Tokyo House: revenue=600, recipe_cost_total=30.00, margin=570.00 (exact)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/margins")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
    const body = res.body as Array<{
      brand_id: string;
      name: string;
      revenue: number;
      recipe_cost_total: number;
      margin: number;
    }>;

    const tokyo = body.find((b) => b.brand_id === brandAId);
    expect(tokyo, "Tokyo House not found in margins response").toBeTruthy();

    // Hand-computed: 3 orders × qty=1 × Teriyaki(200) = 600 revenue
    // recipe_cost = 3 × 1 × (200g × 0.05) = 3 × 10 = 30
    // margin = 600 - 30 = 570
    expect(Number(tokyo!.revenue)).toBeCloseTo(600, 4);
    expect(Number(tokyo!.recipe_cost_total)).toBeCloseTo(30, 4);
    expect(Number(tokyo!.margin)).toBeCloseTo(570, 4);
  });

  it("Seoul Bowl: revenue=150, recipe_cost_total=7.50, margin=142.50 (exact)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/margins")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
    const body = res.body as Array<{
      brand_id: string;
      revenue: number;
      recipe_cost_total: number;
      margin: number;
    }>;

    const seoul = body.find((b) => b.brand_id === brandBId);
    expect(seoul, "Seoul Bowl not found in margins response").toBeTruthy();

    // Hand-computed: 1 order × qty=1 × Korean(150) = 150 revenue
    // recipe_cost = 1 × 1 × (150g × 0.05) = 7.50
    // margin = 150 - 7.50 = 142.50
    expect(Number(seoul!.revenue)).toBeCloseTo(150, 4);
    expect(Number(seoul!.recipe_cost_total)).toBeCloseTo(7.5, 4);
    expect(Number(seoul!.margin)).toBeCloseTo(142.5, 4);
  });

  it("returns 200 for ACCOUNTANT role", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/margins")
      .set("Authorization", `Bearer ${accountantToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(200);
  });

  it("returns 403 for KITCHEN_STAFF", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/margins")
      .set("Authorization", `Bearer ${kitchenToken}`)
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(403);
  });

  it("returns 401 for unauthenticated", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/margins")
      .query({ from: FROM, to: TO });

    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Task 9 (MOTM 2026-07-01 #9 / #8) — orders-by-hour-by-brand + products
//
// Uses a SEPARATE date (2026-01-16, not 2026-01-15) and its own fixture set
// so these new orders never touch the FROM/TO(=2026-01-15) window the
// describe blocks above already asserted exact revenue/order_count numbers
// against — adding orders into that window would silently inflate those
// existing totals. Reuses the same brands/menu items (brandAId=Tokyo House,
// brandBId=Seoul Bowl, menuAId=Teriyaki price=200, menuBId=Korean price=150)
// created in the top beforeAll.
//
//   O-C1  10:00 UTC  Tokyo House  FOODPANDA  1×Teriyaki  total=200
//   O-C2  10:30 UTC  Tokyo House  GRABFOOD   1×Teriyaki  total=200
//   O-C3  14:00 UTC  Seoul Bowl   FOODPANDA  1×Korean    total=150
//   O-C4  11:00 UTC  Tokyo House  OTHER      1×Teriyaki  total=200 → CANCELLED
//
// O-C4 is cancelled immediately after ingestion (order stays NEW, so cancel
// needs no compensating restock). It exists specifically to prove the two
// new endpoints handle CANCELLED differently:
//   - orders-by-hour-by-brand does NOT filter status (mirrors the existing
//     /analytics/orders-by-hour sibling) → hour 11 still shows count=1.
//   - /analytics/products DOES exclude CANCELLED (explicit MOTM ask) →
//     Teriyaki qtySold/orders only reflect O-C1 + O-C2, not O-C4.
// ---------------------------------------------------------------------------

const TEST_DATE_2 = "2026-01-16";
const FROM2 = "2026-01-16T00:00:00.000Z";
const TO2 = "2026-01-16T23:59:59.999Z";

let cancelledOrderId: string;

beforeAll(async () => {
  const oc1 = await request(app)
    .post("/api/v1/ingest/order")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      brand_id: brandAId,
      aggregator: "FOODPANDA",
      external_ref: "AN-C1",
      placed_at: "2026-01-16T10:00:00.000Z",
      items: [{ menu_item_id: menuAId, qty: 1 }],
    });
  expect(oc1.status).toBe(201);

  const oc2 = await request(app)
    .post("/api/v1/ingest/order")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      brand_id: brandAId,
      aggregator: "GRABFOOD",
      external_ref: "AN-C2",
      placed_at: "2026-01-16T10:30:00.000Z",
      items: [{ menu_item_id: menuAId, qty: 1 }],
    });
  expect(oc2.status).toBe(201);

  const oc3 = await request(app)
    .post("/api/v1/ingest/order")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      brand_id: brandBId,
      aggregator: "FOODPANDA",
      external_ref: "AN-C3",
      placed_at: "2026-01-16T14:00:00.000Z",
      items: [{ menu_item_id: menuBId, qty: 1 }],
    });
  expect(oc3.status).toBe(201);

  const oc4 = await request(app)
    .post("/api/v1/ingest/order")
    .set("Authorization", `Bearer ${adminToken}`)
    .send({
      brand_id: brandAId,
      aggregator: "OTHER",
      external_ref: "AN-C4",
      placed_at: "2026-01-16T11:00:00.000Z",
      // S4: unstocked KITCHEN — see O-A3 note.
      allow_oversell: true,
      items: [{ menu_item_id: menuAId, qty: 1 }],
    });
  expect(oc4.status).toBe(201);
  cancelledOrderId = oc4.body.order_id as string;

  const cancelRes = await request(app)
    .post(`/api/v1/orders/${cancelledOrderId}/cancel`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send({ reason: "AN_ test fixture: cancel before PREPARING for analytics exclusion check" });
  expect(cancelRes.status, `cancel failed: ${JSON.stringify(cancelRes.body)}`).toBe(200);
}, 60_000);

// ---------------------------------------------------------------------------
// GET /analytics/orders-by-hour-by-brand
// ---------------------------------------------------------------------------

describe("GET /api/v1/analytics/orders-by-hour-by-brand", () => {
  it("returns 200 dense array of 24 hour buckets (0..23) for SUPER_ADMIN", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE_2 });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ hour: number; brands: unknown[] }>;
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(24);
    body.forEach((bucket, idx) => expect(Number(bucket.hour)).toBe(idx));
  });

  it("hour 10: Tokyo House count=2, Seoul Bowl count=0 (O-C1 + O-C2)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE_2 });

    expect(res.status).toBe(200);
    const body = res.body as Array<{
      hour: number;
      brands: Array<{ brandId: string; brandName: string; count: number }>;
    }>;

    const bucket10 = body.find((b) => Number(b.hour) === 18)!; // 10:00 UTC = 18:00 Manila
    const tokyo = bucket10.brands.find((b) => b.brandId === brandAId);
    const seoul = bucket10.brands.find((b) => b.brandId === brandBId);
    expect(tokyo, "Tokyo House missing from hour 10 bucket").toBeTruthy();
    expect(seoul, "Seoul Bowl missing from hour 10 bucket").toBeTruthy();
    expect(Number(tokyo!.count)).toBe(2);
    expect(Number(seoul!.count)).toBe(0);
  });

  it("hour 14: Seoul Bowl count=1, Tokyo House count=0 (O-C3)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE_2 });

    const body = res.body as Array<{
      hour: number;
      brands: Array<{ brandId: string; brandName: string; count: number }>;
    }>;
    const bucket14 = body.find((b) => Number(b.hour) === 22)!; // 14:00 UTC = 22:00 Manila
    const tokyo = bucket14.brands.find((b) => b.brandId === brandAId);
    const seoul = bucket14.brands.find((b) => b.brandId === brandBId);
    expect(Number(seoul!.count)).toBe(1);
    expect(Number(tokyo!.count)).toBe(0);
  });

  it("hour 11: Tokyo House count=1 — the CANCELLED order O-C4 still counts (no status filter, matches /orders-by-hour sibling)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE_2 });

    const body = res.body as Array<{
      hour: number;
      brands: Array<{ brandId: string; brandName: string; count: number }>;
    }>;
    const bucket11 = body.find((b) => Number(b.hour) === 19)!; // 11:00 UTC = 19:00 Manila
    const tokyo = bucket11.brands.find((b) => b.brandId === brandAId);
    expect(Number(tokyo!.count)).toBe(1);
  });

  it("per-brand counts across all 24 hours sum to each brand's total for the date (Tokyo House=3 incl. cancelled, Seoul Bowl=1)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ date: TEST_DATE_2 });

    const body = res.body as Array<{
      hour: number;
      brands: Array<{ brandId: string; brandName: string; count: number }>;
    }>;

    const tokyoTotal = body.reduce((sum, bucket) => {
      const entry = bucket.brands.find((b) => b.brandId === brandAId);
      return sum + (entry ? Number(entry.count) : 0);
    }, 0);
    const seoulTotal = body.reduce((sum, bucket) => {
      const entry = bucket.brands.find((b) => b.brandId === brandBId);
      return sum + (entry ? Number(entry.count) : 0);
    }, 0);

    expect(tokyoTotal).toBe(3); // O-C1 + O-C2 + O-C4(cancelled, still counted)
    expect(seoulTotal).toBe(1); // O-C3
  });

  it("returns 400 when ?date is missing", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("returns 200 for ACCOUNTANT role", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .set("Authorization", `Bearer ${accountantToken}`)
      .query({ date: TEST_DATE_2 });

    expect(res.status).toBe(200);
  });

  it("returns 403 for KITCHEN_STAFF", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .set("Authorization", `Bearer ${kitchenToken}`)
      .query({ date: TEST_DATE_2 });

    expect(res.status).toBe(403);
  });

  it("returns 401 for unauthenticated request", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/orders-by-hour-by-brand")
      .query({ date: TEST_DATE_2 });

    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// GET /analytics/products
// ---------------------------------------------------------------------------

describe("GET /api/v1/analytics/products", () => {
  it("returns 200 array for SUPER_ADMIN", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM2, to: TO2 });

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it("Teriyaki Chicken: qtySold=2, revenue=400, orders=2 — CANCELLED O-C4 excluded (not 3/600/3)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM2, to: TO2 });

    expect(res.status).toBe(200);
    const body = res.body as Array<{
      menuItemId: string;
      name: string;
      brandId: string;
      brandName: string;
      qtySold: number;
      revenue: number;
      orders: number;
    }>;

    const teriyaki = body.find((p) => p.menuItemId === menuAId);
    expect(teriyaki, "Teriyaki Chicken not found in products response").toBeTruthy();
    expect(teriyaki!.brandId).toBe(brandAId);
    expect(Number(teriyaki!.qtySold)).toBe(2);
    expect(Number(teriyaki!.revenue)).toBeCloseTo(400, 2);
    expect(Number(teriyaki!.orders)).toBe(2);
  });

  it("Korean Chicken Bowl: qtySold=1, revenue=150, orders=1", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM2, to: TO2 });

    const body = res.body as Array<{
      menuItemId: string;
      qtySold: number;
      revenue: number;
      orders: number;
    }>;
    const korean = body.find((p) => p.menuItemId === menuBId);
    expect(korean, "Korean Chicken Bowl not found").toBeTruthy();
    expect(Number(korean!.qtySold)).toBe(1);
    expect(Number(korean!.revenue)).toBeCloseTo(150, 2);
    expect(Number(korean!.orders)).toBe(1);
  });

  it("sorts by revenue desc (Teriyaki 400 before Korean 150)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: FROM2, to: TO2 });

    const body = res.body as Array<{ menuItemId: string; revenue: number }>;
    const teriyakiIdx = body.findIndex((p) => p.menuItemId === menuAId);
    const koreanIdx = body.findIndex((p) => p.menuItemId === menuBId);
    expect(teriyakiIdx).toBeLessThan(koreanIdx);
  });

  it("all-time default (no from/to) sums across both fixture dates, still excluding CANCELLED: Teriyaki qtySold=5, orders=5", async () => {
    // 2026-01-15: O-A1 + O-A2 + O-A3 (3 non-cancelled) + 2026-01-16: O-C1 + O-C2 (2 non-cancelled).
    // O-C4 (cancelled) never counts, on either date.
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    const body = res.body as Array<{ menuItemId: string; qtySold: number; revenue: number; orders: number }>;
    const teriyaki = body.find((p) => p.menuItemId === menuAId);
    expect(teriyaki, "Teriyaki Chicken not found in all-time products response").toBeTruthy();
    expect(Number(teriyaki!.qtySold)).toBe(5);
    expect(Number(teriyaki!.revenue)).toBeCloseTo(1000, 2);
    expect(Number(teriyaki!.orders)).toBe(5);
  });

  it("menu items with zero sales in a range still appear (LEFT JOIN preserves zero rows, matches sibling convention)", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .query({ from: "2030-01-01T00:00:00.000Z", to: "2030-01-02T00:00:00.000Z" });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ menuItemId: string; qtySold: number; revenue: number; orders: number }>;
    const teriyaki = body.find((p) => p.menuItemId === menuAId);
    expect(teriyaki, "Teriyaki Chicken should still appear with zero sales").toBeTruthy();
    expect(Number(teriyaki!.qtySold)).toBe(0);
    expect(Number(teriyaki!.revenue)).toBe(0);
    expect(Number(teriyaki!.orders)).toBe(0);
  });

  it("returns 200 for ACCOUNTANT role", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .set("Authorization", `Bearer ${accountantToken}`)
      .query({ from: FROM2, to: TO2 });

    expect(res.status).toBe(200);
  });

  it("returns 403 for KITCHEN_STAFF", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .set("Authorization", `Bearer ${kitchenToken}`)
      .query({ from: FROM2, to: TO2 });

    expect(res.status).toBe(403);
  });

  it("returns 401 for unauthenticated request", async () => {
    const res = await request(app)
      .get("/api/v1/analytics/products")
      .query({ from: FROM2, to: TO2 });

    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// getBrandsAnalytics — truthfulness rules (own DB so seeded brands can't leak in)
// ---------------------------------------------------------------------------

describe("getBrandsAnalytics ranking truthfulness", () => {
  let tdb: DB;
  let tapp: Express;
  let token: string;
  let stationId: string;

  async function mkBrand(name: string): Promise<string> {
    const res = await request(tapp).post("/api/v1/brands").set("Authorization", `Bearer ${token}`).send({ name, color: "#123456" });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  async function orderFor(brandId: string, ref: string, price: string, placedAt = "2026-02-10T10:00:00.000Z") {
    const m = await request(tapp).post(`/api/v1/brands/${brandId}/menu`).set("Authorization", `Bearer ${token}`)
      .send({ name: `item-${ref}`, price, station_id: stationId });
    expect(m.status).toBe(201);
    const o = await request(tapp).post("/api/v1/ingest/order").set("Authorization", `Bearer ${token}`).send({
      brand_id: brandId, aggregator: "OTHER", external_ref: ref, placed_at: placedAt,
      allow_oversell: true, items: [{ menu_item_id: m.body.id, qty: 1 }],
    });
    expect(o.status).toBe(201);
  }

  const RANGE = { from: "2026-02-10T00:00:00.000Z", to: "2026-02-10T23:59:59.999Z" };

  beforeAll(async () => {
    tdb = createDb().db;
    await seed(tdb);
    tapp = createApp(tdb);
    const login = await request(tapp).post("/api/v1/auth/login").send({ email: "admin@cloudkitchen.local", password: "admin123" });
    token = login.body.token as string;
    const st = await request(tapp).get("/api/v1/stations").set("Authorization", `Bearer ${token}`);
    stationId = (st.body as Array<{ id: string }>)[0].id;
    // Park every seeded brand so only this suite's brands are ranked.
    await tdb.execute(sql`UPDATE brand SET is_active = false`);
  }, 60_000);

  it("all-zero range: active brands listed, none flagged weakest; inactive-without-orders absent", async () => {
    const a = await mkBrand("ZT_Active1");
    await mkBrand("ZT_Active2");
    const dead = await mkBrand("ZT_Dead");
    await request(tapp).patch(`/api/v1/brands/${dead}`).set("Authorization", `Bearer ${token}`).send({ is_active: false });

    const rows = await getBrandsAnalytics(tdb, RANGE.from, RANGE.to);
    expect(rows.map((r) => r.name)).toEqual(["ZT_Active1", "ZT_Active2"]); // name ASC tie-break
    expect(rows.every((r) => r.revenue === 0)).toBe(true);
    expect(rows.some((r) => r.is_weakest)).toBe(false);
    expect(rows.some((r) => r.brand_id === dead)).toBe(false);
    expect(rows[0].brand_id).toBe(a);
  });

  it("inactive brand with an order in range stays visible; weakest is last; ties order deterministically", async () => {
    const lapsed = await mkBrand("ZT_Lapsed");
    await orderFor(lapsed, "ZT-L1", "50");
    await request(tapp).patch(`/api/v1/brands/${lapsed}`).set("Authorization", `Bearer ${token}`).send({ is_active: false });
    const big = await mkBrand("ZT_Big");
    await orderFor(big, "ZT-B1", "500");

    const rows = await getBrandsAnalytics(tdb, RANGE.from, RANGE.to);
    const names = rows.map((r) => r.name);
    expect(names).toEqual(["ZT_Big", "ZT_Lapsed", "ZT_Active1", "ZT_Active2"]);
    expect(rows.filter((r) => r.is_weakest).map((r) => r.name)).toEqual(["ZT_Active2"]);

    // Outside the order's day the lapsed brand has no history -> hidden again.
    const other = await getBrandsAnalytics(tdb, "2026-03-01T00:00:00.000Z", "2026-03-01T23:59:59.999Z");
    expect(other.some((r) => r.name === "ZT_Lapsed")).toBe(false);
    expect(other.some((r) => r.is_weakest)).toBe(false);
  });
});
