# Corge (`@corgelabs/corge`) — Complete Architecture, Methods Map & Per-Function Specification (`SPEC.md`)

> **Version**: 5.0 (Fail-Closed Security Defaults, Multi-Alias Cloud SQL + `@corgelabs/corge/sql`, Dedicated-Queue Cloud Tasks, FCM Push, WASM Code Mode, Universal Webhooks Bus, Scoped MCP & Multi-Auth `authResolver`)  
> **Runtime Stack**: Node.js 24 LTS (`nodejs24` GA on Cloud Functions 2nd Gen) · Hono · Cloud Tasks · Cloud Firestore Enterprise · Firebase Storage · Cloud SQL / PostgreSQL (`pg` + `drizzle-orm`) · QuickJS WASM (`run` worker threads) · Vertex AI / Anthropic / OpenAI · Google Cloud Document AI (`OCR_PROCESSOR`) · Google Gemini Decisions API (`gemini-decision-1`) · Jina Reader (`r.jina.ai`)

---

## Table of Contents

1. [Corge Design Philosophy & 4-Tier Visibility Model](#1-corge-design-philosophy--4-tier-visibility-model)
2. [Project & Module Topology (`src/` Flat Domain Barrel Map)](#2-project--module-topology-src-flat-domain-barrel-map)
3. [Master `Corge`, HTTP Route & Runtime State Lookup Matrices](#3-master-corge-http-route--runtime-state-lookup-matrices)
   - [3.1 Master `Corge` Public Surface Map (`corge.*` & `useCorge()`)](#31-master-corge-public-surface-map-corge--usecorge)
   - [3.2 Master `corge.internals.*` Engine Hooks Map](#32-master-corgeinternals-engine-hooks-map)
   - [3.3 Master Built-In HTTP Routes (`CORGE_ROUTE_DEFAULTS` — 66 Endpoints)](#33-master-built-in-http-routes-corge_route_defaults--66-endpoints)
   - [3.4 Master In-Memory Registries, Caches & `AsyncLocalStorage` Stores](#34-master-in-memory-registries-caches--asynclocalstorage-stores)
4. [Subsystem Architecture & Call-Graph Diagrams (Mermaid)](#4-subsystem-architecture--call-graph-diagrams-mermaid)
   - [4.1 Request & Route Execution Pipeline (`rest` vs `workflow`)](#41-request--route-execution-pipeline-rest-vs-workflow)
   - [4.2 Durable Workflow Engine, Epoch Fencing & Saga Compensation](#42-durable-workflow-engine-epoch-fencing--saga-compensation)
   - [4.3 Attachment Scanning & Sharded Fan-Out Pipeline](#43-attachment-scanning--sharded-fan-out-pipeline)
   - [4.4 Declarative AI Agent, Hybrid RAG Context & Streaming Pipeline](#44-declarative-ai-agent-hybrid-rag-context--streaming-pipeline)
   - [4.5 Authentication, RFC 9449 DPoP, Rotating Refresh, RFC 9470 Step-Up & Revocation Sync](#45-authentication-rfc-9449-dpop-rotating-refresh-rfc-9470-step-up--revocation-sync)
5. [Entrypoint, Corge Class & Config Module (`index.ts`, `config.ts`) — Per-Function Spec](#5-entrypoint-corge-class--config-module-indexts-configts--per-function-spec)
6. [Database & RBAC Module (`src/db/*`) — Per-Function Spec](#6-database--rbac-module-srcdb--per-function-spec)
7. [Files & Content-Addressed Storage Module (`src/files/*`) — Per-Function Spec](#7-files--content-addressed-storage-module-srcfiles--per-function-spec)
8. [AI Primitives Module (`src/ai/*`) — Per-Function Spec](#8-ai-primitives-module-srcai--per-function-spec)
9. [Attachments Scanning & Batch Fan-Out Module (`src/attachments/*`) — Per-Function Spec](#9-attachments-scanning--batch-fan-out-module-srcattachments--per-function-spec)
10. [Authentication, OIDC Social & Account Recovery Module (`src/auth/*`) — Per-Function Spec](#10-authentication-oidc-social--account-recovery-module-srcauth--per-function-spec)
11. [Chat, Agents, InfoBase Context, MCP & OpenAI Module (`src/chat/*`) — Per-Function Spec](#11-chat-agents-infobase-context-mcp--openai-module-srcchat--per-function-spec)
12. [Durable Workflows, StepRunner, Cloud Tasks & Watcher Module (`src/tasks/*`) — Per-Function Spec](#12-durable-workflows-steprunner-cloud-tasks--watcher-module-srctasks--per-function-spec)
13. [Router, Security Guards & Cloud Functions Module (`src/router/*`) — Per-Function Spec](#13-router-security-guards--cloud-functions-module-srcrouter--per-function-spec)
14. [Resilience, Rate Limiting, Circuit Breaker & Error Utilities (`src/utils/*`) + End-to-End DX Examples](#14-resilience-rate-limiting-circuit-breaker--error-utilities-srcutils--end-to-end-dx-examples)
15. [Transactional Emails & Payments Modules (`src/emails/*`, `src/payments/*`) — Per-Function Spec](#15-transactional-emails--payments-modules-srcemails-srcpayments--per-function-spec)
16. [Multi-Alias Cloud SQL, Cloud Tasks, Push, WASM Code Mode, Webhooks & Scoped MCP (`src/cloud/*`, `src/code/*`, `src/webhooks/*`, v4.1–v5.0)](#16-multi-alias-cloud-sql-cloud-tasks-push-wasm-code-mode-webhooks--scoped-mcp-srccloud-srccode-srcwebhooks-v41v50)

---

## 1. Corge Design Philosophy & 4-Tier Visibility Model

### 1.1 Single `@corgelabs/corge` Barrel + `@corgelabs/corge/sql` Subpath + Ambient Context Propagation (`corge.*` & `useCorge()`)

1. **Lean Public Entrypoints (`@corgelabs/corge` & `@corgelabs/corge/sql`)**:
   - `src/index.ts` is the primary entrypoint defining `Corge`, `corge`, `useCorge`, `Register`, `CloudDbRegistry`, and the `corge.types.*` namespace, composed directly from domain `*Service` classes (`ErrorsService`, `ResilienceService`, `DbService`, `FilesService`, `AiService`, `AttachmentsService`, `AuthService`, `ChatService`, `TasksService`, `EmailsService`, `PaymentsService`, `CloudService`, `CodeModeService`, `WebhooksService`, `RouterService`).
   - `src/sql.ts` (`@corgelabs/corge/sql`) is the dedicated subpath export for Drizzle PostgreSQL schema & query primitives (`pgCore` from `drizzle-orm/pg-core` and `sqlOps` from `drizzle-orm`), keeping cold starts for Firestore-only apps free of `pg` / Drizzle eager loading while still requiring only `1` direct dependency (`@corgelabs/corge`) in consumer apps.
   - All `corge.define.*` builders (18 declarative helpers in `src/runtime.ts`) are pure definition builders with zero import-time registry mutations—registrations occur cleanly inside `corge.createApp(...)`.
   - Application code (`src/config/*`, `src/routes/*`, `src/services/*`, `src/utils/*`, `src/index.ts`) imports exclusively from `@corgelabs/corge` (and `@corgelabs/corge/sql` for PostgreSQL schemas/queries) and never reaches into internal sub-paths.
2. **Ambient Execution State via `AsyncLocalStorage` + Class Composition (`this.#corge`)**:
   - Every HTTP route (including custom `authResolver` S2S/HMAC flows), scoped `/api/mcp` tool invocation, WASM Code Mode execution (`corge.code.*`), scheduled Cloud Task (`corge.cloud.tasks.*`), outbound webhook delivery (`corge.webhooks.*`), AI agent tool call, and Cloud Tasks workflow worker executes inside `runWithCorge({ env, userId, role, step }, fn)`.
   - Calling `corge.<ns>.<method>()` on the singleton `corge` (or `const corgeClient = useCorge()`) dynamically resolves `#state` from `corgeStorage.getStore()` → `tasks.internals.getActiveWorkflowStore()` → fallback dev/prod admin context with zero prop-drilling.
   - Each domain `*Service` class receives `corgeClient: Corge` in its constructor (`readonly #corge: Corge`), calling sibling services and reading `this.#corge.env`, `this.#corge.userId`, `this.#corge.role`, `this.#corge.caller`, and `this.#corge.step` directly without circular factory injection.

### 1.2 The 4-Tier Function Visibility Taxonomy

Every function, method, class, and closure across the flat domain barrel files in `src/` belongs to one of four strict architectural tiers:

| Tier | Badge | Access Path | Architectural Role |
| :--- | :--- | :--- | :--- |
| **Tier 1** | `Public (corge.*)` | `corge.<ns>.<fn>` / `useCorge().<ns>.<fn>` / `@corgelabs/corge/sql` | Primary surface for application developers (`createApp`, `withState`, `define.*`, `db.*`, `files.*`, `ai.*`, `attachments.*`, `tasks.*`, `auth.*`, `chat.*`, `emails.*`, `payments.*`, `cloud.{db,tasks,push}.*`, `code.*`, `webhooks.*`, `step.*`, `schemas.*`, `errors.*`, `types.*`, plus `@corgelabs/corge/sql` `pgCore`/`sqlOps`). |
| **Tier 2** | `Internal Hook (corge.internals.*)` | `corge.internals.<group>.<fn>` | Non-enumerable getter on `Corge.prototype` exposing low-level resilience (`singleflight`, `withConcurrencyLimit`, `circuitBreaker`, `acquireLimit`), context runners, registries, workflow engine primitives, auth/email/payment hooks, cloud/code/webhook runtimes, and deterministic offline test hooks across 10 groups. |
| **Tier 3** | `Domain Barrel Export (<domain>/index.ts)` | `export class *Service` / `export * from './schema'` | Domain `<domain>/index.ts` barrels imported exclusively by `src/index.ts`, `src/runtime.ts`, and cross-domain callers (`'../<domain>'`), re-exporting `*Service`, public `schema.ts` symbols, and `corge*Routes`. |
| **Tier 4** | `Private (#method / Flat Sibling)` | `#method` on `*Service` or flat sibling sub-engine | Encapsulated `#private` class methods and domain-internal flat sibling files (`tasks/{steps,watcher,worker,claim-check}.ts`, `auth/{session,oidc,recovery,meta}.ts`, `chat/{context,stream,history,openai}.ts`, `router/{guard,defaults,functions}.ts`, `utils/{errors,limiter,breaker,crypto}.ts`, `<domain>/utils.ts`). |

### 1.3 Unified Capabilities (`defineRoute`: `'rest'` vs `'workflow'`)

Every route declared with `corge.define.route()` / `corge.define.routes()` is mounted under `/api/${routeKey}` regardless of `mode: 'rest' | 'workflow'`:
- **`mode: 'rest'` (default)**: Executes inline within the HTTP request using an in-memory `StepRunner` (`createStepRunner('rest')`) providing in-memory memoization, step retries/timeouts, and reverse-order Saga compensation on failure. When `idempotencyKey` or the `Idempotency-Key` HTTP header is supplied, concurrent identical calls coalesce via `singleflight` and completed JSON outcomes are persisted in `_idempotency/{keyHash}` (24h TTL).
- **`mode: 'workflow'`**: Executes durably over sharded Cloud Tasks (`0..19`) + Firestore `_tasks/{taskId}` with monotonic epoch fencing (`epoch`, `activeRunId`, `lastHeartbeatAt`), automatic `> 200 KiB` (or `> 150 KiB` cumulative) GCS Claim-Check offloading, `step.map`, `step.sleep`, `step.waitForSignal`, `step.continueAsNew`, 75% time-budget continuation yielding, and synchronous HTTP watching (`watchTask`) that gracefully detaches to `202 Accepted` when `Prefer: respond-async`, `?wait=false`, or `maxWaitMs` (`60s`) is reached.

---

## 2. Project & Module Topology (`src/` Flat Domain Barrel Map)

Every domain in `src/<domain>/` is a flat directory with the single blessed 2-level umbrella `src/cloud/{db,push,tasks}` (`0` directories at `mindepth >= 3`), every production `.ts` file strictly `<= 500 LOC`, every method `<= 75 LOC`, pure `schema.ts` files and pure `define*` builders registered in `createApp()`, and a `<domain>/index.ts` public domain barrel so all cross-domain imports resolve exclusively via `'../<domain>'` or `'./<domain>'`:

```text
src/
├── index.ts                      # [Entrypoint & Client] Corge class composed from *Service classes, ALS state (corgeStorage), corge singleton, corge.types namespace, useCorge()
├── runtime.ts                    # [Runtime Maps] buildDefaultEnvBindings, CORGE_DEFINE (18 pure define* builders), CORGE_SCHEMAS (50 Zod schemas), STATIC_REGISTRY_INTERNALS
├── sql.ts                        # [SQL Subpath] @corgelabs/corge/sql barrel re-exporting pgCore (drizzle-orm/pg-core) & sqlOps (drizzle-orm)
├── dpop.ts                       # [DPoP Client Subpath] @corgelabs/corge/dpop zero-dependency WebCrypto client (generateDpopKeyPair, createDpopProof, createDpopFetch, IndexedDB store)
├── config.ts                     # [Config] CORGE_CONFIG, defineConfig(), buildDefaultAllowedOrigins(), SECRET_NAMES
├── config-types.ts               # [Config Types] CorgeConfig, AppBindings, AppEnv, RbacConfig, AiConfig, EmailsConfig, PaymentsConfig, McpConfig
├── types.ts                      # [Public Types] Re-exported type barrel backing corge.types.*
├── ai/
│   ├── index.ts                  # [AI Barrel] Re-exports schema, AiService
│   ├── schema.ts                 # [AI] Pure types & schemas (DecisionQuestion, DecisionAnswer, DecideResult, VisionOptions, VisionResult, AiGenerateOptions, AiGenerateResult)
│   ├── providers.ts              # [AI] Resilient multi-provider LanguageModelV4 proxy (Vertex, Anthropic, OpenAI) + Jina/OpenAI/Vertex embeddings
│   ├── decisions.ts              # [AI] Gemini Decisions, OpenAI Decisions & Anthropic structured decision failover
│   ├── vision.ts                 # [AI] Google Cloud Document AI OCR + multimodal Vertex/Anthropic/OpenAI vision transcription & extraction
│   ├── utils.ts                  # [AI] Pure formatters & normalizers (formatDocAiPages, toGeminiDecisionQuestions, normalizeUsage)
│   └── service.ts                # [AI] AiService facade (languageModel, describeImage, vision, decide, generate, embed)
├── attachments/
│   ├── index.ts                  # [Attachments Barrel] Re-exports schema, AttachmentsService, corgeAttachmentsRoutes
│   ├── schema.ts                 # [Attachments] Pure Zod schemas, types & AttachmentTypeSpec registry
│   ├── utils.ts                  # [Attachments] schemaFor(), parseFields(), extractAttachmentTasks(), DEFECT_QUESTIONS
│   ├── service.ts                # [Attachments] AttachmentsService (scan, process, classify, scanShortCircuit, processShortCircuit)
│   └── routes.ts                 # [Attachments] corgeAttachmentsRoutes ('attachments.scan', 'attachments.process')
├── auth/
│   ├── index.ts                  # [Auth Barrel] Re-exports schema, AuthService, corgeAuthRoutes, parseAuthorizationHeader, resolveTrustedRequestHtu
│   ├── schema.ts                 # [Auth] Pure Zod schemas & static types (AuthUser, DPoP/Token/Refresh/Step-Up/Logout types)
│   ├── utils.ts                  # [Auth] resolveUserRole(), hashToken(), hashTokenBase64Url(), parseAuthorizationHeader(), parseJwtParts(), cookie attrs
│   ├── meta.ts                   # [Auth] user_auth_meta read/upsert helpers
│   ├── dpop-crypto.ts            # [Auth] Pure RFC 7638/9449 JWK validation, JWS ES/EdDSA/PS/RS256 crypto, trusted htu, Ed25519 PKCS#8 & AES-GCM grace helpers
│   ├── dpop-store.ts             # [Auth] Atomic Firestore stores (_dpop_bindings, _dpop_jti, _oidc_replay, _oidc_identities, _step_up_tickets)
│   ├── dpop.ts                   # [Auth] AuthDpopEngine (stateless HKDF/HMAC DPoP-Nonce, hybrid LRU+Firestore jti replay, verifyDpopProof, verifyDpopJwt)
│   ├── tokens.ts                 # [Auth] AuthTokenEngine (15m EdDSA at+jwt + /.well-known/jwks.json + hashed rotating refresh families w/ 10s AES-GCM grace)
│   ├── revocations.ts            # [Auth] SHA-256 keyed tokenCache & prod/dev user/family/session revocation watermarks (_system/auth_revocations)
│   ├── session.ts                # [Auth] AuthSessionEngine (EdDSA at+jwt + Firebase verifyToken, refreshSession, custom tokens, DPoP binding)
│   ├── oidc.ts                   # [Auth] AuthOidcEngine (RS256 JWKS, nbf+azp, _oidc_replay, atomic _oidc_identities, fail-closed autoLinkVerifiedEmail=false, manual link)
│   ├── step-up.ts                # [Auth] AuthStepUpEngine (RFC 9470 raw auth_time/acr/RAR evaluation, single-use tickets & OIDC Back-Channel Logout)
│   ├── recovery.ts               # [Auth] AuthRecoveryEngine (OTP/token issuance, email verification, password reset, account recovery with emailVerified: false)
│   ├── service.ts                # [Auth] AuthService facade + bounded GDPR eraseUser (runChunked 25)
│   └── routes.ts                 # [Auth] corgeAuthRoutes (25 built-in authentication, DPoP, refresh, discovery, step-up & back-channel logout handlers)
├── chat/
│   ├── index.ts                  # [Chat Barrel] Re-exports schema, ChatService, corgeChatRoutes, mcpRoute
│   ├── schema.ts                 # [Chat] Pure Zod schemas & static types (AgentConfig, UserContext, ChatMetadataDoc, ChatMessageDoc)
│   ├── utils.ts                  # [Chat] Message/attachment parsers, dynamic context, FORBIDDEN_TOOL_SCHEMA_KEYS & UI stream builders
│   ├── history.ts                # [Chat] Chat message persistence, vector indexing, pagination & atomic commits
│   ├── context.ts                # [Chat] ChatContextEngine (InfoBase Gemini Decisions selector, vector recall, sliding window, userContext)
│   ├── stream.ts                 # [Chat] ChatStreamEngine (SSE turn execution, attachment staging, activeGenerations lock, cancel)
│   ├── openai.ts                 # [Chat] OpenAI-compatible /v1/models and /v1/chat/completions adapters
│   ├── service.ts                # [Chat] ChatService facade (stream, ask, retrieveContext, getContext, messages, cancel)
│   └── routes.ts                 # [Chat] corgeChatRoutes + Scoped MCP JSON-RPC handler (mcpRoute) + OpenAI-compatible endpoints
├── cli/
│   ├── builder.ts                # [CLI] Consumer esbuild bundler & corgeAliasPlugin (subpaths + pnpm-safe cwd -> corge realpath dep resolution)
│   ├── deployer.ts               # [CLI] Branch guard, Firestore/Storage rules & indexes merger, Firebase deploy (corge deploy)
│   ├── dev-server.ts             # [CLI] Hot-reloading local Hono dev server with Secret Manager injection (corge dev)
│   ├── env.ts                    # [CLI] GCP Secret Manager env injector (corge env)
│   ├── gcp-provision.ts          # [CLI] GCP APIs, Document AI OCR, GEMINI_API_KEY & Cloud Tasks shard provisioner
│   └── init.ts                   # [CLI] Consumer scaffold, typecheck, link/unlink & E2E runner (corge init/check/test/link)
├── cloud/
│   ├── index.ts                  # [Cloud Barrel] Re-exports CloudService + ./db, ./tasks, ./push
│   ├── service.ts                # [Cloud Facade] CloudService composing CloudDbService, CloudTasksService, CloudPushService
│   ├── db/
│   │   ├── index.ts              # [Cloud DB Barrel] Re-exports schema, utils, CloudDbService
│   │   ├── schema.ts             # [Cloud DB] CloudDbRegistry, CloudDbConfig, CloudDbHandle, CloudDbQueryOptions, CloudDbTransactionOptions, defineCloudDb(s)
│   │   ├── utils.ts              # [Cloud DB] Prod/dev secret collection, strict TLS + Cloud SQL checkServerIdentity, PEM loader, advisory lock key
│   │   └── service.ts            # [Cloud DB] CloudDbService (zero-collision Proxy corge.cloud.db.<alias>, lazy pg.Pool + drizzle-orm, 64-bit hashtextextended lock)
│   ├── tasks/
│   │   ├── index.ts              # [Cloud Tasks Barrel] Re-exports schema, utils, CloudTasksService, corgeCloudTaskRoutes
│   │   ├── schema.ts             # [Cloud Tasks] CloudTasksConfig, defineCloudTask(s), scheduleCloudTaskInput (route|handler|code|http)
│   │   ├── store.ts              # [Cloud Tasks] Transactional Firestore cloud_task persistence, lease claiming, HTTP task execution & test hooks
│   │   ├── utils.ts              # [Cloud Tasks] 28-day hop-chaining (<= 5 yrs), dedicated <project>-scheduled[-dev] queue REST API
│   │   ├── service.ts            # [Cloud Tasks] CloudTasksService (tenant-scoped ctd_* dedupeTaskId, live fail-closed re-auth on wake-up, schedule/status/list/cancel)
│   │   └── routes.ts             # [Cloud Tasks] corgeCloudTaskRoutes (cloud.tasks.{schedule,list,status,cancel})
│   └── push/
│       ├── index.ts              # [Cloud Push Barrel] Re-exports schema, utils, CloudPushService, corgeCloudPushRoutes
│       ├── schema.ts             # [Cloud Push] CloudPushConfig (incl. ignoredTokenSubstrings), sendPushInput, SendPushResult
│       ├── utils.ts              # [Cloud Push] FCM HTTP v1 Android/APNs/WebPush payload builder, isUsableDeviceToken & permanent token error detector
│       ├── service.ts            # [Cloud Push] CloudPushService (send, sendBatch with cloud-push-fcm circuit breaker)
│       └── routes.ts             # [Cloud Push] corgeCloudPushRoutes (cloud.push.send)
├── code/
│   ├── index.ts                  # [Code Mode Barrel] Re-exports schema, dts, sandbox, CodeModeService, corgeCodeRoutes
│   ├── schema.ts                 # [Code Mode] CodeModeConfig (allowDbAccess, maxConcurrentExecutions), codeSearchInput, codeExecuteInput, CodeExecuteResult
│   ├── dts.ts                    # [Code Mode] Compact Zod-to-TypeScript .d.ts generator & scoped route search
│   ├── scanner.ts                # [Code Mode] Lexical source preprocessor rewriting virtual @corgelabs/corge imports
│   ├── sandbox.ts                # [Code Mode] Worker-threaded QuickJS-WASI sandbox via `run` (16MiB RAM, CPU/wall limits, virtual @corgelabs/corge RPC proxy)
│   ├── service.ts                # [Code Mode] CodeModeService (search, execute, tiered host RPC capability policy)
│   └── routes.ts                 # [Code Mode] corgeCodeRoutes (code.search, code.execute)
├── db/
│   ├── index.ts                  # [DB Barrel] Re-exports schema, DbService
│   ├── collections.ts            # [DB] Pure Zod schemas, corgeCollections (11 collections), CORGE_COLLECTION_NAMES, defineCollection(s)
│   ├── schema.ts                 # [DB] Collection registry, RbacConfig merge, InsertData/SelectModel/UpdateData types
│   ├── erasure.ts                # [DB] Step-checkpointed GDPR cascade erasure across files, chats & registered collections
│   ├── utils.ts                  # [DB] Pure RBAC scope resolvers (resolveAllowedScope), Firestore normalizers, cursor pagination & runChunked helpers
│   └── service.ts                # [DB] DbService (prod/dev Firestore & Bucket singletons, getGcpAccessToken, RBAC CRUD, GDPR cascade)
├── emails/
│   ├── index.ts                  # [Emails Barrel] Re-exports schema, EmailsService, corgeEmailRoutes
│   ├── schema.ts                 # [Emails] Pure Zod schemas, EmailTemplateDefinition, defineEmailTemplates, emailTemplateRegistry
│   ├── providers.ts              # [Emails] Stateless Resend, Postmark & Mailtrap REST dispatchers with ordered failover
│   ├── webhooks.ts               # [Emails] Constant-time Resend (Svix), Postmark & Mailtrap HMAC-SHA256 webhook verifiers & suppression sync
│   ├── utils.ts                  # [Emails] Template interpolation, attachment normalization & auth email HTML/text builders
│   ├── service.ts                # [Emails] EmailsService (send, sendBatch, sendAuthEmail, getLog, listLogs, isSuppressed)
│   └── routes.ts                 # [Emails] corgeEmailRoutes ('emails.send', 'emails.batch', 'emails.logs', 'emails.webhook')
├── files/
│   ├── index.ts                  # [Files Barrel] Re-exports schema, FilesService, corgeFilesRoutes
│   ├── schema.ts                 # [Files] Content-addressed FileRef (<userId>_<sha256_24>), magic-byte refined FileBody, SignedUploadInput
│   ├── utils.ts                  # [Files] canAccessFile() O(1) prefix check & hasValidMagicBytes() signature validator
│   ├── service.ts                # [Files] FilesService (SDK-level #assertAccess RBAC, upload with Saga rollback, V4 signed URLs, CRUD)
│   └── routes.ts                 # [Files] corgeFilesRoutes ('files.list', 'files.upload', 'files.get', 'files.delete')
├── payments/
│   ├── index.ts                  # [Payments Barrel] Re-exports schema, PaymentsService, corgePaymentRoutes
│   ├── schema.ts                 # [Payments] Pure Zod schemas, PlanDefinition, ProductDefinition, definePlans, defineProducts & registries
│   ├── providers.ts              # [Payments] Stripe, Dodo Payments & Paddle Billing HTTP adapters + customer/plan resolvers
│   ├── billing.ts                # [Payments] PaymentsBillingEngine (createCheckout, createPaymentLink, createInvoice, charge)
│   ├── subscriptions.ts          # [Payments] PaymentsSubscriptionsEngine (ensureCustomer, subscribe, changeSubscriptionTier, cancelSubscription)
│   ├── portal.ts                 # [Payments] Provider-hosted billing portal sessions (Stripe, Paddle, Dodo)
│   ├── usage.ts                  # [Payments] PaymentsUsageEngine (getSubscription, getUsage, checkQuota, recordUsage, PAYMENT_METER_RETRY_WORKFLOW)
│   ├── webhook-normalizers.ts    # [Payments] Constant-time Stripe, Dodo & Paddle HMAC-SHA256 webhook verifiers & event normalizers
│   ├── webhooks.ts               # [Payments] Idempotent webhook state reconciliation, full-refund credit zeroing & onWebhookEvent hook
│   ├── utils.ts                  # [Payments] Form encoders, currency helpers & provider failover predicates
│   ├── service.ts                # [Payments] PaymentsService facade
│   └── routes.ts                 # [Payments] corgePaymentRoutes (10 built-in routes; admin-only HTTP custom line items)
├── router/
│   ├── index.ts                  # [Router Barrel] Re-exports schema, defaults, RouterService
│   ├── schema.ts                 # [Router] RouteConfig (incl. dpop, stepUp & authResolver), RouteExecutionContext, ResourceGuardConfig, CorgeAppInit, defineRoute(s)
│   ├── defaults.ts               # [Router] CORGE_ROUTE_DEFAULTS (66 built-in endpoints; 60 explicit tool: false, 6 tool: true)
│   ├── caller-auth.ts            # [Router] Unified app/route/MCP custom authResolver & scope resolution with multipart/rawBody preservation
│   ├── idempotency.ts            # [Router] RouterIdempotencyEngine (HTTP _idempotency leases) & unified MCP/Agent tool schema helpers
│   ├── guard.ts                  # [Router] RouterGuardEngine (DPoP & anti-downgrade, cookie CSRF, RFC 9470 step-up, trustedProxyHops IP, rate limiting, guards)
│   ├── functions.ts              # [Router] Cloud Functions 2nd Gen factory (httpHandler, devHttpHandler, tasksHandler, devTasksHandler) + env-scoped secret collector
│   └── service.ts                # [Router] RouterService (route invoker, CORS w/ DPoP-Nonce/WWW-Authenticate exposeHeaders + error preservation, Hono apps, createApp)
├── tasks/
│   ├── index.ts                  # [Tasks Barrel] Re-exports schema, TasksService, task/health/introspection route builders
│   ├── schema.ts                 # [Tasks] Pure types & signal classes (StepRunner, TaskStatusRecord, StaleWorkerEpochError, TaskYieldSignal)
│   ├── memory.ts                 # [Tasks] Opt-in in-memory local dev task store (tasks.inMemory), inline continueAsNew loop & structured HTTP error parity
│   ├── claim-check.ts            # [Tasks] Transparent >200KiB / >150KiB cumulative GCS Claim-Check offload & hydrate helpers
│   ├── utils.ts                  # [Tasks] Pure predicates, Cloud Tasks queue helpers, retry runner & Firestore epoch transactions
│   ├── steps.ts                  # [Tasks] TaskStepsEngine (createStepRunner, fenced step persistence, Saga rollback)
│   ├── watcher.ts                # [Tasks] TaskWatcherEngine (sharded Cloud Tasks dispatcher, multiplexed onSnapshot + poll + hedge watcher)
│   ├── worker.ts                 # [Tasks] TaskWorkerEngine (dispatch, execute, monotonic epoch fencing, 20s heartbeat, yield & compensation)
│   ├── service.ts                # [Tasks] TasksService facade (status, signal, cancel, step/workflow internals)
│   └── routes.ts                 # [Tasks] Health check, /api/routes JSON+Markdown introspection generator, task status/signal/cancel routes
├── utils/
│   ├── index.ts                  # [Utils Barrel] Re-exports schema, ErrorsService, ResilienceService, crypto/URL/env helpers
│   ├── schema.ts                 # [Utils] CircuitBreakerKey, CircuitBreakerStateName, CircuitBreakerRecord, SingleflightOptions, HttpErrorOptions, errorBodySchema
│   ├── errors.ts                 # [Utils] ErrorsService & CorgeHttpException
│   ├── limiter.ts                # [Utils] O(1) Float64Array ring-buffer sliding-window RateLimiter
│   ├── breaker.ts                # [Utils] ResilienceService (singleflight, withConcurrencyLimit, acquireLimit, acquireHttpLimit, Firestore circuitBreaker)
│   └── crypto.ts                 # [Utils] constantTimeEqual, SSRF guards (isSafePublicUrl, assertSafePublicUrl), scope matching & env resolvers
└── webhooks/
    ├── index.ts                  # [Webhooks Barrel] Re-exports schema, utils, WebhooksService
    ├── schema.ts                 # [Webhooks] WebhookTargetDefinition, WebhookHmacSpec, EmitWebhookOptions (wait?: boolean), defineWebhooks, WEBHOOK_DELIVER_WORKFLOW
    ├── utils.ts                  # [Webhooks] canonical-request & timestamp-body HMAC-SHA256 signing/verification, glob matching, secret collection
    └── service.ts                # [Webhooks] WebhooksService (verifyHmac, signRequest, emit, durable _corge.webhook.deliver, listDeliveries)
```

---

## 3. Master `Corge`, HTTP Route & Runtime State Lookup Matrices

### 3.1 Master `Corge` Public Surface Map (`corge.*` & `useCorge()`)

| Public SDK Path | Source File | Backing Implementation | Signature Summary | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **`Corge`** | `src/index.ts` | `class Corge` | `new Corge(state?: CorgeRuntimeState)` | Context-aware SDK client class composed of domain `*Service` instances. |
| **`corge`** | `src/index.ts` | `new Corge()` | `const corge: Corge` | Default ambient singleton + merged `corge.types.*` namespace. |
| **`useCorge()`** | `src/index.ts` | `useCorge` | `() => Corge` | Returns `new Corge(active)` if inside ALS store, else `corge` singleton. |
| **`z`** | `src/index.ts` | `export { z } from 'zod'` | `import { corge, z } from '@corgelabs/corge'` | Re-exported Zod v4 namespace so consumer apps need only 1 direct dependency (`@corgelabs/corge`). |
| **`corge.withState`** | `src/index.ts` | `Corge.withState` | `(state: CorgeRuntimeState) => Corge` | Returns an explicit state-bound `Corge` client instance (`env`, `userId`, `role`, `step`). |
| **`corge.env`** | `src/index.ts` | `Corge.prototype.env` | `get env(): AppBindings` | Active secret bindings & `isDev` flag. |
| **`corge.userId`** | `src/index.ts` | `Corge.prototype.userId` | `get userId(): EntryId` | Authenticated caller UID (or `'admin'` / `''`). |
| **`corge.role`** | `src/index.ts` | `Corge.prototype.role` | `get role(): DbRole` | Caller RBAC role (`'admin' \| 'user' \| 'anon'`). |
| **`corge.caller`** | `src/index.ts` | `Corge.prototype.caller` | `get caller(): { userId: EntryId; role: DbRole }` | Tuple object passed to task/chat ownership checks. |
| **`corge.step`** | `src/index.ts` | `Corge.prototype.step` | `get step(): StepRunner` | Active `StepRunner` from `#state.step` or `TasksService.internals.useStep()`. |
| **`corge.config`** | `src/config.ts` | `CORGE_CONFIG` | `readonly config: CorgeConfig` | Live mutable platform configuration singleton. |
| **`corge.createApp`** | `src/router/service.ts` | `RouterService.createApp` | `(opts?: CorgeAppInit) => { app, devApp, functions, workflowRegistry, agents }` | Compiles collections, agents, context, cloud DBs/tasks, webhooks, routes, scoped MCP, Hono apps, and Cloud Functions. |
| **`corge.define.config`** | `src/config.ts` | `defineConfig` | `(overrides?: DeepPartial<CorgeConfig>) => CorgeConfig` | Deep-merges config overrides and recomputes GCP URIs/buckets/allowedOrigins if `gcpProject` changes. |
| **`corge.define.route`** | `src/router/schema.ts` | `defineRoute` | `<C extends RouteConfig>(config: C) => C` | Declares a typed HTTP/Workflow/Agent/MCP route (defaults `mcp: false`; supports `authResolver`, `scopes`, `mcpStripFields`, `codeMode`). |
| **`corge.define.routes`** | `src/router/schema.ts` | `defineRoutes` | `<T extends Record<string, RouteConfig>>(routes: T) => T` | Declares a map of domain routes. |
| **`corge.define.routeOverrides`** | `src/router/schema.ts` | `defineRouteOverrides` | `<T extends CorgeRouteOverrides>(overrides: T) => T` | Customizes `auth`, `rateLimit`, `guard`, `mcp`, `tool`, `timeout`, `hedgeable`, `description` on built-in routes. |
| **`corge.define.collection`** | `src/db/collections.ts` | `defineCollection` | `<S extends z.ZodObject<any>>(def: CollectionDefinition<S>) => CollectionDefinition<S>` | Merges `BaseEntryFields` (`id`, `deleted`, `createdAt`, `updatedAt`) and normalizes `userRelation`. |
| **`corge.define.collections`** | `src/db/collections.ts` | `defineCollections` | `<T extends Record<string, CollectionDefinition<any>>>(defs: T) => T` | Declares a map of typed Firestore collections. |
| **`corge.define.agent`** | `src/chat/schema.ts` | `defineAgent` | `<C extends AgentConfig>(config: C) => C` | Declares a single AI agent configuration (supports `codeMode: true`, `toolPresets`, `resolveUserContext`). |
| **`corge.define.agents`** | `src/chat/schema.ts` | `defineAgents` | `<T extends Record<string, AgentConfig>>(agents: T) => T` | Declares a map of AI agents. |
| **`corge.define.context`** | `src/chat/schema.ts` | `defineContext` | `<const T extends readonly ContextItemSpec[]>(items: T) => T` | Declares the Agent InfoBase `.md` documentation catalog. |
| **`corge.define.attachmentTypes`** | `src/attachments/schema.ts` | `defineAttachmentTypes` | `<T extends AttachmentTypesMap>(types: T) => T` | Declares document classification & extraction Zod schemas. |
| **`corge.define.emailTemplates`** | `src/emails/schema.ts` | `defineEmailTemplates` | `<T extends EmailTemplatesMap>(templates: T) => T` | Pure builder for typed transactional email templates registered via `createApp({ emailTemplates })`. |
| **`corge.define.plans`** | `src/payments/schema.ts` | `definePlans` | `<T extends PlansMap>(plans: T) => T` | Pure builder for recurring/free subscription tiers registered via `createApp({ plans })`. |
| **`corge.define.products`** | `src/payments/schema.ts` | `defineProducts` | `<T extends ProductsMap>(products: T) => T` | Pure builder for one-time purchasable products & token/credit packs registered via `createApp({ products })`. |
| **`corge.define.cloudDb`** | `src/cloud/db/schema.ts` | `defineCloudDb` | `<TSchema>(def: CloudDbDefinition<TSchema>) => CloudDbDefinition<TSchema>` | Pure builder for a single named Cloud SQL / PostgreSQL alias definition + Drizzle schema. |
| **`corge.define.cloudDbs`** | `src/cloud/db/schema.ts` | `defineCloudDbs` | `<T extends CloudDbsMap>(defs: T) => T` | Pure builder for multi-alias Cloud SQL / PostgreSQL map registered via `createApp({ cloudDbs })`. |
| **`corge.define.cloudTask`** | `src/cloud/tasks/schema.ts` | `defineCloudTask` | `<I, O>(def: CloudTaskHandlerDefinition<I, O>) => CloudTaskHandlerDefinition<I, O>` | Pure builder for a typed delayed cloud task handler (`kind: 'handler'`). |
| **`corge.define.cloudTasks`** | `src/cloud/tasks/schema.ts` | `defineCloudTasks` | `<T extends CloudTasksMap>(defs: T) => T` | Pure builder for a map of delayed cloud task handlers registered via `createApp({ cloudTasks })`. |
| **`corge.define.webhooks`** | `src/webhooks/schema.ts` | `defineWebhooks` | `<T extends WebhookTargetsMap>(targets: T) => T` | Pure builder for outbound HMAC-signed webhook targets registered via `createApp({ webhooks })`. |
| **`@corgelabs/corge/sql`** | `src/sql.ts` | `pgCore`, `sqlOps` | `import { pgCore, sqlOps } from '@corgelabs/corge/sql'` | Dedicated subpath re-exporting `drizzle-orm/pg-core` (`pgCore`) and `drizzle-orm` (`sqlOps`) for PostgreSQL schemas & queries. |
| **`corge.db.create`** | `src/db/service.ts` | `DbService.create` | `<N>(name: N, data: InsertData<N>, ctx?: DbCallContext) => Promise<SelectModel<N>>` | Validates schema, checks RBAC `'create'` permission, and writes new Firestore doc. |
| **`corge.db.read`** | `src/db/service.ts` | `DbService.read` | `<N>(name: N, id: EntryId, includeDeleted?: boolean, ctx?: DbCallContext) => Promise<SelectModel<N> \| undefined>` | Reads doc by ID, normalizes Timestamps, and enforces RBAC `'read'` scope. |
| **`corge.db.list`** | `src/db/service.ts` | `DbService.list` | `<N>(name: N, options?: DbListOptions<SelectModel<N>>, ctx?: DbCallContext) => Promise<SelectModel<N>[]>` | Queries/batches docs with RBAC auto-scoping and index-fallback sorting. |
| **`corge.db.listPage`** | `src/db/service.ts` | `DbService.listPage` | `<N>(name: N, options?: DbListOptions<SelectModel<N>>, ctx?: DbCallContext) => Promise<DbListPage<SelectModel<N>>>` | Wraps `list` returning explicit `{ items, nextCursor }`. |
| **`corge.db.update`** | `src/db/service.ts` | `DbService.update` | `<N>(name: N, id: EntryId, patch: UpdateData<N>, ctx?: DbCallContext) => Promise<{ id: EntryId; updated: true }>` | Strips immutable/owner fields, validates partial schema, enforces RBAC `'write'`, updates doc. |
| **`corge.db.delete`** | `src/db/service.ts` | `DbService.delete` | `<N>(name: N, id: EntryId, ctx?: DbCallContext) => Promise<{ id: EntryId; deleted: true }>` | Soft-deletes doc (`deleted: true`) after RBAC `'delete'` check. |
| **`corge.db.hardDelete`** | `src/db/service.ts` | `DbService.hardDelete` | `<N>(name: N, id: EntryId, ctx?: DbCallContext) => Promise<{ id: EntryId; deleted: true; hard: true }>` | Permanently deletes doc, GCS file/chat subcollections, and runs `onHardDelete` hook. |
| **`corge.db.canAccess`** | `src/db/service.ts` | `DbService.canAccess` | `<N>(name: N, doc: SelectModel<N>, userId?: EntryId, action?: DbAction, role?: DbRole) => Promise<boolean>` | Evaluates RBAC matrix (`any` vs `own` + `#isEntryOwner`) for `doc`. |
| **`corge.db.firestore`** | `src/db/service.ts` | `DbService.firestore` | `(isDev?: boolean) => Firestore` | Returns raw `firebase-admin/firestore` instance for prod or dev DB. |
| **`corge.db.bucket`** | `src/db/service.ts` | `DbService.bucket` | `(isDev?: boolean) => Bucket` | Returns raw Firebase Storage `Bucket` instance for prod or dev. |
| **`corge.files.upload`** | `src/files/service.ts` | `FilesService.upload` | `(input: FileBody, userId?: EntryId) => Promise<{ ref: FileRef }>` | Content-addressed upload (`<userId>_<sha256_24>`) to GCS + `file` collection with Saga rollback. |
| **`corge.files.getSignedUploadUrl`** | `src/files/service.ts` | `FilesService.getSignedUploadUrl` | `(input: SignedUploadInput, userId?: EntryId, expiresInMs?: number) => Promise<SignedUploadUrlResult>` | Generates V4 GCS signed `PUT` URL with automatic SHA-256 deduplication check. |
| **`corge.files.getSignedDownloadUrl`** | `src/files/service.ts` | `FilesService.getSignedDownloadUrl` | `(ref: FileRef, expiresInMs?: number) => Promise<SignedDownloadUrlResult>` | Verifies caller access + `file` metadata exists and generates V4 GCS signed `GET` URL. |
| **`corge.files.get`** | `src/files/service.ts` | `FilesService.get` | `(ref: FileRef) => Promise<FileBody>` | Enforces caller access, downloads file bytes + metadata in parallel, and validates `FileBody`. |
| **`corge.files.list`** | `src/files/service.ts` | `FilesService.list` | `(options?: DbListOptions<SelectModel<'file'>>) => Promise<SelectModel<'file'>[]>` | Lists `file` metadata records (auto-scoped to `corge.userId` for non-admins). |
| **`corge.files.download`** | `src/files/service.ts` | `FilesService.download` | `(ref: FileRef) => Promise<Buffer>` | Enforces caller access and downloads raw `Buffer` from Firebase Storage bucket. |
| **`corge.files.delete`** | `src/files/service.ts` | `FilesService.delete` | `(ref: FileRef) => Promise<{ ref: FileRef; deleted: true }>` | Soft-deletes `file` metadata record in Firestore after access check. |
| **`corge.files.hardDelete`** | `src/files/service.ts` | `FilesService.hardDelete` | `(ref: FileRef) => Promise<{ ref: FileRef }>` | Permanently deletes file from GCS and Firestore inside a reversible `step` with Saga rollback and post-commit `_trash/` cleanup. |
| **`corge.files.canAccess`** | `src/files/service.ts` | `FilesService.canAccess` | `(ref: string, userId?: EntryId, role?: DbRole) => boolean` | $O(1)$ prefix check verifying `ref.slice(0, -25) === userId` (or admin). |
| **`corge.files.bucket`** | `src/files/service.ts` | `FilesService.bucket` | `(isDev?: boolean) => Bucket` | Returns raw Firebase Storage `Bucket` instance for prod or dev. |
| **`corge.ai.languageModel`** | `src/ai/service.ts` | `AiService.languageModel` | `(modelOrTier?: string, providerOverride?: AiProvider) => LanguageModelV4` | Returns resilient multi-provider `LanguageModelV4` proxy with per-provider circuit breakers and failover. |
| **`corge.ai.describeImage`** | `src/ai/service.ts` | `AiService.describeImage` | `(imageUrl: string, signal?: AbortSignal) => Promise<string>` | Multimodal image description across Vertex / Anthropic / OpenAI with automatic AI quota enforcement & token metering. |
| **`corge.ai.vision`** | `src/ai/service.ts` | `AiService.vision` | `(documentUrl: string, opts?: VisionOptions) => Promise<VisionResult>` | Google Cloud Document AI (`OCR_PROCESSOR`) + single-pass Vertex `gemini-3.5-flash-lite` structured extraction + Anthropic/OpenAI multimodal failover. |
| **`corge.ai.decide`** | `src/ai/service.ts` | `AiService.decide` | `(state: unknown, questions: Record<string, DecisionQuestion>, signal?: AbortSignal) => Promise<DecideResult>` | Google Gemini Decisions API (`gemini-decision-1`: `noul`, `choice`, `score`) + OpenAI/Anthropic failover under circuit breaker. |
| **`corge.ai.generate`** | `src/ai/service.ts` | `AiService.generate` | `<O = string>(promptOrMessages: string \| ModelMessage[], opts?: AiGenerateOptions<O>) => Promise<AiGenerateResult<O>>` | Multi-provider Vertex / Anthropic / OpenAI text or structured Zod output generation under circuit breaker. |
| **`corge.ai.embed`** | `src/ai/service.ts` | `AiService.embed` | `(text: string, signal?: AbortSignal) => Promise<number[] \| null>` | Generates 768-dim embedding vector via Vertex `text-embedding-005` / OpenAI / Jina (null if `< 15` chars). |
| **`corge.attachments.scan`** | `src/attachments/service.ts` | `AttachmentsService.scan` | `(raw: ScanAttachmentInput, opts?: { types?: AttachmentTypesMap; step?: StepRunner }) => Promise<FileScan>` | Enforces file RBAC, singleflight + tenant-isolated SHA-256 cache (`#findTenantScanByShaSum`) + single-pass OCR → classify → structured extract → persist pipeline. |
| **`corge.attachments.process`** | `src/attachments/service.ts` | `AttachmentsService.process` | `(raw: ProcessAttachmentsInput, opts?: { types?: AttachmentTypesMap; step?: StepRunner }) => Promise<ProcessAttachmentsOutput>` | Enforces file RBAC, batch preloads `file` docs, and fans out `#scanTask` via `step.map` with `shortCircuit`. |
| **`corge.attachments.classify`** | `src/attachments/service.ts` | `AttachmentsService.classify` | `(markdown: string, types?: AttachmentTypesMap) => Promise<{ attachmentType: string; confidence: number }>` | Classifies document markdown into a registered `AttachmentTypesMap` key via Gemini Decisions `choice`. |
| **`corge.tasks.status`** | `src/tasks/service.ts` | `TasksService.status` | `<O = unknown>(taskId: string) => Promise<TaskStatusRecord<O>>` | Reads `_tasks/{taskId}`, enforces task ownership, and hydrates GCS Claim-Check response. |
| **`corge.tasks.signal`** | `src/tasks/service.ts` | `TasksService.signal` | `(taskId: string, signalName: string, payload?: unknown) => Promise<{ taskId: string; signaled: true }>` | Stores signal in `_tasks/{taskId}.signals`, increments `epoch` if waiting, and wakes workflow. |
| **`corge.tasks.cancel`** | `src/tasks/service.ts` | `TasksService.cancel` | `(taskId: string) => Promise<{ taskId: string; status: TaskStatus }>` | Bumps `epoch` to `'compensating'`, aborts local worker or runs replay-only Saga compensation, returns final `TaskStatus` (`'cancelled'` or existing terminal status). |
| **`corge.auth.getUser`** | `src/auth/service.ts` | `AuthService.getUser` | `(uid: EntryId) => Promise<AuthUser \| undefined>` | Fetches Firebase `UserRecord` + `user_auth_meta` doc in parallel and merges into `AuthUser`. |
| **`corge.auth.listUsers`** | `src/auth/service.ts` | `AuthService.listUsers` | `(opts?: boolean \| { includeDeleted?; limit?; pageToken? }) => Promise<AuthUser[]>` | Lists Firebase Auth users mapped to `AuthUser`. |
| **`corge.auth.listUsersPage`** | `src/auth/service.ts` | `AuthService.listUsersPage` | `(opts?: { includeDeleted?; limit?; pageToken? }) => Promise<{ users: AuthUser[]; nextPageToken?: string }>` | Paginated listing of Firebase Auth users. |
| **`corge.auth.setClaims`** | `src/auth/service.ts` | `AuthService.setClaims` | `(uid: EntryId, claims: Record<string, unknown> \| null) => Promise<void>` | Sets Firebase custom claims, evicts local token cache, and records global revocation watermark. |
| **`corge.auth.blockUser`** | `src/auth/service.ts` | `AuthService.blockUser` | `(userId?: EntryId, blocked?: boolean) => Promise<{ userId: EntryId; blocked: boolean }>` | Disables/enables Firebase Auth user, revokes refresh tokens, and updates `_system/auth_revocations`. |
| **`corge.auth.eraseUser`** | `src/auth/service.ts` | `AuthService.eraseUser` | `(raw: EraseUserInput, s?: StepRunner) => Promise<EraseUserOutput>` | Durable GDPR erasure: optional GCS Firestore export, cascade-deletes files/chats/collections/tasks/auth. |
| **`corge.auth.signInSocial`** | `src/auth/service.ts` | `AuthService.signInSocial` | `(input: SocialSignInInput) => Promise<{ user: AuthUser; sessionCookie: string }>` | Verifies Google/Apple OIDC ID token (fail-closed `503 OIDC_NOT_CONFIGURED` unless client IDs configured), links account, and mints session. |
| **`corge.auth.sendVerificationEmail`** | `src/auth/service.ts` | `AuthService.sendVerificationEmail` | `(userId?: EntryId) => Promise<{ sent: true; expiresInMinutes: number }>` | Issues 6-digit OTP + 32-byte URL token in `auth_tokens` and dispatches verification email. |
| **`corge.auth.verifyEmail`** | `src/auth/service.ts` | `AuthService.verifyEmail` | `(input: VerifyEmailInput) => Promise<{ verified: true; userId: string }>` | Consumes `verify_email` token in transaction, sets `emailVerified: true`, and evicts token cache. |
| **`corge.auth.forgotPassword`** | `src/auth/service.ts` | `AuthService.forgotPassword` | `(input: ForgotPasswordInput) => Promise<{ sent: true }>` | Enumeration-safe password reset OTP/token issuer (`reset_password`). |
| **`corge.auth.resetPassword`** | `src/auth/service.ts` | `AuthService.resetPassword` | `(input: ResetPasswordInput) => Promise<{ reset: true }>` | Consumes `reset_password` token, updates password, and revokes all user sessions/tokens. |
| **`corge.auth.setRecoveryEmail`** | `src/auth/service.ts` | `AuthService.setRecoveryEmail` | `(input: SetRecoveryEmailInput, userId?: EntryId) => Promise<{ recoveryEmail: string; recoveryEmailVerified: false; sent: true }>` | Stores unverified `recoveryEmail` in `user_auth_meta` and sends `verify_recovery_email` OTP. |
| **`corge.auth.verifyRecoveryEmail`** | `src/auth/service.ts` | `AuthService.verifyRecoveryEmail` | `(input: VerifyRecoveryEmailInput, userId?: EntryId) => Promise<{ recoveryEmail: string; recoveryEmailVerified: true; verified: true }>` | Consumes `verify_recovery_email` token and marks `recoveryEmailVerified: true`. |
| **`corge.auth.initiateAccountRecovery`** | `src/auth/service.ts` | `AuthService.initiateAccountRecovery` | `(input: InitiateAccountRecoveryInput) => Promise<{ initiated: true }>` | Enumeration-safe recovery OTP dispatch to verified secondary recovery email (`account_recovery`). |
| **`corge.auth.completeAccountRecovery`** | `src/auth/service.ts` | `AuthService.completeAccountRecovery` | `(input: CompleteAccountRecoveryInput) => Promise<{ user: AuthUser; sessionCookie: string }>` | Consumes `account_recovery` token, updates primary email with `emailVerified: false`, revokes old sessions, sends fresh `verify_email` OTP, and mints session. |
| **`corge.chat.ask`** | `src/chat/service.ts` | `ChatService.ask` | `(agentOrId: string \| AgentConfig, prompt: string \| ModelMessage[], options?: AskAgentOptions) => Promise<{ text: string; messages: ModelMessage[] }>` | Runs hybrid context retrieval + multi-step `stream` turn and resolves final `{ text, messages }`. |
| **`corge.chat.stream`** | `src/chat/service.ts` | `ChatService.stream` | `(agent: AgentConfig, messages: ModelMessage[], userId?: EntryId, opts?: RunAgentOptions) => Promise<StreamTextResult<any, any>>` | Executes `streamText` with prompt caching, dynamic context block, `toolPresets` activeTools, optional `codeMode: true`, and `maxSteps`. |
| **`corge.chat.messages`** | `src/chat/service.ts` | `ChatService.messages` | `(chatId: EntryId, opts?: ListChatMessagesOptions) => Promise<ChatMessagePublic[]>` | Enforces chat ownership and lists paginated messages from `chat/{chatId}/messages` in chronological order. |
| **`corge.chat.cancel`** | `src/chat/service.ts` | `ChatService.cancel` | `(chatId: EntryId) => Promise<{ chatId: string; cancelled: true }>` | Clears `activeGenerationId` in Firestore (triggering remote `onSnapshot` abort) and aborts local controller. |
| **`corge.chat.retrieveContext`** | `src/chat/service.ts` | `ChatService.retrieveContext` | `(opts: Omit<HybridRetrievalOptions, 'userId'> & { userId?: EntryId }) => Promise<HybridRetrievalResult>` | Runs sliding window, in-chat + cross-chat vector recall, `resolveUserContext`, and Gemini Decisions InfoBase selection in parallel. |
| **`corge.chat.getContext`** | `src/chat/service.ts` | `ChatService.getContext` | `(prompt: string, catalog?: readonly ContextItemSpec[], options?: GetContextOptions) => Promise<ContextEntry[]>` | Filters InfoBase catalog by `audiences`, scores relevance via Gemini Decisions `noul`, and loads matched `.md` files. |
| **`corge.emails.send`** | `src/emails/service.ts` | `EmailsService.send` | `<T>(input: SendEmailInput<T>, opts?: EmailCallOptions) => Promise<SendEmailResult>` | Sends a transactional email across Resend, Postmark, or Mailtrap (or `'dev'`) with ordered runtime failover, idempotency, suppression check, and `email_log` audit entry. |
| **`corge.emails.sendBatch`** | `src/emails/service.ts` | `EmailsService.sendBatch` | `(inputs: SendEmailInput[], opts?: EmailCallOptions) => Promise<SendBatchEmailResult>` | Sends up to 100 transactional emails in a single native batch (`/emails/batch`, `/email/batch`, `/api/batch`) with runtime failover. |
| **`corge.emails.sendAuthEmail`** | `src/emails/service.ts` | `EmailsService.sendAuthEmail` | `(purpose: AuthEmailPurpose, to: string, vars?: Partial<AuthEmailVariables>, opts?: EmailCallOptions) => Promise<SendEmailResult>` | Dispatches a transactional auth email (`verify_email`, `reset_password`, `verify_recovery_email`, `account_recovery`, `welcome`, `security_alert`). |
| **`corge.emails.getLog`** | `src/emails/service.ts` | `EmailsService.getLog` | `(emailId: EntryId) => Promise<SelectModel<'email_log'> \| undefined>` | Reads an `email_log` delivery audit document by ID. |
| **`corge.emails.listLogs`** | `src/emails/service.ts` | `EmailsService.listLogs` | `(options?: DbListOptions<SelectModel<'email_log'>>) => Promise<SelectModel<'email_log'>[]>` | Lists `email_log` records with filtering and pagination. |
| **`corge.emails.isSuppressed`** | `src/emails/service.ts` | `EmailsService.isSuppressed` | `(email: string) => Promise<boolean>` | Checks whether a recipient address is on the `email_suppression` bounce/complaint list. |
| **`corge.payments.createCheckout`** | `src/payments/service.ts` | `PaymentsService.createCheckout` | `(input: CreateCheckoutInput, opts?: PaymentCallOptions) => Promise<CheckoutSessionResult>` | Creates a hosted Stripe / Dodo / Paddle checkout session (with ordered runtime failover; `custom` line items are admin-only via HTTP). |
| **`corge.payments.createPaymentLink`** | `src/payments/service.ts` | `PaymentsService.createPaymentLink` | `(input: CreatePaymentLinkInput, opts?: PaymentCallOptions) => Promise<PaymentLinkResult>` | Generates a shareable Stripe / Dodo / Paddle payment link (`custom` line items are admin-only via HTTP). |
| **`corge.payments.createInvoice`** | `src/payments/service.ts` | `PaymentsService.createInvoice` | `(input: CreateInvoiceInput, opts?: PaymentCallOptions) => Promise<InvoiceResult>` | Creates and finalizes a Stripe / Dodo / Paddle invoice with hosted payment URL and PDF link (`custom` line items are admin-only via HTTP). |
| **`corge.payments.charge`** | `src/payments/service.ts` | `PaymentsService.charge` | `(input: DirectChargeInput, opts?: PaymentCallOptions) => Promise<ChargeResult>` | Executes a direct one-time charge and automatically applies product `grants` on `status === 'succeeded'` (`custom` line items are admin-only via HTTP). |
| **`corge.payments.subscribe`** | `src/payments/service.ts` | `PaymentsService.subscribe` | `(input: SubscribeInput, opts?: PaymentCallOptions) => Promise<SubscribeResult>` | Subscribes the caller to a defined free or recurring plan tier (`month` / `year` / `free`). |
| **`corge.payments.changeSubscriptionTier`** | `src/payments/service.ts` | `PaymentsService.changeSubscriptionTier` | `(input: ChangeTierInput, opts?: PaymentCallOptions) => Promise<SubscriptionRecord>` | Upgrades or downgrades an active subscription tier; non-admins are restricted to `prorated_immediately` (+ Stripe `error_if_incomplete`) on upgrades (`403` on override). |
| **`corge.payments.cancelSubscription`** | `src/payments/service.ts` | `PaymentsService.cancelSubscription` | `(input?: CancelSubscriptionInput, opts?: PaymentCallOptions) => Promise<SubscriptionRecord>` | Cancels the caller's active subscription immediately or at the end of the current billing period. |
| **`corge.payments.createPortalSession`** | `src/payments/portal.ts` | `PaymentsService.createPortalSession` | `(input?: CreatePortalSessionInput, opts?: PaymentCallOptions) => Promise<PortalSessionResult>` | Creates a Stripe / Paddle / Dodo customer billing portal session URL (returns `404 NO_BILLING_CUSTOMER` if missing). |
| **`corge.payments.getSubscription`** | `src/payments/service.ts` | `PaymentsService.getSubscription` | `(userId?: EntryId) => Promise<CustomerBillingSummary>` | Returns the caller's current plan tier, subscription status, and bonus token/credit balances. |
| **`corge.payments.getUsage`** | `src/payments/service.ts` | `PaymentsService.getUsage` | `(userId?: EntryId) => Promise<UsageStatusResult>` | Returns the caller's current billing period AI token and custom metric usage vs plan limits. |
| **`corge.payments.checkQuota`** | `src/payments/service.ts` | `PaymentsService.checkQuota` | `(metric?: string, requiredAmount?: number, userId?: EntryId, throwOnExceeded?: boolean) => Promise<QuotaCheckResult>` | Evaluates plan quota + bonus balance + overage allowance (throws `402 QUOTA_EXCEEDED` when `throwOnExceeded = true`). |
| **`corge.payments.recordUsage`** | `src/payments/service.ts` | `PaymentsService.recordUsage` | `(input: RecordUsageInput, opts?: PaymentCallOptions) => Promise<UsageStatusResult>` | Atomically increments `payment_usage`, deducts bonus balances, and ingests overage meter/charge events to Stripe, Dodo, or Paddle (with durable retry). |
| **`corge.cloud.db.<alias>`** | `src/cloud/db/service.ts` | `CloudDbService.createProxy` | `CloudDbHandle<TSchema>` (`isConfigured`, `pool`, `drizzle`, `transaction`, `advisoryLock`, `query`, `health`, `close`) | Zero-collision typed proxy for multi-alias Cloud SQL / PostgreSQL (`pg.Pool` + `drizzle-orm`, strict TLS, 64-bit `hashtextextended` advisory locks). |
| **`corge.cloud.listDbs`** | `src/cloud/service.ts` | `CloudService.listDbs` | `() => string[]` | Lists all enabled registered Cloud SQL / PostgreSQL alias names. |
| **`corge.cloud.closeAllDbs`** | `src/cloud/service.ts` | `CloudService.closeAllDbs` | `() => Promise<void>` | Drains and closes all cached prod/dev PostgreSQL connection pools across all aliases. |
| **`corge.cloud.tasks.schedule`** | `src/cloud/tasks/service.ts` | `CloudTasksService.schedule` | `(input: ScheduleCloudTaskInput, opts?: ScheduleCloudTaskOptions) => Promise<ScheduleCloudTaskResult>` | Schedules delayed execution up to 5 years (28-day hop-chaining) with tenant-scoped `ctd_*` deduplication. |
| **`corge.cloud.tasks.executeTask`** | `src/cloud/tasks/service.ts` | `CloudTasksService.executeTask` | `(job: CloudTaskExecutionJob, opts?: { nowMs?; signal? }) => Promise<CloudTaskExecuteResult>` | Claims due task lease, performs live fail-closed caller re-authorization, hops or dispatches `route`/`handler`/`code`/`http`. |
| **`corge.cloud.tasks.status`** | `src/cloud/tasks/service.ts` | `CloudTasksService.status` | `(taskId: string, opts?: { isDev? }) => Promise<CloudTaskRecord>` | Reads a `cloud_task` record with ownership enforcement. |
| **`corge.cloud.tasks.list`** | `src/cloud/tasks/service.ts` | `CloudTasksService.list` | `(opts?: { status?; kind?; limit?; isDev? }) => Promise<CloudTaskRecord[]>` | Lists caller-owned (or all for admin) scheduled cloud tasks. |
| **`corge.cloud.tasks.cancel`** | `src/cloud/tasks/service.ts` | `CloudTasksService.cancel` | `(taskId: string, opts?: { isDev? }) => Promise<{ taskId: string; status: 'cancelled' }>` | Marks a scheduled/hopping task `'cancelled'` and deletes the underlying GCP Cloud Task. |
| **`corge.cloud.push.send`** | `src/cloud/push/service.ts` | `CloudPushService.send` | `(input: SendPushInput, opts?: SendPushOptions) => Promise<SendPushResult>` | Sends an FCM HTTP v1 push notification (`Android`, `APNs`, `WebPush`) with `ignoredTokenSubstrings` filtering & permanent token error detection. |
| **`corge.cloud.push.sendBatch`** | `src/cloud/push/service.ts` | `CloudPushService.sendBatch` | `(inputs: readonly SendPushInput[], opts?: SendPushOptions) => Promise<SendBatchPushResult>` | Sends FCM HTTP v1 notifications in bounded 20-way batches under `cloud-push-fcm` circuit breaker. |
| **`corge.code.resolveScopes`** | `src/code/service.ts` | `CodeModeService.resolveScopes` | `(userId: EntryId, role: DbRole, explicitScopes?: readonly string[], signal?: AbortSignal) => Promise<readonly string[]>` | Resolves caller scopes (`['*']` for admin, else `resolveCallerScopes` or `[]`). |
| **`corge.code.search`** | `src/code/service.ts` | `CodeModeService.search` | `(input?: CodeSearchInput, opts?) => Promise<CodeSearchResult>` | Discovers permitted routes and SDK namespaces with compact TypeScript (`.d.ts`) signatures for Code Mode. |
| **`corge.code.execute`** | `src/code/service.ts` | `CodeModeService.execute` | `<T = unknown>(input: CodeExecuteInput, opts?: CodeExecuteOptions) => Promise<CodeExecuteResult<T>>` | Executes live JS/TS inside a worker-threaded QuickJS-WASI sandbox (`maxConcurrentExecutions`, `cpuTimeoutMs`, opt-in `allowDbAccess`). |
| **`corge.webhooks.verifyHmac`** | `src/webhooks/service.ts` | `WebhooksService.verifyHmac` | `(source: Context<AppEnv> \| HeaderSource, rawBody: string, spec: WebhookHmacSpec, opts?) => HmacVerifyResult` | Constant-time `timingSafeEqual` inbound HMAC-SHA256 verification (`canonical-request` or `timestamp-body`) from Hono `Context`, Web `Request`, `Headers`, or header maps with replay window and fail-closed `MISSING_REQUEST_META`. |
| **`corge.webhooks.signRequest`** | `src/webhooks/service.ts` | `WebhooksService.signRequest` | `(url: string, method: string, rawBody: string, spec: WebhookHmacSpec, opts?) => Record<string, string>` | Computes outbound HMAC-SHA256 signing headers for a target request. |
| **`corge.webhooks.emit`** | `src/webhooks/service.ts` | `WebhooksService.emit` | `(eventType: string, payload: Record<string, unknown>, opts?: EmitWebhookOptions) => Promise<EmitWebhookResult>` | Matches glob targets, deduplicates in `webhook_delivery`, and delivers durably via `_corge.webhook.deliver` (or inline when `wait: true`). |
| **`corge.webhooks.deliverTo`** | `src/webhooks/service.ts` | `WebhooksService.deliverTo` | `(opts: DeliverWebhookOptions) => Promise<DeliverWebhookResult>` | Delivers a dynamic outbound webhook to a caller-provided public URL using DNS-pinned transport, optional HMAC signing, redirect blocking, and bounded retries. |
| **`corge.webhooks.listDeliveries`** | `src/webhooks/service.ts` | `WebhooksService.listDeliveries` | `(options?: DbListOptions<SelectModel<'webhook_delivery'>>) => Promise<SelectModel<'webhook_delivery'>[]>` | Lists `webhook_delivery` audit records (admin-only RBAC). |
| **`corge.schemas.*`** | `src/runtime.ts` + domain `schema.ts` | 52 Zod Schemas | `{ entryId, fileRef, fileScan, fileScanError, fileBody, fileType, signedUploadInput, processedAttachment, scanAttachmentInput, scanAttachmentOutput, processAttachmentsInput, processAttachmentsOutput, saveChatBody, streamChatBody, openaiCompletionsBody, errorBodySchema, emailLogStatusSchema, emailAttachmentInputSchema, sendEmailInputSchema, sendBatchEmailInputSchema, emailLogsQuerySchema, emailWebhookParamsSchema, sendEmailResultSchema, sendBatchEmailResultSchema, createCheckoutInput, createPaymentLinkInput, createInvoiceInput, directChargeInput, subscribeInput, changeTierInput, cancelSubscriptionInput, createPortalSessionInput, recordUsageInput, paymentWebhookParamsSchema, checkoutSessionResultSchema, paymentLinkResultSchema, invoiceResultSchema, chargeResultSchema, subscribeResultSchema, subscriptionRecordSchema, portalSessionResultSchema, customerBillingSummarySchema, usageStatusResultSchema, quotaCheckResultSchema, scheduleCloudTaskInput, cloudTaskStatusSchema, cloudTaskRecordSchema, cloudTaskIdParams, listCloudTasksQuery, sendPushInput, codeSearchInput, codeExecuteInput }` | Reusable Zod schemas for route/collection definitions. |
| **`corge.errors.*`** | `src/utils/errors.ts` | `ErrorsService` | `{ httpError, CorgeHttpException, buildErrorBody, isCorgeHttpException, extractHttpErrorBody, nonRetryableError, NonRetryableError, isNonRetryableError, CircuitBreakerOpenError, StaleWorkerEpochError, isStaleWorkerEpochError, parseDuration, toHttpError }` | Structured HTTP errors (`CorgeHttpException`), non-retryable workflow signals, epoch fence errors, and duration parser. |

---

### 3.2 Master `corge.internals.*` Engine Hooks Map

Accessed via the non-enumerable `corge.internals` prototype getter (`src/index.ts`), exposing **117** leaf hooks across **10** groups (`resilience`, `context`, `registry`, `workflows`, `auth`, `emails`, `payments`, `cloud`, `code`, `webhooks`):

| Group | Property Path | Source File | Backing Implementation | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **`resilience`** | `corge.internals.resilience.singleflight` | `src/utils/breaker.ts` | `ResilienceService.singleflight` | Coalesces concurrent in-flight promises by `tenant:<userId>:<key>` or `global:<key>`. |
| **`resilience`** | `corge.internals.resilience.withConcurrencyLimit` | `src/utils/breaker.ts` | `ResilienceService.withConcurrencyLimit` | Caps concurrent executions per key (used by Code Mode `maxConcurrentExecutions`; throws `429 CONCURRENCY_LIMIT_EXCEEDED`). |
| **`resilience`** | `corge.internals.resilience.acquireLimit` | `src/utils/breaker.ts` | `ResilienceService.acquireLimit` | Sliding-window rate limiter for `docai`, `decisions`, `ai`, `workflows`, `firestore`, `storage`, `emails`, `payments`, `webhooks`, `cloudDb`, `codeMode` buckets. |
| **`resilience`** | `corge.internals.resilience.chargeLimit` | `src/utils/breaker.ts` | `ResilienceService.chargeLimit` | Charges multi-unit page/batch cost against an upstream token bucket. |
| **`resilience`** | `corge.internals.resilience.syncLimit` | `src/utils/breaker.ts` | `ResilienceService.syncLimit` | Synchronizes a local token bucket with upstream rate-limit headers. |
| **`resilience`** | `corge.internals.resilience.acquireHttpLimit` | `src/utils/breaker.ts` | `ResilienceService.acquireHttpLimit` | Fixed-window in-memory counter rate limiter for HTTP user/IP keys (throws `429` with `Retry-After`). |
| **`resilience`** | `corge.internals.resilience.getCircuitBreakerState` | `src/utils/breaker.ts` | `ResilienceService.getCircuitBreakerState` | Reads `_system/breaker_${key}` state (with 3s LRU in-memory cache + global singleflight). |
| **`resilience`** | `corge.internals.resilience.resetCircuitBreaker` | `src/utils/breaker.ts` | `ResilienceService.resetCircuitBreaker` | Resets breaker state to `CLOSED` with `failureCount: 0` in memory and Firestore. |
| **`resilience`** | `corge.internals.resilience.circuitBreaker` | `src/utils/breaker.ts` | `ResilienceService.circuitBreaker` | Wraps upstream calls in a 3-state (`CLOSED`/`OPEN`/`HALF_OPEN`) Firestore-synced circuit breaker. |
| **`context`** | `corge.internals.context.run` | `src/index.ts` | `runWithCorge` | Runs an async callback inside `corgeStorage` (`AsyncLocalStorage<CorgeRuntimeState>`). |
| **`context`** | `corge.internals.context.getState` | `src/index.ts` | `getActiveCorgeState` | Returns the current `CorgeRuntimeState \| undefined` from `corgeStorage`. |
| **`context`** | `corge.internals.context.routeDefaults` | `src/router/defaults.ts` | `CORGE_ROUTE_DEFAULTS` | Map of all 65 built-in `CorgeRouteId` base route configurations. |
| **`context`** | `corge.internals.context.getMcpTools` | `src/chat/service.ts` | `ChatService.#getMcpTools` | Returns the filtered `Map<string, WorkflowToolSpec>` of tools with `mcp === true`. |
| **`context`** | `corge.internals.context.authenticateRequest` | `src/router/guard.ts` | `RouterGuardEngine.authenticateRequest` | Authenticates `SDK_API_KEY`, `Authorization: DPoP`, Bearer token, or session cookie with RFC 9449 DPoP & CSRF enforcement. |
| **`context`** | `corge.internals.context.applyRateLimit` | `src/router/guard.ts` | `RouterGuardEngine.applyRateLimit` | Applies route-level or default user/IP HTTP rate limiting using `trustedProxyHops`. |
| **`context`** | `corge.internals.context.enforceCookieCsrf` | `src/router/guard.ts` | `RouterGuardEngine.enforceCookieCsrf` | Enforces `Origin` / `Sec-Fetch-Site` and `Content-Type` / preflight header checks on cookie-authenticated mutations. |
| **`context`** | `corge.internals.context.enforceAgentAccess` | `src/chat/stream.ts` | `ChatStreamEngine.enforceAgentAccess` | Enforces agent-level auth/role gates before chat turns or OpenAI completions. |
| **`context`** | `corge.internals.context.stageAndScanAttachments` | `src/chat/stream.ts` | `ChatStreamEngine.stageAndScanAttachments` | Uploads inline data URLs / verifies `FileRef`s and invokes `attachments.process()` for a chat turn. |
| **`context`** | `corge.internals.context.startChatStreamTurn` | `src/chat/stream.ts` | `ChatStreamEngine.startChatStreamTurn` | Shared turn starter that stages attachments, retrieves hybrid RAG context, and starts `corge.chat.stream`. |
| **`context`** | `corge.internals.context.saveChat` | `src/chat/stream.ts` | `ChatStreamEngine.saveChat` | Creates or updates a `chat` metadata record and persists initial messages. |
| **`context`** | `corge.internals.context.streamChatSse` | `src/chat/stream.ts` | `ChatStreamEngine.streamChatSse` | Tees the AI SDK UI stream to SSE HTTP response while atomically committing messages & embeddings to Firestore. |
| **`context`** | `corge.internals.context.scanShortCircuit` | `src/attachments/service.ts` | `AttachmentsService.#scanShortCircuit` | Pre-enqueue `attachments.scan` Firestore cache short-circuit (~15ms). |
| **`context`** | `corge.internals.context.processShortCircuit` | `src/attachments/service.ts` | `AttachmentsService.#processShortCircuit` | Pre-enqueue `attachments.process` batch cache short-circuit when all refs are already scanned. |
| **`context`** | `corge.internals.context.aiLanguageModel` | `src/ai/service.ts` | `AiService.internals.languageModel` | Internal metered-handoff language model factory (`meteredByCaller = true`) preventing double quota/usage accounting in `ChatService.stream`. |
| **`registry`** | `corge.internals.registry.registerCollections` | `src/db/schema.ts` | `registerCollections` | Registers custom collections into `collectionRegistry` (preserving all 11 corge collections on reset). |
| **`registry`** | `corge.internals.registry.unregisterCollections` | `src/db/schema.ts` | `unregisterCollections` | Removes custom collections from `collectionRegistry` (refuses to delete the 11 corge collections). |
| **`registry`** | `corge.internals.registry.getAttachmentTypes` | `src/attachments/schema.ts` | `getRegisteredAttachmentTypes` | Returns the live `registeredAttachmentTypes` map. |
| **`registry`** | `corge.internals.registry.registerAttachmentTypes` | `src/attachments/schema.ts` | `registerAttachmentTypes` | Registers document classification/extraction `AttachmentTypesMap` entries. |
| **`registry`** | `corge.internals.registry.registerEmailTemplates` | `src/emails/schema.ts` | `registerEmailTemplates` | Registers transactional `EmailTemplatesMap` definitions into `registeredEmailTemplates`. |
| **`registry`** | `corge.internals.registry.clearEmailTemplates` | `src/emails/schema.ts` | `clearEmailTemplates` | Clears registered email templates. |
| **`registry`** | `corge.internals.registry.getEmailTemplate` | `src/emails/schema.ts` | `getEmailTemplate` | Looks up a registered `EmailTemplateDefinition` by template ID. |
| **`registry`** | `corge.internals.registry.getRegisteredEmailTemplates` | `src/emails/schema.ts` | `getRegisteredEmailTemplates` | Returns all registered `EmailTemplatesMap` definitions. |
| **`registry`** | `corge.internals.registry.registerPlans` | `src/payments/schema.ts` | `registerPlans` | Registers `PlansMap` definitions into `registeredPlans` and enables `CORGE_CONFIG.payments.enabled`. |
| **`registry`** | `corge.internals.registry.registerProducts` | `src/payments/schema.ts` | `registerProducts` | Registers `ProductsMap` definitions into `registeredProducts` and enables `CORGE_CONFIG.payments.enabled`. |
| **`registry`** | `corge.internals.registry.clearPaymentDefinitions` | `src/payments/schema.ts` | `clearPaymentDefinitions` | Clears `registeredPlans` and `registeredProducts` and resets `CORGE_CONFIG.payments.enabled = false`. |
| **`registry`** | `corge.internals.registry.getPlanDefinition` | `src/payments/schema.ts` | `getPlanDefinition` | Looks up a registered `PlanDefinition` by plan ID. |
| **`registry`** | `corge.internals.registry.getProductDefinition` | `src/payments/schema.ts` | `getProductDefinition` | Looks up a registered `ProductDefinition` by product ID. |
| **`registry`** | `corge.internals.registry.getRegisteredPlans` | `src/payments/schema.ts` | `getRegisteredPlans` | Returns all registered `PlanDefinition` entries. |
| **`registry`** | `corge.internals.registry.getRegisteredProducts` | `src/payments/schema.ts` | `getRegisteredProducts` | Returns all registered `ProductDefinition` entries. |
| **`registry`** | `corge.internals.registry.ensureFirebaseApp` | `src/db/service.ts` | `ensureFirebaseApp` | Lazily initializes and returns the `firebase-admin` `App` singleton. |
| **`registry`** | `corge.internals.registry.getGcpAccessToken` | `src/db/service.ts` | `DbService.#getGcpAccessToken` | Returns a cached (60s refresh margin) GCP ADC OAuth2 bearer token under global singleflight. |
| **`registry`** | `corge.internals.registry.cascadeEraseUserCollections` | `src/db/erasure.ts` | `DbService.#cascadeEraseUserCollections` | Step-checkpointed GDPR cascade erasure across `file`, `chat`, and all user-related custom collections. |
| **`registry`** | `corge.internals.registry.registerAgents` | `src/chat/service.ts` | `ChatService.#registerAgents` | Registers declarative `AgentConfig` definitions into `agentRegistry`. |
| **`registry`** | `corge.internals.registry.getRegisteredAgents` | `src/chat/service.ts` | `ChatService.#getRegisteredAgents` | Returns a record snapshot of all registered agents. |
| **`registry`** | `corge.internals.registry.getAgentRegistry` | `src/chat/service.ts` | `ChatService.#getAgentRegistry` | Returns the live `Map<string, AgentConfig>` registry. |
| **`registry`** | `corge.internals.registry.registerWorkflowTool` | `src/chat/service.ts` | `ChatService.#registerWorkflowTool` | Registers a sanitized route/workflow tool into `toolRegistry` (for agents and `/api/mcp`). |
| **`registry`** | `corge.internals.registry.clearWorkflowTools` | `src/chat/service.ts` | `ChatService.#clearWorkflowTools` | Clears `toolRegistry` before recompiling routes in `createApp()`. |
| **`registry`** | `corge.internals.registry.registerContextCatalog` | `src/chat/context.ts` | `ChatContextEngine.registerContextCatalog` | Registers the InfoBase `.md` `ContextItemSpec[]` catalog. |
| **`workflows`** | `corge.internals.workflows.createStepRunner` | `src/tasks/steps.ts` | `TaskStepsEngine.createStepRunner` | Factory for durable (`'workflow'`) or in-memory (`'rest'`) `StepRunner` instances. |
| **`workflows`** | `corge.internals.workflows.allWithRollback` | `src/tasks/steps.ts` | `TaskStepsEngine.allWithRollback` | Runs parallel `RollbackLeg<T>[]` and compensates fulfilled legs if any leg rejects. |
| **`workflows`** | `corge.internals.workflows.getContext` | `src/tasks/worker.ts` | `TaskWorkerEngine.getContext` | Returns active `WorkflowContext` from `workflowStorage` (or an `'inline'` default). |
| **`workflows`** | `corge.internals.workflows.useStep` | `src/tasks/service.ts` | `TasksService.#useStep` | Returns active `StepRunner` from `workflowStorage` (or a fresh `'workflow'` runner). |
| **`workflows`** | `corge.internals.workflows.getActiveWorkflowStore` | `src/tasks/worker.ts` | `TaskWorkerEngine.getActiveWorkflowStore` | Returns the active `AsyncLocalStorage` workflow store `{ workflow, step, env } \| undefined`. |
| **`workflows`** | `corge.internals.workflows.dispatch` | `src/tasks/worker.ts` | `TaskWorkerEngine.dispatch` | Dispatches a workflow task (inline or `_tasks` + Cloud Tasks) with deduplication and `watchTask`. |
| **`workflows`** | `corge.internals.workflows.execute` | `src/tasks/worker.ts` | `TaskWorkerEngine.execute` | Worker entrypoint: claims monotonic `epoch`, runs 20s heartbeat, handles yields & Saga compensation. |
| **`workflows`** | `corge.internals.workflows.registerRuntime` | `src/tasks/worker.ts` | `TaskWorkerEngine.registerRuntime` | Binds `workflowRegistry` for worker and child-workflow execution. |
| **`workflows`** | `corge.internals.workflows.getRuntime` | `src/tasks/worker.ts` | `TaskWorkerEngine.getRuntime` | Returns `{ registry }`. |
| **`workflows`** | `corge.internals.workflows.watchTask` | `src/tasks/watcher.ts` | `TaskWatcherEngine.watchTask` | Watches `_tasks/{taskId}` via `onSnapshot` + 5s polling + 65s hedging + `maxWaitMs` detach. |
| **`workflows`** | `corge.internals.workflows.getActiveWatcherCount` | `src/tasks/watcher.ts` | `TaskWatcherEngine.getActiveWatcherCount` | Returns current count of active `watchTask` / `watchers` listeners (for leak verification). |
| **`auth`** | `corge.internals.auth.verifyToken` | `src/auth/session.ts` | `AuthSessionEngine.verifyToken` | Verifies session cookie or Bearer ID token with LRU caching, revocation sync, and singleflight. |
| **`auth`** | `corge.internals.auth.hashToken` | `src/auth/utils.ts` | `hashToken` | Computes SHA-256 hex digest of an OTP code or magic token. |
| **`auth`** | `corge.internals.auth.resolveUserRole` | `src/auth/utils.ts` | `resolveUserRole` | Resolves `'admin' \| 'user' \| 'anon'` from `userId` and optional `explicitRole`. |
| **`auth`** | `corge.internals.auth.tokenCache` | `src/auth/session.ts` | `tokenCache` | In-memory `Map<string, CachedTokenEntry>` (max 2,000 entries, 5m TTL). |
| **`auth`** | `corge.internals.auth.setTokenCache` | `src/auth/session.ts` | `AuthSessionEngine.setTokenCache` | Inserts/updates a verified token in `tokenCache` and starts the 2s background revocation sync timer. |
| **`auth`** | `corge.internals.auth.recordRevocation` | `src/auth/session.ts` | `AuthSessionEngine.recordRevocation` | Evicts user tokens locally and writes revocation timestamp to `_system/auth_revocations`. |
| **`auth`** | `corge.internals.auth.syncRevocations` | `src/auth/session.ts` | `AuthSessionEngine.syncRevocations` | Pulls `_system/auth_revocations` (coalesced via global `singleflight`) and evicts revoked tokens. |
| **`auth`** | `corge.internals.auth.registerTestOidcPublicKey` | `src/auth/oidc.ts` | `AuthOidcEngine.registerTestOidcPublicKey` | Registers an RSA JWK public key for offline OIDC ID token verification in dev/test mode. |
| **`auth`** | `corge.internals.auth.sessionCookie` | `src/config.ts` | `CORGE_CONFIG.auth.sessionCookie` | Cookie name getter (`'session'`). |
| **`auth`** | `corge.internals.auth.refreshCookie` | `src/config.ts` | `CORGE_CONFIG.auth.refreshCookie` | Refresh cookie name getter (`'refresh_session'`, `Path=/api/auth/refresh`). |
| **`auth`** | `corge.internals.auth.warmAuth` | `src/auth/session.ts` | `AuthSessionEngine.getAuthWarm` | Lazy method warming Firebase Auth public key caches (bounded 3s timeout; no-op when `gcpProject` is unset). |
| **`auth`** | `corge.internals.auth.mintCustomToken` | `src/auth/session.ts` | `AuthSessionEngine.mintCustomToken` | Mints a Firebase custom auth token (and optional DPoP-bound `at+jwt` + refresh pair) for a UID. |
| **`auth`** | `corge.internals.auth.createSession` | `src/auth/session.ts` | `AuthSessionEngine.createSession` | Exchanges a Firebase ID token for a short-lived Ed25519 `at+jwt` + hashed rotating refresh token + bound session cookie. |
| **`auth`** | `corge.internals.auth.signUpEmail` | `src/auth/oidc.ts` | `AuthOidcEngine.signUpEmail` | Creates an email/password account via IdentityToolkit, sends verification OTP, and mints a DPoP-bound session pair. |
| **`auth`** | `corge.internals.auth.signInEmail` | `src/auth/oidc.ts` | `AuthOidcEngine.signInEmail` | Authenticates email/password credentials via IdentityToolkit and mints a DPoP-bound session pair. |
| **`auth`** | `corge.internals.auth.revokeSession` | `src/auth/session.ts` | `AuthSessionEngine.revokeSession` | Revokes session/refresh family/DPoP binding, evicts cached tokens, and updates `_system/auth_revocations`. |
| **`auth`** | `corge.internals.auth.setSessionCookie` | `src/auth/session.ts` | `AuthSessionEngine.setSessionCookie` | Writes the `HttpOnly`, `SameSite=Lax`, `Secure`, `Path=/` session cookie onto the Hono response. |
| **`auth`** | `corge.internals.auth.setRefreshCookie` | `src/auth/tokens.ts` | `AuthTokenEngine.setRefreshCookie` | Writes the `HttpOnly`, `SameSite=Lax`, `Secure`, `Path=/api/auth/refresh` refresh cookie onto the Hono response. |
| **`auth`** | `corge.internals.auth.verifyRequestDpop` | `src/auth/dpop.ts` | `AuthDpopEngine.verifyRequestProof` | Verifies an incoming HTTP request's `DPoP` header (`typ`, `alg`, JWK, `htm`, trusted `htu`, `iat`, `ath`, `DPoP-Nonce`, `jti`) and refreshes `DPoP-Nonce`. |
| **`auth`** | `corge.internals.auth.dpopChallengeError` | `src/auth/dpop.ts` | `AuthDpopEngine.dpopChallengeError` | Throws an RFC 9449 `400`/`401` `CorgeHttpException` with `WWW-Authenticate: DPoP ...` and `DPoP-Nonce` headers. |
| **`auth`** | `corge.internals.auth.issueDpopNonce` | `src/auth/dpop.ts` | `AuthDpopEngine.issueNonce` | Mints a stateless HKDF/HMAC-SHA256 rotating `DPoP-Nonce` scoped to `(isDev, origin, bucket)`. |
| **`auth`** | `corge.internals.auth.evaluateStepUp` | `src/auth/step-up.ts` | `AuthStepUpEngine.evaluateStepUp` | Evaluates RFC 9470 raw `auth_time`, `acr` allowlist, RAR `authorization_details`, and single-use `_step_up_tickets`. |
| **`auth`** | `corge.internals.auth.signAccessToken` | `src/auth/tokens.ts` | `AuthTokenEngine.signAccessToken` | Signs a short-lived Ed25519 `at+jwt` carrying `cnf.jkt`, raw `auth_time`, `acr`, `sid`, `fam`, and optional RAR details. |
| **`auth`** | `corge.internals.auth.issueTokenPair` | `src/auth/tokens.ts` | `AuthTokenEngine.issueTokenPair` | Mints a short-lived `at+jwt` + SHA-256 hashed rotating refresh token family (`_refresh_families`, `_refresh_tokens`). |
| **`auth`** | `corge.internals.auth.clearAuthCaches` | `src/auth/service.ts` | `AuthService.internals.clearAuthCaches` | Clears DPoP `jti`/JWKS caches, `tokenCache`, and revocation watermarks for deterministic offline tests. |
| **`emails`** | `corge.internals.emails.dispatchAuthEmail` | `src/emails/service.ts` | `EmailsService.#dispatchAuthEmail` | Dispatches an auth flow email with `onAuthEmail`/`onSend` hooks, template resolution, and dev outbox capture. |
| **`emails`** | `corge.internals.emails.verifyAndProcessWebhook` | `src/emails/webhooks.ts` | `EmailsService.#verifyAndProcessWebhook` | Verifies Resend (Svix), Postmark, or Mailtrap HMAC-SHA256 webhooks, updates `email_log`, and populates `email_suppression`. |
| **`emails`** | `corge.internals.emails.getLastDevEmail` | `src/emails/service.ts` | `EmailsService.#getLastDevEmail` | Retrieves the latest `TransactionalEmailPayload` captured in `#devEmailOutbox`. |
| **`payments`** | `corge.internals.payments.enforceAiQuota` | `src/payments/service.ts` | `PaymentsService.#enforceAiQuota` | Pre-flight AI token quota check invoked automatically by `AiService` and `ChatService.stream` (throws `402 QUOTA_EXCEEDED` on hard cap). |
| **`payments`** | `corge.internals.payments.trackAiUsage` | `src/payments/service.ts` | `PaymentsService.#trackAiUsage` | Post-flight AI token consumption tracker invoked automatically by `AiService` and `ChatService.stream`. |
| **`payments`** | `corge.internals.payments.verifyAndProcessWebhook` | `src/payments/webhooks.ts` + `webhook-normalizers.ts` | `PaymentsService.#verifyAndProcessWebhook` | Verifies Stripe, Dodo Payments, or Paddle HMAC-SHA256 webhooks (incl. `charge.refunded` and `adjustment.created`), persists `payment_transaction`, reconciles `payment_customer` (zeroing `credits` on full refunds), applies product `grants`, and invokes `config.payments.onWebhookEvent` for non-deduplicated, non-stale events. |
| **`payments`** | `corge.internals.payments.buildMeterRetryWorkflowEntry` | `src/payments/usage.ts` | `PaymentsUsageEngine.buildMeterRetryWorkflowEntry` | Builds internal durable workflow `_corge_payment_meter_retry` for retrying failed overage meter ingestion calls. |
| **`cloud`** | `corge.internals.cloud.registerCloudDbs` | `src/cloud/db/service.ts` | `registerCloudDbs` | Registers multi-alias Cloud SQL / PostgreSQL configurations & Drizzle schemas. |
| **`cloud`** | `corge.internals.cloud.getRegisteredCloudDbs` | `src/cloud/db/service.ts` | `getRegisteredCloudDbs` | Returns merged config + schema definitions for all registered Cloud DB aliases. |
| **`cloud`** | `corge.internals.cloud.setTestDb` | `src/cloud/db/service.ts` | `CloudDbService.setTestDb` | Injects a deterministic Drizzle test mock for an alias (prod, dev, or any) without live PostgreSQL. |
| **`cloud`** | `corge.internals.cloud.clearTestDbs` | `src/cloud/db/service.ts` | `CloudDbService.clearTestDbs` | Clears all injected Cloud DB test overrides. |
| **`cloud`** | `corge.internals.cloud.tasks.registerCloudTasks` | `src/cloud/tasks/service.ts` | `registerCloudTasks` | Registers typed delayed cloud task handlers (`kind: 'handler'`). |
| **`cloud`** | `corge.internals.cloud.tasks.getRegisteredCloudTasks` | `src/cloud/tasks/service.ts` | `getRegisteredCloudTasks` | Returns all registered delayed cloud task handlers. |
| **`cloud`** | `corge.internals.cloud.tasks.buildWorkflowEntry` | `src/cloud/tasks/service.ts` | `CloudTasksService.#buildWorkflowEntry` | Builds the internal `_corge.cloud.task.execute` workflow runtime entry. |
| **`cloud`** | `corge.internals.cloud.tasks.executeTask` | `src/cloud/tasks/service.ts` | `CloudTasksService.executeTask` | Direct worker entrypoint to advance hops or execute a scheduled `cloud_task`. |
| **`cloud`** | `corge.internals.cloud.tasks.setTestDispatcher` | `src/cloud/tasks/store.ts` | `setTestDispatcher` | Overrides GCP Cloud Tasks HTTP enqueueing with an in-memory dispatcher for offline tests. |
| **`cloud`** | `corge.internals.cloud.tasks.clearTestDispatcher` | `src/cloud/tasks/store.ts` | `clearTestDispatcher` | Clears the test Cloud Tasks dispatcher, test caller-active checker, and in-memory task store. |
| **`cloud`** | `corge.internals.cloud.tasks.setTestCallerActiveChecker` | `src/cloud/tasks/store.ts` | `setTestCallerActiveChecker` | Overrides live wake-up caller account verification for offline security tests. |
| **`cloud`** | `corge.internals.cloud.push.setTestTransport` | `src/cloud/push/service.ts` | `CloudPushService.internals.setTestTransport` | Injects an offline mock FCM HTTP v1 transport for tests. |
| **`cloud`** | `corge.internals.cloud.push.clearTestTransport` | `src/cloud/push/service.ts` | `CloudPushService.internals.clearTestTransport` | Restores real FCM HTTP v1 fetch transport. |
| **`code`** | `corge.internals.code.registerRouteRuntime` | `src/code/service.ts` | `registerRouteRuntime` | Binds compiled route invokers and `resolveCallerScopes` for Code Mode & Cloud Tasks route invocation. |
| **`code`** | `corge.internals.code.getRegisteredRouteRuntime` | `src/code/service.ts` | `getRegisteredRouteRuntime` | Looks up a compiled route runtime by route key. |
| **`code`** | `corge.internals.code.listRegisteredRouteRuntimes` | `src/code/service.ts` | `listRegisteredRouteRuntimes` | Iterates all compiled route runtimes for Code Mode search & `.d.ts` generation. |
| **`code`** | `corge.internals.code.getCallerScopesResolver` | `src/code/service.ts` | `getCallerScopesResolver` | Returns the registered `resolveCallerScopes` callback. |
| **`code`** | `corge.internals.code.prepareSandboxSource` | `src/code/scanner.ts` | `prepareSandboxSource` | Preprocesses guest JS snippets, rewriting virtual `@corgelabs/corge` imports and rejecting disallowed imports. |
| **`code`** | `corge.internals.code.runCodeInWasmSandbox` | `src/code/sandbox.ts` | `runCodeInWasmSandbox` | Executes prepared JS/TS inside a fresh worker-threaded QuickJS-WASI isolate (`run`) with RAM, CPU, wall-clock & RPC limits. |
| **`code`** | `corge.internals.code.buildCodeSearchResult` | `src/code/dts.ts` | `buildCodeSearchResult` | Filters routes by caller role/scopes and generates compact TypeScript `.d.ts` declarations. |
| **`webhooks`** | `corge.internals.webhooks.registerWebhooks` | `src/webhooks/service.ts` | `registerWebhooks` | Registers outbound `WebhookTargetsMap` targets. |
| **`webhooks`** | `corge.internals.webhooks.getRegisteredWebhooks` | `src/webhooks/service.ts` | `getRegisteredWebhooks` | Returns all registered outbound webhook target definitions. |
| **`webhooks`** | `corge.internals.webhooks.buildWorkflowEntry` | `src/webhooks/service.ts` | `WebhooksService.#buildWorkflowEntry` | Builds the internal `_corge.webhook.deliver` durable delivery workflow entry. |
| **`webhooks`** | `corge.internals.webhooks.deliverJob` | `src/webhooks/service.ts` | `WebhooksService.#deliverTarget` | Executes a single signed webhook HTTP POST with SSRF checks, rate limiting, circuit breaker & status audit. |
| **`webhooks`** | `corge.internals.webhooks.setTestTransport` | `src/webhooks/service.ts` | `WebhooksService.internals.setTestTransport` | Injects an offline mock HTTP transport for outbound webhook tests. |
| **`webhooks`** | `corge.internals.webhooks.clearTestTransport` | `src/webhooks/service.ts` | `WebhooksService.internals.clearTestTransport` | Restores live `fetch` transport and resets test deduplication set. |

---

### 3.3 Master Built-In HTTP Routes (`CORGE_ROUTE_DEFAULTS` — 66 Endpoints)

All **65** built-in routes are defined in [`src/router/defaults.ts`](../src/router/defaults.ts) (re-exported from [`src/router/schema.ts`](../src/router/schema.ts)) and mounted under `/api` in [`src/router/service.ts`](../src/router/service.ts) (plus `ALL /api/mcp` for the scoped MCP server).

> [!IMPORTANT]
> **Explicit Tool Exposure Policy (`v5.0.0`)**: **59** of the 65 built-in routes explicitly set `tool: false` so agents cannot accidentally invoke auth, billing, raw email, file CRUD, or meta routes. **Only 6** built-in routes set `tool: true` (and `mcp: true`): `attachments.scan`, `attachments.process`, `cloud.tasks.schedule`, `cloud.tasks.list`, `cloud.tasks.status`, and `cloud.tasks.cancel`. Consumers can selectively opt in or out via `corge.define.routeOverrides(...)`.

| # | `CorgeRouteId` | HTTP Method & Path | Mode | Default `auth` | Default `guard` | `mcp` | `tool` | Backing Handler & File |
| :-: | :--- | :--- | :---: | :---: | :--- | :---: | :---: | :--- |
| 1 | `'health'` | `GET /api/health` | `'rest'` | `'public'` | — | `false` | `false` | `buildHealthRoute()` (`tasks/routes.ts`; `dpop: 'exempt'`) |
| 2 | `'auth.dpop.nonce'` | `GET /api/auth/dpop/nonce` | `'rest'` | `'public'` | — | `false` | `false` | `corge.internals.auth.issueDpopNonce()` (`auth/routes.ts`; `dpop: 'exempt'`) |
| 3 | `'auth.jwks'` | `GET /api/.well-known/jwks.json` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.getPublicJwks()` (`auth/routes.ts`; `dpop: 'exempt'`) |
| 4 | `'auth.oauth-protected-resource'` | `GET /api/.well-known/oauth-protected-resource` | `'rest'` | `'public'` | — | `false` | `false` | RFC 9728 metadata (`auth/routes.ts`; `dpop: 'exempt'`) |
| 5 | `'auth.custom-token'` | `POST /api/auth/custom-token` | `'rest'` | `'admin'` | — | `false` | `false` | `corge.internals.auth.mintCustomToken()` (`auth/routes.ts`) |
| 6 | `'auth.session.create'` | `POST /api/auth/session` | `'rest'` | `'public'` | — | `false` | `false` | `corge.internals.auth.createSession()` (`auth/routes.ts`) |
| 7 | `'auth.session.get'` | `GET /api/auth/session` | `'rest'` | `'strict'` | — | `false` | `false` | Inline `({ userId }) => ({ userId })` (`auth/routes.ts`) |
| 8 | `'auth.refresh'` | `POST /api/auth/refresh` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.refreshSession()` (`auth/routes.ts`; family rotation + 10s AES-GCM grace) |
| 9 | `'auth.sign-up.email'` | `POST /api/auth/sign-up/email` | `'rest'` | `'public'` | — | `false` | `false` | `corge.internals.auth.signUpEmail()` (`auth/routes.ts`) |
| 10 | `'auth.sign-in.email'` | `POST /api/auth/sign-in/email` | `'rest'` | `'public'` | — | `false` | `false` | `corge.internals.auth.signInEmail()` (`auth/routes.ts`) |
| 11 | `'auth.sign-in.social'` | `POST /api/auth/sign-in/social` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.signInSocial()` (`auth/routes.ts` → `auth/service.ts`) |
| 12 | `'auth.social.link'` | `POST /api/auth/social/link` | `'rest'` | `'strict'` | `stepUp: 300s` | `false` | `false` | `corge.auth.linkSocialProvider()` (`auth/routes.ts` → `auth/service.ts`) |
| 13 | `'auth.step-up.ticket'` | `POST /api/auth/step-up/ticket` | `'rest'` | `'strict'` | `stepUp: 300s` | `false` | `false` | `corge.auth.issueStepUpTicket()` (`auth/routes.ts` → `auth/service.ts`) |
| 14 | `'auth.backchannel-logout'` | `POST /api/auth/backchannel-logout` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.verifyLogoutToken()` (`auth/routes.ts` → `auth/step-up.ts`; `dpop: 'exempt'`) |
| 8 | `'auth.email.send-verification'` | `POST /api/auth/email/send-verification` | `'rest'` | `'user'` | — | `false` | `false` | `corge.auth.sendVerificationEmail()` (`auth/routes.ts` → `auth/service.ts`) |
| 9 | `'auth.email.verify'` | `POST /api/auth/email/verify` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.verifyEmail()` (`auth/routes.ts` → `auth/service.ts`) |
| 10 | `'auth.password.forgot'` | `POST /api/auth/password/forgot` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.forgotPassword()` (`auth/routes.ts` → `auth/service.ts`) |
| 11 | `'auth.password.reset'` | `POST /api/auth/password/reset` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.resetPassword()` (`auth/routes.ts` → `auth/service.ts`) |
| 12 | `'auth.recovery-email.set'` | `POST /api/auth/recovery-email/set` | `'rest'` | `'strict'` | `{ requireEmailVerified: true }` | `false` | `false` | `corge.auth.setRecoveryEmail()` (`auth/routes.ts` → `auth/service.ts`) |
| 13 | `'auth.recovery-email.verify'` | `POST /api/auth/recovery-email/verify` | `'rest'` | `'strict'` | `{ requireEmailVerified: true }` | `false` | `false` | `corge.auth.verifyRecoveryEmail()` (`auth/routes.ts` → `auth/service.ts`) |
| 14 | `'auth.account-recovery.initiate'` | `POST /api/auth/account-recovery/initiate` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.initiateAccountRecovery()` (`auth/routes.ts` → `auth/service.ts`) |
| 15 | `'auth.account-recovery.complete'` | `POST /api/auth/account-recovery/complete` | `'rest'` | `'public'` | — | `false` | `false` | `corge.auth.completeAccountRecovery()` (`auth/routes.ts` → `auth/service.ts`) |
| 16 | `'auth.users.list'` | `GET /api/auth/users` | `'rest'` | `'admin'` | — | `false` | `false` | `corge.auth.listUsers()` (`auth/routes.ts` → `auth/service.ts`) |
| 17 | `'auth.users.block'` | `POST /api/auth/users/block` | `'rest'` | `'strict'` | `{ checkUserId: true }` | `false` | `false` | `corge.auth.blockUser()` (`auth/routes.ts` → `auth/service.ts`) |
| 18 | `'auth.users.delete'` | `POST /api/erase-user` | `'workflow'` | `'strict'` | `{ checkUserId: true }` | `false` | `false` | `corge.auth.eraseUser()` (`auth/routes.ts` → `auth/service.ts`, `workflowName: 'erase-user'`) |
| 19 | `'auth.sign-out'` | `POST /api/auth/sign-out` | `'rest'` | `'public'` | — | `false` | `false` | `corge.internals.auth.revokeSession()` + `deleteCookie` (`auth/routes.ts`) |
| 20 | `'files.upload'` | `POST /api/files` | `'rest'` | `'user'` | — | `false` | `false` | `corge.files.upload()` (`files/routes.ts` → `files/service.ts`) |
| 21 | `'files.list'` | `GET /api/files` | `'rest'` | `'user'` | — | `false` | `false` | `corge.db.list('file', { userId })` (`files/routes.ts`) |
| 22 | `'files.get'` | `GET /api/files/:ref` | `'rest'` | `'user'` | `{ checkFileRef: true }` | `false` | `false` | `corge.db.read` (`?meta=true`), `corge.files.getSignedDownloadUrl` (`?signed=true`), or `corge.files.get()` (`files/routes.ts`) |
| 23 | `'files.delete'` | `DELETE /api/files/:ref` | `'rest'` | `'user'` | `{ checkFileRef: true }` | `false` | `false` | `corge.files.delete()` (`files/routes.ts` → `files/service.ts`) |
| 24 | `'chat.list'` | `GET /api/chats` | `'rest'` | `'user'` | — | `false` | `false` | `corge.db.list('chat', ...)` (`chat/routes.ts`) |
| 25 | `'chat.get'` | `GET /api/chats/:chatId` | `'rest'` | `'user'` | `{ checkCollectionField: { collection: 'chat', param: 'chatId' } }` | `false` | `false` | `corge.db.read('chat', chatId)` (`chat/routes.ts`) |
| 26 | `'chat.messages'` | `GET /api/chats/:chatId/messages` | `'rest'` | `'user'` | `{ checkCollectionField: { collection: 'chat', param: 'chatId' } }` | `false` | `false` | `corge.chat.messages()` (`chat/routes.ts` → `chat/service.ts`) |
| 27 | `'chat.save'` | `POST /api/chats` | `'rest'` | `'user'` | — | `false` | `false` | `corge.internals.context.saveChat()` (`chat/routes.ts` → `chat/stream.ts`) |
| 28 | `'chat.delete'` | `DELETE /api/chats/:chatId` | `'rest'` | `'user'` | `{ checkCollectionField: { collection: 'chat', param: 'chatId' } }` | `false` | `false` | `corge.db.delete('chat', chatId)` (`chat/routes.ts`) |
| 29 | `'chat.stream'` | `POST /api/chats/:chatId` | `'rest'` | `'user'` | — | `false` | `false` | `corge.internals.context.streamChatSse()` (`chat/routes.ts` → `chat/stream.ts`) |
| 30 | `'chat.cancel'` | `POST /api/chats/:chatId/cancel` | `'rest'` | `'user'` | `{ checkCollectionField: { collection: 'chat', param: 'chatId' } }` | `false` | `false` | `corge.chat.cancel()` (`chat/routes.ts` → `chat/service.ts`) |
| 31 | `'openai.models'` | `GET /api/v1/models` | `'rest'` | `'user'` | — | `false` | `false` | `listOpenaiModels()` (`chat/routes.ts` → `chat/openai.ts`) |
| 32 | `'openai.completions'` | `POST /api/v1/chat/completions` | `'rest'` | `'user'` | — | `false` | `false` | `handleOpenaiCompletions()` (`chat/routes.ts` → `chat/openai.ts`) |
| 33 | `'attachments.scan'` | `POST /api/scan-attachment` | `'workflow'` | `'user'` | `{ checkFileRef: true }` | `true` | `true` | `corge.attachments.scan()` + `scanShortCircuit` (`attachments/routes.ts`) |
| 34 | `'attachments.process'` | `POST /api/process-attachments` | `'workflow'` | `'user'` | `{ checkFileRef: true }` | `true` | `true` | `corge.attachments.process()` + `processShortCircuit` (`attachments/routes.ts`) |
| 35 | `'routes.list'` | `GET /api/routes` | `'rest'` | `'admin'` | — | `false` | `false` | `buildRoutesListRoute()` (`tasks/routes.ts` — JSON or `?format=md` Markdown) |
| 36 | `'tasks.status'` | `GET /api/tasks/:taskId` | `'rest'` | `'user'` | — | `false` | `false` | `buildTaskStatusRoute()` (`tasks/routes.ts` → `corge.tasks.status()`) |
| 37 | `'tasks.signal'` | `POST /api/tasks/:taskId/signal` | `'rest'` | `'user'` | — | `false` | `false` | `buildTaskSignalRoute()` (`tasks/routes.ts` → `corge.tasks.signal()`) |
| 38 | `'tasks.cancel'` | `DELETE /api/tasks/:taskId` | `'rest'` | `'user'` | — | `false` | `false` | `buildTaskCancelRoute()` (`tasks/routes.ts` → `corge.tasks.cancel()`) |
| 39 | `'emails.send'` | `POST /api/emails/send` | `'rest'` | `'admin'` | — | `false` | `false` | `corge.emails.send()` (`emails/routes.ts` → `emails/service.ts`) |
| 40 | `'emails.batch'` | `POST /api/emails/batch` | `'rest'` | `'admin'` | — | `false` | `false` | `corge.emails.sendBatch()` (`emails/routes.ts` → `emails/service.ts`) |
| 41 | `'emails.logs'` | `GET /api/emails/logs` | `'rest'` | `'admin'` | — | `false` | `false` | `corge.emails.listLogs()` (`emails/routes.ts` → `emails/service.ts`) |
| 42 | `'emails.webhook'` | `POST /api/emails/webhooks/:provider` | `'rest'` | `'public'` | — | `false` | `false` | `corge.internals.emails.verifyAndProcessWebhook()` (`emails/routes.ts` → `emails/webhooks.ts`) |
| 43 | `'payments.checkout'` | `POST /api/payments/checkout` | `'rest'` | `'user'` | — | `false` | `false` | `corge.payments.createCheckout()` (`payments/routes.ts`; `custom` admin-only) |
| 44 | `'payments.paymentLink'` | `POST /api/payments/payment-link` | `'rest'` | `'user'` | — | `false` | `false` | `corge.payments.createPaymentLink()` (`payments/routes.ts`; `custom` admin-only) |
| 45 | `'payments.invoice'` | `POST /api/payments/invoice` | `'rest'` | `'user'` | — | `false` | `false` | `corge.payments.createInvoice()` (`payments/routes.ts`; `custom` admin-only) |
| 46 | `'payments.charge'` | `POST /api/payments/charge` | `'rest'` | `'user'` | — | `false` | `false` | `corge.payments.charge()` (`payments/routes.ts`; `custom` admin-only) |
| 47 | `'payments.subscribe'` | `POST /api/payments/subscribe` | `'rest'` | `'user'` | — | `false` | `false` | `corge.payments.subscribe()` (`payments/routes.ts` → `payments/service.ts`) |
| 48 | `'payments.changeTier'` | `POST /api/payments/subscription/change-tier` | `'rest'` | `'user'` | — | `false` | `false` | `corge.payments.changeSubscriptionTier()` (`payments/routes.ts` → `payments/service.ts`) |
| 49 | `'payments.cancelSubscription'` | `POST /api/payments/subscription/cancel` | `'rest'` | `'user'` | — | `false` | `false` | `corge.payments.cancelSubscription()` (`payments/routes.ts` → `payments/service.ts`) |
| 50 | `'payments.portalSession'` | `POST /api/payments/portal-session` | `'rest'` | `'user'` | — | `false` | `false` | `corge.payments.createPortalSession()` (`payments/routes.ts` → `payments/portal.ts`) |
| 51 | `'payments.status'` | `GET /api/payments/status` | `'rest'` | `'user'` | — | `false` | `false` | `{ subscription: corge.payments.getSubscription(), usage: corge.payments.getUsage() }` (`payments/routes.ts`) |
| 52 | `'payments.webhook'` | `POST /api/payments/webhooks/:provider` | `'rest'` | `'public'` | — | `false` | `false` | `corge.internals.payments.verifyAndProcessWebhook()` (`payments/routes.ts` → `payments/webhooks.ts`) |
| 53 | `'cloud.tasks.schedule'` | `POST /api/cloud/tasks/schedule` | `'rest'` | `'user'` | — | `true` | `true` | `corge.cloud.tasks.schedule()` (`cloud/tasks/routes.ts` → `cloud/tasks/service.ts`; `codeMode: false`) |
| 54 | `'cloud.tasks.list'` | `GET /api/cloud/tasks` | `'rest'` | `'user'` | — | `true` | `true` | `corge.cloud.tasks.list()` (`cloud/tasks/routes.ts` → `cloud/tasks/service.ts`) |
| 55 | `'cloud.tasks.status'` | `GET /api/cloud/tasks/:taskId` | `'rest'` | `'user'` | — | `true` | `true` | `corge.cloud.tasks.status()` (`cloud/tasks/routes.ts` → `cloud/tasks/service.ts`) |
| 56 | `'cloud.tasks.cancel'` | `DELETE /api/cloud/tasks/:taskId` | `'rest'` | `'user'` | — | `true` | `true` | `corge.cloud.tasks.cancel()` (`cloud/tasks/routes.ts` → `cloud/tasks/service.ts`) |
| 57 | `'cloud.push.send'` | `POST /api/cloud/push/send` | `'rest'` | `'admin'` | — | `false` | `false` | `corge.cloud.push.send()` (`cloud/push/routes.ts` → `cloud/push/service.ts`) |
| 58 | `'code.search'` | `POST /api/code/search` | `'rest'` | `'user'` | — | `false` | `false` | `corge.code.search()` (`code/routes.ts` → `code/service.ts`; `codeMode: false`) |
| 59 | `'code.execute'` | `POST /api/code/execute` | `'rest'` | `'user'` | — | `false` | `false` | `corge.code.execute()` (`code/routes.ts` → `code/service.ts`; `codeMode: false`) |
| *60* | *MCP Server* | `ALL /api/mcp` | `'rest'` | `'user'` | — | — | — | `mcpRoute()` (`chat/routes.ts`, mounted directly in `router/service.ts` with dynamic `resolveCallerScopes` & `mcp.mode`) |

---

### 3.4 Master In-Memory Registries, Caches & `AsyncLocalStorage` Stores

| State Variable | File | Type | Scope / Eviction Policy | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `corgeStorage` | `src/index.ts` | `AsyncLocalStorage<CorgeRuntimeState>` | Per async execution tree | Propagates `{ env, userId, role, step, taskChainDepth }` to `corge` and `useCorge()`. |
| `workflowStorage` | `src/tasks/worker.ts` | `AsyncLocalStorage<ActiveWorkflowStore>` | Per workflow execution tree | Propagates `{ workflow, step, env }` to `useStep()` and `getWorkflowContext()`. |
| `dbs` / `buckets` | `src/db/utils.ts` | `[Firestore?, Firestore?]` / `[Bucket?, Bucket?]` | Process singleton (`[prod, dev]`) | Lazy-initialized Firestore & Storage Bucket instances for `isDev = false \| true`. |
| `cachedToken` / `cachedTokenExp` | `src/db/service.ts` | `string` / `number` | Refreshed 60s before expiry | Cached GCP ADC OAuth2 access token used by Cloud Tasks, FCM Push & Firestore Admin export. |
| `collectionRegistry` | `src/db/schema.ts` | `Map<string, CollectionDefinition<any>>` | Populated at `corge.createApp()` | Holds all **11** built-in `corgeCollections` (`chat`, `file`, `user_auth_meta`, `auth_tokens`, `email_log`, `email_suppression`, `payment_customer`, `payment_usage`, `payment_transaction`, `webhook_delivery`, `cloud_task`) + user `collections`. |
| `registeredAttachmentTypes` | `src/attachments/schema.ts` | `AttachmentTypesMap` | Populated at `corge.createApp()` | Holds document schemas from `init.attachmentTypes` and `agents[].attachmentTypes`. |
| `registeredEmailTemplates` | `src/emails/schema.ts` | `EmailTemplatesMap` | Populated at `corge.createApp()` | Holds registered transactional email templates from `init.emailTemplates`. |
| `registeredPlans` / `registeredProducts` | `src/payments/schema.ts` | `Record<string, PlanDefinition>` / `Record<string, ProductDefinition>` | Populated at `corge.createApp()` | Holds registered subscription tiers and one-time purchasable products/token packs. |
| `cloudDbRegistry` / `poolCache` / `drizzleCache` | `src/cloud/db/service.ts` | `Map`s keyed by `alias` / `${alias}:${env}` | Populated at `corge.createApp()`; lazy pools | Multi-alias Cloud SQL / PostgreSQL schemas, `pg.Pool` instances, and `drizzle-orm` clients (+ `testDbOverrides`). |
| `handlerRegistry` | `src/cloud/tasks/service.ts` | `Map<string, CloudTaskHandlerDefinition>` | Populated at `corge.createApp()` | Registered delayed Cloud Task handlers (`kind: 'handler'`). |
| `routeRuntimeState` / `runModulePromise` | `src/code/service.ts` & `src/code/sandbox.ts` | `RouteRuntimeState` / `Promise<RunModule>` | Compiled route invokers + `resolveCallerScopes` / lazy `run` worker pool | Powers WASM Code Mode search/execution, Cloud Tasks route dispatch, and scoped `/api/mcp`. |
| `webhookTargetsRegistry` | `src/webhooks/service.ts` | `Map<string, WebhookTargetDefinition>` | Populated at `corge.createApp()` | Registered outbound HMAC-signed webhook targets. |
| `agentRegistry` | `src/chat/service.ts` | `Map<string, AgentConfig>` | Populated at `corge.createApp()` | Registered AI agents by agent ID. |
| `toolRegistry` | `src/chat/service.ts` | `Map<string, WorkflowToolSpec>` | Populated at `corge.createApp()` | Sanitized route/workflow tools available to AI agents and `/api/mcp`. |
| `contextCatalog` / `markdownCache` | `src/chat/context.ts` | `readonly ContextItemSpec[]` / `Map<string, string>` | Populated at `corge.createApp()` / lazy file cache | InfoBase `.md` catalog and in-memory file contents cache. |
| `activeGenerations` | `src/chat/stream.ts` | `Map<string, ActiveGenerationEntry>` | Keyed by `${isDev}:${chatId}`; deleted in `finally` | Tracks in-flight SSE chat streams for instant cancellation & double-submit locking. |
| `tokenCache` | `src/auth/session.ts` | `Map<string, CachedTokenEntry>` | Max `2000` entries (FIFO eviction), `5m` TTL | Caches verified session cookies and Firebase Bearer ID tokens. |
| `revocationWatermarks` | `src/auth/session.ts` | `[RevocationWatermarkState, RevocationWatermarkState]` | Synced every `2s`/`3s` with `_system/auth_revocations` | Tracks per-UID revocation timestamps for prod (`[0]`) and dev (`[1]`). |
| `jwksCache` | `src/auth/oidc.ts` | `Map<OAuthProvider, JwksCacheEntry>` | `1h` TTL (`60 * 60 * 1000` ms) | Caches Google and Apple OIDC public JWKs. |
| `#devEmailOutbox` | `src/emails/service.ts` | `Map<string, TransactionalEmailPayload>` | Keyed by `${purpose}:${email}`, max `500` entries (dev/test only) | Captures transactional OTP/magic-link emails in memory for dev/E2E tests (`getLastDevEmail`). |
| `cachedDocAiProcessorUrl` / `cachedVertex*` | `src/ai/providers.ts` & `src/ai/vision.ts` | `string` / Vertex SDK providers | Re-resolved only if project/location/processor changes | Cached Document AI `OCR_PROCESSOR` endpoint URL and Vertex Google/Anthropic providers. |
| `activeTaskExecutions` | `src/tasks/worker.ts` | `Map<string, ActiveTaskExecution>` | Registered during `executeWorkflowTask` | Allows `cancel()` on the same instance to abort & compensate an in-flight worker immediately. |
| `compensationLocks` | `src/tasks/utils.ts` | `Map<string, Promise<void>>` | Per `taskId` promise chain | Serializes Saga `compensate()` calls so worker & cancel paths never double-run rollbacks. |
| `batchQueue` | `src/tasks/watcher.ts` | `BatchItem[]` | Flushed on `queueMicrotask` in chunks of `100` across `20` shards | Coalesces concurrent Cloud Tasks dispatches into `tasks:batchCreate` HTTP calls. |
| `activeWatcherCount` | `src/tasks/watcher.ts` | `number` | Incremented during `watchTask`, decremented in `finally` | Tracks active Firestore task watchers (`getActiveWatcherCount()`). |
| `#httpIdemCache` | `src/router/guard.ts` | `Map<string, { response; expiresAtMs }>` | Max `1,000` entries (FIFO), 24h TTL | Fast in-memory L1 cache ahead of Firestore `_idempotency/{keyHash}`. |
| `inflight` / `activeConcurrency` | `src/utils/breaker.ts` | `Map<string, Promise<unknown>>` / `Map<string, number>` | Deleted in `finally` when promise settles | Coalesces identical concurrent calls (`singleflight`) and enforces `withConcurrencyLimit` caps. |
| `limiters` / `httpCounters` / `breakerCache` | `src/utils/breaker.ts` | `Map`s | Keyed by `${isDev}:${bucket}` / 5,000 max keys / 256 LRU `3s` TTL | Upstream token-bucket limiters, per-user/IP HTTP counters, and Firestore circuit breaker cache. |

---

## 4. Subsystem Architecture & Call-Graph Diagrams (Mermaid)

### 4.1 Request & Route Execution Pipeline (`rest` vs `workflow`)

```mermaid
flowchart TD
  Req["Incoming HTTP Request (/api/*)"] --> EnvBind["Env Binding + CORS + 25MiB BodyLimit Middleware (router/service.ts)"]
  EnvBind --> Auth["authenticateRequest(c, cfg) (router/guard.ts)"]
  Auth --> RL["applyRateLimit(c, cfg, userId) -> resilience.acquireHttpLimit() (utils/breaker.ts)"]
  RL --> Invoke["Route Invoker: invoke(rawBody, userId, c, role, opts) (router/service.ts)"]
  Invoke --> ZodIn["Parse params, query, and input via Zod schemas"]
  ZodIn --> Guard["enforceGuard(c, cfg, userId, parsed, role) (router/guard.ts)"]
  Guard --> ModeCheck{"cfg.mode === 'rest'?"}

  ModeCheck -- "'rest' (default)" --> RestStep["tasks.createStepRunner('rest') (tasks/service.ts)"]
  RestStep --> RunCore["runWithCorge({ env, userId, role, step }) (index.ts)"]
  RunCore --> HandlerRest["cfg.handler(makeCtx(...))"]
  HandlerRest --> ParseOut["Validate cfg.output (if defined) & return 200 JSON / Response"]

  ModeCheck -- "'workflow'" --> ShortCircuit{"cfg.shortCircuit defined?"}
  ShortCircuit -- "Hit (non-null)" --> ParseOut
  ShortCircuit -- "Miss / Undefined" --> Dispatch["tasks.dispatchWorkflowTask(wfName, runTask, parsed, opts) (tasks/service.ts)"]
  Dispatch --> AsyncCheck{"Prefer: respond-async or ?wait=false or maxWaitMs (60s) detached?"}
  AsyncCheck -- "Detached / Async" --> Res202["202 Accepted { taskId, status: 'running', pollUrl: '/api/tasks/:taskId' }"]
  AsyncCheck -- "Completed within wait window" --> ParseOut
```

### 4.2 Durable Workflow Engine, Epoch Fencing & Saga Compensation

```mermaid
flowchart TD
  Dispatch["tasks.dispatchWorkflowTask() (tasks/worker.ts)"] --> Dedupe{"dedupeKey provided?"}
  Dedupe -- "Yes: Transaction on _tasks/dedupe_<hash>" --> JoinOrInit["Join active run / return completed response / init epoch: 1"]
  Dedupe -- "No: Create _tasks/<taskId> (epoch: 1)" --> Enqueue
  JoinOrInit --> Enqueue["enqueueBatched(payload, deadline) + watchTask(taskId) (tasks/watcher.ts)"]

  Enqueue --> MicroBatch["queueMicrotask -> Shard 0..19 -> Cloud Tasks tasks:batchCreate"]
  MicroBatch --> Worker["tasks.executeWorkflowTask(payload) on Cloud Functions Worker (tasks/worker.ts)"]

  Worker --> ClaimTx["Firestore Transaction: Verify expectedEpoch & non-terminal status -> Increment epoch = claimedEpoch"]
  ClaimTx --> Heartbeat["Start 20s Heartbeat Transaction Timer (aborts controller on StaleWorkerEpochError)"]
  Heartbeat --> StepRun["#runWithWorkflowContext -> wf.runTask(effectiveParams, step)"]

  StepRun --> StepExec["executeSingleStep(stepId) (tasks/steps.ts)"]
  StepExec --> CachedCheck{"stepId in steps?"}
  CachedCheck -- "Yes (Checkpoint Hit)" --> Hydrate["maybeHydrateStepValue() (from Firestore or GCS _tasks/<id>/steps/<stepId>.json)"]
  CachedCheck -- "No (Execute)" --> BudgetCheck["checkTimeBudgetYield() (75% of deadlineSeconds)"]
  BudgetCheck -- "Exceeded" --> YieldSig["Throw TaskYieldSignal('yield') -> Increment epoch & re-enqueue"]
  BudgetCheck -- "Within Budget" --> RunStep["runStepWithRetry(fn, retryPolicy, timeout, signal) (tasks/utils.ts)"]
  RunStep --> Offload["maybeOffloadStepValue() (>200KiB single or >150KiB cumulative -> GCS Claim-Check)"]
  Offload --> FencedPersist["runFencedPersistOnce() Transaction: Verify doc.epoch === claimedEpoch & merge steps"]

  StepRun -- "Throws Error (Terminal)" --> CompTx["Transaction: Set status='compensating', epoch = claimedEpoch + 1"]
  CompTx --> Saga["step.compensate() -> runSerializedCompensation() in reverse order"]
  Saga --> MarkErr["Set status='errored' on _tasks/<taskId>"]
```

### 4.3 Attachment Scanning & Sharded Fan-Out Pipeline

```mermaid
flowchart LR
  Proc["corge.attachments.process({ refs }) (attachments/service.ts)"] --> Preload["Batch-fetch existing 'file' docs via db.list(ids, bypassRbac: true)"]
  Preload --> StepMap["step.map('process-attachments', tasks, #scanTask, { shortCircuit })"]
  StepMap -- "shortCircuit Hit (validated fileDoc.scan / scanError)" --> CachedOut["Return cached { ref, scan } or { ref, error } immediately"]
  StepMap -- "Cache Miss (20-way worker pool)" --> Scan["attachments.scan(input, { types, step })"]

  Scan --> SF["resilience.singleflight('scan:<env>:<ref>:<type>')"]
  SF --> ShaDedup["#findTenantScanByShaSum(userId, ref, shaSum, type) (tenant-isolated Firestore dedupe)"]
  ShaDedup -- "Miss" --> OCR["step('ocr'): ai.vision(dataUrl) -> Google Document AI OCR + multi-provider multimodal failover"]
  OCR --> Classify["step('classify'): attachments.classify(markdown) -> ai.decide() (Gemini Decisions)"]
  Classify --> Extract["step('extract'): ai.generate(markdown, { model: ai.vertex.extractionModel, schema }) -> parseFields() via Zod"]
  Extract --> Persist["step('persist'): db.update('file', ref, { scan, scanError: null })"]
  Persist --> Defects{"Permanent Defect? (400/415/422/encrypted/blank)"}
  Defects -- "Yes" --> PersistErr["Persist FileScanError on 'file' doc & throw NonRetryableError"]
```

### 4.4 Declarative AI Agent, Hybrid RAG Context & Streaming Pipeline

```mermaid
flowchart TD
  Client["POST /api/chats/:chatId (streamChatRoute) or POST /api/v1/chat/completions"] --> Lock["Acquire activeGenerations lock + set activeGenerationId on 'chat' doc + attach onSnapshot cancel watcher"]
  Lock --> ParallelPrep["Promise.all: Stage Attachments + Hybrid RAG Retrieval"]

  ParallelPrep --> Stage["#stageAndScanAttachments(): Upload data URLs / verify FileRefs -> attachments.process()"]
  ParallelPrep --> Hybrid["chat.retrieveContext() (chat/service.ts)"]

  Hybrid --> H1["1. Sliding Window: Last 15 messages from chat/{chatId}/messages"]
  Hybrid --> H2["2. Vector Recall: ai.embed(prompt) -> in-chat (top 5) + cross-chat collectionGroup (top 3) COSINE <= 0.35"]
  Hybrid --> H3["3. Per-User Context: agent.resolveUserContext({ userId, corge, signal }) (3.5s timeout)"]
  Hybrid --> H4["4. InfoBase Selection: chat.getContext(prompt, catalog, { audiences, userState }) via Gemini Decisions 'noul' >= 0.5"]

  Stage & H1 & H2 & H3 & H4 --> RunAgent["chat.stream(agent, messages, userId, opts) (chat/service.ts)"]
  RunAgent --> SysPrompts["System Message 1: Static Instructions (Anthropic/Vertex ephemeral cacheControl)\nSystem Message 2: #buildDynamicContextBlock (<user_state>, <user_records>, <recalled_memory>, <infobase_context>, <staged_attachments>)"]
  SysPrompts --> StreamText["AI SDK streamText() with #buildAgentToolsForTurn() + prepareStep(#resolveStepActiveTools)"]
  StreamText --> Tee["Tee SSE Stream: Client Response Stream + Background Monitor -> Atomic Firestore Batch Commit (user msg + assistant msg + vectors)"]
```

### 4.5 Authentication, RFC 9449 DPoP, Rotating Refresh, RFC 9470 Step-Up & Revocation Sync

```mermaid
flowchart TD
  TokenIn["authenticateRequest(): Authorization: DPoP/Bearer or HttpOnly Session Cookie"] --> MasterCheck{"Matches SDK_API_KEY (timingSafeEqual)?"}
  MasterCheck -- "Yes (exempt)" --> AdminCtx["userId = 'admin', role = 'admin', tokenType = 'MasterKey'"]
  MasterCheck -- "No" --> CsrfCheck["Cookie mutations -> enforceCookieCsrf() (Origin / Sec-Fetch-Site / Content-Type)"]
  CsrfCheck --> Verify["auth.verifyToken(token, isCookie, checkRevoked) (SHA-256 keyed tokenCache)"]
  Verify --> TokenKind{"Corge EdDSA at+jwt OR Firebase token?"}
  TokenKind -- "at+jwt" --> EdVerify["Stateless Ed25519 verify + cnf.jkt + raw auth_time/acr + user/fam/sid watermarks"]
  TokenKind -- "Firebase" --> FbVerify["singleflight verifySessionCookie/verifyIdToken(t, true) + _dpop_bindings lookup"]
  EdVerify --> DpopGate["RFC 9449 DPoP Enforcement & Anti-Downgrade (jkt, htm, trusted htu, ath, DPoP-Nonce, hybrid jti)"]
  FbVerify --> DpopGate
  DpopGate --> StepUp["enforceGuard(): RFC 9470 Step-Up (raw auth_time <= maxAge, acr allowlist, RAR, atomic _step_up_tickets)"]
  StepUp --> ReturnAuth["Execute Route + Refresh DPoP-Nonce Header"]
```

---

## 5. Entrypoint, Corge Class & Config Module (`index.ts`, `config.ts`) — Per-Function Spec

### 5.1 [`src/index.ts`](../src/index.ts)

The sole public entrypoint for `@corgelabs/corge`, defining `Corge`, `corge`, `useCorge`, `runWithCorge`, `getActiveCorgeState`, and the `corge.types.*` namespace.

#### Module-Level State
- **`corgeStorage`**: `new AsyncLocalStorage<CorgeRuntimeState>()` — Stores `{ env: AppBindings, userId: EntryId, role: DbRole, step?: StepRunner, taskChainDepth?: number }` across async call trees.

#### Functions & Class Methods in `src/index.ts`

##### 1. `runWithCorge`
- **Tier**: `Tier 2: Internal Hook` (`corge.internals.context.run`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const runWithCorge = <T>(state: CorgeRuntimeState, fn: () => Promise<T>): Promise<T>
  ```
- **Contract**: Executes `fn` inside `corgeStorage.run(state, fn)` so any downstream call to `corge.*` or `useCorge()` inherits `{ env, userId, role, step }`.

##### 2. `getActiveCorgeState`
- **Tier**: `Tier 2: Internal Hook` (`corge.internals.context.getState`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const getActiveCorgeState = (): CorgeRuntimeState | undefined
  ```
- **Contract**: Returns `corgeStorage.getStore()`, or `undefined` when called outside an active request/workflow context.

##### 3. `Corge.constructor`, `Corge.#state`, and `Corge.#defaultEnv`
- **Tier**: `Tier 1: Public` (`new Corge(state?)`) / `Tier 4: Private` (`#state`, `#defaultEnv`)
- **Signature**:
  ```ts
  constructor(state?: CorgeRuntimeState)
  get #state(): CorgeRuntimeState
  #defaultEnv = (isDev = false): AppBindings
  ```
- **Resolution Order**:
  1. Explicit `this.#explicitState` passed to `new Corge(state)`.
  2. Active `corgeStorage.getStore()` from `AsyncLocalStorage`.
  3. Active workflow store `this.#tasks.internals.getActiveWorkflowStore()` + `this.#defaultEnv(isDevDefault)` with `{ userId: CORGE_CONFIG.auth.adminUserId, role: 'admin' }`.

##### 4. `Corge` Context Getters (`env`, `userId`, `role`, `caller`, `step`)
- **Tier**: `Tier 1: Public (corge.*)`
- **Signatures**:
  ```ts
  get env(): AppBindings
  get userId(): EntryId
  get role(): DbRole
  get caller(): { userId: EntryId; role: DbRole }
  get step(): StepRunner
  ```
- **Contract**: Reads from `this.#state`; `this.step` returns `this.#state.step ?? this.tasks.useStep()`.

##### 5. `Corge` Service Composition (`errors`, `resilience`, `db`, `files`, `ai`, `attachments`, `auth`, `chat`, `tasks`, `emails`, `payments`, `cloud`, `code`, `webhooks`, `router`, `withState`, `createApp`, `define`, `schemas`, `internals`)
- **Tier**: `Tier 1: Public (corge.*)` (and `Tier 2` for `corge.internals`)
- **Contract**: Instantiates domain `*Service` classes passing `this` (`new ErrorsService()`, `new ResilienceService(this)`, `new DbService(this)`, `new FilesService(this)`, `new AiService(this)`, `new AttachmentsService(this)`, `new AuthService(this)`, `new ChatService(this)`, `new TasksService(this)`, `new EmailsService(this)`, `new PaymentsService(this)`, `new CloudService(this)`, `new CodeModeService(this)`, `new WebhooksService(this)`, `new RouterService(this)`). Binds `define` (`CORGE_DEFINE`, 18 pure builders) and `schemas` (`CORGE_SCHEMAS`, 50 Zod schemas) from `src/runtime.ts`, and exposes `corge.internals` via a non-enumerable prototype getter (`get internals()`) across 10 groups.

##### 6. `useCorge`
- **Tier**: `Tier 1: Public (@corgelabs/corge)`
- **Signature**:
  ```ts
  export const useCorge = (): Corge
  ```
- **Contract**: Checks `const active = corgeStorage.getStore()`; if present, returns a snapshot-bound `new Corge(active)`, otherwise returns the `corge` singleton.

---

### 5.2 [`src/config.ts`](../src/config.ts)

Centralized platform configuration, secret names, RBAC types, and deep-merge override helper.

#### Constants & State
- **`SECRET_NAMES`**: `['SDK_API_KEY', 'JINA_API_KEY', 'WEB_API_KEY', 'DPOP_NONCE_SECRET', 'AUTH_SIGNING_KEY'] as const` (base platform secrets — `DPOP_NONCE_SECRET` and `AUTH_SIGNING_KEY` are strictly isolated from `SDK_API_KEY`, fail closed in prod if unset, and are auto-provisioned in GCP Secret Manager by `corge deploy`; active AI, Email, Payment, Cloud DB, Push & Webhook secrets are derived dynamically per active provider and environment in `src/router/functions.ts`)
- **`CORGE_CONFIG`**: `CorgeConfig` singleton initialized from `process.env.GCP_PROJECT!` and `region = 'me-central1'`.

#### Functions in `src/config.ts`

##### 1. `mergeDeep`
- **Tier**: `Tier 4: File-Private`
- **Signature**:
  ```ts
  const mergeDeep = <T extends Record<string, any>>(target: T, source?: DeepPartial<T>): T
  ```
- **Contract**: Recursively mutates `target` in-place with defined keys from `source`, preserving arrays and `RegExp` instances as atomic values.

##### 2. `defineConfig`
- **Tier**: `Tier 1: Public` (`corge.define.config`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const defineConfig = (overrides?: DeepPartial<CorgeConfig>): CorgeConfig
  ```
- **Contract**: If `overrides?.gcpProject` differs from `CORGE_CONFIG.gcpProject`, automatically recomputes `appName`, `firestoreDbs`, `storageBuckets`, `serviceAccount`, `workerUris`, `queueBaseNames`, `emails.{fromEmail, fromName, actionBaseUrl}`, `payments.urls`, and `auth.allowedOrigins` (unless explicitly overridden) before calling `mergeDeep(CORGE_CONFIG, overrides)`. Mutates and returns `CORGE_CONFIG`.

#### Full `CorgeConfig` & `AppBindings` Type Definitions

```ts
export type DbRole = 'admin' | 'user' | 'anon'
export type DbAction = 'read' | 'write' | 'create' | 'delete' | '*'
export type DbAccessScope = 'own' | 'any'
export type RbacRoleScopes = { [Scope in DbAccessScope]?: readonly DbAction[] }
export type RbacConfig = { [Role in DbRole]?: RbacRoleScopes }

export type AuthTokenPurpose =
  | 'verify_email'
  | 'reset_password'
  | 'verify_recovery_email'
  | 'account_recovery'

export interface TransactionalEmailPayload {
  to: string
  purpose: AuthEmailPurpose
  code: string
  token: string
  expiresInMinutes: number
  userId: string
}

export interface CorgeConfig {
  appName: string
  gcpProject: string
  region: string
  secrets: readonly string[]
  firestoreDbs: { prod: string; dev: string }
  storageBuckets: { prod: string; dev: string }
  db: { rbac: RbacConfig }
  context: { dir: string; maxSources: number; userContextTimeoutMs: number }
  serviceAccount: string
  computeAccount: string
  workerUris: { prod: string; dev: string }
  queueBaseNames: { prod: string; dev: string }
  cloudRun: {
    memory: '1GiB' | '2GiB' | '4GiB' | '8GiB'
    cpu: number
    http: { timeoutSeconds: number; concurrency: number; maxInstances: number; invoker: 'public' | 'private' }
    worker: { timeoutSeconds: number; concurrency: number; maxInstances: number }
  }
  tasks: {
    useCloudTasks: boolean
    defaultShardsCount: number        // 20
    batchCreateSize: number           // 100
    maxAttempts: number               // 3
    hedgeAfterMs: number              // 65_000
    heartbeatIntervalMs: number       // 20_000
    heartbeatStaleMs: number          // 30_000
    timeoutMs: number                 // 510_000
    ttlMs: number                     // 3_600_000
    scanDeadlineSeconds: number       // 120
    defaultDeadlineSeconds: number    // 540
    claimCheckThresholdBytes: number  // 204_800 (200 KiB)
    yieldBudgetRatio: number          // 0.75
  }
  ai: AiConfig                        // provider: 'vertex' | 'anthropic' | 'openai' + fallbackProviders?: AiProvider[]
  limits: {
    maxAttachments: number            // 500
    maxChatAttachments: number        // 20
    chatMessagesLimit: number         // 15
    defaultListLimit: number          // 100
    maxFileBytes: number              // 20 MiB
    maxBodyBytes: number              // 25 MiB
    maxWaitMs: number                 // 60_000
    trustedProxyHops: number          // 1 (reads xff[xff.length - trustedProxyHops])
    httpUser: RateLimitSpec           // { max: 300, windowMs: 60_000, keyBy: 'user' }
    httpIp: RateLimitSpec             // { max: 60, windowMs: 60_000, keyBy: 'ip' }
    buckets: {
      docai: { windowMs: number; max: number }      // 60s, 1800
      decisions: { windowMs: number; max: number }  // 60s, 2000
      ai: { windowMs: number; max: number }         // 60s, 2000
      workflows: { windowMs: number; max: number }  // 1s, 500
      firestore: { windowMs: number; max: number }  // 1s, 500
      storage: { windowMs: number; max: number }    // 1s, 1000
      emails: { windowMs: number; max: number }     // 1s, 50
      payments: { windowMs: number; max: number }   // 1s, 100
      webhooks: { windowMs: number; max: number }   // 1s, 200
      cloudDb: { windowMs: number; max: number }    // 1s, 500
      codeMode: { windowMs: number; max: number }   // 60s, 60
    }
  }
  cloud: {
    db: CloudDbConfig
    tasks: CloudTasksConfig           // maxHorizonDays: 1825, maxChainDepth: 5, maxAttempts: 5
    push: CloudPushConfig             // timeoutMs: 10_000, ignoredTokenSubstrings?: readonly string[]
  }
  codeMode: CodeModeConfig            // memoryLimitBytes: 16MiB, timeoutMs: 30_000, cpuTimeoutMs: 5_000, maxRpcCalls: 25, maxInFlightRpcCalls: 10, maxConcurrentExecutions: 8, allowDbAccess: false
  mcp: McpConfig                      // { mode: 'code' | 'tools' | 'hybrid' } (default 'hybrid')
  auth: {
    sessionCookie: string             // 'session'
    sessionExpiresInMs: number        // 14 days
    tokenCacheTtlMs: number           // 5 minutes
    tokenCacheMaxSize: number         // 2000
    adminUserId: string               // 'admin'
    allowedOrigins: (string | RegExp)[] // buildDefaultAllowedOrigins(gcpProject): https://<project>.web.app + https://<project>.firebaseapp.com (localhost allowed only in dev)
    oauth?: { googleClientIds?: string[]; appleClientIds?: string[] } // required for social OIDC (503 OIDC_NOT_CONFIGURED if empty)
  }
  emails: EmailsConfig                // provider: 'resend' | 'postmark' | 'mailtrap' + fallbackProviders?: EmailProvider[]
  payments: PaymentsConfig            // provider: 'stripe' | 'dodo' | 'paddle' + fallbackProviders?: PaymentProvider[]
}
```


---

## 6. Database & RBAC Module (`src/db/*`) — Per-Function Spec

### 6.1 [`src/db/collections.ts`](../src/db/collections.ts) & [`src/db/schema.ts`](../src/db/schema.ts)

#### Schemas, Constants & State
- **`entryId`**: `z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)` (`corge.schemas.entryId`)
- **`fileRef`**: `z.string().regex(/^[A-Za-z0-9_-]{1,128}_[a-f0-9]{24}$/)` (`corge.schemas.fileRef`)
- **`fileScan`**: `z.object({ type: z.string(), confidence: z.number(), fields: z.record(z.string(), z.any()), markdown: z.string() })` (`corge.schemas.fileScan`)
- **`unparseableReason`**: `z.enum(['CORRUPTED_FILE', 'PASSWORD_PROTECTED', 'EMPTY_OR_UNREADABLE', 'UNSUPPORTED_FORMAT', 'CLASSIFICATION_REJECTED'])`
- **`fileScanError`**: `z.object({ status: z.literal('unparseable'), reason: unparseableReason, agentHint: z.string(), diagnosticMessage: z.string().optional(), failedAt: z.string() })`
- **`baseEntrySchemaShape`** *(Tier 4: File-Private)*: `{ id: entryId, deleted: z.boolean().default(false), createdAt: z.date(), updatedAt: z.date() }`
- **`corgeCollections`** *(Tier 3: Module Export in `src/db/collections.ts`)*: All **11** built-in collections registered via `defineCollections` (with hardened v5.0.0 RBAC):
  1. `chat`: `{ userId, agentId, title, model, messageCount, attachmentRefs, summary, activeGenerationId }`, `1:N` on `userId`, `sortByUpdated: true`, `rbac.user: { own: ['read', 'delete'] }`
  2. `file`: `{ id: fileRef, shaSum, fileName, contentType, size, scan, scanError, userId }`, `1:N` on `userId`, `rbac.user: { own: ['read', 'delete'] }`
  3. `user_auth_meta`: `{ email, emailVerified, name, avatarUrl, recoveryEmail, recoveryEmailVerified, linkedProviders, providerKeys }`, `1:1` on `id`, `rbac.user: { own: ['read'] }`
  4. `auth_tokens`: `{ userId, purpose, targetEmail, tokenHash, urlTokenHash, attempts, expiresAt, consumedAt }`, `1:N` on `userId`, `rbac.user: {}` (admin-only)
  5. `email_log`: `{ userId, provider, externalMessageId, to, from, subject, template, purpose, status, errorMessage, sentAt, deliveredAt, bouncedAt }`, `1:N` on `userId`, `sortByUpdated: true`, `rbac.user: { own: ['read'] }`
  6. `email_suppression`: `{ email, reason, provider, rawEvent, suppressedAt }`, `global`, `rbac.user: {}` (admin-only)
  7. `payment_customer`: `{ userId, email, name, stripeCustomerId, dodoCustomerId, paddleCustomerId, activeProvider, planId, subscriptionId, subscriptionStatus, currentPeriodStart, currentPeriodEnd, cancelAtPeriodEnd, bonusAiTokens, credits, bonusMetrics }`, `1:1` on `id`, `rbac.user: { own: ['read'] }`
  8. `payment_usage`: `{ userId, periodKey, planId, aiTokensUsed, aiInputTokens, aiOutputTokens, overageTokensReported, overageCarryTokens, metricsUsed, lastUpdatedAt }`, `1:N` on `userId`, `sortByUpdated: true`, `rbac.user: { own: ['read'] }`
  9. `payment_transaction`: `{ userId, provider, externalId, type, amount, currency, productOrPlanId, rawEventType, processedAt }`, `1:N` on `userId`, `sortByUpdated: true`, `rbac.user: { own: ['read'] }`
  10. `webhook_delivery`: `{ eventId, eventType, target, status, attempts, httpStatus, lastError, deliveredAt, leaseId, leaseUntilMs }`, `global`, `sortByUpdated: true`, `rbac.user: {}` (admin-only)
  11. `cloud_task`: `{ taskId, userId, userRole, kind, target, status, executeAt, scheduledFor, hopsRemaining, chainDepth, queue, cloudTaskName, dedupeKey, leaseId, leaseUntilMs, payload, result, error, errorCode, executedAt }`, `1:N` on `userId`, `sortByUpdated: true`, `rbac.user: { own: ['read'] }` (write-protected against user tampering)
- **`CORGE_COLLECTION_NAMES`** *(Tier 3: Module Export)*: `['chat', 'file', 'user_auth_meta', 'auth_tokens', 'email_log', 'email_suppression', 'payment_customer', 'payment_usage', 'payment_transaction', 'webhook_delivery', 'cloud_task'] as const` (11 collections).
- **`collectionRegistry`** *(Tier 3: Module Export)*: `Map<string, CollectionDefinition<any>>` initialized with all 11 `corgeCollections`.

#### Functions in `src/db/schema.ts` & `src/db/utils.ts`

##### 1. `resolveJunction` (`src/db/utils.ts`)
- **Tier**: `Tier 4: Domain-Internal` (`src/db/utils.ts`)
- **Signature**:
  ```ts
  export const resolveJunction = (
    collection: string,
    j: NonNullable<UserRelationConfig['junction']>
  ): { collection: string; userField: string; targetField: string }
  ```
- **Contract**: Normalizes an `'M:N'` junction configuration, defaulting `userField` to `'userId'` and `targetField` to `${collection}Id`.
- **Callers**: `DbService.#isEntryOwner`, `DbService.list`, & `DbService.#cascadeEraseUserCollections` (`src/db/service.ts`).

##### 2. `defineCollection`
- **Tier**: `Tier 1: Public` (`corge.define.collection`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const defineCollection = <S extends z.ZodObject<any>>(
    def: CollectionDefinition<S>
  ): CollectionDefinition<S>
  ```
- **Contract**: Merges `baseEntrySchemaShape` (`id`, `deleted`, `createdAt`, `updatedAt`) beneath `def.schema.shape` and normalizes `userRelation` (`type: def.userRelation?.type ?? '1:N'`, `userField: relType === '1:1' ? 'id' : 'userId'`).

##### 3. `defineCollections`
- **Tier**: `Tier 1: Public` (`corge.define.collections`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const defineCollections = <T extends Record<string, CollectionDefinition<any>>>(defs: T): T
  ```
- **Contract**: Maps over `defs`, injecting each key as `def.name` and wrapping each entry with `defineCollection()`.

##### 4. `registerCollections`
- **Tier**: `Tier 2: Internal Hook` (`corge.internals.registry.registerCollections`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const registerCollections = (
    defs: Record<string, CollectionDefinition<any>>,
    reset = false
  ): void
  ```
- **Contract**: When `reset === true`, clears `collectionRegistry` and restores all 11 `corgeCollections` (`chat`, `file`, `user_auth_meta`, `auth_tokens`, `email_log`, `email_suppression`, `payment_customer`, `payment_usage`, `payment_transaction`, `webhook_delivery`, `cloud_task`), then normalizes and inserts all `defs` into `collectionRegistry`.
- **Callers**: `RouterService.createApp` (`src/router/service.ts`) and test suites.

##### 5. `unregisterCollections`
- **Tier**: `Tier 2: Internal Hook` (`corge.internals.registry.unregisterCollections`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const unregisterCollections = (names: string[]): void
  ```
- **Contract**: Deletes each name in `names` from `collectionRegistry` except protected `CORGE_COLLECTION_NAMES`.

##### 6. `getRegisteredCollectionNames`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const getRegisteredCollectionNames = (): string[]
  ```
- **Contract**: Returns `[...collectionRegistry.keys()]`. Used by `AuthService.#triggerFirestoreBackup` (`src/auth/service.ts`) for pre-erasure GCS exports.

##### 7. `getCollectionDef`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const getCollectionDef = (name: string): CollectionDefinition<any>
  ```
- **Contract**: Looks up `name` in `collectionRegistry`; throws `Error('Unregistered collection: ${name}')` if missing.

##### 8. `getEffectiveRbac`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const getEffectiveRbac = (collection: string): RbacConfig
  ```
- **Contract**: Merges `CORGE_CONFIG.db.rbac` role defaults (`admin`, `user`, `anon`) with per-collection `def.rbac` overrides.
- **Callers**: `resolveAllowedScope` (`src/db/utils.ts`), `buildRoutesIntrospection` (`src/tasks/routes.ts`).

---

### 6.2 [`src/db/service.ts`](../src/db/service.ts) (`class DbService`)

#### Module Initialization & State
- Lazily initializes `firebase-admin/app` on first Firestore/Storage access via `ensureFirebaseApp()` (`src/db/utils.ts`) with `projectId: CORGE_CONFIG.gcpProject`, `storageBucket: CORGE_CONFIG.storageBuckets.prod`, `serviceAccountId: CORGE_CONFIG.serviceAccount`, and an HTTPS `Agent({ keepAlive: true })`.
- **`dbs` / `buckets` / `cachedToken` / `cachedTokenExp`** *(Tier 4: File-Private in `src/db/utils.ts`)*: `[Firestore | undefined, Firestore | undefined]` (`[0]` = prod, `[1]` = dev), `[Bucket | undefined, Bucket | undefined]`, and cached GCP ADC access token + expiry timestamp.

#### Public & Internal Methods on `DbService` (`readonly #corge: Corge`)

##### 1. `firestore`
- **Tier**: `Tier 1: Public` (`corge.db.firestore`)
- **Signature**:
  ```ts
  firestore = (isDev: boolean = this.#corge.env.isDev): Firestore
  ```
- **Contract**: Returns the cached `Firestore` client for `CORGE_CONFIG.firestoreDbs.dev` (`isDev === true`) or `CORGE_CONFIG.firestoreDbs.prod` (`isDev === false`), configuring `ignoreUndefinedProperties: true` on first initialization.

##### 2. `bucket`
- **Tier**: `Tier 1: Public` (`corge.files.bucket`)
- **Signature**:
  ```ts
  bucket = (isDev: boolean = this.#corge.env.isDev): StorageBucket
  ```
- **Contract**: Returns the cached Firebase Storage `Bucket` instance for `CORGE_CONFIG.storageBuckets.dev` or `CORGE_CONFIG.storageBuckets.prod`.

##### 3. `getGcpAccessToken`
- **Tier**: `Tier 3: Internal Service Method`
- **Signature**:
  ```ts
  getGcpAccessToken = async (): Promise<string>
  ```
- **Contract**: Returns `cachedToken` if valid for `> 60s`; otherwise coalesces via `this.#corge.internals.resilience.singleflight('gcp:token', ..., { scope: 'global' })` to call `getApp().options.credential?.getAccessToken()`.

##### 4. `#resolveRole`, `#hasAction`, `#resolveAllowedScope`, `#normalizeDates`, `#fromFirestoreDoc`, `#isEntryOwner`, `#fetchRawEntry`
- **Tier**: `Tier 4: Private (#method)`
- **Contract**: RBAC scope resolution (`'any' | 'own' | 'none'`), recursive Firestore `Timestamp` to `Date` normalization, schema validation, and document ownership evaluation across all 5 relation types (`1:1`, `1:N`, `N:1`, `M:N`, `global`).

##### 5. `canAccess`
- **Tier**: `Tier 1: Public` (`corge.db.canAccess`)
- **Signature**:
  ```ts
  canAccess = async <N extends CollectionName>(
    collection: N,
    docOrId: SelectModel<N> | EntryId | Record<string, any> | undefined,
    userId: EntryId = this.#corge.userId,
    action: DbAction = 'read',
    userRole: DbRole = userId === this.#corge.userId ? this.#corge.role : resolveUserRole(userId)
  ): Promise<boolean>
  ```
- **Contract**: Evaluates `#resolveAllowedScope(collection, role, action)`. If `'none'`, returns `false`. If `'any'`, verifies existence if `docOrId` is a string ID, else returns `true`. If `'own'`, fetches doc if `docOrId` is a string ID and evaluates `#isEntryOwner(collection, doc, userId)`.

##### 6. `create`, `read`, `list`, `listPage`, `update`, `delete`, `hardDelete`
- **Tier**: `Tier 1: Public` (`corge.db.*`)
- **Contract**:
  - **Path-traversal & ID guard**: All document operations and `listPage` cursors validate IDs via `isSafeFirestoreDocId` (rejecting `/`, `.`, `..`, `\0`, and `__.*__` with `400 BAD_REQUEST`).
  - `create`: Enforces `'create'` RBAC scope (including `M:N` `userIdsField` membership), calls `this.#corge.internals.resilience.acquireLimit('firestore')`, validates against `def.schema.parse()`, and uses atomic `docRef.create()` when `data.id` is provided (`409 CONFLICT` on collision).
  - `read`: Checks `scope === 'none'` pre-read (`403`), reads `collection/id`, normalizes dates, and masks foreign-owned docs under `scope === 'own'` as `undefined` (no existence oracle).
  - `list` & `listPage`: Queries/batches docs with RBAC auto-scoping, cursor ownership verification, `'deleted'` field preservation under `select`, automatic missing-index in-memory sort fallback, and non-enumerable `nextCursor`.
  - `update`: Checks `scope === 'none'` pre-read (`403`), masks foreign `own` docs as `404 NOT_FOUND`, strips immutable/ownership fields (including `M:N` `userIdsField`), validates partial schema, updates doc, and returns `{ id, updated: true }`.
  - `delete`: Soft-deletes doc (`deleted: true`) after RBAC `'delete'` check (masking foreign `own` docs as `404 NOT_FOUND`) and returns `{ id, deleted: true }`.
  - `hardDelete`: Permanently deletes doc, GCS file/chat subcollections (erasure helpers live in `src/db/erasure.ts`), invokes `def.onHardDelete(existing, this.#corge)`, and returns `{ id, deleted: true, hard: true }`.

##### 7. `cascadeEraseUserCollections`
- **Tier**: `Tier 2: Internal Hook` (`corge.internals.registry.cascadeEraseUserCollections`)
- **Signature**:
  ```ts
  cascadeEraseUserCollections = async (
    userId: EntryId,
    step: StepRunner = this.#corge.step
  ): Promise<{ erasedFiles: number; erasedChats: number; erasedCollections: Record<string, number> }>
  ```
- **Contract**: Step-checkpointed GDPR cascade erasure across `file`, `chat` (plus orphan `collectionGroup('messages')`), and all registered custom collections.

---

## 7. Files & Content-Addressed Storage Module (`src/files/*`) — Per-Function Spec

### 7.1 [`src/files/schema.ts`](../src/files/schema.ts)

#### Schemas & Constants
- **`fileType`**: `z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff', 'image/avif'])` (`corge.schemas.fileType`)
- **`MAX_FILE_BYTES`**: `CORGE_CONFIG.limits.maxFileBytes` (`20 MiB`)
- **`fileBody`**: `z.object({ bytes: z.instanceof(Uint8Array).refine(1B..20MiB), name: z.string().min(1).max(256), type: fileType })` (`corge.schemas.fileBody`)
- **`signedUploadInput`**: `z.object({ sha256: z.string().regex(/^[a-fA-F0-9]{24,64}$/), name: z.string().min(1).max(256), type: fileType, size: z.number().int().positive().max(MAX_FILE_BYTES).optional() })` (`corge.schemas.signedUploadInput`)

#### Functions in `src/files/utils.ts`

##### 1. `canAccessFile` (`src/files/utils.ts`)
- **Tier**: `Tier 1: Public` (`corge.files.canAccess`) & `Tier 4: Domain-Internal` (`src/files/utils.ts`)
- **Signature**:
  ```ts
  export const canAccessFile = (userId: string, ref: string, role?: DbRole): boolean
  ```
- **Contract**: $O(1)$ zero-I/O ownership check. Returns `true` if `role === 'admin' || userId === CORGE_CONFIG.auth.adminUserId` or (`fileRef.safeParse(ref).success && ref.slice(0, -25) === userId`).

---

### 7.2 [`src/files/service.ts`](../src/files/service.ts) (`class FilesService`)

#### Methods in `src/files/service.ts` (`readonly #corge: Corge`)

##### 1. `upload`
- **Tier**: `Tier 1: Public` (`corge.files.upload`, also `POST /api/files`)
- **Signature**:
  ```ts
  upload = async (
    rawFile: FileBody,
    userId: EntryId = this.#corge.userId
  ): Promise<{ ref: FileRef }>
  ```
- **Contract & Side Effects**:
  - Validates `userId` and `file`, computes `shaSum = sha256(file.bytes).slice(0, 24)`, and constructs content-addressed `ref = "${userId}_${shaSum}"`.
  - Checks `this.#corge.db.read('file', ref, true, { bypassRbac: true })` for existing metadata.
  - **`step('upload-storage')`**: If `!existing`, uploads bytes to Firebase Storage (`this.bucket().file(ref).save(...)`) with `rollback` deleting the GCS object if a subsequent step fails.
  - **`step('upload-meta')`**: Creates the `'file'` Firestore entry (or undeletes it if `existing.deleted === true`) with `rollback` hard-deleting or re-marking `deleted: true`.

##### 2. `#signGcsUrl`
- **Tier**: `Tier 4: Private (#method)`
- **Signature**:
  ```ts
  #signGcsUrl = async (
    ref: FileRef,
    action: 'read' | 'write',
    expiresMs: number,
    contentType?: FileType
  ): Promise<string>
  ```
- **Contract**: Calls `this.#corge.internals.resilience.acquireLimit('storage')` and `bucket.file(ref).getSignedUrl({ version: 'v4', action, expires: expiresMs, contentType })`. Falls back to a deterministic `https://storage.googleapis.com/${bucket.name}/${ref}?...` URL only when `this.#corge.env.isDev` is true and local ADC lacks signing credentials. Pure validation/MIME/access helpers live in `src/files/utils.ts`.

##### 3. `getSignedUploadUrl`
- **Tier**: `Tier 1: Public` (`corge.files.getSignedUploadUrl`)
- **Signature**:
  ```ts
  getSignedUploadUrl = async (
    rawInput: SignedUploadInput,
    userId: EntryId = this.#corge.userId,
    expiresInMs = 15 * 60_000
  ): Promise<SignedUploadUrlResult>
  ```
- **Contract**: Computes `ref = "${userId}_${input.sha256.toLowerCase().slice(0, 24)}"`. If an active (non-deleted) `file` entry already exists for `ref`, returns `{ ref, url: '', expiresAt, deduplicated: true }` immediately without generating a GCS upload URL; otherwise signs a V4 `write` URL (`deduplicated: false`).

##### 4. `getSignedDownloadUrl`
- **Tier**: `Tier 1: Public` (`corge.files.getSignedDownloadUrl`, also `GET /api/files/:ref?signed=true`)
- **Signature**:
  ```ts
  getSignedDownloadUrl = async (
    ref: FileRef,
    expiresInMs = 15 * 60_000
  ): Promise<SignedDownloadUrlResult>
  ```
- **Contract**: Verifies `this.#corge.db.read('file', ref, false, { bypassRbac: true })` exists (`404 NOT_FOUND` if missing) and signs a V4 `read` URL via `#signGcsUrl`.

##### 5. `download`, `get`, `list`, `delete`, `hardDelete`, `canAccess`, `bucket`
- **Tier**: `Tier 1: Public` (`corge.files.*`)
- **Contract**:
  - `download(ref)`: Validates `fileRef` and `canAccess`, calls `this.#corge.internals.resilience.acquireLimit('storage')`, and downloads `(await this.bucket().file(ref).download())[0]`.
  - `get(ref)`: Runs `download(ref)` and `this.#corge.db.read('file', ref)` in parallel and returns validated `{ bytes, name, type }`.
  - `list(options)`: Delegates to `this.#corge.db.list('file', options)`.
  - `delete(ref)`: Soft-deletes via `this.#corge.db.delete('file', ref, { bypassRbac: true })`.
  - `hardDelete(ref)`: Stages the GCS object to `_trash/`, hard-deletes the Firestore `file` doc inside `step('hard-delete-file')` with a Saga `rollback` that restores both the GCS object and Firestore metadata on failure (refusing to resurrect orphaned metadata if blob restore fails). In `'rest'` mode `_trash/` is removed immediately upon success; in `'workflow'` mode a `step.onCommit` hook removes `_trash/` once the workflow commits successfully (and a 1-day GCS Object Lifecycle rule on `_trash/` acts as defense-in-depth).
  - `canAccess(ref, userId)`: Delegates to `canAccessFile(userId, ref)`.
  - `bucket(isDev)`: Delegates to `this.#corge.db.bucket(isDev)`.

---

### 7.3 [`src/files/routes.ts`](../src/files/routes.ts)

Exports `corgeFilesRoutes` (`Tier 3: Module Export`) mounted into `RouterService.createApp`:
- **`'files.list'`** (`GET /api/files`): Calls `corge.db.list('file', { userId })`.
- **`'files.upload'`** (`POST /api/files`): Parses `multipart/form-data` field `'file'` and calls `corge.files.upload(...)`.
- **`'files.get'`** (`GET /api/files/:ref`): Supports `?meta=true` (returns Firestore `file` doc), `?signed=true` (returns `corge.files.getSignedDownloadUrl`), or default binary `Response` (`cache-control: private, max-age=3600, immutable`, `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; sandbox`, and RFC 5987 ASCII + UTF-8 `content-disposition`).
- **`'files.delete'`** (`DELETE /api/files/:ref`): Calls `corge.files.delete(ref)`.

---

## 8. AI Primitives Module (`src/ai/*`) — Per-Function Spec

### 8.1 [`src/ai/schema.ts`](../src/ai/schema.ts)

Defines `DecisionQuestion`, `DecisionAnswer`, `DecideResult`, `VisionOptions`, `VisionResult`, `AiGenerateOptions<O>`, `AiGenerateResult<O>`, `DocAiProcessResponse`, and `GeminiDecisionsWireResponse`.

---

### 8.2 [`src/ai/service.ts`](../src/ai/service.ts) (`class AiService`) & Sub-Engines (`providers.ts`, `decisions.ts`, `vision.ts`, `utils.ts`)

Multi-provider AI dispatch across **Google Cloud Vertex (`vertex`)**, **Anthropic Claude API (`anthropic`)**, and **OpenAI API (`openai`)** with ordered runtime failover (`[ai.provider, ...ai.fallbackProviders]`) and per-provider circuit breakers (`ai-vertex`, `ai-anthropic`, `ai-openai`, `docai`, `decisions-vertex`, `decisions-openai`, `ai-jina`).

#### Helpers (`src/ai/utils.ts`) & Methods on `AiService` (`readonly #corge: Corge`)
- **`resolveModelForProvider`, `isAiFailoverEligible`, `formatDocAiPages`, `toGeminiDecisionQuestions`, `toOpenAiDecisionQuestions`, `normalizeGeminiDecisionAnswers`, `normalizeOpenAiDecisionAnswers`, `buildStructuredDecideSpec`, & `normalizeUsage`** *(Tier 4: Domain-Internal in `src/ai/utils.ts`)*: Maps semantic model tiers (`'default' | 'expert'`) and foreign model slugs across providers during failover, normalizes Gemini and OpenAI Decisions wire contracts, and formats Document AI OCR pages.
- **`languageModel(modelOrTier?, providerOverride?)`** (`Tier 1: corge.ai.languageModel`): Returns a resilient `LanguageModelV4` proxy wrapping `doGenerate` and `doStream` (with automatic token metering on both completion and stream cancellation) inside per-provider `ai-${provider}` circuit breakers with automatic runtime failover across `[ai.provider, ...ai.fallbackProviders]`.
- **`decide(state, questions, signal?)`** (`Tier 1: corge.ai.decide`): Evaluates `noul`, `choice`, and `score` questions with ordered runtime failover across Gemini Decisions (`POST /v1beta/decisions`, `gemini-decision-1`), OpenAI Decisions (`POST /v1/decisions`, `gpt-6-luna`), and Anthropic structured output (`claude-haiku-5-5`).
- **`describeImage(imageUrl, signal?)`** (`Tier 1: corge.ai.describeImage`): Enforces AI quota and meters token usage while describing an image (`data:` URL or public image URL) across Vertex / Anthropic / OpenAI via `src/ai/vision.ts`.
- **`vision(documentUrl, opts?)`** (`Tier 1: corge.ai.vision`): On `vertex`, runs GCP Document AI `OCR_PROCESSOR` (`docai` breaker, up to 30 PDF pages) + `extractionModel` (`gemini-3.5-flash-lite`) JSON extraction (with multimodal vision fallback); on `anthropic` (`claude-haiku-5-5`) and `openai` (`gpt-6-luna`), runs single-pass native PDF/image multimodal transcription + structured `annotation` extraction.
- **`generate(promptOrMessages, opts?)`** (`Tier 1: corge.ai.generate`): Acquires `'ai'` rate limit and calls `generateText` on the resilient `this.languageModel(opts?.model ?? 'default', opts?.provider)` proxy with optional `Output.object({ schema })`.
- **`embed(text, signal?)`** (`Tier 1: corge.ai.embed`): Returns `null` if `text.trim().length < 15`; otherwise follows `[ai.provider, ...ai.fallbackProviders]` 1:1 (`'vertex'` → Vertex `text-embedding-005` `768d`, `'openai'` → OpenAI `text-embedding-3-small` `768d`, `'anthropic'` → Jina `jina-embeddings-v3` `768d` via `JINA_API_KEY`).

---

## 9. Attachments Scanning & Batch Fan-Out Module (`src/attachments/*`) — Per-Function Spec

### 9.1 [`src/attachments/schema.ts`](../src/attachments/schema.ts)

#### Functions in `src/attachments/schema.ts` & `src/attachments/utils.ts`

##### 1. `defineAttachmentTypes`
- **Tier**: `Tier 1: Public` (`corge.define.attachmentTypes`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const defineAttachmentTypes = <T extends AttachmentTypesMap>(types: T): T => types
  ```
- **Contract**: Type-inference identity helper for declaring `Record<string, { description: string; schema: z.ZodType }>`.

##### 2. `registerAttachmentTypes`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const registerAttachmentTypes = (types?: AttachmentTypesMap, reset = false): void
  ```
- **Contract**: Optionally clears `registeredAttachmentTypes` when `reset === true` and merges `types` into `registeredAttachmentTypes`. Called by `RouterService.createApp` and `registerAgents`.

##### 3. `getRegisteredAttachmentTypes`
- **Tier**: `Tier 2: Internal Hook` (`corge.internals.registry.getAttachmentTypes`) & `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const getRegisteredAttachmentTypes = (): AttachmentTypesMap
  ```
- **Contract**: Returns the live `registeredAttachmentTypes` dictionary.

##### 4. `schemaFor`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const schemaFor = (
    type: string,
    types: AttachmentTypesMap = registeredAttachmentTypes
  ): Record<string, unknown> | undefined
  ```
- **Contract**: Converts `types[type].schema` into a JSON Schema object via `z.toJSONSchema(types[type]!.schema, { io: 'output' })` for `corge.ai.vision` / Vertex structured extraction.

##### 5. `parseFields`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const parseFields = (
    type: string,
    fields: Record<string, unknown>,
    types: AttachmentTypesMap = registeredAttachmentTypes
  ): Record<string, unknown>
  ```
- **Contract**: Validates and coerces extracted `fields` through `types[type]!.schema.parse(fields)` (returns `{}` if `type` is not in `types`).

##### 6. `extractAttachmentTasks`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const extractAttachmentTasks = (input: ProcessAttachmentsInput): ScanAttachmentInput[]
  ```
- **Contract**: Parses `input` via `processAttachmentsInput` (`1..500` items) and normalizes bare `FileRef` strings into `{ ref }`.

---

### 9.2 [`src/attachments/service.ts`](../src/attachments/service.ts) (`class AttachmentsService`)

#### Methods in `src/attachments/service.ts` (`readonly #corge: Corge`)

##### 1. `buildScanError`, `extractHttpStatus` & `classifyPermanentScanDefect` (`src/attachments/utils.ts`)
- **Tier**: `Tier 4: Domain-Internal` (`src/attachments/utils.ts`) / `Tier 3: Internal Service Method` (`AttachmentsService.classifyPermanentScanDefect`)
- **Signature**:
  ```ts
  classifyPermanentScanDefect = (err: unknown, allowRawDefect4xx = true): FileScanError | null
  ```
- **Contract**: Distinguishes transient upstream failures (`408`, `429`, `5xx`, timeouts, socket resets — returns `null` so retries/hedging proceed) from permanent document defects:
  - `'PASSWORD_PROTECTED'` (`password` / `encrypted`)
  - `'UNSUPPORTED_FORMAT'` (`415` / `unsupported media`)
  - `'EMPTY_OR_UNREADABLE'` (`empty description` / `no readable text`)
  - `'CLASSIFICATION_REJECTED'` (`classification_rejected`)
  - `'CORRUPTED_FILE'` (`corrupt` / `malformed` / `invalid pdf` / `invalid image`; raw `400`/`422` only on raw-file OCR/vision steps where `allowRawDefect4xx === true`)

##### 4. `#wrapScanStep` & 5. `#findTenantScanByShaSum`
- **Tier**: `Tier 4: Private (#method)`
- **Contract**: `#wrapScanStep` converts permanent defects into `NonRetryableError`; `#findTenantScanByShaSum` queries `file` (`where('userId', '==', ownerUid).where('shaSum', '==', shaSum).limit(5)`) to reuse already-validated `scan` results strictly within the same tenant (never leaking across users and never reusing `scanError`).

##### 6. `classify`
- **Tier**: `Tier 1: Public` (`corge.attachments.classify`)
- **Signature**:
  ```ts
  classify = async (
    attachmentContent: string,
    types: AttachmentTypesMap = getRegisteredAttachmentTypes()
  ): Promise<{ attachmentType: string; confidence: number }>
  ```
- **Contract**: Sends up to `80,000` characters of `attachmentContent` to `this.#corge.ai.decide` with a `'choice'` question across all registered `types` + `'other'`.

##### 7. `scan`
- **Tier**: `Tier 1: Public` (`corge.attachments.scan`, also `POST /api/scan-attachment`)
- **Signature**:
  ```ts
  scan = async (
    raw: ScanAttachmentInput,
    opts?: { types?: AttachmentTypesMap; step?: StepRunner; preloadedFile?: SelectModel<'file'> }
  ): Promise<ScanAttachmentOutput>
  ```
- **Contract & Step Pipeline**:
  - Coalesced via `this.#corge.internals.resilience.singleflight('scan:${env}:${ref}:${type}')`.
  - **`step('read-meta')`**: Reads `file` doc (unless `preloadedFile` was passed by `process`). Returns validated cached `entry.scan` (via unified `validateCachedScan`) or throws `NonRetryableError` if `entry.scanError` exists.
  - Checks `#findTenantScanByShaSum(ownerUid, ref, shaSum, type)` for tenant-isolated SHA-256 cache hits.
  - **`getDataUrl`** *(inner lazy closure)*: Downloads file bytes from GCS once (evicting rejected promises on error) and encodes as `data:${contentType};base64,...`.
  - **`step('ocr')`**: Calls `this.#corge.ai.vision(await getDataUrl(), { signal })` (strictly 1 OCR pass per document with automatic transient provider failover).
  - **`step('vision')`**: Triggered if OCR returned empty markdown, or if an image was classified as `'other'`.
  - **`step('classify')`**: Calls `this.classify(markdown, types)` when `type` was not pre-specified.
  - **`step('extract')`**: Single-pass structured extraction — when `markdown` is already available and `types[resolvedType]?.schema` exists, calls `this.#corge.ai.generate(markdown, { model: this.#corge.config.ai.vertex.extractionModel, schema: types[resolvedType]!.schema, signal })` (`gemini-3.5-flash-lite` on `vertex`, mapping automatically to `defaultModel` on `anthropic`/`openai`) without re-uploading bytes or running a second OCR pass, then validates via `parseFields()`.
  - Rejects documents with `< 5` chars and `0` extracted fields as `'EMPTY_OR_UNREADABLE'`.
  - **`step('persist')`**: Writes `{ scan, scanError: null }` to `file/{ref}`. On permanent defect, persists `{ scanError: defect, scan: null }` to `file/{ref}` and throws `NonRetryableError`.

##### 8. `scanShortCircuit` & 9. `#scanTask`
- **Tier**: `Tier 3: Internal Service Method` / `Tier 4: Private (#method)`
- **Contract**: `scanShortCircuit` reads `file/{ref}` before enqueuing a Cloud Task and returns validated cached `scan` in ~15ms; `#scanTask` wraps `scan` for `process` fan-out.

##### 10. `process`
- **Tier**: `Tier 1: Public` (`corge.attachments.process`, also `POST /api/process-attachments`)
- **Signature**:
  ```ts
  process = async (
    raw: ProcessAttachmentsInput,
    opts?: { types?: AttachmentTypesMap; step?: StepRunner }
  ): Promise<ProcessAttachmentsOutput>
  ```
- **Contract & Side Effects**:
  - Parses `tasks = extractAttachmentTasks(raw)` and batch-fetches all unique `file` docs in a single `this.#corge.db.list('file', { ids: uniqueRefs, limit: Math.max(1, uniqueRefs.length), bypassRbac: true })` call.
  - Executes `step.map('process-attachments', tasks, ...)` with per-item `shortCircuit` (resolving cached `fileDoc.scan` or `fileDoc.scanError` immediately) and `scanDeadlineSeconds` (`120s`) timeout per uncached item.

---

### 9.3 [`src/attachments/routes.ts`](../src/attachments/routes.ts)

Exports `corgeAttachmentsRoutes` (`Tier 3: Module Export`):
- **`'attachments.scan'`** (`POST /api/scan-attachment`, `mode: 'workflow'`): Uses `corge.internals.context.scanShortCircuit` and `corge.attachments.scan`.
- **`'attachments.process'`** (`POST /api/process-attachments`, `mode: 'workflow'`): Uses `corge.internals.context.processShortCircuit` and `corge.attachments.process(input, { step })`.

---

## 10. Authentication, OIDC Social & Account Recovery Module (`src/auth/*`) — Per-Function Spec

### 10.1 [`src/auth/schema.ts`](../src/auth/schema.ts)

#### Schemas
- **Zod Schemas**: `eraseUserInput`, `eraseUserOutput`, `customTokenBody`, `sessionBody`, `emailSignUpBody`, `emailSignInBody`, `socialSignInInput`, `sendVerificationEmailBody`, `verifyEmailBody`, `forgotPasswordBody`, `resetPasswordBody`, `setRecoveryEmailBody`, `verifyRecoveryEmailBody`, `initiateAccountRecoveryBody`, `completeAccountRecoveryBody`, `blockUserBody`, `signOutBody`.
- **`resolveUserRole`**: Returns `explicitRole` if it is `'admin' | 'user' | 'anon'`; otherwise returns `'admin'` when `userId === CORGE_CONFIG.auth.adminUserId`, `'user'` when `userId` is non-empty, and `'anon'` when `userId` is empty/undefined.

---

### 10.2 [`src/auth/service.ts`](../src/auth/service.ts) (`class AuthService`) & Sub-Engines (`session.ts`, `oidc.ts`, `recovery.ts`, `meta.ts`, `utils.ts`)

Session cookies, in-memory token caching (`auth/session.ts`), cross-instance Firestore revocation watermarks (`_system/auth_revocations` in `auth/session.ts`), OIDC JWK verification for Google & Apple Sign-In (`auth/oidc.ts`), `user_auth_meta` helpers (`auth/meta.ts`), IdentityToolkit email/password flows, OTP/magic-token lifecycle (`auth_tokens` in `auth/recovery.ts`), account recovery, and GDPR user erasure (`auth/service.ts`).

#### Module-Level Warmup & State
- **`warmAuth()`** *(Tier 2: `corge.internals.auth.warmAuth`)*: Lazy method that pre-fetches Firebase Auth ID token & session cookie public keys (bounded by a 3s unref'd timeout; no-op when `gcpProject` is unset).
- **`tokenCache`** *(Tier 2: `corge.internals.auth.tokenCache`)*: `new Map<string, CachedTokenEntry>()`
- **`revocationWatermarks`** *(Tier 4: File-Private)*: `[RevocationWatermarkState, RevocationWatermarkState]` for prod (`[0]`) and dev (`[1]`).
- **`jwksCache`** *(Tier 4: File-Private)*: `new Map<OAuthProvider, JwksCacheEntry>()` caching Google and Apple public keys for 1 hour. (Note: `#devEmailOutbox` lives in the Emails domain at `src/emails/service.ts`.)

#### Public & Internal Methods on `AuthService` (`readonly #corge: Corge`)
1. **Token Cache & Revocation Watermarks (`src/auth/session.ts`)**:
   - `setTokenCache(token, uid, role?, exp?, strictVerified?, emailVerified?, authTimeMs?, minCachedAt?)` (`Tier 2: corge.internals.auth.setTokenCache`)
   - `evictCachedUserTokens(uid, revokedAt?)` (`Tier 4: Domain-Internal`)
   - `revokeUserSessions(uid, isDev?, opts?)` (`Tier 4: Domain-Internal` — unified `revokeRefreshTokens` + dual-slot revocation watermark update)
   - `recordRevocation(uid, isDev?)` (`Tier 2: corge.internals.auth.recordRevocation`)
   - `syncRevocations(isDev?, force?, failClosed?)` (`Tier 2: corge.internals.auth.syncRevocations`)
   - `verifyToken(token, isCookie, checkRevoked, isDev?)` (`Tier 2: corge.internals.auth.verifyToken` — passes `checkRevoked = true` unconditionally to Firebase Auth, enforces `authTimeMs <= revokedAt` watermark eviction, and maintains LRU order on hit)
2. **Sessions, Email Auth & OIDC Social Login**:
   - `setSessionCookie(c, sessionCookie)` (`Tier 3: Internal Service Method`)
   - `mintCustomToken(uid?)` (`POST /api/auth/custom-token`)
   - `createSession(idToken, profile?)` (`POST /api/auth/session`)
   - `signUpEmail(email, password, name?)` & `signInEmail(email, password)` (`POST /api/auth/sign-up/email`, `POST /api/auth/sign-in/email`)
   - `registerTestOidcPublicKey(jwk)` (`Tier 2: corge.internals.auth.registerTestOidcPublicKey`)
   - `signInSocial(raw)` (`Tier 1: corge.auth.signInSocial`, `POST /api/auth/sign-in/social`): Fails closed with `503 OIDC_NOT_CONFIGURED` unless `auth.oauth.googleClientIds` / `appleClientIds` are configured (except dev test JWK).
   - `revokeSession(token, isCookie?)` (`POST /api/auth/sign-out`)
3. **Transactional OTPs, Verification, Password Reset & Account Recovery**:
   - `hashToken(raw)` (`Tier 2: corge.internals.auth.hashToken`)
   - `sendVerificationEmail(userId?)` & `verifyEmail(raw)` (`Tier 1: corge.auth.*`)
   - `forgotPassword(raw)` & `resetPassword(raw)` (`Tier 1: corge.auth.*`)
   - `setRecoveryEmail(raw, userId?)` & `verifyRecoveryEmail(raw, userId?)` (`Tier 1: corge.auth.*`)
   - `initiateAccountRecovery(raw)` & `completeAccountRecovery(raw)` (`Tier 1: corge.auth.*`): Resets `emailVerified: false` on the new primary email, rotates password (CSPRNG if no `newPassword` provided), unlinks compromised OAuth providers, revokes all prior sessions, and dispatches a fresh `verify_email` OTP.
4. **User Administration & GDPR Erasure**:
   - `getUser(uid)` (`Tier 1: corge.auth.getUser`)
   - `listUsers(opts?)` & `listUsersPage(opts?)` (`Tier 1: corge.auth.*`)
   - `setClaims(uid, claims)` (`Tier 1: corge.auth.setClaims`)
   - `blockUser(userId?, blocked?)` (`Tier 1: corge.auth.blockUser`)
   - `eraseUser(raw, step?)` (`Tier 1: corge.auth.eraseUser`, `POST /api/erase-user` workflow): Runs `step('backup')`, `this.#corge.internals.registry.cascadeEraseUserCollections(userId, step)`, and `step('erase-user')`.

---

### 10.3 [`src/auth/routes.ts`](../src/auth/routes.ts)

- **`respondWithSession`** *(Tier 4: File-Private)*: Awaits `{ user, sessionCookie }`, calls `corge.internals.auth.setSessionCookie(c, sessionCookie)`, and returns `user`.
- **`corgeAuthRoutes`** *(Tier 3: Module Export)*: Defines the 25 authentication, DPoP, rotating refresh, discovery, step-up & back-channel logout route handlers listed in [Section 3.3](#33-master-built-in-http-routes-corge_route_defaults--66-endpoints).
- **Universal WebCrypto Client Subpath (`@corgelabs/corge/dpop` in `src/dpop.ts`)**: Zero-dependency client exports (`generateDpopKeyPair`, `computeJwkThumbprint`, `computeOidcBoundNonce`, `createDpopProof`, `parseWwwAuthenticateChallenge`, `createDpopFetch`, `createIndexedDbDpopKeyStore`) compatible with Browsers, Capacitor, Cloudflare Workers, Bun, and Node 24.


---

## 11. Chat, Agents, InfoBase Context, MCP & OpenAI Module (`src/chat/*`) — Per-Function Spec

### 11.1 [`src/chat/schema.ts`](../src/chat/schema.ts)

#### Schemas & Types
- **Types**: `VectorValue`, `SystemPromptBuilder`, `AgentToolPresets`, `UserContext`, `UserContextResolver`, `AgentConfig`, `ChatMetadataDoc`, `ChatMessageRole`, `ChatMessageDoc`, `ChatMessagePublic`, `RecalledMemorySnippet`, `ContextItemSpec`, `ContextEntry`, `RawAttachmentPart`, `StreamChatMessageInput`.
- **Zod Schemas**: `chatIdParam`, `listChatMessagesQuery`, `saveChatBody`, `streamChatMessageInput`, `streamChatBody` (`corge.schemas.streamChatBody`), `openaiMessagePartSchema`, `openaiMessageSchema`, `openaiCompletionsBody` (`corge.schemas.openaiCompletionsBody`), `webSearchInput`.

#### Functions in `src/chat/utils.ts`

##### 1. `formatAttachmentLine`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const formatAttachmentLine = (filename: string, item: ProcessedAttachment): string
  ```
- **Contract**: Formats a scanned attachment into `[attached <filename> (ref: <ref>) (type: <type>) (fields: <json>) (markdown: <md>)]\n` (or `(error: <err>)`) for injection into `<staged_attachments>`.

##### 2. `isSafePublicUrl` (in `src/utils/crypto.ts`, consumed by `src/chat/service.ts`)
- **Tier**: `Tier 3: Module Export` (`src/utils/index.ts`)
- **Signature**:
  ```ts
  export const isSafePublicUrl = (raw: string, opts?: { allowHttp?: boolean }): boolean
  ```
- **Contract**: Shared SSRF protection predicate for `web_search`, outbound webhooks, `ai.describeImage`, and `cloud.tasks` HTTP targets. Enforces `https:` by default (allowing `http:` only with explicit `{ allowHttp: true }`), rejects embedded credentials, strips trailing FQDN dots, and blocks numeric/hex IPs, `localhost`, loopback (`127.*`, `::1`), RFC1918/CGNAT (`10.*`, `100.64/10`, `169.254.*`, `172.16/12`, `192.168.*`), cloud metadata (`metadata.*`), 128-bit IPv6 special-use ranges (NAT64 `64:ff9b::/96`, SIIT, IPv4-mapped/compatible, 6to4, Teredo, zone IDs, link-local, ULA, multicast), and `.internal` / `.local` / `.nip.io` / `.sslip.io` / `.xip.io` / `.localtest.me` domains. `assertSafePublicUrl` additionally performs a timeout-bounded DNS resolution check.

##### 3. `extractPart`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const extractPart = (p: Record<string, unknown>): RawAttachmentPart | undefined
  ```
- **Contract**: Extracts a `data:` URL or `/api/files/<FileRef>` reference and `filename` from a UI message part object.

##### 4. `extractMessageText`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const extractMessageText = (msg: { content?: unknown; parts?: readonly unknown[] }): string
  ```
- **Contract**: Extracts plain text from either string `msg.content` or `{ type: 'text', text }[]` arrays in `msg.content` / `msg.parts`.

##### 5. `deriveTitle`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const deriveTitle = (
    msgOrList: { content?: unknown; parts?: readonly unknown[]; role?: string } | readonly Record<string, unknown>[]
  ): string
  ```
- **Contract**: Derives a chat title (`<= 80` chars) from the first user message's text, defaulting to `'New Chat'`.

##### 6. `extractLatestUserPrompt`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const extractLatestUserPrompt = (
    messages: readonly (Record<string, unknown> | ModelMessage)[]
  ): string
  ```
- **Contract**: Scans `messages` in reverse order and returns the text of the most recent `'user'` message.

##### 7. `formatUsage`
- **Tier**: `Tier 3: Module Export`
- **Signature**:
  ```ts
  export const formatUsage = (usage: LanguageModelUsage | null): {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
  ```
- **Contract**: Converts AI SDK `LanguageModelUsage` into OpenAI-compatible token usage counters.

---

### 11.2 [`src/chat/service.ts`](../src/chat/service.ts) (`class ChatService`) & Sub-Engines (`context.ts`, `stream.ts`, `history.ts`, `openai.ts`, `utils.ts`)

#### Module Constants & Registries
- **`FORBIDDEN_TOOL_SCHEMA_KEYS`** *(Tier 3: Module Export in `src/chat/utils.ts`)*: `new Set(['userId', 'chatId', 'role', 'userRole', 'token', 'idToken', 'apiKey', 'session'])` — Stripped from non-admin LLM tool JSON Schemas and runtime LLM tool arguments (while preserving explicit `:param` keys and admin tool parameters) to prevent prompt-injected privilege/tenant spoofing.
- **`toolRegistry`** *(Tier 4: File-Private)*: `new Map<string, WorkflowToolSpec>()`
- **`agentRegistry`** *(Tier 4: File-Private)*: `new Map<string, AgentConfig>()`
- **`contextCatalog` & `markdownCache`** *(Tier 4: File-Private)*: `readonly ContextItemSpec[]` and `Map<string, string>()`
- **`activeGenerations`** *(Tier 4: File-Private)*: `new Map<string, ActiveGenerationEntry>()`

#### Public & Internal Methods on `ChatService` (`readonly #corge: Corge`)

##### 1. Tool & Agent Registries (`registerWorkflowTool`, `clearWorkflowTools`, `getWorkflowTools`, `getMcpTools`, `registerAgents`, `getRegisteredAgents`, `registerContextCatalog`, `getRegisteredContextCatalog`)
- **Tier**: `Tier 3: Internal Service Method` (`getMcpTools` is also `Tier 2: corge.internals.context.getMcpTools`)
- **Contract**: Manages `toolRegistry` (sanitizing input schemas via `#sanitizeToolInputSchema` and filtering `mcp === true` for `getMcpTools()`), `agentRegistry` (auto-registering agent `attachmentTypes`), and `contextCatalog`.

##### 2. Built-In AI Tools & Tool Builder (`#webSearchTool`, `#createReasoningExpertTool`, `#buildAgentToolsForTurn`, `#resolveStepActiveTools`)
- **Tier**: `Tier 4: Private (#method)`
- **Contract**:
  - `#webSearchTool`: Validates `url` with `assertSafePublicUrl(url)` + path-traversal rejection (falling back to DuckDuckGo HTML search if `url` is absent/unsafe) and streams up to `6,000` chars (URL) or `4,000` chars (search) via Jina Reader (`https://r.jina.ai/${target}`).
  - `#createReasoningExpertTool`: Delegates complex multi-constraint reasoning problems to `ctx.corge.ai.generate(..., { schema: ReasoningExpertOutputDto, model: 'expert', signal: ctx.abortSignal })`.
  - `#buildAgentToolsForTurn`: Resolves `toolKeys` into AI SDK `ToolSet` entries, wrapping every workflow tool execution inside `runWithCorge(coreState, ...)` and stripping `FORBIDDEN_TOOL_SCHEMA_KEYS`.
  - `#resolveStepActiveTools`: Implements phased tool exposure via `agent.toolPresets` (`stepNumber === 0` exposes `discovery` + `workflow`; `stepNumber > 0` narrows to `workflow`).

##### 3. `getContext` & `retrieveContext`
- **Tier**: `Tier 1: Public` (`corge.chat.getContext`, `corge.chat.retrieveContext`)
- **Signatures**:
  ```ts
  getContext = async (
    prompt: string,
    catalog: readonly ContextItemSpec[] = contextCatalog,
    options?: GetContextOptions
  ): Promise<ContextEntry[]>
  retrieveContext = async (
    opts: Omit<HybridRetrievalOptions, 'userId'> & { userId?: EntryId }
  ): Promise<HybridRetrievalResult>
  ```
- **Contract**:
  - `getContext`: Filters `catalog` by `audiences`, scores relevance via `this.#corge.ai.decide` (`'noul' >= 0.5`), and loads matched `.md` files via `#readContextMarkdown`.
  - `retrieveContext`: Runs 4 branches in parallel: 1) `#resolveTurnUserContext` (`agent.resolveUserContext` bounded by `3.5s`), 2) sliding window (last `15` messages), 3) `this.#corge.ai.embed` + Firestore `findNearest` (`COSINE <= 0.35`, top 5 in-chat + top 3 cross-chat `collectionGroup('messages')`), and 4) `getContext`.

##### 4. `stream` & `ask`
- **Tier**: `Tier 1: Public` (`corge.chat.stream`, `corge.chat.ask`)
- **Signatures**:
  ```ts
  stream = async (
    agent: AgentConfig,
    messages: ModelMessage[],
    userId: EntryId = this.#corge.userId,
    opts?: RunAgentOptions
  )
  ask = async (
    agentOrId: string | AgentConfig,
    prompt: string | ModelMessage[],
    options?: AskAgentOptions
  ): Promise<{ text: string; messages: ModelMessage[] }>
  ```
- **Contract**: `stream` builds static (ephemeral cached) and dynamic (`#buildDynamicContextBlock`) system messages and calls AI SDK `streamText`. `ask` runs `retrieveContext` + `stream` and resolves `{ text, messages }`.

##### 5. `messages` & `cancel`
- **Tier**: `Tier 1: Public` (`corge.chat.messages`, `corge.chat.cancel`)
- **Signatures**:
  ```ts
  messages = async (chatId: EntryId, opts?: ListChatMessagesOptions): Promise<ChatMessagePublic[]>
  cancel = async (chatId: EntryId): Promise<{ chatId: string; cancelled: true }>
  ```
- **Contract**: `messages` verifies chat ownership and lists paginated messages from `chat/{chatId}/messages` in chronological order. `cancel` sets `activeGenerationId: null` on `chat/{chatId}`, aborts local `activeGenerations` controller, and awaits `completionPromise` (up to `2.5s`) so partial assistant text is committed.

##### 6. Route Backing Methods (`ChatStreamEngine.{saveChat, streamChatSse}`, `ChatService.{messages, cancel}`, `mcpRoute`, `listOpenaiModels`, `handleOpenaiCompletions`)
- **Tier**: `Tier 3: Internal Service / Sub-Engine Methods` (`src/chat/{stream,service,routes,openai}.ts`)
- **Contract**: Backs `/api/chats*`, `/api/mcp`, `/api/v1/models`, and `/api/v1/chat/completions`.

---

### 11.3 [`src/chat/routes.ts`](../src/chat/routes.ts)

Exports `corgeChatRoutes` (`Tier 3: Module Export`) binding the 9 chat and OpenAI routes (`chat.list`, `chat.get`, `chat.messages`, `chat.save`, `chat.delete`, `chat.stream`, `chat.cancel`, `openai.models`, `openai.completions`) to `corge.db.*` and `corge.chat.*`.

---

## 12. Durable Workflows, StepRunner, Cloud Tasks & Watcher Module (`src/tasks/*`) — Per-Function Spec

### 12.1 [`src/tasks/schema.ts`](../src/tasks/schema.ts)

Defines all workflow types and interfaces: `TaskStatus` (`'running' | 'sleeping' | 'waiting_signal' | 'compensating' | 'completed' | 'errored' | 'cancelled'`), `TaskExecutionFence` (`epoch`, `activeRunId`, `lastHeartbeatAt`), `TaskProgressUpdate`, `TaskStatusRecord<O>`, `WorkflowContext`, `StepRetryPolicy`, `StepContext`, `StepOptions<T>`, `StepMapOptions<T, R>`, `StepSpec<T>`, `StepFn`, `WorkflowTargetRef<I, O>`, `StepRunner`, `RollbackLeg<T>`, `WorkflowTaskPayload`, and `WorkflowRuntimeEntry`.

---

### 12.2 [`src/tasks/service.ts`](../src/tasks/service.ts) (`class TasksService`) & Sub-Engines (`steps.ts`, `watcher.ts`, `worker.ts`, `claim-check.ts`, `utils.ts`)

Consolidates step retry (`tasks/utils.ts`), task-scoped GCS Claim-Check (`tasks/claim-check.ts`), durable `StepRunner` (`tasks/steps.ts`), sharded Cloud Tasks micro-batch queue & Firestore watcher (`tasks/watcher.ts`), workflow dispatcher/worker executor (`tasks/worker.ts`), and task status/signal/cancel operations (`tasks/service.ts`).

#### Signal Classes & Module State
- **`TaskYieldSignal`**: Control-flow signal (`'sleeping' | 'waiting_signal' | 'continue_as_new' | 'yield'`) thrown by `step.sleep`, `step.waitForSignal`, `step.continueAsNew`, and `checkTimeBudgetYield`.
- **`ReplayCompleteSignal`**: Thrown when `replayOnly: true` (used by `cancel` on detached workflows) finishes re-registering all completed step rollbacks and hits the first unexecuted step.
- **`TaskWaitDetachedSignal` & `isTaskWaitDetachedSignal`**: Thrown when an HTTP request's synchronous wait exceeds `maxWaitMs` (`60s`), instructing `RouterService.createApp` to return `202 Accepted`.
- **Module State**: `workflowStorage` (`AsyncLocalStorage<ActiveWorkflowStore>`), `activeTaskExecutions`, `compensationLocks`, `batchQueue`, `watchers` (`[prod, dev]`), `activeWatcherCount`, `activeRegistry`.

#### Public & Internal Methods on `TasksService` (`readonly #corge: Corge`)

##### 1. `#maybeOffloadStepValue`, `#maybeHydrateStepValue`, `#runStep`, `allWithRollback`
- **Tier**: `Tier 4: Private` / `Tier 2: corge.internals.workflows.allWithRollback`
- **Contract**:
  - `maybeOffloadStepValue` & `maybeHydrateStepValue` (`src/tasks/claim-check.ts`): Transparently offloads step/task payloads `> 200 KiB` (or `> 150 KiB` cumulative) to Firebase Storage at `_tasks/${taskId}/steps/${stepId}.json` (`{ __claimCheck: gcsPath }`) and strictly validates the `_tasks/${taskId}/steps/` prefix before hydrating on read (`tasks.signal` also rejects reserved `__claimCheck` keys).
  - `#runStep`: Executes step function with per-attempt `AbortController`, timeout, exponential backoff + jitter, and immediate re-throw on `TaskYieldSignal` or `isNonRetryableError`.
  - `allWithRollback`: Runs parallel `RollbackLeg<T>[]` via `Promise.allSettled` and compensates fulfilled legs if any leg rejects.

##### 2. `createStepRunner`, `useStep`, `getWorkflowContext`, `getActiveWorkflowStore`
- **Tier**: `Tier 2: corge.internals.workflows.*`
- **Contract**: `createStepRunner` builds a durable (`'workflow'`) or in-memory (`'rest'`) `StepRunner` with epoch-fenced checkpoint persistence (`runFencedPersistOnce`), 75% time-budget continuation yielding (`checkTimeBudgetYield`), `step.map` 20-way worker pool, `step.invoke` / `step.spawn` child workflow execution, `step.sleep`, `step.waitForSignal`, `step.continueAsNew`, `step.progress`, and serialized reverse-order Saga `compensate()`.

##### 3. `watchTask` & `getActiveWatcherCount`
- **Tier**: `Tier 2: corge.internals.workflows.watchTask` & `getActiveWatcherCount`
- **Contract**: Multiplexes 1) `docRef.onSnapshot`, 2) `5,000ms` fallback polling, 3) `65s` heartbeat-aware straggler hedging (`scan-attachment`), 4) `60s` `maxWaitMs` synchronous `202 Accepted` detach, and 5) `510s` hard timeout, cleaning up all listeners/timers in `finally`.

##### 4. `registerWorkflowRuntime`, `getWorkflowRuntime`, `dispatchWorkflowTask`, `executeWorkflowTask`
- **Tier**: `Tier 2: corge.internals.workflows.*`
- **Contract**:
  - `registerWorkflowRuntime(registry)` & `getWorkflowRuntime()`: Binds and returns `{ registry }`.
  - `dispatchWorkflowTask`: Handles deterministic `dedupe_<hash>` transactions, fast inline execution, or durable `_tasks` + sharded Cloud Tasks (`#enqueueBatched` across 20 shards in batches of 100) + `watchTask`.
  - `executeWorkflowTask`: Claims monotonic `epoch` in a Firestore transaction, runs a `20s` heartbeat transaction loop, executes `wf.runTask(effectiveParams, step)` inside `runWithCorge`, handles `TaskYieldSignal` continuation re-enqueues, and runs serialized Saga compensation on terminal errors.

##### 5. `status`, `signal`, `cancel`
- **Tier**: `Tier 1: Public` (`corge.tasks.status`, `corge.tasks.signal`, `corge.tasks.cancel`)
- **Contract**:
  - `status(taskId)`: Reads `_tasks/{taskId}`, enforces `#assertTaskOwnership`, and hydrates `response` via `#maybeHydrateStepValue`.
  - `signal(taskId, signalName, payload?)`: Atomically records `signals[signalName]` and wakes `'waiting_signal'` workflows by bumping `epoch` and re-enqueuing.
  - `cancel(taskId)`: Transitions task to `'compensating'` with `epoch + 1`, aborts local worker or runs `replayOnly: true` Saga compensation for detached tasks, and marks `status: 'cancelled'`.

---

### 12.3 [`src/tasks/routes.ts`](../src/tasks/routes.ts)

- **`zodToJsonSchemaSafe`**, **`buildRoutesIntrospection`**, **`renderApiContractMarkdown`** (`Tier 3: Module Export`): Generates the JSON and Markdown API Contract & Schema Reference served by `GET /api/routes` and `GET /api/routes?format=md`.
- **`buildHealthRoute`, `buildRoutesListRoute`, `buildTaskStatusRoute`, `buildTaskSignalRoute`, `buildTaskCancelRoute`** (`Tier 3: Module Export`): Route builders mounted into `RouterService.createApp`.

---

## 13. Router, Security Guards & Cloud Functions Module (`src/router/*`) — Per-Function Spec

### 13.1 [`src/router/schema.ts`](../src/router/schema.ts) & [`src/router/defaults.ts`](../src/router/defaults.ts)

- **`defineRoute`, `defineRoutes`, `defineRouteOverrides`** (`Tier 1: corge.define.*` & `Tier 3: Module Export`).
- **`CORGE_ROUTE_DEFAULTS`** (`Tier 2: corge.internals.context.routeDefaults` & `Tier 3: Module Export` in `src/router/defaults.ts`): Declarative table of all **65** built-in `CorgeRouteId` configurations (59 explicitly `tool: false`; 6 `tool: true` — [Section 3.3](#33-master-built-in-http-routes-corge_route_defaults--66-endpoints)).

---

### 13.2 [`src/router/service.ts`](../src/router/service.ts) (`class RouterService`), [`src/router/guard.ts`](../src/router/guard.ts) (`class RouterGuardEngine`) & [`src/router/functions.ts`](../src/router/functions.ts)

Consolidates IP extraction, HTTP rate limiting, request authentication, declarative resource guards, unified tool schema splitting, and HTTP idempotency (`router/guard.ts`) with Cloud Functions v2 handler creation (`router/functions.ts`) and `createApp` Hono bootstrap (`router/service.ts`).

#### Methods on `RouterService` & `RouterGuardEngine` (`readonly #corge: Corge`)
1. **`getClientIp`, `isMasterKey`, `resolveAllowedCorsOrigin`, `applyRateLimit`** (`router/guard.ts`): Extracts spoof-resistant client IP via `xff[xff.length - CORGE_CONFIG.limits.trustedProxyHops]` (default `trustedProxyHops: 1`), restricts CORS to tightened `auth.allowedOrigins` (`buildDefaultAllowedOrigins(gcpProject)` + same-origin), verifies `SDK_API_KEY` via constant-time `timingSafeEqual` on SHA-256 digests, and enforces per-route/user/IP HTTP rate limits via `corge.internals.resilience.acquireHttpLimit`.
2. **`authenticateRequest`** (`router/guard.ts`, `corge.internals.context.authenticateRequest`): Authenticates `Bearer` token, `session` cookie, or `SDK_API_KEY` via `corge.internals.auth.verifyToken`, sets `x-auth-time-ms` / `Server-Timing` headers, and applies rate limits. App-level `CorgeAppInit.authResolver` (or per-route `RouteConfig.authResolver`, opt-out via `authResolver: false`) runs custom S2S/HMAC/API-key auth first across non-public REST routes and `/api/mcp` (under IP rate limiting, preserving multipart/binary uploads) and falls back cleanly to standard Corge Auth when returning `null`/`undefined`.
3. **`enforceGuard`** (`router/guard.ts`): Evaluates declarative `cfg.guard` rules (`checkFileRef`, `checkCollectionField`, `checkUserId`, `requireEmailVerified`, `custom`).
4. **`createCloudFunctions`** (`router/functions.ts`): Creates the 4 Cloud Functions 2nd Gen handlers (`httpHandler`, `devHttpHandler`, `tasksHandler`, `devTasksHandler`) binding only env-scoped prod/dev secrets (`collectCloudDbSecrets`, `collectWebhookSecrets`, active AI/email/payment providers).
5. **`createApp`** (`Tier 1: Public` — `corge.createApp`): Registers collections, agents, attachment types, email templates, plans, products, cloud DBs, cloud tasks, webhooks, and context catalog; compiles unified route invokers (with runtime stripping of `mcpStripFields` + non-admin `FORBIDDEN_TOOL_SCHEMA_KEYS` preserving `:param` keys on tool calls, HTTP idempotency skipping `dryRun: true`, and durable workflows with `202 Accepted` detach); mounts all routes + scoped `ALL /api/mcp` onto prod/dev Hono apps; and returns `{ app, devApp, functions, workflowRegistry, agents }`.

---

## 14. Resilience, Rate Limiting, Circuit Breaker & Error Utilities (`src/utils/*`) + End-to-End DX Examples

### 14.1 [`src/utils/schema.ts`](../src/utils/schema.ts)

Defines `errorBodySchema` (`corge.schemas.errorBodySchema`), `ErrorBody`, `HttpErrorOptions`, `Duration`, `CircuitBreakerKey`, `CircuitBreakerStateName`, `CircuitBreakerRecord`, `Bucket`, `SingleflightOptions`, `NonRetryableError`, `StaleWorkerEpochError`, and `CircuitBreakerOpenError`.

---

### 14.2 [`src/utils/errors.ts`](../src/utils/errors.ts), [`src/utils/breaker.ts`](../src/utils/breaker.ts) & [`src/utils/limiter.ts`](../src/utils/limiter.ts) (`ErrorsService` & `ResilienceService`)

#### 1. `ErrorsService` (`corge.errors.*`, `src/utils/errors.ts`)

| Symbol | Tier | Kind | Signature | Contract |
| :--- | :--- | :--- | :--- | :--- |
| `parseDuration` | `Tier 1: Public` (`corge.errors.parseDuration`) | Method | `(d?: Duration, fallbackMs = 0) => number` | Parses numbers or `'500ms' \| '30s' \| '5m' \| '2h' \| '7d'` into milliseconds. |
| `CorgeHttpException` | `Tier 1: Public` (`corge.errors.CorgeHttpException`) | Class | `new CorgeHttpException(status, body, headers)` | Structured Hono `HTTPException` subclass carrying `code` and full JSON `body` (`ErrorBody`) across HTTP and MCP. |
| `buildErrorBody` | `Tier 1: Public` (`corge.errors.buildErrorBody`) | Method | `(error, status?, code?, retryAfterOrOpts?) => ErrorBody` | Builds a validated `ErrorBody` mirroring `message` alongside `error` and merging `extra` / `details`. |
| `isCorgeHttpException` | `Tier 1: Public` (`corge.errors.isCorgeHttpException`) | Method | `(err: unknown) => err is CorgeHttpException` | Type guard checking `CorgeHttpException` instance or shape. |
| `extractHttpErrorBody` | `Tier 1: Public` (`corge.errors.extractHttpErrorBody`) | Method | `(err: unknown) => ErrorBody \| undefined` | Extracts structured `ErrorBody` from `CorgeHttpException` or generic Hono `HTTPException` for MCP & Code Mode error envelopes. |
| `NonRetryableError` | `Tier 1: Public` (`corge.errors.NonRetryableError`) | Class | `new NonRetryableError(message: string, code?: string)` | Error subclass (`nonRetryable = true`) that aborts step/workflow retries immediately. |
| `StaleWorkerEpochError` | `Tier 1: Public` (`corge.errors.StaleWorkerEpochError`) | Class | `new StaleWorkerEpochError(message?, meta?: { taskId?; claimedEpoch?; actualEpoch? })` | Subclass of `NonRetryableError` thrown when a worker's monotonic `epoch` is superseded. |
| `isStaleWorkerEpochError` | `Tier 1: Public` (`corge.errors.isStaleWorkerEpochError`) | Method | `(err: unknown) => err is StaleWorkerEpochError` | Type guard checking `StaleWorkerEpochError` instance or shape. |
| `CircuitBreakerOpenError` | `Tier 1: Public` (`corge.errors.CircuitBreakerOpenError`) | Class | `new CircuitBreakerOpenError(breakerKey: string, message?)` | Subclass of `NonRetryableError` thrown when a circuit breaker is `OPEN` with no fallback. |
| `nonRetryableError` | `Tier 1: Public` (`corge.errors.nonRetryableError`) | Method | `(message: string, code?: string) => never` | Throws `new NonRetryableError(message, code)`. |
| `httpError` | `Tier 1: Public` (`corge.errors.httpError`) | Method | `(status: ContentfulStatusCode, message: string, code?: string, retryAfterOrOpts?: number \| HttpErrorOptions) => never` | Throws `CorgeHttpException` with JSON body, `details`/`extra`, and optional `Retry-After` header. |
| `isNonRetryableError` | `Tier 1: Public` (`corge.errors.isNonRetryableError`) | Method | `(err: unknown) => boolean` | Returns `true` for `NonRetryableError` (except `CircuitBreakerOpenError`), `ZodError`, non-transient 4xx `HTTPException` (`408`/`429` are retryable except `CLOUD_TASK_CHAIN_DEPTH_EXCEEDED`), or `NOT_FOUND` errors. |
| `toHttpError` | `Tier 1: Public` (`corge.errors.toHttpError`) | Method | `(err: unknown) => HTTPException` | Global Hono error normalizer converting `ZodError` (`400`), `CircuitBreakerOpenError` (`503`), `NonRetryableError` (`400`), `Not found:` (`404`), or unhandled errors (`500`) into `CorgeHttpException`. |

#### 2. `ResilienceService` (`corge.internals.resilience.*`, `src/utils/breaker.ts` & `src/utils/limiter.ts`)
- **`singleflight(key, fn, opts?)`** (`Tier 2: corge.internals.resilience.singleflight`): Coalesces concurrent promises by `tenant:${this.#corge.userId}:${key}` (default) or `global:${key}` (executed inside a neutral admin `runWithCorge` scope so caller ALS state never leaks).
- **`withConcurrencyLimit(key, maxConcurrent, fn)`** (`Tier 2: corge.internals.resilience.withConcurrencyLimit`): Enforces per-instance concurrent execution ceilings (used by WASM Code Mode `maxConcurrentExecutions`, throwing `429 CONCURRENCY_LIMIT_EXCEEDED`).
- **`acquireLimit(bucket, cost?)`, `chargeLimit(bucket, extra)`, `syncLimit(bucket, remaining, max)`** (`Tier 2`): $O(1)$ `Float64Array` ring-buffer sliding-window rate limiter (`RateLimiter` in `src/utils/limiter.ts`) per upstream bucket (`docai`, `decisions`, `ai`, `workflows`, `firestore`, `storage`, `emails`, `payments`, `webhooks`, `cloudDb`, `codeMode`).
- **`acquireHttpLimit(key, max, windowMs)`** (`Tier 2: corge.internals.resilience.acquireHttpLimit`): Fixed-window counter per user/IP key (capped at 5,000 active keys); throws `429 RATE_LIMITED` with `Retry-After` header when `count >= max`.
- **`circuitBreaker(breakerKey, fn, fallbackFn?, opts?)`, `getCircuitBreakerState(breakerKey, isDev?)`, `resetCircuitBreaker(breakerKey, isDev?)`** (`Tier 2: corge.internals.resilience.*`): Distributed 3-state (`CLOSED` / `OPEN` / `HALF_OPEN`) circuit breaker backed by `_system/breaker_${breakerKey}` in Firestore with a 256-entry LRU `3,000ms` local cache and automatic fallback execution.

---

### 14.3 End-to-End Developer Experience (DX) Examples

#### 1. Single-File Durable Workflow Route (`src/routes/portfolio.ts`)

```ts
import { corge } from '@corgelabs/corge'
import { CASE_IDS, portfolioCaseSchema, portfolioService } from '@services/portfolio'
import { z } from 'zod'

export const processPortfolioInput = z.object({
  refs: z.array(corge.schemas.fileRef).min(1)
})

export const processPortfolioOutput = z.object({
  attachments: z.array(corge.schemas.processedAttachment),
  case: portfolioCaseSchema
})

export const processPortfolioRoute = corge.define.route({
  description: `Scan all portfolio attachment refs in parallel, then classify the portfolio registration case (${CASE_IDS.join(', ')}) with flags, confidence, and notes.`,
  guard: { checkFileRef: true },
  mode: 'workflow',
  mcp: true,
  input: processPortfolioInput,
  output: processPortfolioOutput,
  handler: async ({ input, corge, step }) => {
    const { attachments } = await corge.attachments.process(input)
    const decision = await step('portfolio', () => portfolioService({ attachments }))
    return { attachments, case: decision }
  }
})
```

#### 2. Reusable Business Service Using `useCorge()` (`src/services/portfolio.ts`)

```ts
import { z } from 'zod'
import { corge, useCorge } from '@corgelabs/corge'

export const CASE_IDS = ['A1', 'A2', 'B1', 'B2'] as const
export const portfolioCaseSchema = z.object({
  case: z.enum(CASE_IDS),
  flags: z.object({ poaPending: z.boolean() }),
  confidence: z.number(),
  notes: z.array(z.string())
})

export const portfolioService = async ({
  attachments
}: {
  attachments: corge.types.ProcessedAttachment[]
}): Promise<z.infer<typeof portfolioCaseSchema>> => {
  const corgeClient = useCorge()
  const valid = attachments.filter((d): d is { ref: string; scan: corge.types.FileScan } => 'scan' in d)
  if (valid.length === 0) throw new Error('All attachment scans failed')

  const documents = valid.map((d) => ({
    ref: d.ref,
    type: d.scan.type,
    ...d.scan.fields,
    content: d.scan.markdown.slice(0, 2000)
  }))

  const { answers } = await corgeClient.ai.decide({ documents }, QUESTIONS)
  // ...
}
```

#### 3. Custom Collections with Role-Based Access Control (`src/config/collections.ts`)

```ts
import { z } from 'zod'
import { corge } from '@corgelabs/corge'

export const collections = corge.define.collections({
  portfolios: {
    schema: z.object({
      userId: corge.schemas.entryId,
      case: z.enum(['A1', 'A2', 'B1', 'B2']),
      refs: z.array(corge.schemas.fileRef),
      confidence: z.number(),
      notes: z.array(z.string())
    }),
    rbac: {
      user: { own: ['read', 'create'] }
    }
  }
})

declare module '@corgelabs/corge' {
  interface Register {
    collections: typeof collections
  }
}
```

#### 4. Application Bootstrap (`src/index.ts`)

```ts
import { agents } from '@config/agents'
import { collections } from '@config/collections'
import { context } from '@config/context'
import { corgeRouteOverrides } from '@config/corge-overrides'
import { routes } from '@config/routes'
import { corge } from '@corgelabs/corge'

export const { app, devApp, functions } = corge.createApp({
  collections,
  context,
  agents,
  routes,
  corgeRouteOverrides
})
```

---

## 15. Transactional Emails & Payments Modules (`src/emails/*`, `src/payments/*`) — Per-Function Spec

### 15.1 Transactional Emails Module (`src/emails/`)

#### [`src/emails/schema.ts`](../src/emails/schema.ts), [`src/emails/providers.ts`](../src/emails/providers.ts), [`src/emails/webhooks.ts`](../src/emails/webhooks.ts), [`src/emails/utils.ts`](../src/emails/utils.ts), [`src/emails/service.ts`](../src/emails/service.ts) & [`src/emails/routes.ts`](../src/emails/routes.ts) (`class EmailsService`)

- **`corge.define.emailTemplates(templates)`**: Registers code-first, strongly-typed email templates with Zod `variables`, `(vars) => string` or `{{var}}` (HTML-escaped) / `{{{var}}}` (raw) interpolation on `subject` / `html` / `text`, and optional `onBeforeSend(vars, to)` interceptor (which can mutate variables or return `false` to suppress sending).
- **`corge.emails.send(input, opts?)`**: Validates template variables, enforces deterministic idempotency via `idempotencyKey` (`em_<sha256_40>`), checks `email_suppression`, dispatches across **Resend** (`POST /emails`), **Postmark** (`POST /email`), and **Mailtrap** (`POST /api/send`) with ordered runtime failover (`[emails.provider, ...emails.fallbackProviders]`) and per-provider `emails-${provider}` circuit breakers, and writes an audit record to `email_log`.
- **`corge.emails.sendBatch(inputs, opts?)`**: Dispatches up to 100 emails in a single native batch (`Resend` `/emails/batch`, `Postmark` `/email/batch`, `Mailtrap` `/api/batch`) with runtime failover and returns `{ total, sent, suppressed, failed, results }`.
- **`corge.emails.sendAuthEmail(purpose, to, vars?, opts?)`**: Dispatches transactional authentication emails (`verify_email`, `reset_password`, `verify_recovery_email`, `account_recovery`, `welcome`, `security_alert`) with `onAuthEmail` / `authFlows[purpose].onSend` hooks, custom code templates, or default HTML/text auth templates across Resend / Postmark / Mailtrap (or in-memory `#devEmailOutbox` in dev/test).
- **`corge.internals.emails.verifyAndProcessWebhook(provider, rawBody, headers)`**: Verifies Resend (`svix-id`, `svix-timestamp`, `svix-signature`), Postmark (`x-postmark-webhook-secret` / Basic Auth), and Mailtrap (`mailtrap-signature` HMAC-SHA256) webhooks in constant time (`timingSafeEqual`), updates `email_log` status (`delivered`, `opened`, `clicked`, `bounced`, `complained`), and automatically records hard bounces and spam complaints in shared `email_suppression`.

---

### 15.2 Payments, Subscriptions & AI Token Metering Module (`src/payments/`)

#### [`src/payments/schema.ts`](../src/payments/schema.ts), [`src/payments/providers.ts`](../src/payments/providers.ts), [`src/payments/billing.ts`](../src/payments/billing.ts), [`src/payments/subscriptions.ts`](../src/payments/subscriptions.ts), [`src/payments/usage.ts`](../src/payments/usage.ts), [`src/payments/webhooks.ts`](../src/payments/webhooks.ts), [`src/payments/utils.ts`](../src/payments/utils.ts), [`src/payments/service.ts`](../src/payments/service.ts) & [`src/payments/routes.ts`](../src/payments/routes.ts) (`class PaymentsService`)

- **`corge.define.plans(plans)` & `corge.define.products(products)`**: Pure builders for recurring/free subscription tiers (`month` / `year` / `free`, optional environment-scoped `providers.{stripe, dodo, paddle}`, `quota.aiTokens`, `quota.metrics`, `quota.overage`) and one-time purchasable products/add-ons (`grants.{aiTokens, credits, metrics}`), registered in `corge.createApp({ plans, products })` (which automatically sets `CORGE_CONFIG.payments.enabled = true`).
- **`corge.payments.{createCheckout, createPaymentLink, createInvoice, charge}`**: Supports both predefined catalog aliases (`{ plan }` / `{ product }`) and dynamic ad-hoc line items (`{ custom: { name, amount, currency, quantity } }`) across **Stripe** (`/v1/*`), **Dodo Payments** (`live.dodopayments.com` / `test.dodopayments.com`), and **Paddle Billing** (`api.paddle.com` / `sandbox-api.paddle.com`, inline non-catalog `price` + `product`) with per-provider `payments-${provider}` circuit breakers and ordered runtime failover (`[payments.provider, ...payments.fallbackProviders]`). `createCheckout`, `createPaymentLink`, and `subscribe` accept an optional validated BCP 47 `locale` forwarded to Stripe (`locale`), Dodo Payments (`customization.force_language`), and Paddle (customer `locale` + checkout URL `locale` query param). On the built-in HTTP routes (`payments.{checkout, paymentLink, invoice, charge}`), `input.custom` is **admin-only** (non-admin callers receive `403 FORBIDDEN`).
- **`corge.payments.{subscribe, changeSubscriptionTier, cancelSubscription, getSubscription}`**: Manages full subscription lifecycles including free-tier activation, recurring checkouts, prorated upgrades/downgrades (`prorated_immediately`, `next_cycle`, `none`), and period-end or immediate cancellation, pinned to `cust.activeProvider` and synchronized with `payment_customer/{userId}`.
- **`corge.payments.{getUsage, checkQuota, recordUsage}` & Automatic AI Token Metering (`corge.internals.payments.{enforceAiQuota, trackAiUsage, buildMeterRetryWorkflowEntry}`)**: Tracks per-period AI token and custom metric consumption in `payment_usage/{userId}_{periodKey}` (`sortByUpdated: true`) via Firestore transactions, automatically deducts one-time `bonusAiTokens` / `bonusMetrics` when base plan limits are reached, enforces `402 Payment Required` (`QUOTA_EXCEEDED`) when hard caps are exceeded, and reports overages to Stripe (`POST /v1/billing/meter_events`), Dodo (`POST /events/ingest`), and Paddle (`POST /subscriptions/{id}/charge` batched in `unitTokens` × `rateCents` blocks) with durable retry via internal workflow `_corge_payment_meter_retry`.
- **`corge.internals.payments.verifyAndProcessWebhook(provider, rawBody, headers)`**: Verifies Stripe (`Stripe-Signature: t=...,v1=...`), Dodo Payments (`webhook-id`, `webhook-timestamp`, `webhook-signature` Standard Webhooks `whsec_<base64>`), and Paddle (`Paddle-Signature: ts=...;h1=...`) HMAC-SHA256 signatures using `node:crypto` `timingSafeEqual` and a 300-second replay window, deduplicates events in `payment_transaction/{txId}`, reconciles `payment_customer/{userId}`, and atomically grants `bonusAiTokens` / `credits` / `bonusMetrics`.

---

## 16. Multi-Alias Cloud SQL, Cloud Tasks, Push, WASM Code Mode, Webhooks & Scoped MCP (`src/cloud/*`, `src/code/*`, `src/webhooks/*`, v4.1–v5.0)

### 16.1 Multi-Alias Cloud SQL PostgreSQL Module (`src/cloud/db/` & `@corgelabs/corge/sql`)

- **`corge.define.config({ cloud: { db: { [alias]: CloudDbConfig } } })` + `corge.define.cloudDbs({ [alias]: { schema } })`**: Pure builders registering 1..N named Cloud SQL / PostgreSQL aliases alongside Firestore (`corge.db`) when passed to `corge.createApp({ cloudDbs })`. Every env-key field accepts `EnvScopedString` (`string | { prod: string; dev: string }`) so prod and dev Cloud Functions strictly isolate database credentials and mount ONLY their own Secret Manager secrets via `collectCloudDbSecrets(map, isDev)`.
- **`corge.cloud.db.<alias>` (Zero-Collision Proxy + `CloudDbRegistry` Module Augmentation)**:
  - `corge.cloud.db.<alias>.drizzle(isDev?)`: Lazy-initialized typed `drizzle-orm/node-postgres` client bound to the alias schema (zero connection attempt until first query).
  - `corge.cloud.db.<alias>.pool(isDev?)`: Underlying `pg.Pool` (`max: 5`, `idleTimeoutMs: 600_000` (10m), `connectionTimeoutMs: 5_000`, optional `statementTimeoutMs`, automatic file/inline/`\n`-escaped mTLS PEM support, fail-closed `503 CLOUD_DB_NOT_CONFIGURED` if unconfigured).
  - **Strict TLS defaults (`v5.0.0`)**: `ssl.mode: 'require'` (or `'auto'` with `DB_SSL=true`) and `ssl.mode: 'mtls'` default `rejectUnauthorized: true`. For `provider: 'cloud-sql-postgres'` connecting via IP with `rejectUnauthorized: true` and an explicit `instanceConnectionName`, Corge validates the server certificate `CN` (supporting both Cloud SQL's 2-part `<project>:<instance>` and 3-part forms, failing closed on missing CN) and falls back to Node's default RFC 6125 hostname verification when `instanceConnectionName` is unset.
  - `corge.cloud.db.<alias>.transaction(fn, opts?: { isDev?: boolean; advisoryLock?: { namespace: string; key: string | number } })`: Wraps Drizzle transactions with optional `pg_advisory_xact_lock(hashtextextended(${namespace}:${key}, 0))` (PostgreSQL 64-bit `hashtextextended` key) and per-alias `cloud-db-${alias}` circuit breaker.
  - `corge.cloud.db.<alias>.query(text, params?, opts?: CloudDbQueryOptions)` (`CloudDbQueryOptions = { isDev?: boolean; signal?: AbortSignal }`), `.advisoryLock(tx, namespace, key)`, `.health(isDev?)`, `.isConfigured(isDev?)`, and `.close()` (0 arguments; closes both prod and dev pools for the alias).
- **`corge.cloud.{listDbs, closeAllDbs}`** and **`@corgelabs/corge/sql`** subpath export (`import { pgCore, sqlOps } from '@corgelabs/corge/sql'` re-exporting `drizzle-orm/pg-core` and `drizzle-orm`, plus `type CloudDbRegistry` from `@corgelabs/corge`): Keeps Firestore-only cold starts lightweight while preserving a single consumer dependency.
- **`corge.internals.cloud.{registerCloudDbs, getRegisteredCloudDbs, setTestDb, clearTestDbs}`**: Deterministic prod/dev test injection without a live PostgreSQL server.

### 16.2 Universal HMAC & Durable Outbound Webhook Bus (`src/webhooks/`)

- **`corge.define.webhooks({ [target]: WebhookTargetDefinition })`**: Pure builder declaring outbound targets (registered in `corge.createApp({ webhooks })`) with `url` or env-scoped `urlEnv` (`EnvScopedString`), optional `path`, glob `events` (`'orders.*'`, `'*'`, exact names), `hmac` signing spec (`canonical-request` `${ts}\n${METHOD}\n${pathname}${search}\n${rawBody}` or `timestamp-body` `${ts}.${rawBody}`), dynamic `headers({ env, isDev, eventType, eventId })` (HMAC headers cannot be overwritten by custom headers), `timeoutMs`, and `breakerKey`. `collectWebhookSecrets(targets, isDev)` mounts only env-scoped secrets per prod/dev Cloud Function.
- **`corge.webhooks.verifyHmac(source, rawBody, spec, opts?)` & `corge.webhooks.signRequest(url, method, rawBody, spec, opts?)`**: Constant-time `timingSafeEqual` HMAC-SHA256 signing & verification with configurable replay window (`toleranceSeconds`, default `300s`). `verifyHmac` accepts Hono `Context`, Web `Request`, `Headers`, or `Record<string, string | undefined>` (`HeaderSource`), auto-extracts `method`/`url` from `Context`/`Request`, and fails closed with `MISSING_REQUEST_META` for `canonical-request` when bare headers omit `opts.{method,url}`.
- **`corge.webhooks.emit(eventType, payload, opts?: EmitWebhookOptions)`**: Matches registered targets by glob pattern, validates target URLs against SSRF (`isSafePublicUrl` + DNS resolution via `resolveSafePublicUrl`), pins live HTTP/HTTPS connections to validated IP addresses via `createPinnedHttpTransport` (`servername` SNI, `rejectUnauthorized: true`, blocking `3xx` redirects), claims transactional lease-based deduplication in core Firestore collection `webhook_delivery`, and dispatches via Cloud Tasks workflow `_corge.webhook.deliver` (or delivers inline and awaits completion when `wait: true`, `useCloudTasks === false`, or a test transport is active).
- **`corge.webhooks.deliverTo(opts: DeliverWebhookOptions)`**: Sends a dynamic outbound webhook to a caller-supplied URL with `isSafePublicUrl` + `resolveSafePublicUrl` DNS pinning (`createPinnedHttpTransport`), optional `hmac` signing (custom headers cannot overwrite HMAC headers), redirect rejection, and bounded retries (default `maxAttempts: 3`, backoff `[250, 900]` ms; no retry on 4xx except 408/429).

### 16.3 Structured `CorgeHttpException`, Multi-Auth `authResolver`, Unified Route-to-MCP & Scoped `/api/mcp`

- **`CorgeHttpException` (`corge.errors.httpError(status, message, code?, opts?)`)**: Supports `HttpErrorOptions` (`retryAfterMs`, `details`, `extra`), mirrors `message` alongside `error` on `ErrorBody`, and preserves custom fields (e.g., `currentOffer` on `409 Conflict`) end-to-end across HTTP JSON responses, Code Mode RPC error envelopes, MCP `tools/call` error payloads (`extractHttpErrorBody`), and durable/in-memory workflows (`errorStatus`, `errorCode`, `errorBody` persisted on task records and reconstructed in `#unwrapTaskRecord` and `GET /api/tasks/:taskId`).
- **Opt-in Local Dev In-Memory Workflows (`tasks.inMemory: true`, default `false`)**: Runs `mode: 'workflow'` routes without Firestore or Cloud Tasks (fails fast with `500 TASKS_CONFIG_ERROR` when `useCloudTasks: true`), preserving prod/dev (`isDev`) isolation, Saga rollbacks, post-cancel commit-hook fencing, deduplication, decoupled caller disconnect waits, `maxWaitMs` `202 Accepted` detach, `step.progress`, and inline `step.continueAsNew` (`tasks.signal` returns `501 NOT_IMPLEMENTED`).
- **Unified `CorgeAppInit.authResolver` + per-route `RouteConfig.authResolver` (`CallerAuthResolver | false`) + `callerAuth` + `signal`**: Runs custom S2S/HMAC/API-key authentication before standard Corge Auth across all non-public REST routes (domain + built-in) and `/api/mcp` (skipping `auth: 'public'` unless a route declares its own `authResolver`, preserving `multipart/form-data` & `application/octet-stream` streams, and falling back cleanly to Firebase/DPoP/`SDK_API_KEY` when returning `null`/`undefined`; throw `corge.errors.httpError(401, ...)` to hard-reject without fallback). Full `callerAuth` (`kind`, `provider`, `scopes`, `metadata`) propagates end-to-end into REST handlers, `/api/mcp` tools, WASM Code Mode (`corge_search` / `corge_execute`, routes-only when `userId` is empty), and AI Agent turns (`enforceAgentAccess` + agent tool execution), while enforcing `role === 'admin'` on `auth: 'admin'` and authenticated user/admin on `auth: 'strict'` even for `kind: 'service'`.
- **Unified Route-to-MCP (`buildUnifiedToolSchema` / `splitUnifiedToolInput` + runtime `mcpStripFields` & `FORBIDDEN_TOOL_SCHEMA_KEYS` stripping)**: Automatically merges `params`, `query`, and `input` Zod schemas into a single flat AI/MCP tool schema while stripping transport-only fields (`mcpStripFields`, e.g., `['actor']`) AND non-admin security-sensitive keys (`FORBIDDEN_TOOL_SCHEMA_KEYS`: `userId`, `chatId`, `role`, `userRole`, `token`, `idToken`, `apiKey`, `session`, preserving `:param` path keys and admin-scoped parameters) at **both** schema generation time and **runtime** invocation (`fromTool: true`) inside `RouterService.#buildRouteInvoker`. Skips `_idempotency` caching when `input.dryRun === true`.
- **Scoped `/api/mcp` (`CorgeAppInit.resolveCallerScopes` + `RouteConfig.scopes` + `mcp.mode`)**: Resolves caller scopes dynamically on every `/api/mcp` request (`tools/list` filters out unpermitted tools; `tools/call` fails closed if a caller lacks a matching scope or `'*'`). Supports config-controlled `mcp.mode: 'code' | 'tools' | 'hybrid'` so AI clients can use pure 2-tool Code Mode (`corge_search` + `corge_execute`), classic per-route MCP tools, or both.

### 16.4 Dedicated-Queue Cloud Tasks Scheduler (`src/cloud/tasks/`), Generic FCM Push (`src/cloud/push/`) & WASM Code Mode (`src/code/`)

- **`corge.cloud.tasks.{schedule, executeTask, list, status, cancel}` + `corge.define.cloudTasks(...)`** (persistence & indexing in `src/cloud/tasks/store.ts`):
  - Schedules future executions up to **5 years (`1825` days)** via automatic **28-day hop-chaining** on a dedicated `<project>-scheduled[-dev]` Cloud Tasks queue (zero impact on the 20 workflow shards; dispatches via OIDC to `<project>-tasks[-dev]` `_corge.cloud.task.execute`).
  - Supports 4 target kinds (`route`, `handler`, `code`, `http` with `redirect: 'error'`), monotonic `taskChainDepth` propagated via `AsyncLocalStorage` (`maxChainDepth`, default `5`), `DELETE` cancellation, and **tenant-scoped `dedupeTaskId`** hashed to `ctd_<sha256(userId + ':' + sanitizedId).slice(0, 32)>` so tenants cannot collide or hijack each other's tasks.
  - **Live fail-closed re-authorization on wake-up (`v5.0.0`)**: Before dispatching a due task, `CloudTasksService.#reauthorizeCaller` fetches the live user via `corge.auth.getUser(userId)` (aborting deleted or disabled accounts with `CALLER_REVOKED`, while propagating transient outages for Cloud Tasks retry), derives the caller's live `role` from Firebase `customClaims.role` (never trusting a stale stored `userRole`), re-resolves fresh scopes via `corge.code.resolveScopes`, and re-validates target permission. The `cloud_task` collection restricts non-admins to `own: ['read']`, and `cloud.tasks.schedule` defaults `codeMode: false`.
- **`corge.cloud.push.{send, sendBatch}`**: Domain-agnostic FCM HTTP v1 delivery (`Android`, `APNs`, `WebPush` blocking protocol-relative `//` open redirects) under the `cloud-push-fcm` circuit breaker, with `Promise.allSettled` batching, configurable `cloud.push.ignoredTokenSubstrings` filtering via `isUsableDeviceToken`, and structured `permanentTokenError` detection (`UNREGISTERED`, `NOT_FOUND`, `SENDER_ID_MISMATCH`, invalid registration token `400`).
- **`corge.code.{resolveScopes, search, execute}` + Agent `codeMode: true`** (lexical source rewriter in `src/code/scanner.ts`):
  - Runs live JS/TS snippets (supporting both global `corge`/`ctx`, native Node 24 type stripping, and virtual `import { corge } from '@corgelabs/corge'`) inside a **worker-threaded QuickJS-WASI isolate (`run`)** (`16 MiB` memory limit, `512 KiB` stack, `30s` default wall timeout / `5s` default CPU timeout clamped with `Number.isFinite`, `25` max RPC calls / `10` max in-flight RPCs, `32 KiB` max code, `256 KiB` max result with in-guest soft truncation, `50` max logs, frozen built-ins, disabled `eval`/`Function`, zero access to `process.env`/`fs`/`fetch`/`corge.internals`/raw SQL). Code Mode does **not** accept a `dryRun` flag — all executions run live under the caller's RBAC and scopes.
  - **`codeMode.maxConcurrentExecutions`** (default `8`): Enforced via `corge.internals.resilience.withConcurrencyLimit('codeMode', ...)`, returning `429 CONCURRENCY_LIMIT_EXCEEDED` under burst load.
  - **`codeMode.allowDbAccess`** (default `false` — opt-in): When `true`, exposes session-scoped RBAC `corge.db.{read, list, listPage, create, update, delete}` (`bypassRbac: false`, pinned to caller's `userId` and `role`), while **write-blocking all 11 built-in `CORGE_COLLECTION_NAMES`** (`create`/`update`/`delete`) for non-admin callers (`403 CODE_CAPABILITY_DENIED`).
  - Host RPC bridge enforces tiered capabilities (`corge.routes.*` with `cloud.tasks.*` gated by `allowUserCloudTasks`, opt-in RBAC `corge.db.*`, `corge.{files,tasks}`, `corge.cloud.tasks.*` for users; plus `corge.{ai,emails,payments,webhooks,cloud.push}` for admins when `allowAdminSdk: true`).

### 16.5 v5.0.0 Fail-Closed Security Defaults

| Security Surface | v5.0.0 Default / Behavior | Failure Mode / Code |
| :--- | :--- | :--- |
| **Social OIDC Login (`auth.sign-in.social`)** | Requires explicit `auth.oauth.googleClientIds` / `appleClientIds` (except dev test JWK). | `503 OIDC_NOT_CONFIGURED` |
| **CORS (`auth.allowedOrigins`)** | `buildDefaultAllowedOrigins(gcpProject)`: `https://<project>.web.app`, `https://<project>.firebaseapp.com` (+ same-origin; `http://localhost:*` / `http://127.0.0.1:*` permitted only when `isDev: true`). | Rejects unlisted origins (`null`) |
| **Client IP Rate Limiting (`limits.trustedProxyHops`)** | Defaults to `1`; extracts `x-forwarded-for[len - trustedProxyHops]` (ignoring spoofable `cf-connecting-ip`/`x-real-ip`). | `429 RATE_LIMITED` |
| **Public Route Idempotency** | Automatic `Idempotency-Key` header caching is disabled on `auth: 'public'` routes unless the route declares a custom `idempotencyKey` callback. | Bypassed on public routes |
| **Account Recovery (`auth.completeAccountRecovery`)** | Sets `emailVerified: false` on Firebase Auth & `user_auth_meta` for the new primary email, unlinks compromised OAuth providers, revokes old sessions, and issues a fresh `verify_email` OTP. | Blocks `requireEmailVerified` guards until verified |
| **HTTP Custom Payment Line Items & Proration** | `payments.{checkout, paymentLink, invoice, charge}` reject `input.custom` for non-admin callers; `changeSubscriptionTier` forces `prorated_immediately` (+ Stripe `error_if_incomplete`) for non-admin upgrades. | `403 FORBIDDEN` |
| **Built-In Collections RBAC & Existence Masking (`corgeCollections`)** | `cloud_task`: `user.own: ['read']`; `chat` & `file`: `user.own: ['read', 'delete']`; `auth_tokens`, `email_suppression`, `webhook_delivery`: admin-only; foreign `own` docs return `undefined` (`read`) / `404` (`update`/`delete`); slash/dot doc IDs rejected (`400`). | `403 FORBIDDEN` / `404 NOT_FOUND` / `400 BAD_REQUEST` |
| **Built-In Route Tool Exposure (`CORGE_ROUTE_DEFAULTS`)** | 59 of 65 built-in routes set `tool: false`; only `attachments.{scan,process}` and `cloud.tasks.{schedule,list,status,cancel}` set `tool: true` (`cloud.tasks.schedule` sets `codeMode: false`). | Excluded from agent/MCP toolsets |
| **RFC 9449 DPoP & Rotating Refresh (`auth.dpop.mode`)** | Defaults to `'required'` (`SDK_API_KEY` exempt); anti-downgrade rejects bound tokens over `Bearer`; 15m Ed25519 `at+jwt` + SHA-256 hashed rotating refresh families with 10s AES-GCM grace & family revocation; `autoLinkVerifiedEmail: false` (`409 ACCOUNT_LINK_REQUIRED`); RFC 9470 `stepUp` (300s) on destructive auth routes; cookie CSRF Origin/Content-Type enforcement. | Fail-closed sender-constrained sessions |
| **WASM Code Mode (`codeMode.*`)** | `allowDbAccess: false` by default; built-in 11 collections write-blocked for non-admins when enabled; live execution only (no `dryRun` flag); `maxConcurrentExecutions: 8`. | `403 CODE_CAPABILITY_DENIED` / `429 CONCURRENCY_LIMIT_EXCEEDED` |
| **Cloud SQL TLS (`cloud.db.*`)** | `rejectUnauthorized: true` for `require`, `mtls`, and whenever a CA PEM is supplied, plus Cloud SQL 2-part/3-part `checkServerIdentity` CN validation (fail-closed on missing CN; default RFC 6125 when `instanceConnectionName` unset). | TLS handshake abort |

### 16.6 Offline CI Verification Scripts (`package.json`)

- **`npm run check`**: Strict `tsc --noEmit` across `src/**`, `bin/**`, `tests/*.test.ts`, and `tests/e2e/**/*.ts`.
- **`npm run test:offline`**: Runs all 5 offline unit/contract suites sequentially with zero live cloud calls: `test:providers` (3×3 AI/Email/Payment failover), `test:v41` (Cloud DB, Webhooks, scoped MCP), `test:code-tasks` (WASM QuickJS Code Mode, Cloud Tasks, FCM Push), `test:security` (security & durability regressions), and `test:spec-drift` (`SPEC.md`, `README.md`, and `.d.ts` hygiene gates).
