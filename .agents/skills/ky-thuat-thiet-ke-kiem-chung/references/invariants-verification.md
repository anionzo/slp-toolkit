# Invariants & Verification Ladder

Unit tests check examples you thought of. Invariants state what must be true for **all** reachable executions — especially duplicates, retries, reordering, concurrency and partial failures.

## Writing sharp invariants
Bad (vague): *"The webhook should be reliable."*
Good (checkable):
1. **Safety (nothing bad happens):** *"For any `event_id`, downstream `deliver()` succeeds at most once."*
2. **Correlation:** *"Every delivered event resolves to the `bot_id` registered for its `task_id`; unknown tasks never route to an arbitrary bot."*
3. **Termination / Loop-freedom:** *"Retry count is bounded (`attempts <= 3`); events with `origin=bot:*` cannot trigger an unbounded bot-to-bot cycle."*
4. **Authority:** *"No automated transition may merge into `main`, delete data, or mark a task `done` without an explicit user approval record."*

## Verification ladder (pick the lightest level that catches the risk)
| Level | Mechanism | Best for | Cost |
|---|---|---|---|
| **1. Types** | Discriminated unions, branded IDs, non-empty types, exhaustive `switch` | Eliminating invalid states at compile time | Very low |
| **2. Boundary assertions** | Runtime guards checking preconditions, state transitions, DB `PRIMARY KEY` / `CHECK` constraints (`INSERT OR IGNORE`) | Preventing silent corruption at I/O boundaries | Low |
| **3. Property / fuzz tests** | Randomized event sequences (fast-check, Hypothesis, Go fuzz, QuickCheck) asserting invariants after every step | Deduplication, parsers, state machines, retries, caching | Medium |
| **4. Exhaustive model check** | Small finite-state explorer (script or TLA+ / TLC) checking every interleaving up to bound $N$ | Multi-actor concurrency, distributed locks, consensus/routing protocols | High (core only) |

## Counterexample-driven feedback (for SLP Peers & Reviewers)
When an invariant fails, report the **shortest counterexample** — the exact sequence of events that breaks it:
> Example: `register(T1) → turn_after(E1) → timeout → retry(E1)` delivered twice because KV write had eventual consistency and no atomic `INSERT OR IGNORE`.

Include the counterexample in a `CHALLENGE` report (if spec/design is flawed) or as a regression test (if code is flawed).

## Preventing verification drift
After any refactor touching a `Critical invariant` listed in the project's `protocol.md`:
1. Confirm the invariant still holds and tests still exercise the real transition path (not mocked out).
2. If the requirement genuinely changed, record a decision (and get user approval if it touches the contract) and update both the statechart and tests in the same commit.
