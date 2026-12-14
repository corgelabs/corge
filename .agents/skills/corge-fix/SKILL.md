---
name: corge-fix
description: >-
  Remediate verified findings from the latest Corge SDK code review report in internally-verified,
  zero-regression waves. Use when the user invokes /corge-fix [hardening | release | IDs...] or
  asks to fix findings from docs/code-reviews/*.md.
---

# Corge SDK Remediation (`corge-fix`)

Fix verified findings from the latest report in `docs/code-reviews/*.md` with **zero regressions** so every `/corge-review` → `/corge-fix` cycle monotonically converges to `0 P0`, `0 P1`, and `GO`.

> [!IMPORTANT]
> **CORE REMEDIATION DISCIPLINE**
> 1. **Strict Phase Separation**: While any `P0` or `P1` is open, fix **`P0` and `P1` ONLY** — do **not** touch `P2`, `P3`, DRY refactors, or unrelated `SPEC.md` prose.
> 2. **Verify before applying**: Never blindly copy a review's proposed diff. Independently check every root cause and fix against live code, types, Firestore indexes, PostgreSQL wire rules, RBAC matrices, and E2E tests. If a finding is invalid or its suggested fix would regress, **override it with proof** and explain why.
> 3. **Escalate ambiguous product/API decisions**: If fixing a finding requires a breaking API change, product-semantics choice, or default-config trade-off, do not guess — ask the user directly (or, when running as a subagent under `corge-cycle`, pause and return `BLOCKED_NEEDS_USER_DECISION` with 2–3 concrete options and a `(Recommended)` default so the coordinator can ask the user and resume you).
> 4. **Zero live cloud calls & explicit git control**: Never run `npm test` / `corge test` (hits live GCP), and never `git commit`, `git push`, `npm publish`, or `corge deploy` unless explicitly asked.

---

## Step 1: Resolve Mode & Target Findings

Read the latest report in `docs/code-reviews/*.md` (or a specific report named by the user), then resolve the mode argument:

| Mode | When Selected | Scope | Execution Strategy |
| --- | --- | --- | --- |
| **`hardening`** | Explicit `hardening`, OR omitted when latest report has `P0 > 0` or `P1 > 0` | **All open `P0` and `P1` findings** (+ directly required `infra/*` and `tests/e2e/*` updates). Zero `P2`/`P3`. | Execute in **internally-verified waves** (see Step 2): `P0` wave first → verify green; then `P1` domain waves (2–3 domains per wave) → verify green after *each* wave. |
| **`release`** | Explicit `release`, OR omitted when latest report has `P0 = 0` and `P1 = 0` | Verified **`P2`**, safe **`P3`**, and **`SPEC.md` / `README.md` / `src/code/dts.ts` drift**. Refuse to run if any `P0` or `P1` is still open unless user overrides. | Execute in verified waves (`P2` functional/resilience fixes first → verify; then `SPEC.md`/`README.md`/`dts.ts` + safe `P3`s → verify). Skip risky `P3` refactors that lack direct behavioral verification. |
| **`IDs...`** | Explicit IDs (e.g. `[P0-1] [P1-2]`) | Only the named finding IDs | Single surgical wave + full verification gate. |

State clearly at the start: resolved mode, source review file, and exact finding IDs in scope.

---

## Step 2: Internally-Verified Wave Execution (Prevents Mega-Patch Regressions)

Do **not** edit 40 files blindly before running checks. Execute `hardening` in ordered waves and run `npm run check && npm run test:offline` at the end of **every** wave before starting the next:

1. **Wave 1 — All `P0` Blockers**: Fix every `P0`, add behavioral regression tests, run `npm run check && npm run build && npm run test:offline` + re-run live `node -e` PoCs. Do not move to `P1` until Wave 1 is 100% green.
2. **Wave 2 — Core Runtime (`code`, `ai`, `chat`) `P1`s** → verify green.
3. **Wave 3 — Security & Transport (`auth`, `router`, `utils`, `index`) `P1`s** → verify green.
4. **Wave 4 — Data & Storage (`db`, `files`, `attachments`, `infra`) `P1`s** → verify green.
5. **Wave 5 — Workflows & Cloud (`tasks`, `cloud/*`, `webhooks`) `P1`s** → verify green.
6. **Wave 6 — Billing & Comms (`payments`, `emails`) `P1`s** → verify green.
7. **Wave 7 — CLI, CI, Lockfile & E2E (`cli`, `bin`, `.github`, `package-lock.json`, `tests`) `P1`s** → verify green.

*(Skip empty waves automatically.)*

---

## Step 3: Mandatory 7-Point Pre-Edit Blast-Radius Checklist

Check ALL 7 invariants before editing code in any wave:

1. **Firestore Composite Indexes**: Any new/changed `.where()`, `.orderBy()`, or `array-contains` → if combining `==` with `array-contains` or `orderBy`, add the composite index to `infra/firestore.base.indexes.json` in the same wave.
2. **RBAC × Built-In Route Guard Parity**: Any change to `enforceGuard`, `corgeCollections.*.rbac`, `DbService`, or `FilesService` → verify EVERY affected route in `src/router/defaults.ts` (including `chat.cancel`, `files.*`, `auth.*`, `payments.*`, `cloud.tasks.*`, `/api/mcp`) for both `user` and `admin`.
3. **Wire & Runtime Smoke-Check**:
   - **PostgreSQL (`pg`, `pg-connection-string`)**: Never emit `\0` in UTF-8 `text`; verify URL/TLS handling against real installed `pg-connection-string` via `node -e`.
   - **QuickJS WASM**: Verify stack caps, prototype-pollution resistance (`Object.prototype.toJSON`, `Object.freeze`, `Proxy`), and concurrent isolation against the real WASM runtime via `node -e`.
   - **HTTP / Undici**: Verify `204`/`205`/`304` `Response(null, ...)` and non-ASCII/unpaired-surrogate headers in Node 24.
4. **Dual-Path Transaction / Lease / Compensation Symmetry**: Trace BOTH success (`patch !== null` — never delete a committed idempotency lock or reset already-dispatched side effects to `'failed'`) AND failure (`patch === null` / transient retry — never leave leases deadlocked or skip `step.sleep`/rollbacks).
5. **ALS / `withState` Context Fidelity**: Ensure async callbacks (`step.onCommit`, `singleflight`, stream `pull()`/`cancel()`, `resolveCallerScopes`, workflow compensations) capture or run under the target `{ env, userId, role }` instead of falling back to ambient `corge` (`'admin'` / `isDevDefault`).
6. **Live E2E Contract Parity**: Any behavioral change on built-in endpoints → grep `tests/e2e/` and update affected assertions in the same wave.
7. **Structural & Style Hard Caps**: Every modified prod file `<= 450 LOC` (hard cap `500`), every modified method `<= 75 LOC`, `0` `as any`/`as never`/`@ts-ignore`, `0` deep cross-domain imports, `0` runtime `../index` imports; no semicolons, single quotes, no trailing commas, 2-space indent, ~120 cols.

---

## Step 4: Red-Then-Green Behavioral Regression Test Rule

For **every** fixed `P0` and `P1`, add or strengthen an offline test that:
1. **Executes the real fixed code path** (would FAIL without your fix, PASSES with it — e.g., calls a real `corge.*` RPC after `Object.prototype` pollution, invokes `TaskWorkerEngine.execute`, hits `POST /api/chats/:chatId/cancel` as `role: 'user'`, runs real QuickJS WASM / `pg-connection-string`).
2. **Uses strict assertions** (exact HTTP status, `err.code`, and state — never permissive catch-all regexes or arbitrary `setTimeout` sleeps).
3. **Matches its title/comments 1:1** (zero unasserted claims).
4. **Keeps tests modular**: prefer per-domain test files (wired into `package.json` `test:offline`) or focused `describe` blocks instead of monolithically inflating `tests/security.test.ts`.

---

## Step 5: Mandatory Final Verification Gate

Before finishing, run the bundled verification gate (must exit `0`):

```bash
node .agents/skills/corge-review/scripts/checks.mjs --verify --diff
```

Also re-run the exact `node -e` PoC against `dist/index.js` for every fixed runtime/sandbox/wire `P0`/`P1` and paste the passing proof.

---

## Step 6: Concise Handoff (In Chat Only)

Do **not** create a file in `docs/code-reviews/`. Return in chat:
1. **Resolution Table**: Finding ID · Status (`FIXED` / `OVERRIDDEN` / `DEFERRED`) · clickable `file://` links · regression test · verification proof.
2. **Blast-Radius Summary**: Confirm Firestore indexes, RBAC×guards, wire/PoC checks, E2E parity, and LOC/method caps (`checks.mjs` exit 0).
3. **Ready-to-Use Git Commit Message** for this clean pass.
4. **Next Step**: Tell the user to commit once ready, then open a **fresh session** and run `/corge-review` (which auto-runs `hardening` until `P0 = 0 && P1 = 0`, then auto-switches to `release`).
