---
name: corge-review
description: >-
  Run a read-only adversarial code review of the standalone @corgelabs/corge SDK & CLI repository.
  Use when the user invokes /corge-review [hardening | release] or asks to review Corge SDK
  security, distributed systems, RBAC, workflows, billing, CLI, or release readiness.
---

# Corge SDK Code Review (`corge-review`)

Run a focused, proof-gated, **read-only** review of `corgelabs/corge` designed to catch real production failures, security exploits, distributed-systems bugs, and regressions — never cosmetic noise during hardening.

> [!IMPORTANT]
> **STRICT SCOPE & READ-ONLY CONTRACT**
> - **Scope**: Audit **only** `corgelabs/corge` (`src/**`, `bin/corge.ts`, `infra/**`, `tests/**`, `package.json`, `package-lock.json`, `tsconfig*.json`, `.github/workflows/publish.yml`, `README.md`, `docs/SPEC.md`). Confirm zero consumer coupling, machine-local paths, or hardcoded GCP IDs.
> - **Read-only**: Never modify source, CLI, infra, config, test, or doc files. Never commit, push, publish, deploy, or run `npm test` / `corge test` (hits live GCP). Running `checks.mjs`, `npm run check`, `npm run build`, `npm pack --dry-run`, `npm run test:offline`, and read-only `node -e` PoCs is allowed and required.
> - **Only allowed write**: `docs/code-reviews/<YYYY-MM-DD_HH-MM>.md` using current local date/time.

---

## Step 1: Resolve Mode

Parse the optional mode argument from the user's prompt:

| Mode | When Selected | Audit Scope | What to Report |
| --- | --- | --- | --- |
| **`hardening`** | Explicit `hardening`, OR omitted when latest `docs/code-reviews/*.md` has `P0 > 0` or `P1 > 0` | Full repo + reconcile prior `P0`/`P1` + cross-domain edges | **`P0` and `P1` ONLY.** Do **not** list `P2`/`P3` cosmetic, style, DRY, or doc-prose nits. |
| **`release`** | Explicit `release`, OR omitted when latest `docs/code-reviews/*.md` has `P0 = 0` and `P1 = 0` | Full 8-pillar audit + `SPEC.md`/`README.md`/`dts.ts` sync + LOC/DRY + npm tarball + `package-lock.json` + `publish.yml` | `P0`–`P2` + concise `P3` summary + Module LOC Matrix + SPEC Drift Matrix. |

---

## Step 2: Run Deterministic Automated Gate

Run the bundled check script from the repository root and include its exact verbatim output in the report:

```bash
date '+%Y-%m-%d_%H-%M'
node .agents/skills/corge-review/scripts/checks.mjs --verify
```

---

## Step 3: Severity, Proof & Fix-Safety Bar

### Severity Criteria
- **`P0` (Critical — Hard Blocker)**: Exploitable cross-tenant / RBAC / auth / sandbox bypass or DoS, data loss or cross-tenant erasure, zero-cost billing escalation, or **100% broken core primitive in production** (e.g., invalid PostgreSQL wire encoding, missing Firestore composite index on built-in auth flow).
- **`P1` (High — Release Blocker)**: Real security flaw (oracle, forgery, SSRF, TLS strip, rules widening), silent billing/metering/quota corruption, silent workflow/webhook/task drop or duplicate execution, broken built-in HTTP/MCP/CLI path, broken CI/publish/lockfile, or broken live E2E / no-op security regression test.
- **`P2` / `P3`** *(reported in **`release` mode ONLY**)*: Real edge cases (`P2`), typing/DRY/doc hygiene (`P3`). Never inflate a `P3` into `P1`.

### Proof & Anti-Regression Rules
1. **Concrete trace required**: Every `P0`/`P1` must cite clickable `file://` line ranges and a step-by-step exploit or failure path. For QuickJS WASM, `pg-connection-string`, Node `Response`/Undici, or Zod claims, run a read-only `node -e` PoC against `dist/index.js` or the installed package.
2. **Verify every proposed diff**: Never suggest an unverified fix that breaks:
   - PostgreSQL UTF-8 `text` wire rules (forbids `\0` / `0x00`),
   - Firestore composite index requirements (`==` + `array-contains` or `orderBy` must exist in `infra/firestore.base.indexes.json`),
   - Built-in RBAC × route guard parity (`corgeCollections.*.rbac` × `CORGE_ROUTE_DEFAULTS` × `enforceGuard`),
   - Live E2E contracts (`tests/e2e/**`), or
   - Dual-path transaction/lease symmetry (both `patch !== null` success and `patch === null` failure paths).

---

## Step 4: Targeted Audit Checklist

Read the latest prior report in `docs/code-reviews/*.md` first, then audit across these high-bug-density surfaces (fan out parallel read-only `research` subagents by domain slice, then directly verify every `P0`/`P1` yourself):

1. **Cross-Domain Invariants**:
   - Every Firestore query in `src/` vs `infra/firestore.base.indexes.json` (zero missing composite indexes).
   - Every built-in route guard in `src/router/defaults.ts` vs `corgeCollections.*.rbac` (both `user` and `admin`).
   - `Corge.#state` (`#explicitState` / `withState`) vs `AsyncLocalStorage` (`context.run`), `singleflight`, `step.onCommit` (`runInOwnerContext`), stream `pull()`/`cancel()`, and `resolveCallerScopes`.
   - New/changed tests in `tests/security.test.ts` (must fail on unpatched code; flag no-op tests) and `tests/e2e/**` contract parity.
2. **Security, Auth, RBAC & WASM Sandbox**:
   - Auth & revocation (`src/auth/*`, `src/router/guard.ts`): `checkRevoked = true`, same-second post-revocation minting vs `createSession` bypass, monotonic watermark merge, fail-closed OIDC `aud` + takeover wipe, enumeration-safe recovery (never check `getUserByEmail` before `#consumeAuthToken`), `auth: 'strict'` blocked on non-admin MCP/Agent/Code Mode, `tasksHandler` OIDC fail-closed with `HttpsError('permission-denied')`.
   - RBAC & erasure (`src/db/*`, `src/files/*`, `src/attachments/*`, `infra/*`): `stripImmutableUpdateFields` blocking owner fields, `userIdsField`, AND M:N junction `targetField`; `role: 'anon'` blocked in Files/CodeMode/CloudTasks; exact-owner GCS erasure + transactional M:N `deleteWhenEmpty`; `firestore.base.rules` denying server-only collections and checking parent existence/ownership/deletion.
   - Code Mode (`src/code/*`): live execution under caller RBAC/scopes (`allowDbAccess: false` default, 11 built-in collections write-blocked for non-admins; no `dryRun` flag); safe QuickJS stack cap against Asyncify/V8 stack overflow; isolated/exclusive WASM instances; immune to `Object.prototype.toJSON` / `Object.freeze` / `Proxy` / `__hasOwn` / mutable `err.body` 5xx forgery and re-callable `__corgeRunCompiled`.
   - Secrets, TLS, SSRF & Webhooks: `constantTimeEqual`; strict prod/dev secret isolation; `pg-connection-string` TLS preservation (`sslmode`, `sslnegotiation`, `uselibpqcompat`, `@/` empty-host URIs, explicit `ssl: false`); HTTPS-only `assertSafePublicUrl` separating transient DNS timeouts from SSRF; strict CORS & `trustedProxyHops`; email CRLF/attachment magic-byte/RAM caps & single-pass `Object.hasOwn` templates.
3. **Distributed Systems, Workflows, Cloud & Billing**:
   - Workflows (`src/tasks/*`): monotonic epoch fencing, crash/catch retries not silently acknowledged with `200 OK` (`minBackoffSeconds` vs `heartbeatStaleMs`), `revertTaskYieldTx` preserving `step.sleep`, `replayOnly` skipping `step.progress` & running all rollbacks (`AggregateError`), `step.map` cached rollback registration & `scKey` Claim-Check isolation, `step.onCommit` inside `runInOwnerContext` (including REST & `continueAsNew`).
   - Idempotency, Webhooks & Cloud (`router/guard.ts`, `webhooks/*`, `cloud/tasks/*`, `cloud/db/*`): `#finalizeHttpIdem` never deleting a succeeded lock on error; webhook retry lease preservation against concurrent `emit`; `cloud.tasks` deduping `completed` & skipping `'failed'`; non-NUL `buildAdvisoryLockKey` + 64-bit `hashtextextended`.
   - Payments, Metering & Emails (`payments/*`, `emails/*`, `ai/*`): active-sub quotas; Stripe (Acacia + Basil+), Dodo & Paddle parity (`changeSubscriptionTier`, `next_cycle`, `metadata.planId`, `activeProvider`, `invoice.created`/standalone period isolation, Paddle charges/grants, cross-provider timeout double-billing); SHA-256 `pay_usage_*`/`pay_grant_*`; `doStream()` billing with captured `withState`; Mailtrap/Postmark webhook retry tolerance & `postMailtrapBatch` root error check.
4. **CLI, Packaging & CI (`src/cli/*`, `bin/corge.ts`, `package.json`, `package-lock.json`, `publish.yml`)**:
   - `corge deploy` manifest backup/restore (`SIGINT`/`SIGTERM`/`SIGHUP`), `package-lock.json` compatibility with Cloud Buildpacks, `mergeFirestoreRules` preserving stricter nested consumer `match` blocks & `{allPaths=**}` vs `{file}`, `probeConsumerConfig` fail-closed, idempotent `corge link`.
   - `package-lock.json` synced with `package.json`; `publish.yml` running `check` → `build` → `test:offline` → `npm publish --provenance --ignore-scripts` → tag/branch push (tag decoupled from non-FF branch push) with pinned action SHAs.
5. **`release` Mode Additional Checks**:
   - Full `docs/SPEC.md`, `README.md`, CLI `--help`, and `src/code/dts.ts` parity diff (including exact `corge.internals` leaf count), `P2`/`P3` edge cases, and Module LOC + DRY blueprint.

---

## Step 5: Write `docs/code-reviews/<YYYY-MM-DD_HH-MM>.md`

Use clickable `file://` links for all files/lines:

1. **Header & Baseline**: Date, mode (`hardening` / `release`), commit SHA, branch, version, `tokei` 4-bucket LOC summary, check pass/fail summary.
2. **Executive Summary & 10-Dimension Scorecard** (`0.0–10.0` each + Overall Score + `GO` / `HOLD` verdict + finding counts).
3. **Prior-Review Reconciliation Matrix** (`FIXED`, `PARTIAL`, `STILL OPEN`, `REGRESSED`, `CONFLICT RESOLVED`).
4. **Automated Check & Offline Test Output** (verbatim `checks.mjs --verify`).
5. **Prioritized Findings** (`P0` → `P1` in `hardening`; `P0` → `P3` in `release`): ID, severity, origin tag (`NEW`/`CARRIED`/`REGRESSED`/`PARTIAL`), clickable `file://` lines, pillar, concrete root cause + exploit/failure trace (and PoC output), and verified unapplied diff.
6. **`release` Mode Only**: Pillar-by-Pillar Summary (1–8), Module LOC Health Matrix & DRY Blueprint, and SPEC/Docs Drift Matrix.
