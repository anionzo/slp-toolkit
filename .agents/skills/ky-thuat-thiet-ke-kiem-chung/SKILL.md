---
name: ky-thuat-thiet-ke-kiem-chung
description: High-rigour software design and verification workflow for AI coding agents — Foundational Thinking (types, data structures, ownership, invariants before coding), Statecharts (explicit states, events, guards, forbidden states instead of boolean flags), and Invariants/Verification (property-based testing, runtime assertions, model checking, counterexample-driven challenges). Use for SLP `Rigour: high` tasks, blind architecture design, concurrency, retries, webhooks, auth, payments, workflows, or stateful protocols; skip for simple CRUD, copy, or styling tweaks.
---

# Foundational Thinking, Statecharts & Invariant Verification

A concise engineering discipline for high-risk tasks in `slp-toolkit` (inspired by [`backnotprop/pstack`](https://github.com/backnotprop/pstack); install the full upstream suite with `npx skills add backnotprop/pstack` if you also want automated TLA+ model generation/maintenance).

## When to use (and when NOT to use)
- **Use (`Rigour: high`):** state machines, concurrency/races, retries/idempotency/deduplication, webhooks/event bridges, auth/permissions, billing/ledgers, parsers/serializers, schema migrations, blind architecture design.
- **Skip (`Rigour: standard`):** routine CRUD endpoints, UI styling, copy edits, straightforward bug fixes with obvious root cause. Do not waste tokens over-engineering trivial work.

## Routing table (`references/`)
| Need | Read |
|---|---|
| Model states, events, guards, hierarchical/parallel regions, eliminate boolean-flag soup | `references/statecharts.md` |
| Write invariants, choose verification level (types → assertions → property tests → model checking), prevent drift | `references/invariants-verification.md` |

## The three-step pipeline (before writing feature code)

### Step 1 — Foundational Thinking (lock the primitives first)
Before editing code, write down in 5–15 lines (in the assignment `Must hold`, task plan, or design doc):
1. **Core data structures & types:** Make invalid states unrepresentable (tagged unions/discriminated types, explicit IDs, non-null invariants).
2. **Ownership & concurrency boundary:** Who is the single writer of each state? What is shared across async turns, processes, or networks?
3. **Failure modes & idempotency:** What happens on duplicate delivery, timeout, partial write, crash mid-operation, or out-of-order messages?
4. **Invariants (3–6 statements that must ALWAYS hold):** Concrete, checkable statements (e.g., *"An `event_id` triggers at most one downstream delivery"*, *"Balance never goes negative"*, *"No Peer transitions a task to `done`"*).

### Step 2 — Statechart (make transitions explicit)
If the module has ≥ 3 lifecycle states or asynchronous transitions, draw a compact statechart (`references/statecharts.md`):
- List **all valid states**, **triggering events**, **guards**, and **side-effect actions**.
- Explicitly name **impossible/forbidden transitions** and verify how code rejects them.
- Replace scattered booleans (`isLoading`, `isDone`, `hasError`, `isRetrying`) with one explicit state enum/union.

### Step 3 — Verification matched to risk
Do not rely solely on happy-path unit tests (`references/invariants-verification.md`):
1. **Type-level guards** (exhaustiveness checks on state unions).
2. **Runtime boundary assertions** (reject invalid transitions / invariant violations loudly at boundaries).
3. **Property-based & adversarial tests** (duplicate events, out-of-order sequences, boundary values, concurrent calls).
4. **Model checking (optional, highest risk)** (e.g. TLA+ / Alloy / small exhaustive state-space script when interleavings exceed human intuition).

## How this connects to SLP roles
- **Lead:** Runs Step 1–2 before splitting `Rigour: high` work or launching a blind design; writes the invariants into `assignment.md` (`Must hold`); reviews the candidate SHA against those exact invariants, not just green tests.
- **Peer:** Implements the explicit state machine + verification tests; if an invariant in the assignment contradicts reality or reveals an unhandled edge case, submits a `CHALLENGE` with a concrete **counterexample** (minimal event sequence that breaks the invariant).
- **Supervisor:** Watches for **verification drift** (code changing transitions or bypassing invariants without updating the protocol/contract/tests) and raises a neutral question.
