import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isAbsolute } from "node:path";
import { z } from "zod";

const tier = z.enum(["free", "local", "bronze", "silver", "gold"]);
const paidTiers = new Set(["bronze", "silver", "gold"]);
const credentialName = z.string().regex(/^MG_ROUTE_[A-Z0-9_]{1,80}$/);
const routeSchema = z.strictObject({
  tier,
  target: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[a-zA-Z0-9._:/-]+$/),
  enabled: z.boolean(),
  keyEnv: credentialName,
  operatorVerified: z.boolean(),
  approvedConnections: z.array(z.uuid()).max(100),
  approvedModels: z
    .array(
      z
        .string()
        .min(3)
        .max(200)
        .regex(/^[a-zA-Z0-9._:-]+\/[a-zA-Z0-9._:/-]+$/)
    )
    .max(100),
  dailyUsdLimit: z.number().positive().max(10000).optional(),
});
const policySchema = z.strictObject({
  version: z.literal(1),
  allowPaidRoutes: z.boolean(),
  reservationTokens: z.number().int().min(1024).max(1000000),
  maxOutputTokens: z.number().int().min(1).max(16384),
  maxInputBytes: z.number().int().min(100).max(65536),
  tenants: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
        subjects: z.array(z.uuid()).min(1).max(100),
        monthlyTokens: z.number().int().min(1).max(1000000000),
        dailyRequests: z.number().int().min(1).max(100000),
        routes: z.array(routeSchema).max(5),
      })
    )
    .min(1)
    .max(1000),
});
const messageSchema = z.strictObject({
  role: z.enum(["user", "assistant", "system"]),
  content: z.string().min(1).max(65536),
});
const requestSchema = z.strictObject({
  model: tier,
  messages: z.array(messageSchema).min(1).max(64),
  max_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  stream: z.literal(false).optional(),
});
const userSchema = z.object({
  id: z.uuid(),
  role: z.literal("authenticated"),
  is_anonymous: z.literal(false).optional(),
  email_confirmed_at: z.string().min(1),
  identities: z.array(z.object({ provider: z.string() })).min(1),
});
const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        message: z.object({ role: z.literal("assistant"), content: z.string() }),
        finish_reason: z.string().nullable(),
      })
    )
    .min(1)
    .max(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().max(1000000000),
      completion_tokens: z.number().int().nonnegative().max(1000000000),
      total_tokens: z.number().int().positive().max(2000000000),
    })
    .refine((u) => u.total_tokens >= u.prompt_tokens + u.completion_tokens),
});

class GatewayError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code) {
  throw new GatewayError(status, code);
}

function validateApprovedRoute(route, policy) {
  if (!route.approvedConnections.length || !route.approvedModels.length)
    throw new Error("route requires approved connection IDs and model IDs");
  if (
    new Set(route.approvedConnections).size !== route.approvedConnections.length ||
    new Set(route.approvedModels).size !== route.approvedModels.length
  )
    throw new Error("duplicate approval entries");
  if (paidTiers.has(route.tier)) {
    if (!policy.allowPaidRoutes) throw new Error("paid route disabled");
    if (!route.dailyUsdLimit) throw new Error("paid route requires native daily USD budget");
    if (/^auto(?:[/:]|$)/.test(route.target))
      throw new Error("paid route must use approved explicit target");
    if (route.target.includes("/") && !route.approvedModels.includes(route.target))
      throw new Error("direct target not approved");
  } else if (route.dailyUsdLimit !== undefined)
    throw new Error("free and local routes do not permit paid budget");
  // The operator must separately enable upstream strict zero-cost filtering.
  if (route.tier === "free" && route.target !== "auto/coding:free")
    throw new Error("unsupported free target");
  if (
    route.tier === "local" &&
    (!route.target.startsWith("ollama/") ||
      route.approvedModels.length !== 1 ||
      route.approvedModels[0] !== route.target)
  ) {
    throw new Error("local target must be one explicit approved Ollama model");
  }
}

// This is a dry-run plan only; never receives or returns API key secrets.
export function buildKeyPlan(raw) {
  const policy = policySchema.parse(raw);
  return policy.tenants.flatMap((tenant) =>
    tenant.routes
      .filter((route) => route.approvedConnections.length || route.approvedModels.length)
      .map((route) => {
        validateApprovedRoute(route, policy);
        return {
          tenant: tenant.id,
          tier: route.tier,
          keyEnvironmentVariable: route.keyEnv,
          patch: {
            name: "MG-" + tenant.id + "-" + route.tier,
            modelAccessMode: "restricted",
            allowedModels: route.approvedModels,
            blockedModels: [],
            connectionAccessMode: "restricted",
            allowedConnections: route.approvedConnections,
            preferredConnections: [],
            allowedCombos:
              route.tier === "free" || route.target.includes("/") ? [] : [route.target],
            forcedModel: route.target,
            allowAutoCombos: route.tier === "free",
            allowedEndpoints: ["chat"],
            scopes: [],
            autoResolve: false,
            allowCcDiscoveryAliases: false,
            chaosModeEnabled: false,
            cacheDefaultMode: "bypass",
            ...(paidTiers.has(route.tier)
              ? {
                  usageLimitEnabled: true,
                  dailyUsageLimitUsd: route.dailyUsdLimit,
                }
              : {}),
          },
        };
      })
  );
}

export function compilePolicy(raw, env) {
  const policy = policySchema.parse(raw);
  const ids = new Set(),
    subjects = new Map(),
    names = new Set(),
    keys = new Set();
  if (policy.reservationTokens < policy.maxOutputTokens + policy.maxInputBytes) {
    throw new Error("reservationTokens must cover maxInputBytes and maxOutputTokens");
  }
  for (const tenant of policy.tenants) {
    if (ids.has(tenant.id)) throw new Error("duplicate tenant");
    ids.add(tenant.id);
    if (tenant.monthlyTokens < policy.reservationTokens)
      throw new Error("monthly limit below reservation");
    tenant.routeMap = new Map();
    const seenTiers = new Set();
    for (const subject of tenant.subjects) {
      if (subjects.has(subject)) throw new Error("duplicate subject");
      subjects.set(subject, tenant);
    }
    for (const route of tenant.routes) {
      if (seenTiers.has(route.tier)) throw new Error("duplicate route tier");
      seenTiers.add(route.tier);
      if (!route.enabled) continue;
      if (!route.operatorVerified) throw new Error("enabled route requires operator verification");
      validateApprovedRoute(route, policy);
      const key = env[route.keyEnv];
      if (typeof key !== "string" || key.length < 20 || /[\s\r\n]/.test(key))
        throw new Error("missing or invalid route key");
      if (names.has(route.keyEnv) || keys.has(key))
        throw new Error("route credentials must be distinct across tenants and tiers");
      names.add(route.keyEnv);
      keys.add(key);
      tenant.routeMap.set(route.tier, { target: route.target, key });
    }
  }
  return { policy, subjects };
}

export function openLedger(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, tier TEXT NOT NULL,
      day TEXT NOT NULL, month TEXT NOT NULL, reserved INTEGER NOT NULL,
      actual INTEGER, state TEXT NOT NULL CHECK(state IN ('reserved','complete','uncertain'))
    );
    CREATE INDEX IF NOT EXISTS requests_period ON requests(tenant, month, day);`);
  const sum = db.prepare(
    "SELECT coalesce(sum(coalesce(actual,reserved)),0) AS tokens, count(*) AS requests FROM requests WHERE tenant=? AND month=?"
  );
  const daily = db.prepare("SELECT count(*) AS n FROM requests WHERE tenant=? AND day=?");
  const insert = db.prepare(
    "INSERT INTO requests(id,tenant,tier,day,month,reserved,state) VALUES(?,?,?,?,?,?,'reserved')"
  );
  const finish = db.prepare(
    "UPDATE requests SET actual=?,state='complete' WHERE id=? AND state='reserved'"
  );
  const uncertain = db.prepare(
    "UPDATE requests SET state='uncertain' WHERE id=? AND state='reserved'"
  );
  const now = () => new Date().toISOString();
  function usage(tenant, instant = now()) {
    const { tokens, requests } = sum.get(tenant.id, instant.slice(0, 7));
    const dailyRequests = daily.get(tenant.id, instant.slice(0, 10)).n;
    return {
      month: instant.slice(0, 7),
      committedTokens: tokens,
      monthlyTokenLimit: tenant.monthlyTokens,
      remainingTokens: Math.max(0, tenant.monthlyTokens - tokens),
      monthlyRequests: requests,
      dailyRequests,
      dailyRequestLimit: tenant.dailyRequests,
    };
  }
  return {
    usage,
    reserve(tenant, model, amount) {
      const instant = now(),
        id = randomUUID();
      db.exec("BEGIN IMMEDIATE");
      try {
        const u = usage(tenant, instant);
        if (u.dailyRequests >= tenant.dailyRequests || u.remainingTokens < amount)
          fail(429, "budget_exhausted");
        insert.run(id, tenant.id, model, instant.slice(0, 10), instant.slice(0, 7), amount);
        db.exec("COMMIT");
        return id;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    complete(id, tokens) {
      finish.run(tokens, id);
    },
    uncertain(id) {
      uncertain.run(id);
    },
    close() {
      db.close();
    },
  };
}

function controlledOrigin(value, mode) {
  const u = new URL(value);
  if (u.username || u.password || u.pathname !== "/" || u.search || u.hash)
    throw new Error("invalid configured origin");
  if (mode === "supabase" && (u.protocol !== "https:" || !u.hostname.endsWith(".supabase.co")))
    throw new Error("expected HTTPS Supabase project origin");
  if (mode === "upstream" && (u.protocol !== "http:" || u.hostname !== "127.0.0.1"))
    throw new Error("OmniRoute must be a loopback HTTP origin");
  return u.origin;
}

function bearer(req) {
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
    req.headers.authorization || ""
  );
  if (!match || match[1].length > 8192) fail(401, "authentication_required");
  return match[1];
}

async function limitedJson(response, maxBytes) {
  if (!response.body) throw new Error("empty body");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("response too large");
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally {
    reader.releaseLock();
  }
}
async function readBody(req, maxBytes) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || ""))
    fail(415, "json_required");
  let size = 0;
  const chunks = [];
  // Keep the connection available to send a bounded error, even on early termination.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) fail(413, "request_too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    fail(400, "invalid_json");
  }
}
function send(res, status, value) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Connection: "close",
  });
  res.end(JSON.stringify(value));
}

function isPublishableKey(value) {
  if (typeof value !== "string" || value.length < 20 || /\s/.test(value)) return false;
  if (value.startsWith("sb_publishable_")) return true;
  // This decode only rejects secret/service-role configuration; authentication
  // always relies on the Supabase Auth server, never this unverified payload.
  try {
    return (
      JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString("utf8")).role === "anon"
    );
  } catch {
    return false;
  }
}
export function createGateway({
  compiled,
  ledger,
  supabaseOrigin,
  publishableKey,
  upstreamOrigin,
  fetchImpl = fetch,
}) {
  const authOrigin = controlledOrigin(supabaseOrigin, "supabase");
  const modelOrigin = controlledOrigin(upstreamOrigin, "upstream");
  if (!isPublishableKey(publishableKey)) {
    throw new Error("Supabase publishable or anon key required");
  }
  const { policy, subjects } = compiled;
  async function identity(req) {
    const token = bearer(req);
    let response;
    try {
      response = await fetchImpl(authOrigin + "/auth/v1/user", {
        headers: { apikey: publishableKey, Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(7500),
        cache: "no-store",
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        fail(401, "invalid_session");
      }
      if (!response.ok) {
        await response.body?.cancel();
        fail(503, "identity_unavailable");
      }
      const user = userSchema.safeParse(await limitedJson(response, 65536));
      if (
        !user.success ||
        !user.data.identities.some((i) => ["google", "linkedin_oidc"].includes(i.provider))
      )
        fail(403, "identity_not_approved");
      const tenant = subjects.get(user.data.id);
      if (!tenant) fail(403, "tenant_not_approved");
      return tenant;
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      fail(503, "identity_unavailable");
    }
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/healthz")
        return send(res, 200, { status: "ok", mode: "pilot" });
      const allowed =
        (req.method === "GET" && ["/v1/models", "/usage"].includes(req.url)) ||
        (req.method === "POST" && req.url === "/v1/chat/completions");
      if (!allowed) fail(404, "not_found");
      const tenant = await identity(req);
      if (req.url === "/usage") return send(res, 200, ledger.usage(tenant));
      if (req.url === "/v1/models")
        return send(res, 200, {
          object: "list",
          data: [...tenant.routeMap.keys()].map((id) => ({
            id,
            object: "model",
            owned_by: "mergercast",
            created: 0,
          })),
        });
      const parsed = requestSchema.safeParse(await readBody(req, policy.maxInputBytes));
      if (!parsed.success) fail(400, "invalid_request");
      const body = parsed.data;
      const route = tenant.routeMap.get(body.model);
      if (!route) fail(403, "route_not_approved");
      const maxTokens = body.max_tokens ?? policy.maxOutputTokens;
      if (maxTokens > policy.maxOutputTokens) fail(400, "output_limit_exceeded");
      const id = ledger.reserve(tenant, body.model, policy.reservationTokens);
      try {
        const upstream = await fetchImpl(modelOrigin + "/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: "Bearer " + route.key, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: route.target,
            messages: body.messages,
            stream: false,
            max_tokens: maxTokens,
            ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(90000),
          cache: "no-store",
        });
        if (!upstream.ok) {
          await upstream.body?.cancel();
          fail(upstream.status === 429 ? 429 : 502, "upstream_rejected");
        }
        const result = completionSchema.safeParse(await limitedJson(upstream, 1024 * 1024));
        if (!result.success) fail(502, "unverified_upstream_usage_or_response");
        ledger.complete(id, result.data.usage.total_tokens);
        return send(res, 200, {
          id: "chatcmpl-" + id,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: result.data.choices,
          usage: result.data.usage,
        });
      } catch (e) {
        ledger.uncertain(id);
        if (e instanceof GatewayError) throw e;
        fail(502, "upstream_unavailable");
      }
    } catch (e) {
      if (res.headersSent) return res.destroy();
      return send(res, e instanceof GatewayError ? e.status : 500, {
        error: {
          message: e instanceof GatewayError ? e.code : "internal_error",
          type: "gateway_error",
        },
      });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 40;
  return server;
}

function main() {
  process.umask(0o077);
  const env = process.env;
  if (
    !env.MERGERCAST_POLICY_PATH ||
    !env.MERGERCAST_LEDGER_PATH ||
    !isAbsolute(env.MERGERCAST_POLICY_PATH) ||
    !isAbsolute(env.MERGERCAST_LEDGER_PATH)
  ) {
    throw new Error("Absolute private policy and persistent ledger paths required");
  }
  const compiled = compilePolicy(JSON.parse(readFileSync(env.MERGERCAST_POLICY_PATH, "utf8")), env);
  const ledger = openLedger(env.MERGERCAST_LEDGER_PATH);
  const server = createGateway({
    compiled,
    ledger,
    supabaseOrigin: env.LEMONADE_SUPABASE_URL,
    publishableKey: env.LEMONADE_SUPABASE_PUBLISHABLE_KEY,
    upstreamOrigin: env.MERGERCAST_OMNIROUTE_ORIGIN || "http://127.0.0.1:20128",
  });
  const rawPort = env.MERGERCAST_GATEWAY_PORT ?? "20129";
  const port = z.coerce.number().int().min(1024).max(65535).parse(rawPort);
  server.listen(port, "127.0.0.1", () =>
    console.log("Mergercast pilot listening on loopback port " + port)
  );
  for (const sig of ["SIGINT", "SIGTERM"])
    process.once(sig, () => server.close(() => ledger.close()));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    console.error(
      "Gateway startup failed. Check private policy, credentials and ledger configuration."
    );
    process.exitCode = 1;
  }
}
