# Mergercast AI Inference Gateway — governed pilot

**SRAI:** SR-1266 · **Baseline:** OmniRoute release/v3.8.56, commit
`f45298f84355b00dd6d62a5f5e56b5e1ca5afdb6` · **Pilot:** v0.1.0

This optional loopback service sits in front of an unmodified OmniRoute server.
It uses the existing routing engine instead of forking its internals. Applications
send a Lemonade/Supabase user access token and choose a Mergercast tier. The
gateway verifies the session against Supabase Auth, maps the verified UUID to a
customer, checks the customer's approved route and ledger, and forwards a
restricted JSON text request to OmniRoute with a server-held inference key.
The original release branch is not modified by this pilot.

```text
App with Supabase access token
        |
        v
127.0.0.1:20129  Mergercast policy gateway
 |              Identity / tenant policy / SQLite admission ledger
 |
 v
127.0.0.1:20128  OmniRoute (native model, key, connection and cost policies)
        |
        v
Approved provider(s) or local Ollama
```

## Routes and default posture

The checked-in example is intentionally **all disabled**, contains no valid
customer IDs or live keys, and allows **no paid routes**. It has no fallback
to a more expensive tier. An administrator explicitly approves the actual
models and provider connection UUIDs before enabling a route.

| Alias  | Approved upstream route                                                             | Default  |
| ------ | ----------------------------------------------------------------------------------- | -------- |
| free   | `auto/coding:free`, restricted model and connection set; strict zero-cost filtering | Disabled |
| local  | One explicit approved `ollama/<model>` backed by a truly local Ollama connection    | Disabled |
| bronze | Explicit low-cost model or reviewed named combo                                     | Disabled |
| silver | Explicit balanced model or reviewed named combo                                     | Disabled |
| gold   | Explicit premium model or reviewed named combo                                      | Disabled |

The local gateway validates the route registry and generates a native key
policy plan. **It cannot discover or certify the actual provider connection
configuration, current free quotas, terms, or downstream prices.** The
operator must check those and apply and verify OmniRoute's policies before
marking a route verified. Keep the free target narrow. Do not use the ordinary
`auto` or `auto/thrifty` for zero-spend work. Do not configure consumer web
sessions or restricted providers for commercial usage without permission.

## 1. Start the pinned OmniRoute baseline (Windows WSL / Linux)

Use Node.js 24 and a persistent data directory. Follow the upstream
[setup guide](../../docs/guides/SETUP_GUIDE.md) or
[headless deployment notes](../vps/README.md), taking care to use the
actual pinned v3.8.56 release checkout, not the older version in the VPS
example. The package distribution is separate from the fork; installing it
does not install the Mergercast policy gateway.

Keep OmniRoute bound to loopback and require API keys for inference
(`REQUIRE_API_KEY=true`). Before connecting any providers, set a strong
admin password and encryption key. Verify an anonymous POST request to
`/v1/chat/completions` is rejected with 401 (a models-list rejection alone
does not prove inference auth is enabled). Never expose the upstream
dashboard or raw inference port to the internet.

## 2. Prepare the branch and private configuration

From the fork checkout:

```bash
git switch feat/mergercast-gateway
cd contrib/mergercast
npm ci --ignore-scripts
npm test
mkdir -p "$HOME/.mergercast-gateway"
chmod 700 "$HOME/.mergercast-gateway"
cp policy.example.json "$HOME/.mergercast-gateway/policy.json"
cp .env.example "$HOME/.mergercast-gateway/gateway.env"
chmod 600 "$HOME/.mergercast-gateway/"{policy.json,gateway.env}
```

Edit the private policy and environment files, outside the repo. The
`LEMONADE_SUPABASE_URL` is the HTTPS Supabase project origin, and
`LEMONADE_SUPABASE_PUBLISHABLE_KEY` is ONLY its publishable or legacy anon
key. No service role, client secret, user's password or access token belongs
in a committed file. The policy uses UUIDs of verified users in that same
Auth project instead of email addresses or caller-supplied tenant claims.
Allowed identities are Google and LinkedIn OIDC; unknown UUIDs and
unconfirmed/anonymous identities are refused. It expects an existing
Lemonade sign-in to issue a Supabase access token, not an arbitrary OAuth
provider token. No new sign-in page or callback is added to this pilot.

Set both `MERGERCAST_POLICY_PATH` and `MERGERCAST_LEDGER_PATH` to absolute
private paths (the latter is a persistent SQLite file); the environment
template documents all other inputs. Do not publish real connection IDs,
subjects or route secrets in this public fork.

## 3. Review and provision OmniRoute native policies

For each tenant and tier create its own **inference-only** key in OmniRoute.
Use the actual upstream provider connection UUIDs and explicit provider/model
IDs in `approvedConnections` and `approvedModels` respectively. Populate
those lists before configuring a route (leave it disabled while setting up).
For a named paid combo, inspect its ordered members and each one's price and
connection; reject unauthorized fallback. Paid routes require both
`allowPaidRoutes: true` and a positive per-route daily USD budget. No paid
route should be enabled during the initial free/local pilot.

Generate a private dry-run plan (does not call any API or create keys):

```bash
npm run plan -- "$HOME/.mergercast-gateway/policy.json"
```

Apply the emitted patch for each route against the corresponding key in the
OmniRoute dashboard or management-authenticated `PATCH /api/keys/{id}`.
The payload is based on
[`updateKeyPermissionsSchema`](../../src/shared/validation/schemas/keys.ts).
It requests explicit model and connection access, cleared management scopes,
chat-only endpoint category, forced model, cache bypass, no undocumented
auto-resolution, and native daily USD caps for paid tiers. Do not put a
management credential into this service. Check each real key's permissions and
negative tests after patching; the dry-run is not confirmation of enforcement.
Use native key-specific token limits as an additional defense (see the
[API reference](../../docs/reference/API_REFERENCE.md)).

In OmniRoute, enable `freeAccessPolicy: "strict"` and the separate
`excludeTosAvoid: true` setting before enabling any free route. Confirm only
approved, living provider accounts with guaranteed no-billing limits and
fresh verified quota are eligible. See
[STRICT_ZERO_COST](../../docs/routing/STRICT_ZERO_COST.md). Free access is
conditional; empty candidate pools should fail rather than broaden.
Use only genuine local endpoints for Local and validate no upstream cloud
fallback is configured. Paid tiers additionally need provider-side spending
limits and operator authorization. Native USD budget enforcement may be based
on accumulated usage, not a precise maximum charge for an in-flight request.

Verify the upstream restrictions, then change `operatorVerified` and
`enabled` to true for that route and supply its unique inference key
through the matching `keyEnv` environment variable. The service refuses to
start if an enabled route lacks approvals, credentials or an applicable
budget. Restart the service after changing private policy. Do not reuse
keys between tenants or tiers.

## 4. Start the Mergercast pilot

From this contribution's directory:

```bash
node --env-file="$HOME/.mergercast-gateway/gateway.env" gateway.mjs
```

OpenAI-compatible pilot API base URL: `http://127.0.0.1:20129/v1`.

- `GET /healthz` reports only process readiness.
- `GET /v1/models` lists authorized tier aliases, not third-party model IDs.
- `GET /usage` returns the authenticated customer's token/request summary.
- `POST /v1/chat/completions` accepts text messages, an approved alias,
  optional temperature and max_tokens, and non-streaming requests only.

Pass a real access token retrieved by the calling application from its existing
Supabase session. Use only a synthetic nonsensitive test prompt initially:

```bash
curl --fail-with-body http://127.0.0.1:20129/v1/models \
  -H "Authorization: Bearer $LEMONADE_USER_ACCESS_TOKEN"
curl --fail-with-body http://127.0.0.1:20129/v1/chat/completions \
  -H "Authorization: Bearer $LEMONADE_USER_ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"free","messages":[{"role":"user","content":"Reply with OK"}],"max_tokens":16}'
curl --fail-with-body http://127.0.0.1:20129/usage \
  -H "Authorization: Bearer $LEMONADE_USER_ACCESS_TOKEN"
```

## 5. Accounting and governance

The local ledger tracks admitted requests and committed tokens by tenant
and UTC calendar month/day. A fixed, configurable conservative reservation
must fit before dispatch; transactions serialize concurrent admission.
Reported total usage replaces a reservation on a valid successful response.
Timeout, error, invalid usage, or a process crash leave the reservation
committed until the month resets. Reported usage larger than the reservation
is booked in full; subsequent admission can be refused. This is a conservative
admission mechanism, **not a guarantee that upstream token or dollar spend
cannot overshoot in-flight reservations**, especially when upstream retries,
uses hidden reasoning tokens, or returns incomplete accounting.
Any paid cap or invoice reconciliation must also be enforced/audited at the
upstream provider and OmniRoute. No prompt, response, Supabase bearer or key
is stored in the pilot ledger. OmniRoute/provider logging and retention are
separate; confirm their terms and data handling before real customer data.

The local database is not a substitute for a multi-node billing database or
customer invoice ledger. Do not run multiple replicas. Back up the persistent
SQLite DB using a safe stopped-server backup or a SQLite backup utility.
Do not reset it to restore quota.

## Verification and next gate

Focused tests use mock Supabase Auth and mock OmniRoute HTTP responses,
a real Node HTTP server and real SQLite transactions (including restart).
They exercise fail-closed authentication, tenant isolation, policy/credential
validation, native key-plan generation, route/stream/size rejection, daily
and monthly limits, concurrent reservations and uncertain upstream results.
Run them with `npm test` in this directory.

Production is **not approved or deployed**. Remaining gates: live Lemonade
OAuth session, native key policy application and negative checks, local or
zero-cost provider verification, usage reconciliation, security review,
authenticated TLS reverse proxy with rate limits and request timeouts,
backup/restore, and user acceptance. The service intentionally excludes
streaming, tools/function calling, embeddings, media, MCP management,
customer onboarding UI and multi-node deployment. Use the upstream UI for
administration and development. Run upstream full CI before considering
this contribution for a merge; preserve the fork-specific branch rather
than opening a PR to the upstream project.
