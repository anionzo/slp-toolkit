# Statecharts for Stateful & Async Modules

## Why statecharts instead of boolean flags
Three independent booleans (`isRunning`, `isRetrying`, `isDelivered`) create $2^3 = 8$ combinations, of which half are nonsensical (e.g. `isDelivered && isRetrying`). A statechart makes every legal state and transition explicit before coding.

## Minimum statechart specification (compact)
Include these 5 items in the design/plan (keep under 30 lines):
1. **Initial state** and **terminal state(s)**.
2. **Transition table**: `Current State | Event | Guard | Next State | Action`.
3. **Idempotent / ignored events**: what happens if the same event arrives twice in the same state (e.g., duplicate webhook → no-op, return `200`).
4. **Error / timeout path**: what happens on `429`, `5xx`, crash, or timeout (retry budget + dead-letter/blocked state; never infinite loop).
5. **Forbidden transitions**: explicitly listed so tests assert they are rejected.

## Example (SLP Event-Bridge task lifecycle)
```mermaid
stateDiagram-v2
    [*] --> REGISTERED: register_task
    REGISTERED --> RUNNING: agent_started
    RUNNING --> TURN_ENDED: turn_after [valid_hmac & new_event_id]
    TURN_ENDED --> DELIVERED: webhook_200
    TURN_ENDED --> RETRY_PENDING: webhook_429_or_5xx [attempts < max]
    RETRY_PENDING --> DELIVERED: retry_200
    RETRY_PENDING --> DEAD_LETTER: retry_failed [attempts >= max]
    DELIVERED --> ACKED: bot_ack
```

| Current State | Event | Guard | Next State | Action |
|---|---|---|---|---|
| `RUNNING` | `turn_after` | duplicate `event_id` | `RUNNING` (no-op) | return `200 {dedup: true}` |
| `RUNNING` | `turn_after` | `origin == bot_self` | `ACKED` (skip) | log loop-guard skip |
| `TURN_ENDED` | `webhook_429` | `attempts < 3` | `RETRY_PENDING` | schedule backoff retry |
| `DELIVERED` | `turn_after` | same `event_id` | `DELIVERED` (no-op) | never wake Bot twice |

## Implementation rules
- Encode state as a **single discriminated union / enum**, never parallel booleans.
- Centralize transitions in one pure `transition(state, event)` function; keep I/O (HTTP, DB, shell) outside or triggered explicitly from transition outputs.
- Use exhaustive `switch` / pattern matching so adding a new state produces a compile/lint error everywhere it is unhandled.
- Test every row of the transition table AND every forbidden transition.
