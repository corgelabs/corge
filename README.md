<div align="center">

<img src="https://raw.githubusercontent.com/corgelabs/corge/main/assets/corgelabs-logo.svg" alt="Corge — The All-in-One AI & SaaS Backend" width="680" />

### The All-in-One AI & SaaS Backend Built for Agentic Coding.

Stop stitching 10 SDKs together. **Auth, Firestore & Cloud SQL, Storage, Payments, Emails, Multimodal AI, Hybrid RAG, Scoped MCP, WASM Code Mode, Webhooks, Push & Durable Workflows**—all in one `corge` singleton your AI agent masters in one read.

[![npm version](https://img.shields.io/npm/v/@corgelabs/corge?color=f59e0b&label=%40corgelabs%2Fcorge)](https://www.npmjs.com/package/@corgelabs/corge)
[![Node.js 24+](https://img.shields.io/badge/NodeJS-24%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-Strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![GCP Cloud Functions](https://img.shields.io/badge/GCP-Cloud_Functions-4285F4?logo=googlecloud&logoColor=white)](https://cloud.google.com/functions)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b.svg)](https://opensource.org/licenses/MIT)

[Why Corge?](#-1-package-replaces-10) · [Agentic Setup](#-agentic-setup-5-seconds) · [30s Quickstart](#-30-second-quickstart) · [Cloud, Code & Webhooks](#-cloud-sql-scheduler-push-code-mode--webhooks) · [CLI](#-built-in-corge-cli) · [Upgrading to v5.0.0](#-upgrading-to-v500) · [Specification](./docs/SPEC.md)

</div>

---

## 🔥 1 Package Replaces 10

AI coding agents hallucinate when juggling 10 different SDKs and 10,000 lines of glue code. **Corge collapses the entire SaaS & AI stack into one declarative API (`corge.define.*`)**:

- **Zero Context-Window Bloat**: Only `1` direct dependency in your app's `package.json` and `1` self-contained spec (`node_modules/@corgelabs/corge/docs/SPEC.md`).
- **Production-Hardened Out of the Box**: Multi-tenant RBAC, content-addressed storage, 3×3 multi-provider failover across **AI** (Vertex / Anthropic / OpenAI), **Payments** (Stripe / Dodo / Paddle), and **Emails** (Resend / Postmark / Mailtrap), adaptive `200`/`202` durable workflows with Saga rollback, multi-alias Cloud SQL (`pg` + Drizzle), 5-year Cloud Tasks scheduling, FCM Push, HMAC Webhooks, Scoped MCP, and sandboxed WASM Code Mode.
- **`<1s` Typecheck + `F12` Into Raw Source**: Ships pre-compiled `.d.ts` sourcemaps wired straight to `src/**/*.ts` plus a zero-config `corge deploy` CLI.

| What You Need | The Old Way (10+ SDKs & Glue) | With `@corgelabs/corge` |
| :--- | :--- | :--- |
| **API & Guards** | Hono/Express + custom auth, CORS, rate limits | `corge.createApp()` + `corge.define.routes()` (`authResolver`, guards, idempotency) |
| **Durable Workflows** | Temporal / Inngest / BullMQ + Redis workers | `mode: 'workflow'` + `step()` with Saga rollback |
| **AI, RAG & Scoped MCP** | Vercel AI + OCR + vector DB + custom MCP | `corge.ai`, `corge.chat`, `corge.attachments` + `mcp: true` + `resolveCallerScopes` (`mcp.mode`) |
| **WASM Code Mode** | Custom VM / untrusted `eval` / tool bloat | `corge.code.{search, execute}` (QuickJS WASM isolate, opt-in `allowDbAccess`) |
| **Firestore & RBAC** | Raw Firestore + manual converters & ACLs | `corge.db` + `corge.define.collections()` |
| **Cloud SQL / Postgres** | Raw `pg` pools + mTLS certs + Drizzle wiring | `corge.cloud.db.<alias>` + `import { pgCore, sqlOps } from '@corgelabs/corge/sql'` |
| **Scheduled Tasks & Push** | Custom cron/queues + raw FCM HTTP v1 | `corge.cloud.tasks` (5-year 28d hop-chaining) & `corge.cloud.push` (FCM v1) |
| **Outbound Webhooks** | Custom HMAC signing + retry queues | `corge.webhooks` + `corge.define.webhooks()` (glob routing, durable retries) |
| **File Storage** | Raw GCS + manual MIME & ownership checks | `corge.files` (`{userId}_{sha256}` $O(1)$ ACLs + magic bytes) |
| **Auth & OIDC** | Custom JWTs, DPoP, refresh rotation, OIDC | `corge.auth` + `@corgelabs/corge/dpop` (RFC 9449 DPoP, 15m EdDSA `at+jwt`, hashed refresh families, RFC 9470 step-up, fail-closed OIDC & Back-Channel Logout) |
| **Payments & Quotas** | Stripe / Dodo / Paddle SDKs + webhooks + token meters | `corge.payments` (Stripe / Dodo / Paddle failover, Plans, AI Token Quotas) |
| **Emails** | Resend / Postmark / Mailtrap + bounce suppression | `corge.emails` (Code-first templates, Resend / Postmark / Mailtrap failover, auto-suppression) |
| **Dev & Cloud Deploy** | Custom bundlers, Secret Manager & CI scripts | `npx corge dev` · `corge deploy` · `corge env` · `corge test` |

---

## 🤖 Agentic Setup (5 Seconds)

Drop this into your repo's `AGENTS.md`, `CLAUDE.md`, or `.gemini/GEMINI.md` so Codex, Claude Code, Antigravity, or other harness one-shots production features on the first prompt:

```markdown
## Backend Rules (@corgelabs/corge)
- Read `node_modules/@corgelabs/corge/docs/SPEC.md` before writing backend code.
- Use `corge` and `useCorge` from `@corgelabs/corge` (and `pgCore` / `sqlOps` from `@corgelabs/corge/sql` for Postgres) for all routes, DB, AI, auth, files, payments, emails, cloud tasks/push, code mode, and webhooks.
- Keep `src/` 100% declarative (`corge.define.*`) and wrap multi-step mutations in `step()` with `rollback`.
```

---

## 🚀 30-Second Quickstart

```bash
npm i @corgelabs/corge && npx corge init
```

```ts
// src/index.ts
import { corge, z } from '@corgelabs/corge'

const collections = corge.define.collections({
  invoice: {
    schema: z.object({
      userId: corge.schemas.entryId,
      vendor: z.string(),
      totalCents: z.number().int().nonnegative()
    }),
    rbac: {
      user: { own: ['create', 'read', 'delete'] },
      admin: { any: ['*'] }
    }
  }
})

declare module '@corgelabs/corge' {
  interface Register {
    collections: typeof collections
  }
}

const attachmentTypes = corge.define.attachmentTypes({
  invoice: {
    description: 'Vendor invoice PDF or image',
    schema: z.object({
      vendor: z.string(),
      totalCents: z.number().int().nonnegative()
    })
  }
})

const routes = corge.define.routes({
  'extract-invoice': corge.define.route({
    mode: 'workflow',
    method: 'POST',
    path: '/invoices/extract',
    description: 'Extracts structured invoice fields from a PDF and saves a ledger entry',
    guard: { checkFileRef: ({ fileRef }) => fileRef },
    mcp: true,
    input: z.strictObject({ fileRef: corge.schemas.fileRef }),
    handler: async ({ input, step }) => {
      const scan = await step('scan-invoice', () =>
        corge.attachments.scan({ ref: input.fileRef, type: 'invoice' })
      )
      return step('save-invoice', {
        fn: () =>
          corge.db.create('invoice', {
            userId: corge.userId,
            vendor: String(scan.fields.vendor ?? ''),
            totalCents: Number(scan.fields.totalCents ?? 0)
          }),
        rollback: (inv) => corge.db.delete('invoice', inv.id)
      })
    }
  })
})

export const { app, devApp, functions } = corge.createApp({ collections, attachmentTypes, routes })
```

```bash
npx corge dev          # Hot-reload local server + automatic GCP Secret Manager injection
npx corge check        # <1s strict TypeScript check
npx corge deploy prod  # Bundle + merge rules/indexes + deploy to GCP Cloud Functions v2
```

---

## ☁️ Cloud SQL, Scheduler, Push, Code Mode & Webhooks

- **Multi-Alias Cloud SQL / PostgreSQL (`corge.cloud.db.<alias>` + `@corgelabs/corge/sql`)**: Define Drizzle schemas using `import { pgCore, sqlOps } from '@corgelabs/corge/sql'`, register aliases via `corge.define.cloudDbs(...)`, and run typed transactions with 64-bit `hashtextextended` advisory locks and strict TLS (`rejectUnauthorized: true` + Cloud SQL `checkServerIdentity`):
  ```ts
  import { corge } from '@corgelabs/corge'
  import { pgCore, sqlOps } from '@corgelabs/corge/sql'

  const orders = pgCore.pgTable('orders', { id: pgCore.text('id').primaryKey(), total: pgCore.integer('total').notNull() })
  const cloudDbs = corge.define.cloudDbs({ billing: { schema: { orders } } })
  // Inside a route: await corge.cloud.db.billing.transaction((tx) => tx.select().from(orders).where(sqlOps.eq(orders.id, id)), { advisoryLock: { namespace: 'order', key: id } })
  ```
- **5-Year Delayed Scheduler (`corge.cloud.tasks`) & FCM Push (`corge.cloud.push`)**: Schedule future `route`, `handler`, `code`, or admin `http` jobs up to `1825` days ahead via automatic 28-day hop-chaining on `<project>-scheduled[-dev]` with tenant-scoped `ctd_*` deduplication and live caller re-authorization at wake-up. Deliver Android / APNs / WebPush notifications via `corge.cloud.push.{send, sendBatch}` with configurable `ignoredTokenSubstrings` and permanent token error detection.
- **WASM Code Mode (`corge.code`) & Scoped MCP (`/api/mcp`)**: Execute agent-written JS/TS inside a worker-threaded QuickJS-WASI sandbox (`run`; `16 MiB` RAM, `30s` wall / `5s` CPU timeout, `maxConcurrentExecutions: 8`). Direct Firestore access in Code Mode is opt-in via `codeMode.allowDbAccess` (default `false`; session-scoped RBAC with all 11 built-in collections write-blocked for non-admins). Configure `resolveCallerScopes` + `RouteConfig.scopes` and `mcp.mode: 'code' | 'tools' | 'hybrid'` to scope `/api/mcp` per caller.
- **Universal Webhooks Bus (`corge.webhooks`)**: Declare targets with `corge.define.webhooks(...)` (`events: ['orders.*']`, `canonical-request` or `timestamp-body` HMAC-SHA256) and emit via `corge.webhooks.emit('orders.paid', payload)` (durable Cloud Tasks delivery, or `wait: true` for inline delivery) plus inbound `corge.webhooks.verifyHmac(...)`.

---

## 🛠️ Built-In `corge` CLI

| Command | Description |
| :--- | :--- |
| **`npx corge init`** | Scaffolds a clean project (`tsconfig.json`, `firebase.json`, `.gitignore`, `src/index.ts`, `src/config/`, `src/routes/`, `src/services/`, `src/context/`, and sets `package.json` `"main": "dist/index.cjs"`). |
| **`npx corge dev`** | Loads `.env` + GCP Secret Manager secrets and starts a hot-reloading Hono server on `PORT` (`8080`). |
| **`npx corge build`** | Bundles `src/index.ts` + `@corgelabs/corge` into `dist/index.cjs` (`node24`, CJS, sourcemaps). |
| **`npx corge deploy <prod\|dev>`** | Verifies branch guard (`main`/`dev`), auto-provisions GCP APIs / Document AI OCR / `GEMINI_API_KEY` / Cloud Tasks shards, builds, merges Firestore/Storage rules & indexes, and deploys. |
| **`npx corge test [baseUrl]`** | Runs the E2E contract & integration test suite (`node --test`) locally or against a deployed URL with GCP Secret Manager injection. |
| **`npx corge check`** | Runs `tsc --noEmit` in `<1s`. |
| **`npx corge link [path]`** | Symlinks a local checkout of `corgelabs/corge` for live multi-repo editing (`corge unlink` restores npm). |
| **`npx corge env [SECRET...] -- <cmd>`** | Runs any command with `.env` + specified (or configured) GCP Secret Manager secrets injected into `process.env`. |

---

## ⬆️ Upgrading to v5.0.0

v5.0.0 introduces **fail-closed security defaults** and a cleaner entrypoint boundary:
- **SQL subpath export**: Import `pgCore` and `sqlOps` from `@corgelabs/corge/sql` instead of the root barrel.
- **Fail-closed OIDC**: `auth.sign-in.social` returns `503 OIDC_NOT_CONFIGURED` unless `auth.oauth.googleClientIds` / `appleClientIds` are explicitly set in `corge.define.config(...)`.
- **Tightened CORS & Proxy IPs**: `auth.allowedOrigins` defaults strictly to `https://<project>.web.app` / `https://<project>.firebaseapp.com` (+ same-origin; `localhost` is permitted only in dev `isDev: true`); set `limits.trustedProxyHops` (default `1`) if behind additional reverse proxies.
- **Hardened Auth, DPoP, Payments & RBAC**: `auth.dpop.mode` defaults to `'required'` (`SDK_API_KEY` exempt) with a zero-dependency WebCrypto client subpath (`@corgelabs/corge/dpop`), dedicated `DPOP_NONCE_SECRET` & Ed25519 `AUTH_SIGNING_KEY` secrets (zero `SDK_API_KEY` fallback in prod; auto-provisioned in GCP Secret Manager by `corge deploy`), short-lived 15m Ed25519 `at+jwt` tokens (`/.well-known/jwks.json` + RFC 9728 `/.well-known/oauth-protected-resource`), SHA-256 hashed rotating refresh families (`/api/auth/refresh`), `autoLinkVerifiedEmail: false` (`409 ACCOUNT_LINK_REQUIRED` + `/api/auth/social/link`), OIDC Back-Channel Logout (`/api/auth/backchannel-logout`), cookie CSRF defenses, and RFC 9470 step-up freshness on high-risk auth routes; `completeAccountRecovery` resets `emailVerified: false`, unlinks compromised OAuth providers, and sends a fresh `verify_email` OTP; HTTP `payments.{checkout, paymentLink, invoice, charge}` reject `input.custom` for non-admin callers (`403`) and `changeSubscriptionTier` requires admin role to skip immediate proration on upgrades; `cloud_task` (`own: ['read']`) and `chat`/`file` (`own: ['read', 'delete']`) restrict user writes; `db` masks foreign `own` docs as `undefined`/`404`; 59 of 65 built-in routes explicitly set `tool: false`; `cloud.tasks.schedule` defaults `codeMode: false`; and `codeMode.allowDbAccess` defaults to `false`.
- **Pure `define*` builders**: Register `emailTemplates`, `plans`, `products`, `cloudDbs`, `cloudTasks`, and `webhooks` by passing them into `corge.createApp(...)`.

---

## 📄 License

MIT © [Corge Labs](https://github.com/corgelabs)
