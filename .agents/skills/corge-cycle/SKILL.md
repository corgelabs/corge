---
name: corge-cycle
description: >-
  Orchestrate one (or N) sequential cold-start review-and-fix cycles for @corgelabs/corge using two
  isolated subagents: Corge Code Reviewer (corge-review) followed by Corge Fix Engineer (corge-fix),
  with live user-decision escalation via the coordinator. Use when the user invokes
  /corge-cycle [hardening | release] [cycles=1].
---

# Corge SDK Review → Fix Cycle (`corge-cycle`)

Run an isolated, sequential **`corge-review` → `corge-fix`** cycle using two fresh `self` subagents so the reviewer and fixer never share polluted context, while escalating any breaking product/API decisions to the user through the main coordinator.

---

## Step 1: Parse Arguments

- **`mode`**: `hardening` | `release` | *(omitted = auto: `hardening` if latest `docs/code-reviews/*.md` has `P0 > 0` or `P1 > 0`, else `release`)*.
- **`cycles`**: positive integer, **defaults to `1`**. *(If `cycles > 1`, enforce the monotonic-progress circuit breaker in Step 4.)*

---

## Step 2: Spawn Subagent 1 — `Corge Code Reviewer` (Fresh `self`)

Launch a **fresh** `self` subagent via `invoke_subagent`:
- `TypeName`: `'self'`
- `Role`: `'Corge Code Reviewer'`
- `Workspace`: `'inherit'`
- `Prompt`:
  > Read `.agents/skills/corge-review/SKILL.md` and execute it strictly in `<resolved-mode>` mode (read-only; only write `docs/code-reviews/<YYYY-MM-DD_HH-MM>.md`). Fan out parallel read-only `research` subagents by domain slice, verify every `P0`/`P1` directly (with live `node -e` PoCs for QuickJS/`pg`/Node runtime claims), and return:
  > 1. Exact path of the generated report (`docs/code-reviews/<YYYY-MM-DD_HH-MM>.md`)
  > 2. Exact finding counts (`P0`, `P1`, `P2`, `P3`), Overall Readiness Score, and Verdict (`GO` / `HOLD`)
  > 3. Concise bullet list of all open target findings (`P0`+`P1` in `hardening`; `P0`–`P3` in `release`).

Wait reactively for Subagent 1 to finish (do not poll).

### Early-Exit Gate
- If `mode === 'hardening'` and Subagent 1 reports **`P0 === 0` and `P1 === 0`**: stop the cycle and tell the user hardening is complete (ready for `/corge-cycle release` or `/corge-review release`).
- If `mode === 'release'` and Subagent 1 reports **`GO`** with `0` open `P0`/`P1`/`P2`: stop early and report ready for live `corge test` + release.

---

## Step 3: Spawn Subagent 2 — `Corge Fix Engineer` (Fresh `self`)

Launch a **separate, fresh** `self` subagent via `invoke_subagent` (never reuse Subagent 1):
- `TypeName`: `'self'`
- `Role`: `'Corge Fix Engineer'`
- `Workspace`: `'inherit'`
- `Prompt`:
  > Read `.agents/skills/corge-fix/SKILL.md` and remediate the verified findings from `<report-path>` in `<resolved-mode>` mode using internally-verified waves and red-then-green behavioral tests.
  >
  > **Escalation Rule**: Do NOT guess on breaking public API changes, product semantics trade-offs (e.g., billing behavior, default security toggles), or findings you believe are false positives requiring user confirmation. Whenever a decision is needed, pause before implementing that item and reply to the coordinator with `BLOCKED_NEEDS_USER_DECISION` listing:
  > - Finding ID and clickable `file://` location
  > - 1–2 sentence trade-off summary
  > - 2–3 concrete options (marking the recommended option first with `(Recommended)`)
  >
  > Otherwise complete all waves, run `node .agents/skills/corge-review/scripts/checks.mjs --verify --diff` + PoC re-verification, and return the Step 6 handoff table, blast-radius confirmation, and suggested git commit message. Never `git commit`, `git push`, `npm publish`, or run live `corge test`.

Wait reactively for Subagent 2's message.

### Handling User Escalations (Interactive Pause & Resume)
If Subagent 2 replies with `BLOCKED_NEEDS_USER_DECISION`:
1. Present the concise options to the user via `ask_question` (or plain text for a simple yes/no).
2. Wait for the user's decision.
3. Resume the **same** Subagent 2 conversation via `send_message(Recipient: fixSubagentId, Message: ...)` with the user's exact decision so it continues without losing progress.
4. Repeat if another decision arises until Subagent 2 returns its final handoff report.

---

## Step 4: Multi-Cycle Circuit Breaker *(Only When `cycles > 1`)*

If `cycles > 1` and more cycles remain:
1. Spawn a fresh Subagent 1 (`Corge Code Reviewer`) for the next cycle.
2. **Monotonic-Progress Guard**: Compare the new `P0 + P1` count against the previous cycle's `P0 + P1` count.
   - If `new (P0 + P1) >= prev (P0 + P1)` (no strict decrease), **STOP immediately** and report the stall to the user rather than burning another fix pass.

---

## Step 5: Final Coordinator Summary

Return a concise summary in chat containing:
1. **Cycle Outcome**: Mode, review report clickable `file://` link, before-fix counts (`P0`/`P1`/`P2`/`P3`) and score.
2. **Fix Resolution Table** (from Subagent 2) + any user decisions applied.
3. **Verification Gate**: `checks.mjs --verify --diff` exit `0` + live PoC results.
4. **Suggested Git Commit Message** and next recommended command (`git commit`, then `/corge-cycle` or `/corge-review` in a fresh session).
