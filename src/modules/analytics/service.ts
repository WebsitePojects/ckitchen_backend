/**
 * Analytics Service — CK1-API-003 §9 + CK1-ARC-002 §5.2
 *
 * Read-only aggregations:
 *   getBrandsAnalytics      — per-brand revenue/orders/avg ranked top→weak; weakest flagged
 *   getOrdersByHour         — hourly order counts for a single date (peak-load view)
 *   getOrdersByHourByBrand  — MOTM 2026-07-01 #9: same, broken down per-brand per-hour
 *   getAggregatorsAnalytics — revenue+count split by FOODPANDA / GRABFOOD / OTHER
 *   getMarginsAnalytics     — per-brand margin using recipe costing (§5.2):
 *                             recipe_cost = Σ(portion_qty × unit_cost)
 *                             margin = price − recipe_cost, aggregated weighted by sales qty
 *   getProductPerformance   — MOTM 2026-07-01 #8: per menu-item qty sold/revenue/orders
 *
 * All functions accept optional from/to date-range strings (ISO-8601 UTC).
 * Default range 2000-01-01 → 2099-12-31 covers all-time when no filter is supplied.
 *
 * Date-only params ("2026-07-08") expand to the FULL UTC day (from → start of
 * day, to → end of day) via parseRangeBoundary — see src/modules/date-range.ts
 * for the "orders placed today were excluded" bug this fixes. Full ISO
 * datetimes pass through unchanged.
 *
 * Raw SQL (db.execute + sql template) is used for the aggregation queries because
 * they require LEFT JOIN ON date-range conditions (to preserve brands with no orders
 * in range), groupBy expressions, and a CTE for the margins recipe-cost sub-query.
 * All parameter values are passed as drizzle sql bindings (no string interpolation).
 */
import { sql } from "drizzle-orm";
import type { DB } from "../../db/client.js";
import { toRows } from "../../db/rows.js";
import { parseRangeBoundary } from "../date-range.js";
import { BUSINESS_TZ_SQL } from "../business-time.js";
import { UNSCOPED, brandScopeSql, orderScopeSql, type AnalyticsScope } from "./scope.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BrandAnalytics {
  brand_id: string;
  name: string;
  revenue: number;
  order_count: number;
  avg_order_value: number;
  is_weakest: boolean;
}

export interface HourlyOrderCount {
  hour: number;
  order_count: number;
}

/**
 * One 24-hour bucket's per-brand order counts (MOTM 2026-07-01 #9).
 * `brands` is dense — every brand in the system appears in every hour bucket,
 * with count=0 where that brand had no orders that hour — so a stacked/grouped
 * bar chart can render all 24 x-axis ticks with a consistent, complete series
 * set (no per-hour key gaps to normalize on the frontend).
 */
export interface HourlyBrandBucket {
  hour: number;
  brands: Array<{
    brandId: string;
    brandName: string;
    count: number;
  }>;
}

/** Per menu-item sales performance over a date range (MOTM 2026-07-01 #8). */
export interface ProductPerformance {
  menuItemId: string;
  name: string;
  brandId: string;
  brandName: string;
  qtySold: number;
  revenue: number;
  orders: number;
}

export interface AggregatorAnalytics {
  /** Integration family (FOODPANDA / GRABFOOD / OTHER), kept for older screens. */
  aggregator: string;
  /** The owner's sales channel (D60); null only for orders with no listing. */
  channel_id: string | null;
  channel_name: string;
  color: string | null;
  order_count: number;
  revenue: number;
}

export interface BrandMargin {
  brand_id: string;
  name: string;
  /** Sum of what each line actually sold for (order_item.unit_price), cancelled orders excluded. */
  revenue: number;
  /** Food cost frozen at order time (order_item.unit_cost). */
  recipe_cost_total: number;
  /** Gross food margin: revenue - recipe_cost_total. */
  margin: number;
  /** Aggregator commission on that revenue, from each order's frozen commission rate. */
  commission: number;
  /** What the brand actually keeps: revenue - recipe_cost_total - commission. */
  net_margin: number;
}

// ---------------------------------------------------------------------------
// Internal helper
// ---------------------------------------------------------------------------


/**
 * Default wide date range used when caller does not supply from/to.
 * Covers all orders that could exist in the prototype lifetime.
 */
const DEFAULT_FROM = new Date("2000-01-01T00:00:00.000Z");
const DEFAULT_TO = new Date("2099-12-31T23:59:59.999Z");

// ---------------------------------------------------------------------------
// getBrandsAnalytics — GET /analytics/brands?from&to
// ---------------------------------------------------------------------------

/**
 * Per-brand revenue, order count, avg order value for the date range,
 * ranked by revenue DESC, order_count DESC, name ASC.  The last entry is
 * flagged `is_weakest=true` only when the range has revenue and >= 2 brands.
 *
 * Uses LEFT JOIN ON date-range condition so active brands with zero orders in
 * range still appear with revenue=0; inactive brands appear only with orders.
 */
export async function getBrandsAnalytics(
  db: DB,
  from?: string,
  to?: string,
  scope: AnalyticsScope = UNSCOPED,
): Promise<BrandAnalytics[]> {
  const fromDate = from ? parseRangeBoundary(from, "from") : DEFAULT_FROM;
  const toDate = to ? parseRangeBoundary(to, "to") : DEFAULT_TO;

  // LEFT JOIN keeps all brands; date range is applied in ON clause (not WHERE)
  // so brands with no orders within the window still appear with 0 aggregates.
  const raw = await db.execute(sql`
    SELECT
      b.id       AS brand_id,
      b.name,
      COALESCE(SUM(o.total::numeric), 0)         AS revenue,
      COUNT(o.id)                                AS order_count,
      COALESCE(AVG(o.total::numeric), 0)         AS avg_order_value
    FROM brand b
    LEFT JOIN "order" o
           ON o.brand_id   = b.id
          AND o.placed_at >= ${fromDate.toISOString()}
          AND o.placed_at <= ${toDate.toISOString()}
          -- A cancelled order earned nothing; it must not inflate revenue or AOV.
          AND o.status <> 'CANCELLED'
          ${orderScopeSql(scope)}
    WHERE TRUE ${brandScopeSql(scope)}
    GROUP BY b.id, b.name, b.is_active
    -- Deactivated brands only appear when they have real history in range,
    -- so reports never hide revenue but also never rank retired brands at 0.
    HAVING b.is_active OR COUNT(o.id) > 0
    ORDER BY COALESCE(SUM(o.total::numeric), 0) DESC, COUNT(o.id) DESC, b.name ASC
  `);

  type BrandRow = {
    brand_id: string;
    name: string;
    revenue: string | number;
    order_count: string | number;
    avg_order_value: string | number;
  };

  const rows = toRows<BrandRow>(raw);
  const total = rows.length;
  // "Weakest" is only meaningful when there is revenue to compare and at least
  // two brands to compare it across; an all-zero range has no weakest brand.
  const hasRevenue = rows.some((row) => Number(row.revenue) > 0);
  const canFlagWeakest = hasRevenue && total >= 2;

  return rows.map((row, idx) => ({
    brand_id: row.brand_id,
    name: row.name,
    revenue: Number(row.revenue),
    order_count: Number(row.order_count),
    avg_order_value: Number(row.avg_order_value),
    is_weakest: canFlagWeakest && idx === total - 1,
  }));
}

// ---------------------------------------------------------------------------
// getOrdersByHour — GET /analytics/orders-by-hour?date
// ---------------------------------------------------------------------------

/**
 * Returns only hours that had at least one order on the given business-local date
 * (hours are business-local too, see business-time.ts).
 * Sparse array — hours with no orders are omitted (peak-load view).
 */
export async function getOrdersByHour(db: DB, date: string, scope: AnalyticsScope = UNSCOPED): Promise<HourlyOrderCount[]> {
  // parseRangeBoundary: a date-only `date` expands to the same full-day bounds
  // as before; a full ISO datetime no longer produces an Invalid Date.
  const startOfDay = parseRangeBoundary(date, "from");
  const endOfDay = parseRangeBoundary(date, "to");

  // Hours are bucketed in the business timezone (Manila), not UTC, so 7pm means 7pm.
  const raw = await db.execute(sql`
    SELECT
      EXTRACT(HOUR FROM placed_at AT TIME ZONE ${BUSINESS_TZ_SQL})::integer AS hour,
      COUNT(id)::integer                                        AS order_count
    FROM "order" o
    WHERE placed_at >= ${startOfDay.toISOString()}
      AND placed_at <= ${endOfDay.toISOString()}
      ${orderScopeSql(scope)}
    GROUP BY EXTRACT(HOUR FROM placed_at AT TIME ZONE ${BUSINESS_TZ_SQL})
    ORDER BY hour
  `);

  type HourRow = { hour: string | number; order_count: string | number };
  return toRows<HourRow>(raw).map((row) => ({
    hour: Number(row.hour),
    order_count: Number(row.order_count),
  }));
}

// ---------------------------------------------------------------------------
// getOrdersByHourByBrand — GET /analytics/orders-by-hour-by-brand?date
// ---------------------------------------------------------------------------

/**
 * Same peak-load view as getOrdersByHour, broken down by brand (MOTM
 * 2026-07-01 #9: "the order by hour is good, but they want to see which
 * brand it is").
 *
 * Returns a DENSE 24-entry array (hour 0..23, always all 24 — unlike the
 * sparse getOrdersByHour) so the frontend can render a fixed set of x-axis
 * ticks. Within each hour bucket, `brands` lists EVERY brand in the system
 * (dense, LEFT JOIN — same "preserve zero rows" convention as
 * getBrandsAnalytics/getMarginsAnalytics) with count=0 where that brand had
 * no orders that hour, so a stacked/grouped bar chart has a stable series
 * key set across every bar.
 *
 * Status is NOT filtered (CANCELLED orders included) — this intentionally
 * mirrors getOrdersByHour's own behavior (which also does not filter status)
 * so the per-brand counts in this endpoint sum to the same per-hour totals
 * the existing /analytics/orders-by-hour endpoint already returns.
 */
export async function getOrdersByHourByBrand(db: DB, date: string, scope: AnalyticsScope = UNSCOPED): Promise<HourlyBrandBucket[]> {
  // parseRangeBoundary: a date-only `date` expands to the same full-day bounds
  // as before; a full ISO datetime no longer produces an Invalid Date.
  const startOfDay = parseRangeBoundary(date, "from");
  const endOfDay = parseRangeBoundary(date, "to");

  // generate_series(0,23) gives the dense hour axis; CROSS JOIN brand gives
  // the dense brand axis; LEFT JOIN "order" (matched on brand + exact hour +
  // date range) fills in real counts, defaulting to 0 via COALESCE/COUNT.
  const raw = await db.execute(sql`
    SELECT
      h.hour::integer                       AS hour,
      b.id                                   AS brand_id,
      b.name                                 AS brand_name,
      COUNT(o.id)::integer                   AS count
    FROM generate_series(0, 23) AS h(hour)
    CROSS JOIN brand b
    LEFT JOIN "order" o
           ON o.brand_id   = b.id
          AND o.placed_at >= ${startOfDay.toISOString()}
          AND o.placed_at <= ${endOfDay.toISOString()}
          AND EXTRACT(HOUR FROM o.placed_at AT TIME ZONE ${BUSINESS_TZ_SQL})::integer = h.hour
          ${orderScopeSql(scope)}
    WHERE TRUE ${brandScopeSql(scope)}
    GROUP BY h.hour, b.id, b.name
    ORDER BY h.hour, b.name
  `);

  type BucketRow = {
    hour: string | number;
    brand_id: string;
    brand_name: string;
    count: string | number;
  };

  const rows = toRows<BucketRow>(raw);

  // Group flat hour x brand rows into 24 dense hour buckets.
  const buckets: HourlyBrandBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    brands: [],
  }));

  for (const row of rows) {
    const hour = Number(row.hour);
    buckets[hour].brands.push({
      brandId: row.brand_id,
      brandName: row.brand_name,
      count: Number(row.count),
    });
  }

  return buckets;
}

// ---------------------------------------------------------------------------
// getAggregatorsAnalytics — GET /analytics/aggregators?from&to
// ---------------------------------------------------------------------------

/**
 * Revenue and order-count split by FOODPANDA / GRABFOOD / OTHER for the
 * date range.  Only aggregators that have at least one order in the range
 * are returned.
 */
export async function getAggregatorsAnalytics(
  db: DB,
  from?: string,
  to?: string,
  scope: AnalyticsScope = UNSCOPED,
): Promise<AggregatorAnalytics[]> {
  const fromDate = from ? parseRangeBoundary(from, "from") : DEFAULT_FROM;
  const toDate = to ? parseRangeBoundary(to, "to") : DEFAULT_TO;

  // One row per sales channel (D60): Lalamove and phone orders are both aggregator OTHER but
  // different channels, and the owner wants them apart.
  const raw = await db.execute(sql`
    SELECT
      o.aggregator,
      sc.id                                AS channel_id,
      COALESCE(sc.name, CASE o.aggregator WHEN 'GRABFOOD' THEN 'GrabFood' WHEN 'FOODPANDA' THEN 'foodpanda' ELSE 'Walk-in / Direct' END) AS channel_name,
      sc.color,
      COUNT(o.id)::integer                 AS order_count,
      COALESCE(SUM(o.total::numeric), 0)   AS revenue
    FROM "order" o
    LEFT JOIN aggregator_account aa ON aa.id = o.aggregator_account_id
    LEFT JOIN sales_channel sc ON sc.id = aa.channel_id
    WHERE o.placed_at >= ${fromDate.toISOString()}
      AND o.placed_at <= ${toDate.toISOString()}
      AND o.status <> 'CANCELLED'
      ${orderScopeSql(scope)}
    GROUP BY o.aggregator, sc.id, sc.name, sc.color
    ORDER BY revenue DESC
  `);

  type AggRow = {
    aggregator: string;
    channel_id: string | null;
    channel_name: string;
    color: string | null;
    order_count: string | number;
    revenue: string | number;
  };
  return toRows<AggRow>(raw).map((row) => ({
    aggregator: row.aggregator,
    channel_id: row.channel_id,
    channel_name: row.channel_name,
    color: row.color,
    order_count: Number(row.order_count),
    revenue: Number(row.revenue),
  }));
}

// ---------------------------------------------------------------------------
// getMarginsAnalytics — GET /analytics/margins?from&to
// ---------------------------------------------------------------------------

/**
 * Per-brand margin using recipe costing (CK1-ARC-002 §5.2):
 *
 *   brand revenue          = Σ(qty × order_item.unit_price)   price frozen at order time
 *   brand recipe_cost_total= Σ(qty × order_item.unit_cost)    food cost frozen at order time
 *   brand margin           = revenue − recipe_cost_total       (gross food margin)
 *   brand commission       = Σ(qty × unit_price × rate / 100) rate frozen on the order
 *   brand net_margin       = margin − commission
 *
 * Cancelled orders are excluded. Rows from before migration 0041 fall back to the live
 * menu price / recipe cost; an order with no frozen commission rate falls back to the
 * listing's current rate, else 0.
 *
 * Uses a two-CTE query:
 *   1. recipe_costs  — pre-computes recipe_cost per menu_item
 *   2. filtered_items— joins order_items with their parent orders filtered to the date range
 *
 * LEFT JOINs from brand → menu_item → filtered_items ensure all brands appear
 * even when they have no orders in the requested window (values default to 0).
 */
export async function getMarginsAnalytics(
  db: DB,
  from?: string,
  to?: string,
  scope: AnalyticsScope = UNSCOPED,
): Promise<BrandMargin[]> {
  const fromDate = from ? parseRangeBoundary(from, "from") : DEFAULT_FROM;
  const toDate = to ? parseRangeBoundary(to, "to") : DEFAULT_TO;

  const raw = await db.execute(sql`
    WITH recipe_costs AS (
      SELECT
        rl.menu_item_id,
        SUM(rl.portion_qty::numeric * i.unit_cost::numeric) AS recipe_cost
      FROM recipe_line rl
      JOIN ingredient i ON i.id = rl.ingredient_id
      GROUP BY rl.menu_item_id
    ),
    filtered_items AS (
      SELECT
        oi.menu_item_id,
        oi.qty,
        oi.unit_price,
        oi.unit_cost,
        COALESCE(o.commission_rate_snapshot::numeric, aa.commission_rate::numeric, 0) AS commission_rate
      FROM order_item oi
      JOIN "order" o ON o.id = oi.order_id
      LEFT JOIN aggregator_account aa ON aa.id = o.aggregator_account_id
      WHERE o.placed_at >= ${fromDate.toISOString()}
        AND o.placed_at <= ${toDate.toISOString()}
        AND o.status <> 'CANCELLED'
        ${orderScopeSql(scope)}
    ),
    lines AS (
      SELECT
        mi.brand_id,
        fi.qty * COALESCE(fi.unit_price::numeric, mi.price::numeric)                AS line_revenue,
        fi.qty * COALESCE(fi.unit_cost::numeric, rc.recipe_cost, 0)                AS line_cost,
        fi.qty * COALESCE(fi.unit_price::numeric, mi.price::numeric) * fi.commission_rate / 100 AS line_commission
      FROM filtered_items fi
      JOIN menu_item mi ON mi.id = fi.menu_item_id
      LEFT JOIN recipe_costs rc ON rc.menu_item_id = fi.menu_item_id
    )
    SELECT
      b.id AS brand_id,
      b.name,
      COALESCE(SUM(l.line_revenue), 0)                                        AS revenue,
      COALESCE(SUM(l.line_cost), 0)                                           AS recipe_cost_total,
      COALESCE(SUM(l.line_revenue - l.line_cost), 0)                          AS margin,
      COALESCE(SUM(l.line_commission), 0)                                     AS commission,
      COALESCE(SUM(l.line_revenue - l.line_cost - l.line_commission), 0)      AS net_margin
    FROM brand b
    LEFT JOIN lines l ON l.brand_id = b.id
    WHERE TRUE ${brandScopeSql(scope)}
    GROUP BY b.id, b.name
  `);

  type MarginRow = {
    brand_id: string;
    name: string;
    revenue: string | number;
    recipe_cost_total: string | number;
    margin: string | number;
    commission: string | number;
    net_margin: string | number;
  };

  return toRows<MarginRow>(raw).map((row) => ({
    brand_id: row.brand_id,
    name: row.name,
    revenue: Number(row.revenue),
    recipe_cost_total: Number(row.recipe_cost_total),
    margin: Number(row.margin),
    commission: Number(row.commission),
    net_margin: Number(row.net_margin),
  }));
}

// ---------------------------------------------------------------------------
// getProductPerformance — GET /analytics/products?from&to
// ---------------------------------------------------------------------------

/**
 * Per menu-item (product) sales performance over a date range (MOTM
 * 2026-07-01 #8: "Brand and Product Performance" — brand side already
 * existed via getBrandsAnalytics; this is the product side).
 *
 *   qtySold = Σ(order_item.qty)                     for orders in range
 *   revenue = Σ(qty × order_item.unit_price)          price frozen at order time
 *                                                      (live menu price only for pre-0041 rows)
 *   orders  = COUNT(DISTINCT order_id)  containing this menu item, in range
 *
 * Defaults to the same all-time DEFAULT_FROM/DEFAULT_TO window as the
 * sibling functions when from/to are omitted.
 *
 * CANCELLED orders are explicitly excluded (unlike getBrandsAnalytics /
 * getAggregatorsAnalytics / getMarginsAnalytics / getOrdersByHour, none of
 * which filter by status today) — a cancelled order never actually sold the
 * product, so counting it would overstate qtySold/revenue for a "what sold"
 * report. This is a deliberate, documented divergence from the sibling
 * convention, not an oversight; see analytics.test.ts for the assertion.
 *
 * Uses the same two-step CTE pattern as getMarginsAnalytics: filter
 * order_item -> order first (date range + status), THEN LEFT JOIN that
 * onto the full menu_item x brand set so items with zero sales in range
 * still appear with qtySold=0/revenue=0/orders=0.
 */
export async function getProductPerformance(
  db: DB,
  from?: string,
  to?: string,
  scope: AnalyticsScope = UNSCOPED,
): Promise<ProductPerformance[]> {
  const fromDate = from ? parseRangeBoundary(from, "from") : DEFAULT_FROM;
  const toDate = to ? parseRangeBoundary(to, "to") : DEFAULT_TO;

  const raw = await db.execute(sql`
    WITH filtered_items AS (
      SELECT oi.menu_item_id, oi.order_id, oi.qty, oi.unit_price
      FROM order_item oi
      JOIN "order" o ON o.id = oi.order_id
      WHERE o.placed_at >= ${fromDate.toISOString()}
        AND o.placed_at <= ${toDate.toISOString()}
        AND o.status != 'CANCELLED'
        ${orderScopeSql(scope)}
    )
    SELECT
      mi.id                                        AS menu_item_id,
      mi.name,
      mi.brand_id,
      b.name                                        AS brand_name,
      COALESCE(SUM(fi.qty), 0)::integer             AS qty_sold,
      COALESCE(SUM(fi.qty * COALESCE(fi.unit_price::numeric, mi.price::numeric)), 0) AS revenue,
      COUNT(DISTINCT fi.order_id)::integer          AS orders
    FROM menu_item mi
    JOIN brand b ON b.id = mi.brand_id
    LEFT JOIN filtered_items fi ON fi.menu_item_id = mi.id
    WHERE TRUE ${brandScopeSql(scope)}
    GROUP BY mi.id, mi.name, mi.brand_id, b.name
    ORDER BY revenue DESC
  `);

  type ProductRow = {
    menu_item_id: string;
    name: string;
    brand_id: string;
    brand_name: string;
    qty_sold: string | number;
    revenue: string | number;
    orders: string | number;
  };

  return toRows<ProductRow>(raw).map((row) => ({
    menuItemId: row.menu_item_id,
    name: row.name,
    brandId: row.brand_id,
    brandName: row.brand_name,
    qtySold: Number(row.qty_sold),
    revenue: Number(row.revenue),
    orders: Number(row.orders),
  }));
}
