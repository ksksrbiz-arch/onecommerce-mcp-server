// ─────────────────────────────────────────────────────────────
// 1Commerce MCP Server — Netlify Function
// Handles /mcp (MCP JSON-RPC) and /health
// ─────────────────────────────────────────────────────────────

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { EventEmitter } from "events";

// ── Constants ──────────────────────────────────────────────────

const API_BASE_URL = process.env.ONECOMMERCE_API_URL || "https://1commerce.online/api";
const API_KEY = process.env.ONECOMMERCE_API_KEY || "";
// Inbound auth: callers must present Bearer <MCP_API_KEY> when this is set
const MCP_API_KEY = process.env.MCP_API_KEY || "";
const CHARACTER_LIMIT = 50_000;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

const SUPPORTED_PLATFORMS = [
  "shopify", "ebay", "amazon", "doordash",
  "uber_eats", "instacart", "grubhub",
];

const ORDER_STATUSES = [
  "pending", "confirmed", "processing", "shipped",
  "delivered", "cancelled", "refunded",
];

const AUTOMATION_TRIGGER_TYPES = [
  "order_created", "order_fulfilled", "inventory_low",
  "customer_created", "payment_received", "shift_completed",
  "route_optimized", "challenge_unlocked",
];

// ── API Client ─────────────────────────────────────────────────

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toToolResult() {
    const hints = {
      401: "Check ONECOMMERCE_API_KEY.",
      403: "API key lacks permission for this operation.",
      404: "Resource not found — verify the ID.",
      429: "Rate limited — wait and retry.",
    };
    const hint = hints[this.status] || "";
    return {
      content: [{ type: "text", text: `Error [${this.code}]: ${this.message}${hint ? `\n\nSuggestion: ${hint}` : ""}` }],
    };
  }
}

async function apiRequest(path, options = {}) {
  const { method = "GET", body, params } = options;
  const url = new URL(`${API_BASE_URL}/${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }

  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (API_KEY) headers["Authorization"] = `Bearer ${API_KEY}`;

  const fetchOpts = { method, headers };
  if (body && method !== "GET") fetchOpts.body = JSON.stringify(body);

  try {
    const res = await fetch(url.toString(), fetchOpts);
    if (!res.ok) {
      const text = await res.text();
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = { code: `HTTP_${res.status}`, message: text.slice(0, 200) }; }
      throw new ApiError(res.status, parsed.code || `HTTP_${res.status}`, parsed.message || text.slice(0, 200));
    }
    return await res.json();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(0, "NETWORK_ERROR",
      `Failed to connect to 1Commerce API: ${err.message}. Verify ONECOMMERCE_API_URL and ONECOMMERCE_API_KEY.`);
  }
}

function truncate(text) {
  if (text.length <= CHARACTER_LIMIT) return text;
  return text.slice(0, CHARACTER_LIMIT) + `\n\n... [Truncated at ${CHARACTER_LIMIT} chars — use pagination.]`;
}

function safeHandler(fn) {
  return async (params) => {
    try {
      return await fn(params);
    } catch (err) {
      if (err instanceof ApiError) return err.toToolResult();
      return { content: [{ type: "text", text: `Unexpected error: ${err.message}` }] };
    }
  };
}

// ── Server Factory ─────────────────────────────────────────────

function createServer() {
  const server = new McpServer({ name: "onecommerce-mcp-server", version: "1.0.0" });

  // ── Phase I: Foundation — Stores & Tenants ───────────────────

  server.registerTool("listStores", {
    title: "List Stores",
    description: "List all stores in a tenant vault. Filters: tenant_id, status, platform. Pagination via page/per_page.",
    inputSchema: {
      tenant_id: z.string().optional().describe("Tenant vault ID"),
      status: z.enum(["active", "paused", "onboarding"]).optional(),
      platform: z.enum(SUPPORTED_PLATFORMS).optional(),
      page: z.number().int().min(1).default(1),
      per_page: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest("stores", { params: { tenant_id: p.tenant_id, status: p.status, platform: p.platform, page: p.page, per_page: p.per_page } });
    return { content: [{ type: "text", text: truncate(JSON.stringify(res, null, 2)) }] };
  }));

  server.registerTool("getStore", {
    title: "Get Store Details",
    description: "Retrieve full store details including settings, sync config, and platform status.",
    inputSchema: { store_id: z.string().min(1).describe("Store ID") },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}`);
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("createStore", {
    title: "Create Store",
    description: "Provision a new store inside a tenant vault. Phase I — lays the foundation.",
    inputSchema: {
      tenant_id: z.string().min(1), name: z.string().min(1).max(200),
      platform: z.enum(SUPPORTED_PLATFORMS),
      currency: z.string().length(3).default("USD"),
      timezone: z.string().default("America/Los_Angeles"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest("stores", { method: "POST", body: { tenant_id: p.tenant_id, name: p.name, platform: p.platform, settings: { currency: p.currency, timezone: p.timezone } } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("listTenants", {
    title: "List Tenants",
    description: "List all tenant vaults — each is an isolated schema-level partition.",
    inputSchema: { page: z.number().int().min(1).default(1), per_page: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest("tenants", { params: { page: p.page, per_page: p.per_page } });
    return { content: [{ type: "text", text: truncate(JSON.stringify(res, null, 2)) }] };
  }));

  // ── Phase II: Walls — Products & Inventory ───────────────────

  server.registerTool("listProducts", {
    title: "List Products",
    description: "List products in a store catalog. Filters: status, search (title/SKU), low_inventory flag.",
    inputSchema: {
      store_id: z.string().min(1), status: z.enum(["active", "draft", "archived"]).optional(),
      search: z.string().max(200).optional(), low_inventory: z.boolean().optional(),
      page: z.number().int().min(1).default(1), per_page: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/products`, { params: { status: p.status, search: p.search, low_inventory: p.low_inventory, page: p.page, per_page: p.per_page } });
    return { content: [{ type: "text", text: truncate(JSON.stringify(res, null, 2)) }] };
  }));

  server.registerTool("getProduct", {
    title: "Get Product Details",
    description: "Full product details: variants, cross-platform IDs, inventory levels.",
    inputSchema: { store_id: z.string().min(1), product_id: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/products/${p.product_id}`);
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("createProduct", {
    title: "Create Product",
    description: "Add a product to a store catalog — native to the platform, not a plugin.",
    inputSchema: {
      store_id: z.string().min(1), title: z.string().min(1).max(500), sku: z.string().min(1).max(100),
      price: z.number().min(0), inventory_quantity: z.number().int().min(0),
      inventory_threshold: z.number().int().min(0).default(5),
      status: z.enum(["active", "draft"]).default("draft"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/products`, { method: "POST", body: { title: p.title, sku: p.sku, price: p.price, inventory_quantity: p.inventory_quantity, inventory_threshold: p.inventory_threshold, status: p.status } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("updateInventory", {
    title: "Update Inventory",
    description: "Adjust inventory for a product. Propagates to all connected spoke storefronts via canonical source pattern.",
    inputSchema: {
      store_id: z.string().min(1), product_id: z.string().min(1),
      adjustment: z.number().int().describe("Positive adds, negative removes"),
      reason: z.string().max(500).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/products/${p.product_id}/inventory`, { method: "PATCH", body: { adjustment: p.adjustment, reason: p.reason } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("syncInventory", {
    title: "Sync Inventory Across Stores",
    description: "Cross-store inventory sync via canonical source pattern. Propagates SKU quantities to spoke storefronts.",
    inputSchema: {
      canonical_store_id: z.string().min(1),
      target_store_ids: z.array(z.string()).optional(),
      sku_filter: z.array(z.string()).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.canonical_store_id}/inventory/sync`, { method: "POST", body: { target_store_ids: p.target_store_ids, sku_filter: p.sku_filter } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  // ── Phase II: Walls — Orders & Fulfillment ───────────────────

  server.registerTool("listOrders", {
    title: "List Orders",
    description: "List orders with filters: status, platform, date range, customer email.",
    inputSchema: {
      store_id: z.string().min(1), status: z.enum(ORDER_STATUSES).optional(),
      platform: z.enum(SUPPORTED_PLATFORMS).optional(),
      since: z.string().optional(), until: z.string().optional(),
      customer_email: z.string().email().optional(),
      page: z.number().int().min(1).default(1), per_page: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/orders`, { params: { status: p.status, platform: p.platform, since: p.since, until: p.until, customer_email: p.customer_email, page: p.page, per_page: p.per_page } });
    return { content: [{ type: "text", text: truncate(JSON.stringify(res, null, 2)) }] };
  }));

  server.registerTool("getOrder", {
    title: "Get Order Details",
    description: "Full order details: line items, customer, payment, fulfillment timeline.",
    inputSchema: { store_id: z.string().min(1), order_id: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/orders/${p.order_id}`);
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("fulfillOrder", {
    title: "Fulfill Order",
    description: "Mark order fulfilled with optional tracking. Fires order_fulfilled automation event.",
    inputSchema: {
      store_id: z.string().min(1), order_id: z.string().min(1),
      tracking_number: z.string().max(200).optional(), carrier: z.string().max(100).optional(),
      notify_customer: z.boolean().default(true),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/orders/${p.order_id}/fulfill`, { method: "POST", body: { tracking_number: p.tracking_number, carrier: p.carrier, notify_customer: p.notify_customer } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("cancelOrder", {
    title: "Cancel Order",
    description: "Cancel a pending/confirmed order. Restocks inventory and fires cancellation event.",
    inputSchema: {
      store_id: z.string().min(1), order_id: z.string().min(1),
      reason: z.string().min(1).max(500), restock: z.boolean().default(true),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/orders/${p.order_id}/cancel`, { method: "POST", body: { reason: p.reason, restock: p.restock } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  // ── Phase III: Vaults — Automations ──────────────────────────

  server.registerTool("listAutomations", {
    title: "List Automations",
    description: "List event-driven automation workflows in the Automation Nave.",
    inputSchema: {
      store_id: z.string().min(1), status: z.enum(["active", "paused", "draft"]).optional(),
      trigger_type: z.enum(AUTOMATION_TRIGGER_TYPES).optional(),
      page: z.number().int().min(1).default(1), per_page: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/automations`, { params: { status: p.status, trigger_type: p.trigger_type, page: p.page, per_page: p.per_page } });
    return { content: [{ type: "text", text: truncate(JSON.stringify(res, null, 2)) }] };
  }));

  server.registerTool("createAutomation", {
    title: "Create Automation",
    description: "Create an event-driven workflow. Fires instantly on commerce events — no polling.",
    inputSchema: {
      store_id: z.string().min(1), name: z.string().min(1).max(200),
      trigger_type: z.enum(AUTOMATION_TRIGGER_TYPES),
      trigger_config: z.record(z.unknown()).optional(),
      actions: z.array(z.object({ type: z.string().min(1), config: z.record(z.unknown()) })).min(1),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/automations`, { method: "POST", body: { name: p.name, trigger_type: p.trigger_type, trigger_config: p.trigger_config || {}, actions: p.actions.map((a, i) => ({ ...a, order: i + 1 })) } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("toggleAutomation", {
    title: "Toggle Automation",
    description: "Activate or pause an automation workflow.",
    inputSchema: { store_id: z.string().min(1), automation_id: z.string().min(1), status: z.enum(["active", "paused"]) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safeHandler(async (p) => {
    const res = await apiRequest(`stores/${p.store_id}/automations/${p.automation_id}`, { method: "PATCH", body: { status: p.status } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  // ── Phase IV: Spire — Manus AI ───────────────────────────────

  server.registerTool("manusInsights", {
    title: "Manus AI — Contextual Insights",
    description: "AI insights grounded in real shift logs, tax data, and earnings history. Types: route, earnings, challenge, tax, trend.",
    inputSchema: {
      store_id: z.string().min(1),
      insight_types: z.array(z.enum(["route", "earnings", "challenge", "tax", "trend"])).optional(),
      period: z.enum(["today", "this_week", "this_month", "last_30_days"]).default("last_30_days"),
      limit: z.number().int().min(1).max(50).default(10),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, safeHandler(async (p) => {
    const res = await apiRequest("manus/insights", { params: { store_id: p.store_id, types: p.insight_types?.join(","), period: p.period, limit: p.limit } });
    return { content: [{ type: "text", text: truncate(JSON.stringify(res, null, 2)) }] };
  }));

  server.registerTool("manusEarningsProjection", {
    title: "Manus AI — Earnings Projection",
    description: "Projected gross/net/tax from real shift logs and platform fee structures.",
    inputSchema: {
      store_id: z.string().min(1),
      projection_period: z.enum(["next_week", "next_month", "next_quarter"]),
      include_platforms: z.array(z.string()).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, safeHandler(async (p) => {
    const res = await apiRequest("manus/earnings-projection", { params: { store_id: p.store_id, period: p.projection_period, platforms: p.include_platforms?.join(",") } });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }));

  server.registerTool("manusRouteIntelligence", {
    title: "Manus AI — Route Intelligence",
    description: "Analyze gig route performance from real shift data. Finds underperforming routes and optimal time slots.",
    inputSchema: {
      store_id: z.string().min(1),
      day_of_week: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]).optional(),
      platform: z.string().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, safeHandler(async (p) => {
    const res = await apiRequest("manus/route-intelligence", { params: { store_id: p.store_id, day: p.day_of_week, platform: p.platform } });
    return { content: [{ type: "text", text: truncate(JSON.stringify(res, null, 2)) }] };
  }));

  server.registerTool("manusChallengeStrategy", {
    title: "Manus AI — Challenge Strategy",
    description: "Optimal completion paths for active platform challenges based on real-time location and historical earnings.",
    inputSchema: {
      store_id: z.string().min(1),
      challenge_id: z.string().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, safeHandler(async (p) => {
    const path = p.challenge_id ? `manus/challenges/${p.challenge_id}/strategy` : "manus/challenges/strategy";
    const res = await apiRequest(path, { params: { store_id: p.store_id } });
    return { content: [{ type: "text", text: truncate(JSON.stringify(res, null, 2)) }] };
  }));

  return server;
}

// ── Express-like Shim for Netlify Functions ────────────────────

function createMockRes() {
  const res = new EventEmitter();
  res._statusCode = 200;
  res._headers = {};
  res._body = "";

  res.writeHead = (status, headers) => {
    res._statusCode = status;
    if (headers) Object.assign(res._headers, headers);
    return res;
  };
  res.setHeader = (k, v) => { res._headers[k] = v; };
  res.write = (chunk) => { res._body += typeof chunk === "string" ? chunk : chunk.toString(); };
  res.end = (chunk) => {
    if (chunk) res.write(chunk);
    res.emit("finish");
  };

  return res;
}

// ── Netlify Function Handler ───────────────────────────────────

export default async (request, context) => {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      },
    });
  }

  // Health check
  if (request.method === "GET") {
    return Response.json(
      { status: "ok", service: "onecommerce-mcp-server", version: "1.0.0", tools: 18, timestamp: new Date().toISOString() },
      { headers: { "Access-Control-Allow-Origin": "*" } }
    );
  }

  // MCP JSON-RPC handler
  if (request.method === "POST") {
    // Inbound API key check
    if (MCP_API_KEY) {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace(/^Bearer\s+/i, "");
      if (token !== MCP_API_KEY) {
        return Response.json(
          { jsonrpc: "2.0", error: { code: -32000, message: "Unauthorized: Invalid or missing MCP_API_KEY" }, id: null },
          { status: 401, headers: { "Access-Control-Allow-Origin": "*" } }
        );
      }
    }
    try {
      const body = await request.json();
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      // Create mock req/res for the SDK
      const mockReq = {
        method: "POST",
        headers: Object.fromEntries(request.headers.entries()),
        url: url.pathname,
      };

      const mockRes = createMockRes();

      // Wait for the response to finish
      const responsePromise = new Promise((resolve) => {
        mockRes.on("finish", () => {
          resolve({
            statusCode: mockRes._statusCode,
            headers: mockRes._headers,
            body: mockRes._body,
          });
        });
      });

      await server.connect(transport);
      await transport.handleRequest(mockReq, mockRes, body);

      const result = await responsePromise;

      return new Response(result.body, {
        status: result.statusCode,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
          ...result.headers,
        },
      });
    } catch (err) {
      return Response.json(
        { jsonrpc: "2.0", error: { code: -32603, message: `Internal error: ${err.message}` }, id: null },
        { status: 500, headers: { "Access-Control-Allow-Origin": "*" } }
      );
    }
  }

  return new Response("Method Not Allowed", { status: 405 });
};

export const config = {
  path: ["/mcp", "/health", "/.netlify/functions/mcp"],
};
