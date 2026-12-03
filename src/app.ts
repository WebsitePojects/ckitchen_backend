import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import type { DB } from "./db/client.js";
import { loadConfig } from "./config.js";
import { corsOriginCallback, createOriginAllowlist } from "./cors.js";
import { createNoopHub, type RealtimeHub } from "./realtime/hub.js";
import { healthRouter } from "./routes/health.js";
import { createAuthRouter } from "./modules/auth/routes.js";
import { createJoinLinkRouter } from "./modules/join-links/routes.js";
import { createBrandsRouter } from "./modules/brands/routes.js";
import { createStationsRouter } from "./modules/stations/routes.js";
import { createMenuRouter } from "./modules/menu/routes.js";
import { createUnitsRouter } from "./modules/units/routes.js";
import { createInventoryRouter } from "./modules/inventory/routes.js";
import { createAdjustmentsRouter } from "./modules/inventory/adjustments.js";
import { createOrdersRouter } from "./modules/orders/routes.js";
import { createPrintingRouter } from "./modules/printing/routes.js";
import { createAnalyticsRouter } from "./modules/analytics/routes.js";
import { createOutletsRouter } from "./modules/outlets/routes.js";
import { createEmsRouter } from "./modules/ems/routes.js";
import { createEmployeeAccessRouter } from "./modules/ems/employee-access.js";
import { createChannelsRouter } from "./modules/channels/routes.js";
import { createPublicAttendanceRouter } from "./modules/ems/public-attendance.js";
import { createMasterRouter } from "./modules/master/routes.js";
import { createPurchasingRouter } from "./modules/purchasing/routes.js";
import { createReportsRouter } from "./modules/reports/routes.js";
import { createAdminRouter } from "./modules/admin/routes.js";
import { createMeRouter } from "./modules/me/routes.js";
import { createTeamRouter } from "./modules/team/routes.js";
import { createDiscountsRouter } from "./modules/discounts/routes.js";
import { createCommercialTermsRouter } from "./modules/commercial-terms/routes.js";
import { createStockReturnsRouter } from "./modules/stock-returns/routes.js";
import { createProductionRouter } from "./modules/production/routes.js";
import { createCustomerOrdersRouter } from "./modules/customer-orders/routes.js";
import { createTransfersRouter } from "./modules/transfers/routes.js";
import { createQaReleasesRouter } from "./modules/qa-releases/routes.js";
import { createMiddlewareRouter } from "./modules/middleware/routes.js";
import { createOutboundRouter } from "./modules/outbound/routes.js";
import { getFoodpandaPluginBasePath } from "./modules/foodpanda/config.js";
import { createFoodpandaPluginRouter } from "./modules/foodpanda/routes.js";
import { getGrabPartnerBasePath } from "./modules/grab/config.js";
import { createGrabPartnerRouter } from "./modules/grab/routes.js";
import { errorHandler, notFoundHandler } from "./modules/error-middleware.js";
import compression from "compression";
import { createBusinessModulesRouter } from "./modules/business-modules/routes.js";
import { createSignupRouter } from "./modules/signup/routes.js";
import { createKioskRouter, requireKioskDevice } from "./modules/kiosk/routes.js";
import { createWorkspaceScopedDb } from "./modules/tenancy/context.js";
import { createWorkspaceConnections, workspaceOne, type WorkspaceConnections } from "./modules/tenancy/connections.js";

/**
 * Express app factory.
 *
 * @param db   - Drizzle DB instance (injected so tests can use in-memory PGlite).
 * @param hub  - Realtime hub for emitting Socket.IO events (defaults to a no-op
 *               hub so existing tests calling `createApp(db)` keep working unchanged).
 */
export interface AppOptions {
  /** Per-workspace database connections (D55). Default: single-business mode on `db`. */
  workspaces?: WorkspaceConnections;
}

/**
 * `db` is the owner connection: sign-in, join links and sign-up use it directly, because
 * they decide WHICH workspace a person belongs to. Every other router gets a
 * workspace-scoped handle that resolves to the current request's workspace connection
 * and refuses to run outside one (modules/tenancy).
 */
export function createApp(db: DB, hub: RealtimeHub = createNoopHub(), options: AppOptions = {}): Express {
  const workspaces = options.workspaces ?? createWorkspaceConnections({ platformDb: db, isolated: false });
  const scopedDb = createWorkspaceScopedDb();
  const app = express();

  // H5 (Fable review 2026-07-05): trust exactly ONE proxy hop. In prod the API sits
  // behind Render/Nginx, so without this `req.ip` is the proxy's address and the login
  // rate-limiter keys every user into a SINGLE shared bucket → one attacker (or a burst
  // of legit logins) locks out the whole platform. `1` makes Express read the real
  // client from the last X-Forwarded-For entry. NOT `true`: trusting the entire XFF
  // chain lets a client spoof its IP and trips express-rate-limit's
  // ERR_ERL_PERMISSIVE_TRUST_PROXY safety guard.
  app.set("trust proxy", 1);

  // Compress JSON responses (order, menu and report lists can be hundreds of KB). Over a
  // kitchen tablet's mobile connection, transfer size dominates page load time. Responses
  // under 1 KB are left alone because compressing them costs more than it saves.
  app.use(compression({ threshold: 1024 }));

  // SF-3 (audit-backend.md HIGH "no helmet"): security headers. CSP is mostly
  // inert for a JSON-only API (no HTML/script is ever served), but img-src is
  // widened for res.cloudinary.com so any future HTML surface (docs, admin
  // pages) that embeds a Cloudinary photo isn't broken by the default policy.
  // crossOriginResourcePolicy is relaxed to "cross-origin": the default
  // "same-origin" blocks the separate Vercel frontend from reading fetch/XHR
  // responses cross-origin in browsers that enforce CORP on all fetches, not
  // just no-cors subresource loads — that would break every API call from
  // the deployed frontend.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          ...helmet.contentSecurityPolicy.getDefaultDirectives(),
          "img-src": ["'self'", "data:", "https://res.cloudinary.com"],
        },
      },
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );

  // SF-3 (audit-backend.md HIGH "wildcard CORS"): allowlist instead of "*".
  // Bearer-token auth (no cookies) made a wildcard low-risk for reads, but an
  // explicit allowlist is the correct default regardless; see src/cors.ts for
  // the full policy (env override, Vercel prod + preview, local dev origins).
  const { corsOrigins } = loadConfig();
  const isOriginAllowed = createOriginAllowlist(corsOrigins);
  // exposedHeaders: the reports export UI reads Content-Disposition to name the
  // downloaded .xlsx/.pdf; a cross-origin browser hides that header unless exposed.
  app.use(
    cors({
      origin: corsOriginCallback(isOriginAllowed),
      exposedHeaders: ["Content-Disposition"],
      // Every signed-in request carries Authorization, so browsers send a preflight first.
      // Without Max-Age they re-ask every 5 s, adding a full round trip (~233 ms from the
      // Philippines to the Paris VPS) to almost every call. Chrome caps this at 2 h.
      maxAge: 7200,
    }),
  );

  // Middleware webhook needs the EXACT raw bytes for signature verification (spec §11) —
  // scope a raw parser to that one path BEFORE the json parser consumes the stream.
  app.use("/api/v1/middleware/webhook", express.raw({ type: () => true, limit: "2mb" }));
  // Foodpanda plugin bodies are orders (~4 KB in Delivery Hero's own reference example), never
  // uploads. Scope a tighter json parser to that base path BEFORE the 12 MB global one below, so
  // an oversized body is 413'd at the parser instead of being persisted verbatim into
  // foodpanda_plugin_receipt.raw_payload. Same pattern as the webhook raw parser above.
  app.use(getFoodpandaPluginBasePath(), express.json({ limit: "1mb" }));
  // GrabFood Partner API bodies are orders/webhook notifications (small JSON), never uploads —
  // same tighter-parser-before-the-global-one pattern as the Foodpanda plugin path above, so an
  // oversized body is 413'd at the parser instead of being persisted verbatim into
  // grab_partner_receipt.raw_payload.
  app.use(getGrabPartnerBasePath(), express.json({ limit: "1mb" }));
  app.use(express.json({ limit: "12mb" })); // base64 attendance photos (≤8 MB) must reach the handler, not be 413'd by the parser
  app.set("db", db);
  app.set("workspaces", workspaces);

  app.use("/api/v1", healthRouter);
  // Public, UNAUTHENTICATED kiosk endpoints — mounted under /api/v1/public with no
  // auth middleware (deliberate: shared-tablet clock in/out, photo = identity).
  // Its own router applies a feature flag + per-IP rate limit; nothing here
  // inherits requireAuth.
  // No signed-in user: a kiosk screen runs as the workspace it was paired to (D56).
  app.use("/api/v1/public", requireKioskDevice, createPublicAttendanceRouter(scopedDb));
  app.use("/api/v1", createAuthRouter(db));
  // Before every router that applies requireAuth broadly: /auth/join serves people who
  // have no ORION account yet.
  app.use("/api/v1", createJoinLinkRouter(db));
  app.use("/api/v1", createSignupRouter(db, workspaces));
  app.use("/api/v1", createKioskRouter(scopedDb));
  // Partner webhooks carry no user: every Grab/foodpanda/middleware listing belongs to
  // workspace #1 until partner routing per workspace is built (RLS hides any other).
  app.use("/api/v1/middleware/webhook", workspaceOne);
  app.use("/api/v1", createBusinessModulesRouter(scopedDb));
  app.use("/api/v1", createOutletsRouter(scopedDb));
  app.use("/api/v1", createBrandsRouter(scopedDb));
  app.use("/api/v1", createStationsRouter(scopedDb));
  app.use("/api/v1", createMenuRouter(scopedDb));
  app.use("/api/v1", createUnitsRouter(scopedDb));
  app.use("/api/v1", createInventoryRouter(scopedDb, hub));
  app.use("/api/v1", createAdjustmentsRouter(scopedDb, hub));
  app.use("/api/v1", createOrdersRouter(scopedDb, hub));
  app.use("/api/v1", createPrintingRouter(scopedDb, hub));
  app.use("/api/v1", createAnalyticsRouter(scopedDb));
  app.use("/api/v1", createEmsRouter(scopedDb));
  app.use("/api/v1", createEmployeeAccessRouter(scopedDb));
  app.use("/api/v1", createChannelsRouter(scopedDb));
  app.use("/api/v1", createMasterRouter(scopedDb));
  app.use("/api/v1", createPurchasingRouter(scopedDb));
  app.use("/api/v1", createReportsRouter(scopedDb));
  app.use("/api/v1", createAdminRouter(scopedDb));
  app.use("/api/v1", createMeRouter(scopedDb));
  app.use("/api/v1", createTeamRouter(scopedDb));
  app.use("/api/v1", createDiscountsRouter(scopedDb));
  app.use("/api/v1", createCommercialTermsRouter(scopedDb));
  app.use("/api/v1", createStockReturnsRouter(scopedDb, hub));
  app.use("/api/v1", createProductionRouter(scopedDb, hub));
  app.use("/api/v1", createCustomerOrdersRouter(scopedDb, hub));
  app.use("/api/v1", createTransfersRouter(scopedDb, hub));
  app.use("/api/v1", createQaReleasesRouter(scopedDb, hub));
  app.use("/api/v1", createMiddlewareRouter(scopedDb));
  app.use("/api/v1", createOutboundRouter(scopedDb));
  app.use(getFoodpandaPluginBasePath(), workspaceOne, createFoodpandaPluginRouter(scopedDb));
  app.use(getGrabPartnerBasePath(), workspaceOne, createGrabPartnerRouter(scopedDb));

  // Safety net — unmatched routes → 404; anything thrown/rejected in a handler
  // is normalized here so internals (stack/SQL) never leak to the client.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
