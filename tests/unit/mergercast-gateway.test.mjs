import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildKeyPlan,
  compilePolicy,
  createGateway,
  openLedger,
} from "../../contrib/mergercast/gateway.mjs";

const subjectA = "00000000-0000-4000-8000-000000000001";
const subjectB = "00000000-0000-4000-8000-000000000002";
const subjectOther = "00000000-0000-4000-8000-000000000003";
const keyA = "test-a-inference-key-only";
const keyB = "test-b-inference-key-only";
const env = { MG_ROUTE_A_FREE: keyA, MG_ROUTE_B_LOCAL: keyB };
function fixture() {
  return {
    version: 1,
    allowPaidRoutes: false,
    reservationTokens: 2000,
    maxInputBytes: 1024,
    maxOutputTokens: 100,
    tenants: [
      {
        id: "alpha",
        subjects: [subjectA],
        monthlyTokens: 4000,
        dailyRequests: 3,
        routes: [
          {
            tier: "free",
            enabled: true,
            operatorVerified: true,
            target: "auto/coding:free",
            keyEnv: "MG_ROUTE_A_FREE",
            approvedConnections: [subjectA],
            approvedModels: ["groq/test-model"],
          },
        ],
      },
      {
        id: "beta",
        subjects: [subjectB],
        monthlyTokens: 4000,
        dailyRequests: 3,
        routes: [
          {
            tier: "local",
            enabled: true,
            operatorVerified: true,
            target: "ollama/test-model",
            keyEnv: "MG_ROUTE_B_LOCAL",
            approvedConnections: [subjectB],
            approvedModels: ["ollama/test-model"],
          },
        ],
      },
    ],
  };
}
const token = (who) => "header." + who + ".signature";
const detail = (id, overrides = {}) => ({
  id,
  role: "authenticated",
  is_anonymous: false,
  email_confirmed_at: "2026-01-01",
  identities: [{ provider: "google" }],
  ...overrides,
});
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const completion = () => ({
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
});

async function harness(t, { raw = fixture(), upstream = () => json(completion()), auth } = {}) {
  const ledger = openLedger(":memory:");
  const seen = [];
  const server = createGateway({
    compiled: compilePolicy(raw, env),
    ledger,
    supabaseOrigin: "https://test.supabase.co",
    publishableKey: "sb_publishable_test_key_value",
    upstreamOrigin: "http://127.0.0.1:20128",
    fetchImpl: async (url, options) => {
      if (url === "https://test.supabase.co/auth/v1/user") {
        assert.equal(options.headers.apikey, "sb_publishable_test_key_value");
        const who = options.headers.Authorization.split(".")[1];
        if (auth) return auth(who);
        return who === "a"
          ? json(detail(subjectA))
          : who === "b"
            ? json(detail(subjectB))
            : who === "other"
              ? json(detail(subjectOther))
              : json({}, 401);
      }
      assert.equal(url, "http://127.0.0.1:20128/v1/chat/completions");
      seen.push({ headers: options.headers, body: JSON.parse(options.body) });
      return upstream();
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const get = (path, who) =>
    fetch(base + path, { headers: who ? { Authorization: "Bearer " + token(who) } : {} });
  const chat = (model, who = "a", extra = {}) =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token(who),
        "Content-Type": "application/json",
        "X-Route-Model": "unapproved",
      },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "test" }], ...extra }),
    });
  return { seen, get, chat };
}

test("policy rejects duplicates, missing credentials, unverified and paid routes", () => {
  const a = fixture();
  a.tenants[1].subjects = [subjectA];
  assert.throws(() => compilePolicy(a, env), /duplicate subject/);
  const b = fixture();
  b.tenants[0].routes[0].operatorVerified = false;
  assert.throws(() => compilePolicy(b, env), /verification/);
  const c = fixture();
  c.tenants[0].routes[0].tier = "gold";
  assert.throws(() => compilePolicy(c, env), /paid route disabled/);
  const d = fixture();
  d.tenants[0].routes[0].target = "auto/thrifty";
  assert.throws(() => compilePolicy(d, env), /unsupported free target/);
  assert.throws(() => compilePolicy(fixture(), {}), /route key/);
  assert.throws(() => compilePolicy(fixture(), { ...env, MG_ROUTE_B_LOCAL: keyA }), /distinct/);
  const e = fixture();
  e.tenants[1].routes[0].target = "provider/cloud-model";
  assert.throws(() => compilePolicy(e, env), /Ollama/);
});

test("key plan emits restricted native patches without secrets", () => {
  const plan = buildKeyPlan(fixture());
  assert.equal(plan.length, 2);
  assert.deepEqual(plan[0].patch.allowedConnections, [subjectA]);
  assert.deepEqual(plan[0].patch.allowedModels, ["groq/test-model"]);
  assert.equal(plan[0].patch.connectionAccessMode, "restricted");
  assert.deepEqual(plan[0].patch.scopes, []);
  assert.equal(plan[0].patch.allowAutoCombos, true);
  assert.equal(plan[1].patch.allowAutoCombos, false);
  assert.deepEqual(plan[1].patch.allowedEndpoints, ["chat"]);
  assert(!JSON.stringify(plan).includes(keyA));
});
test("paid route requires explicit approval, known target and a native USD cap", () => {
  const raw = fixture();
  raw.allowPaidRoutes = true;
  const route = raw.tenants[0].routes[0];
  route.tier = "gold";
  route.target = "groq/test-model";
  assert.throws(() => compilePolicy(raw, env), /USD budget/);
  route.dailyUsdLimit = 1;
  const plan = buildKeyPlan(raw);
  assert.equal(plan[0].patch.dailyUsageLimitUsd, 1);
  assert.equal(plan[0].patch.usageLimitEnabled, true);
  assert.equal(plan[0].patch.allowAutoCombos, false);
  compilePolicy(raw, env);
});
test("authentication and approved tenant membership fail closed", async (t) => {
  const h = await harness(t);
  assert.equal((await h.get("/healthz")).status, 200);
  assert.equal((await h.get("/v1/models")).status, 401);
  assert.equal((await h.get("/v1/models", "invalid")).status, 401);
  assert.equal((await h.get("/v1/models", "other")).status, 403);
  assert.equal((await h.get("/api/keys", "a")).status, 404);
  assert.equal(h.seen.length, 0);
});

test("anonymous and non-approved social identities fail closed", async (t) => {
  const h = await harness(t, {
    auth: (who) =>
      json(
        detail(
          subjectA,
          who === "anon" ? { is_anonymous: true } : { identities: [{ provider: "email" }] }
        )
      ),
  });
  assert.equal((await h.get("/usage", "anon")).status, 403);
  assert.equal((await h.get("/usage", "email")).status, 403);
});
test("identity service outage does not route", async (t) => {
  const h = await harness(t, { auth: () => json({}, 503) });
  assert.equal((await h.chat("free")).status, 503);
  assert.equal(h.seen.length, 0);
});
test("tenant-scoped catalog and accounting; never forwards caller credentials or route headers", async (t) => {
  const h = await harness(t);
  assert.deepEqual(
    (await (await h.get("/v1/models", "a")).json()).data.map((x) => x.id),
    ["free"]
  );
  assert.deepEqual(
    (await (await h.get("/v1/models", "b")).json()).data.map((x) => x.id),
    ["local"]
  );
  assert.equal((await h.chat("local", "a")).status, 403);
  assert.equal((await h.chat("gold", "a")).status, 403);
  const a = await h.chat("free");
  assert.equal(a.status, 200);
  assert.equal((await a.json()).model, "free");
  assert.equal(h.seen[0].body.model, "auto/coding:free");
  assert.deepEqual(h.seen[0].headers, {
    Authorization: "Bearer " + keyA,
    "Content-Type": "application/json",
  });
  assert.equal((await (await h.get("/usage", "a")).json()).committedTokens, 30);
  assert.equal((await (await h.get("/usage", "b")).json()).committedTokens, 0);
  assert.equal((await h.chat("local", "b")).status, 200);
  assert.equal(h.seen[1].headers.Authorization, "Bearer " + keyB);
});
test("rejects unapproved fields, streaming, oversized inputs and output caps before dispatch", async (t) => {
  const h = await harness(t);
  assert.equal((await h.chat("free", "a", { stream: true })).status, 400);
  assert.equal((await h.chat("free", "a", { max_tokens: 101 })).status, 400);
  assert.equal((await h.chat("free", "a", { user: subjectB })).status, 400);
  assert.equal(
    (await h.chat("free", "a", { messages: [{ role: "user", content: "x".repeat(2000) }] })).status,
    413
  );
  assert.equal(h.seen.length, 0);
});
test("daily count is enforced independently of token headroom", async (t) => {
  const raw = fixture();
  raw.tenants[0].dailyRequests = 1;
  const h = await harness(t, { raw });
  assert.equal((await h.chat("free")).status, 200);
  assert.equal((await h.chat("free")).status, 429);
  assert.equal(h.seen.length, 1);
});
test("concurrent calls reserve atomically; no over-admission", async (t) => {
  const raw = fixture();
  raw.tenants[0].monthlyTokens = 2000;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = await harness(t, {
    raw,
    upstream: async () => {
      await gate;
      return json(completion());
    },
  });
  const first = h.chat("free");
  for (let n = 0; !h.seen.length && n < 100; n++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.seen.length, 1);
  const second = await h.chat("free");
  release();
  assert.equal(second.status, 429);
  assert.equal((await first).status, 200);
  assert.equal(h.seen.length, 1);
});
test("unknown upstream outcome retains reservation; refuses further spend", async (t) => {
  const raw = fixture();
  raw.tenants[0].monthlyTokens = 2000;
  const h = await harness(t, { raw, upstream: () => json({ choices: completion().choices }) });
  assert.equal((await h.chat("free")).status, 502);
  assert.equal((await (await h.get("/usage", "a")).json()).committedTokens, 2000);
  assert.equal((await h.chat("free")).status, 429);
  assert.equal(h.seen.length, 1);
});
test("usage overrun is booked in full, then subsequent requests are refused", async (t) => {
  const raw = fixture();
  raw.tenants[0].monthlyTokens = 2000;
  const h = await harness(t, {
    raw,
    upstream: () =>
      json({
        ...completion(),
        usage: { prompt_tokens: 2500, completion_tokens: 20, total_tokens: 2520 },
      }),
  });
  assert.equal((await h.chat("free")).status, 200);
  assert.equal((await (await h.get("/usage", "a")).json()).remainingTokens, 0);
  assert.equal((await h.chat("free")).status, 429);
});
test("ledger reservations survive process restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "mg-ledger-"));
  const filename = join(dir, "test.sqlite");
  const tenant = fixture().tenants[0];
  try {
    const first = openLedger(filename);
    const id = first.reserve(tenant, "free", 2000);
    first.uncertain(id);
    first.close();
    const second = openLedger(filename);
    assert.equal(second.usage(tenant).committedTokens, 2000);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("rejects service-role keys and non-loopback upstream at construction", () => {
  const ledger = openLedger(":memory:");
  const common = {
    compiled: compilePolicy(fixture(), env),
    ledger,
    supabaseOrigin: "https://test.supabase.co",
    upstreamOrigin: "http://127.0.0.1:20128",
  };
  try {
    const role = Buffer.from(JSON.stringify({ role: "service_role" })).toString("base64url");
    assert.throws(
      () => createGateway({ ...common, publishableKey: "header." + role + ".signature" }),
      /publishable/
    );
    assert.throws(
      () => createGateway({ ...common, publishableKey: "sb_secret_fake_value_here" }),
      /publishable/
    );
    assert.throws(
      () =>
        createGateway({
          ...common,
          publishableKey: "sb_publishable_test_key_value",
          upstreamOrigin: "https://unapproved.example",
        }),
      /loopback/
    );
  } finally {
    ledger.close();
  }
});
