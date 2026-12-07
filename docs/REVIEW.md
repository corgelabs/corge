# Corge SDK (`@corgelabs/corge`) — Universal Code Review Template

Run a full architectural, distributed-systems, security, performance, resilience, portability, packaging, and DX review of the standalone **Corge SDK & CLI repository** at the current workspace directory.

> [!IMPORTANT]
> **SCOPE & READ-ONLY RULES**
> - **Scope**: Review **only** the `corgelabs/corge` repository:
>   - Runtime entrypoint & configuration: `src/index.ts`, `src/config.ts`
>   - Runtime domains:
>     - Flat top-level domains: `src/<domain>/**` (e.g. `ai`, `attachments`, `auth`, `chat`, `code`, `db`, `emails`, `files`, `payments`, `router`, `tasks`, `utils`, `webhooks`, and any future flat domains)
>     - Blessed 2-level umbrella namespace: `src/cloud/**` (`src/cloud/{index,service}.ts` composing flat leaf sub-domains `src/cloud/<primitive>/**`, such as `db`, `push`, `tasks`)
>   - CLI tooling: `bin/corge.ts` and `src/cli/**`
>   - Base infrastructure templates: `infra/{firestore.base.rules,storage.base.rules,firestore.base.indexes.json}`
>   - Tests: `tests/**`
>   - Manifests and CI: `package.json`, `tsconfig*.json`, `.github/workflows/publish.yml`
>   - Public docs: `README.md`, `docs/SPEC.md`
>
>   External consumer apps are **out of scope**. Verify that the SDK maintains **zero coupling** to any consumer project: no consumer business logic, no consumer-specific tokens or event names, no machine-local paths, no hardcoded GCP project or service-account IDs, and no consumer path aliases.
> - **Read-only**: **DO NOT change, refactor, or fix any source, CLI, infra, config, test, or existing doc file.** Do not commit, push, publish, or deploy. Do not run `npm test` or `corge test` (they bundle a consumer app and call live cloud services). Running all offline unit/contract test scripts (`test:*` scripts in `package.json`) is allowed and required.
> - **Output**: Your **only** file write is the report at **`docs/code-reviews/<YYYY-MM-DD_HH-MM>.md`**. Use the current local date and time in the filename (e.g. `docs/code-reviews/2026-01-15_09-30.md`).

---

## Step 1: Read the Source-of-Truth Files

1. `docs/SPEC.md` — architectural vision, 4-tier visibility model, domain topology, public `Corge` surface map (§3.1), `corge.internals.*` map (§3.2), `CORGE_ROUTE_DEFAULTS` (§3.3), in-memory registries & caches (§3.4), and per-module contracts.
2. `README.md` — the public promise of the SDK, quickstart DX, and CLI overview.
3. Prior reports in `docs/code-reviews/*.md` (when present) — verify which prior `P0`–`P3` findings are fixed, still open, regressed, or obsolete, and resolve any contradictions between earlier passes.
4. `src/index.ts` and `src/config.ts` — `Corge` composition, singleton & `useCorge()` / `AsyncLocalStorage` propagation, `corge.internals`, `corge.types`, `corge.schemas`, `corge.define`, `CORGE_CONFIG`, `defineConfig()`, `AppBindings`, `DbRole`, `DbAction`, and top-level augmentable registry interfaces (`Register`, `CloudDbRegistry`, etc.).
5. `package.json`, `tsconfig.base.json`, `tsconfig.build.json`, `tsconfig.json`, `.github/workflows/publish.yml` — npm `exports`, `files`, `bin`, `engines`, `.d.ts` + `declarationMap` (`emitDeclarationOnly`), ESM bundling, dependency classification, and release pipeline gates.
6. `bin/corge.ts`, `src/cli/*`, `infra/*` — CLI lifecycle (`dev`, `build`, `deploy`, `test`, `check`, `init`, `link`, `unlink`, `env`), GCP provisioning, and base rules/indexes merging.

---

## Step 2: Run Non-Destructive Automated Checks

Run these from the repository root and paste their exact outputs into the report.

```bash
# 0. Baseline: commit, branch, version, clean tree
git rev-parse HEAD && git branch --show-current && node -p "require('./package.json').version" && git status --porcelain

# 1. File tree + topology check (expected: ONLY blessed src/cloud/<primitive> sub-domains at mindepth 2; empty at mindepth 3)
find src bin infra tests -type f | sort
find src -mindepth 2 -type d | sort
find src -mindepth 3 -type d | sort

# 2. Cross-domain encapsulation: outside a domain, imports must target '../<domain>' (its index.ts), never deep files
grep -rnE "from ['\"](\.\./[a-z-]+/|@corge/|@corgelabs/corge/)" src/ bin/ || true

# 3. Standalone portability: no consumer aliases, machine-local paths, or hardcoded GCP projects/service accounts
grep -rnE "from ['\"]@(config|routes|services|utils|app-entry)" src/ bin/ || true
grep -rnE "/Users/|/home/[a-z]+/|[0-9]{10,}-compute@|@[a-z0-9-]+\.iam\.gserviceaccount\.com|projects/[a-z][a-z0-9-]{4,}/" src/ bin/ infra/ || true

# 4. Runtime (non-type) imports of the root barrel from inside domains (circular ESM init / TDZ risk)
grep -rnE "^import \{[^}]*\} from ['\"]\.\./(\.\./)?index['\"]" src/ | grep -v "import type" || true

# 5. CLI code leaking into the runtime bundle (cold-start risk: esbuild, child_process, fs spawners)
grep -nE "from ['\"]\./cli" src/index.ts || true
grep -nE "^import" src/cli/*.ts | grep -E "esbuild|child_process|node:fs" || true

# 6. Code LOC breakdown (tokei 4-bucket metrics) + 500 LOC hard cap (> 500 = P1, 451–500 = P2 watchlist)
tokei -t "TypeScript,JavaScript" -e node_modules -e dist -e .corge src bin tests
tokei -t "TypeScript,JavaScript" -e node_modules -e dist -e .corge src bin
tokei -t "TypeScript,JavaScript" -e node_modules -e dist -e .corge tests
find src bin tests -name '*.ts' -exec wc -l {} + | sort -nr

# 7. Strict type check + production SDK/CLI build + npm tarball dry run + all offline test:* scripts
npm run check && npm run build && npm pack --dry-run
for s in $(node -p "Object.keys(require('./package.json').scripts || {}).filter(k => k.startsWith('test:')).join(' ')"); do npm run "$s"; done
```

---

## Step 3: Audit Across 8 Pillars

### Pillar 1: SDK Vision, Domain Topology & 4-Tier Visibility

**Domain topology fundamentals.** Corge is organized around flat, self-contained runtime domains with one explicit umbrella exception:
- **Flat leaf domains (`src/<domain>/`)**: every top-level runtime domain (`ai`, `attachments`, `auth`, `chat`, `code`, `db`, `emails`, `files`, `payments`, `router`, `tasks`, `utils`, `webhooks`, etc.) is a single flat directory with **zero** nested subfolders.
- **Blessed 2-level umbrella namespace (`src/cloud/`)**: `src/cloud/{index,service}.ts` composes flat leaf sub-domains (`src/cloud/<primitive>/`, such as `db`, `push`, `tasks`). No nested directories may exist outside `src/cloud/*` at `mindepth 2`, and **zero** directories may exist at `mindepth 3` anywhere under `src/`.
- **Non-domain modules**: `src/index.ts`, `src/config.ts`, and `src/cli/**` (CLI tooling does not require a barrel).

Inside every leaf domain (all files `<= 500 LOC`):
- **`index.ts` (required)**: the domain's sole public boundary. Re-exports `<Domain>Service`, `define*` builders, public schemas/types, and built-in route maps. Cross-domain imports target sibling barrels only (`'../<domain>'` or `'../../<domain>'`).
- **`schema.ts` (required)**: Zod schemas, static types, `define*` builders, and static defaults only. **No runtime helper functions or import-time global/config mutations.**
- **`service.ts` (required)**: the `<Domain>Service` facade holding `readonly #corge: Corge`.
- **`routes.ts` (optional)**: built-in HTTP, workflow, SSE, OpenAI, MCP, and webhook route handlers. Handlers destructure `{ corge }` from execution context rather than closing over the module-level `corge` singleton.
- **`utils.ts` (optional)**: pure, stateless helpers that never depend on `this.#corge`.
- **Flat sibling sub-engines** (e.g. `auth/{session,oidc,recovery}.ts`, `chat/{context,stream}.ts`, `tasks/{steps,worker,watcher}.ts`, `payments/billing.ts`, `router/guard.ts`, `code/{dts,sandbox}.ts`): composed by `service.ts` and **never** exported from `<domain>/index.ts`.

Also confirm:
- zero circular factory callbacks or runtime `../index` imports (use `import type { Corge }` + `this.#corge.withState(...)`)
- zero legacy wrappers, deprecated aliases, or backward-compatibility shims
- zero process-global mutations on import (e.g. `EventEmitter.defaultMaxListeners`)

**4-tier visibility model:**
1. **Public (`corge.<domain>.*`, `corge.cloud.<primitive>.*`, `corge.define.*`)**: arrow methods with **explicit return types** (prevents TS7022 circular inference).
2. **Internal (`corge.internals.*`)**: hidden from public types via `Omit<*Service, 'internals'>` and exposed only through a non-enumerable prototype getter.
3. **Domain barrel exports**: consumed only by `src/index.ts` and sibling domain barrels.
4. **Domain-private**: `#private` members and internal sibling files invisible outside the domain.

**Ambient context (`AsyncLocalStorage`):**
- Services and sub-engines read `this.#corge.env`, `.userId`, `.role`, `.caller`, `.step` directly (never `process.env` directly when scoped bindings apply, and never manual `(env, userId, role, step)` parameter threading).
- Cross-domain calls route strictly through `this.#corge.<sibling>.*` or `this.#corge.internals.*` so scoped `useCorge()` instances remain isolated.

### Pillar 2: Distributed Systems Correctness & Anti-Patterns

**Epoch fencing.** Durable workflows (`src/tasks/*`) maintain monotonic `epoch`, `activeRunId`, and `lastHeartbeatAt` across every claim, checkpoint, heartbeat, yield, signal, error, cancel, and completion transition, throwing `StaleWorkerEpochError` immediately when superseded.

**Idempotency.** HTTP, workflow, email, payment, scheduled cloud-task, and outbound webhook mutations use deterministic **tenant-scoped** dedupe keys and atomic `runTransaction` leases (never non-transactional read-then-write races across instances):
- `_idempotency` (skipping cache writes/reads on `dryRun: true`)
- `_tasks` (`dedupeKey` includes `userId` and verifies ownership on hit)
- `email_log` and `payment_transaction` IDs derived deterministically from provider/caller keys
- `cloud_task` tenant-scoped `dedupeTaskId` + transactional duplicate-delivery protection on `executeTask` (`scheduled | hopping` → `running`)
- `webhook_delivery` transactional claim with lease expiry so dropped dispatches cannot deadlock retries

Verify billing and metering invariants closely:
- quota checks enforce active `subscriptionStatus` (unpaid/pending checkouts never unlock paid tiers)
- webhook reconciliation applies grants/upgrades only on paid/active events and clears `metricsUsed` without `{ merge: true }` resurrection
- overage meter ingestion is retry-safe / compensated on upstream failures

**Singleflight.** Request coalescing prevents stampedes. `'global'` scope executes in a neutral admin `AsyncLocalStorage` context — **NEVER** wrap caller-scoped operations (such as reading caller `fileRef`s or executing user mutations) in `{ scope: 'global' }`.

**Sagas.** Reverse-order compensations execute on failure or cancellation under the **resource/task owner's** identity (never the cancelling admin's):
- `allWithRollback`
- `FilesService.upload` and `FilesService.hardDelete` (rollback must never leave metadata pointing to a deleted storage blob)
- multi-step billing and subscription provisioning
- auth provisioning and recovery (never mutate metadata or burn single-use tokens before identity updates succeed)

**Cloud primitives (`src/cloud/*`):**
- SQL advisory locks (`corge.cloud.db.<alias>.advisoryLock`): verify 64-bit collision resistance (`hashtextextended` / 64-bit hash vs 32-bit `hashtext`), transaction scoping (`pg_advisory_xact_lock`), and clean release.
- Long-horizon scheduling (`corge.cloud.tasks`): verify hop-chaining math, `maxChainDepth` enforcement, cancellation, and atomic state transitions under at-least-once delivery.

**Firestore map hygiene.** Updates clearing dynamic map keys (`_tasks.steps`, `payment_usage.metricsUsed`) use `mergeFields` or full document replacement — never `{ merge: true }` which resurrects deleted keys.

**Retry classification.** Poison pills skip retries (`NonRetryableError`, `ZodError`, 4xx `HTTPException`); transient errors use bounded exponential backoff with jitter.

**Anti-patterns to flag:** N+1 RPCs, unbounded `Promise.all` bypassing `runChunked`, sticky in-memory state lacking Firestore sync/watermarks, event-loop-blocking synchronous CPU/I/O on hot paths, swallowed errors (especially checkpoint persistence, status patching, or erasure), un-awaited promises, and missing `AbortSignal` propagation.

### Pillar 3: Serverless Security, RBAC, Sandboxing, Webhooks, Cryptography & Data Hygiene

**Defense-in-depth RBAC (zero IDOR).** Enforce authorization at both layers:
- **Transport guards (`router/guard.ts`)**:
  - `auth: 'public' | 'user' | 'strict' | 'admin'` (`strict` awaits revocation sync when stale; root HTTP middleware never defaults unauthenticated requests to `'admin'`)
  - `authResolver`: pre-reads `rawBody` safely, rate-limits before expensive auth work, falls back cleanly on `null`, and prevents partial-header bypass
  - `guard: { checkFileRef, checkCollectionField, checkUserId, requireEmailVerified, custom }` fails closed when `userId` is empty
- **Data & service layer**:
  - `DbService` role × ownership matrix (`any` vs `own`, full relation coverage `1:1`/`1:N`/`N:1`/`M:N`, `docRef.create()` on caller-supplied `id` to prevent cross-tenant overwrite, strict write restrictions on system collections)
  - `FilesService.#assertAccess` on **every** public method (`upload`, `getSignedUploadUrl`, `getSignedDownloadUrl`, `download`, `get`, `delete`, `hardDelete`)
  - `AttachmentsService.scan` / `.process` enforcing `canAccessFile` before `{ bypassRbac: true }` reads
  - `EmailsService.getLog` / `listLogs` and `WebhooksService.listDeliveries` enforcing DB RBAC
  - ownership checks across `tasks`, `chat`, `cloud_task`, `payment_customer`, and `payment_usage`

**WASM sandbox & Code Mode (`src/code/*`):**
- Source normalization (`prepareSandboxSource`): audit multiline imports, imports/exports inside strings/comments, dynamic `import(...)`, and prototype/global escapes.
- Isolation & handle hygiene: capture and remove host bridge globals before guest code runs; verify QuickJS handle & `pendingDeferreds` disposal under timeout, OOM (`413`), and `AbortSignal` with zero unhandled rejections, zero leaked abort listeners, and cancelled in-flight host RPCs; enforce server-side `timeoutMs` ceiling (callers may only tighten, never raise) and isolate concurrency/rate limits.
- Host RPC capability bridge: verify strict role tiering, zero privilege escalation through `db.*` / `cloud.tasks.*` / `routes.*`, host-enforced `dryRun: true` (never overridable by guest code and enforced across mutating SDK primitives), and scoped `.d.ts` generation matching runtime capabilities.

**Scheduled task wake-up re-auth (`src/cloud/tasks/*`):**
- Re-verify caller account active status and re-resolve **live** role and scopes from authoritative identity state at execution time (never trust stale schedule-time `userRole` or skip checks for former admins).
- Enforce `isSafePublicUrl` and registered target origin binding on `kind: 'http'` tasks.

**MCP & AI agents:**
- MCP exposure is opt-in (`mcp: false` by default); dynamic `resolveCallerScopes` fails closed; admin-only tools are hidden from non-admin `tools/list`; custom-claim roles propagate accurately.
- `FORBIDDEN_TOOL_SCHEMA_KEYS` and `mcpStripFields` are stripped both from advertised schemas AND from runtime tool/MCP/Code Mode payloads.
- Built-in webhook and auth routes explicitly set `tool: false`; `CorgeHttpException` `extra` payloads never leak secrets or PII.

**Secrets, TLS & webhooks:**
- Every secret, API key, or webhook signature comparison uses `crypto.timingSafeEqual` on fixed-length digests via one canonical shared helper in `src/utils`.
- Replay tolerance (`webhookToleranceSeconds` / `toleranceSeconds`) is enforced across all inbound email, payment, and universal webhook verifiers.
- Production and dev/sandbox secrets are strictly isolated (never mounted together or fallen back across environments); SQL TLS defaults to verifying server certificates (`rejectUnauthorized: true` when CA/TLS required).
- Webhook DB/processing errors return retryable `5xx`, never masked as `401`.

**Tokens, OIDC & revocation:**
- CSPRNG OTPs/tokens stored only as SHA-256 hashes in `auth_tokens` with transactional TTL + attempt caps and enumeration-safe public endpoints.
- OIDC: RS256 JWK signature verification, **fail-closed** `aud` enforcement (reject when client IDs unconfigured), `iss`/`exp`/`nonce` checks, disabled-user rejection, verified-email requirement before linking, bounded JWK cache with refresh cooldown + `singleflight` anti-stampede.
- Account recovery never marks an unverified email as `emailVerified: true`.
- `_system/auth_revocations` watermarks evict cached tokens across instances; `auth: 'strict'` awaits stale sync.

**Input/output & network hardening:**
- Content-addressed `FileRef` (`<userId>_<sha256_24>`), byte limits, magic-byte MIME validation (including email attachments), HTML escaping in generated emails.
- `corge.db.update` strips immutable and ownership fields before partial Zod validation.
- **Client IP**: extracted via configurable `trustedProxyHops` (default `1` for direct serverless GFE; `2` behind external LB / hosting proxy) — never hardcoded `.at(-2)`.
- **Outbound fetches** (web search, attachments, outbound webhooks, scheduled HTTP tasks, provider callbacks) enforce `isSafePublicUrl` (HTTPS only, blocking loopback, RFC1918, CGNAT, link-local, IPv6 private/mapped, octal/integer IPs, metadata endpoints, internal TLDs, and DNS-rebinding vectors).
- **Redirect URLs** and **CORS `allowedOrigins`**: validate redirect URLs against allowlisted origins; never wildcard-trust shared multi-tenant cloud suffixes (`*.a.run.app`, `*.web.app`, `*.firebaseapp.com`) with `credentials: true`.

**Infra base rules, GDPR & CLI security:**
- `infra/*.base.rules` deny all direct client access to server-only collections and avoid overbroad recursive collection-group rules; `firestore.base.indexes.json` covers every composite query issued by the SDK.
- `corge.auth.eraseUser` cascades durably across all user-owned collections, subcollections, storage blobs, claim-check blobs, scheduled tasks, auth metadata, and Firebase Auth without infinite loops or swallowed errors.
- CLI (`src/cli/**`, `bin/corge.ts`): no shell injection (argv arrays, no interpolated `shell: true`), `corge env` never logs/persists secrets, workspace writes remain strictly scoped.

### Pillar 4: Performance & Scalability

- **O(1) hot paths with bounded eviction**: `acquireHttpLimit` (sweep expired before FIFO), `RateLimiter` buckets (no `O(N)` array filtering/cloning on hot paths), bounded LRU caches (`tokenCache`, JWK, `breakerCache`, `#httpIdemCache`, `#devEmailOutbox`).
- **Batching & query pushdown**: `db.getAll` preloading, `runChunked` bounded concurrency, `<= 500`-doc delete drains, Firestore `where('userId')` pushdown (no over-fetch + in-memory tenant filtering), paginated `auth.listUsers`.
- **Pagination**: deterministic total ordering (`FieldPath.documentId()` tie-breaker), `limit + 1` in `listPage`, intact soft-delete and ownership filters on missing-index fallback, no silent truncation (e.g. `in` filters > 30).
- **Claim-check offloading**: offload large objects and large strings above per-value and cumulative thresholds so `_tasks` documents never approach Firestore's 1 MiB limit.
- **Queue isolation & sharding**: collision-free sharded micro-batching for workflows; dedicated queue isolation for long-horizon scheduled tasks.
- **AI metering**: accurate quota enforcement and token tracking across every AI entrypoint (including image helpers, vision fallbacks, and aborted streams) using concrete model IDs.
- **Cold starts**: lazy initialization of heavy clients (Firestore, Storage, SQL pools, WASM runtimes, AI/Email/Payment/Push providers) and zero CLI dependencies in the runtime bundle.

### Pillar 5: Resilience & Fault Tolerance

- **Upstreams**: every external HTTP/SDK call runs inside per-provider distributed 3-state circuit breakers (`_system/breaker_*`) with gated `HALF_OPEN` probes, sliding-window rate limiters, and explicit `AbortSignal.timeout()`. Verify circuit breakers distinguish transient `408`/`429`/`5xx`/network errors from domain `4xx` errors (including `409`), and actually trip on `5xx` responses.
- **Multi-provider graceful fallbacks**: automatic transient-error failover across configured AI, Email, and Payment provider chains, vector recall fallbacks, suppression lists, and permanent push-token error classification.
- **Budget yielding & resource cleanup**: workflows yield (`continueAsNew`) before runtime timeouts; `watchTask` cleans up all listeners/timers in `finally` (`getActiveWatcherCount() === 0`); SQL pools attach error handlers and close cleanly.
- **CLI crash safety**: `corge deploy` snapshots and restores all modified consumer manifests across errors, `SIGINT`, and `SIGTERM`, evaluates consumer `defineConfig()` before provisioning, and deterministically merges base + consumer rules and indexes.

### Pillar 6: Type Safety, Portability & SPEC Sync

- **Type safety**: `strict: true`, `noUncheckedIndexedAccess: true`, `import type` everywhere; zero `any`, `as any`, `as unknown as`, or `@ts-ignore` escapes; clean `.d.ts` + `declarationMap` with zero undeclared transitive type imports; verified end-to-end top-level module augmentation (`declare module '@corgelabs/corge'`).
- **Portability**: zero machine-local paths, hardcoded GCP project/service-account IDs, consumer-specific strings, or consumer path aliases in `src/`, `bin/`, `infra/`, or docs (keep consumer aliases isolated to `tests/e2e.test.ts` and clearly documented).
- **SPEC & README sync**: key-by-key diff of `docs/SPEC.md`, `README.md`, and CLI `--help` against live code (`corge.internals`, `CORGE_ROUTE_DEFAULTS`, `corgeCollections`, `corge.schemas`, public method signatures, provider lists, internal anchors, and runnable Quickstart accuracy).

### Pillar 7: Packaging, CLI & Release Pipeline

- **npm contract**: `exports`, `main`/`types`, `bin`, `"emitDeclarationOnly": true` in `tsconfig.build.json` (zero redundant per-file `.js`/`.js.map` alongside bundled `dist/index.js`), `--packages=external` compatibility (including WASM assets), and lean tarball contents (`npm pack --dry-run`).
- **Dependency hygiene**: accurate classification of runtime, build-time, peer, and optional dependencies; zero unused or undeclared transitive imports; sensible semver ranges.
- **Release pipeline (`publish.yml`)**: runs all offline `test:*` suites before publish, computes semver across all commits since the previous release tag (not `HEAD`-only), pushes release commit/tag before `npm publish`, passes `--provenance` with `id-token: write`, guards `[skip ci]` against loops, and pins tooling versions.
- **CLI DX**: consistent errors and non-zero exit codes on invalid subcommands, accurate `--help`, idempotent `init`/`link`, consumer-config-aware provisioning, and deterministic rules/indexes merging.

### Pillar 8: DX, Simplification, DRY & "Less Code Is Better"

- **500 LOC hard cap**: applies to every `.ts` file in `src/**` and `bin/**`.
  - Any file `> 500 LOC` is a **P1** finding.
  - Target `200–450 LOC` per file.
  - Every file at `451–500 LOC` is a **P2 watchlist** item with a pre-emptive reduction plan (1. compress via DRY, 2. extract pure helpers to `<domain>/utils.ts`, 3. split into flat sibling sub-engines).
- **Method ceiling**: target `<= 40–50 LOC`; hard ceiling `75 LOC`. Provide a concrete extraction blueprint for every method over `75 LOC`.
- **Less code**: flag pass-through wrappers, vertical formatting bloat (e.g. repetitive inline `import('./...')` type aliases), dead code, unused exports, vestigial config keys, and back-compat shims (zero back-compat policy).
- **Radical DRY**:
  - One canonical route invoker powering REST, workflows, agent tools, OpenAI endpoints, MCP, and Code Mode.
  - Parameterized provider adapters across multi-provider domains (`ai`, `emails`, `payments`) and flow primitives (`auth`, `tasks`, `chat`).
  - Single canonical home for shared primitives: `toHttpError`, `resolveUserRole`, `constantTimeEqual`, case-insensitive header lookup, `resolveEnvScopedKey`, scope matching, unified tool schema merging, Standard Webhooks HMAC verification, transient provider error classification, date normalization, RAG context injection, GCS V4 signing, and retry/backoff.
  - Schemas defined once in Zod and inferred everywhere.
- **Consumer DX & style**: one-call ergonomics, sensible defaults, JSDoc only on public contracts/invariants; no semicolons, single quotes, no trailing commas, 2-space indent, ~120 cols.

---

## Step 4: Write `docs/code-reviews/<YYYY-MM-DD_HH-MM>.md`

Every file or symbol referenced must be a clickable `file://` link.

1. **Header & Code LOC Baseline**:
   - date, commit SHA and branch, `package.json` version
   - `tokei` 4-bucket Code LOC table (Pure Prod Logic, Prod Templates, Prod Styles, Test LOC + ratios) and total physical lines audited
   - scope summary
2. **Executive Summary & 10-Dimension Scorecard** (`0.0–10.0` each):
   1. Flat Domain Topology (blessed `src/cloud/*` umbrella, flat leaf domains, barrels, 500 LOC cap)
   2. 4-Tier Visibility & Encapsulation (`#corge` / `#private`, TDZ-safe imports)
   3. Consumer DX & Declarative Ergonomics (SDK API + CLI)
   4. Code Cleanness, Simplification, DRY & "Less Code Is Better"
   5. Distributed Systems Correctness (fencing, sagas, idempotency, singleflight, metering, SQL locks, scheduled tasks)
   6. Security, RBAC, Sandboxing, Webhooks, Cryptography & Tenant Isolation (incl. CLI and infra rules)
   7. Performance & Algorithmic Efficiency (O(1) paths, batching, query pushdown, claim-check)
   8. Scalability & High-Load Throughput (sharding, cold starts, quotas)
   9. Resilience, Fault Tolerance & Crash Safety (breakers, multi-provider fallbacks, timeouts, zero leaks, deploy restore)
   10. Portability, Type Safety, SPEC Sync & npm Packaging/Release Readiness

   Close with the **Overall Readiness Score (`X.XX / 10`)** and counts of `P0`, `P1`, `P2`, and `P3` findings.
3. **Prior-Review Reconciliation & Conflict Resolution Matrix** *(when prior reports exist in `docs/code-reviews/`)*:
   - Re-verify prior findings against current `HEAD` (`STILL OPEN`, `REGRESSED`, `FIXED`, `OBSOLETE`, `CONFLICT RESOLVED`) and document any resolved contradictions.
4. **Automated Check & Offline Test Outputs**: exact verbatim outputs of all Step 2 commands.
5. **Pillar-by-Pillar Analysis (1–8)**: verified strengths with `file://` links, plus observations and gaps.
6. **500 LOC Cap & Simplification / Radical DRY Blueprint**:
   - **6.1 Module LOC Health Matrix**: every runtime domain (including each blessed `src/cloud/<primitive>/` sub-domain) and non-domain module (`src/` root, `src/cli`, `bin`), showing files, Code LOC, physical lines, largest file & headroom/overage to 500, boundary compliance, and target split/compression plan (`<= 500 LOC`).
   - **6.2 Method-Level Simplification & DRY Table**: every method `> 75 LOC` plus cross-domain DRY wins with `file://` links, current LOC, pattern, simplified blueprint, and estimated LOC saved.
7. **Unified Prioritized Findings (`P0` → `P3`)**: for each finding (`[P0-1]` …), include:
   - ID, severity, and origin tag (`NEW` / `CARRIED` / `REGRESSED`)
   - file and line range as a `file://` link
   - pillar or category
   - root cause and impact
   - **proposed fix** as an exact unapplied diff or snippet
8. **SPEC & Docs Drift Matrix**: every discrepancy between `src/**`, `bin/**`, `infra/**` and `docs/SPEC.md` / `README.md` / CLI help (`corge.internals` gaps, route/collection/schema counts, provider names, broken anchors, stale leftovers, signature mismatches).
