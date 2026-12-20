# Specialized Peer Prompt Templates (On-Demand, v2)

> **Core rule:** **Do NOT enforce a rigid pipeline.** A Lead handles small tasks directly and pulls only the specialized Peer template(s) a task actually needs (typically `0–4` Peers).
>
> **Language convention:** Prompt templates are written in **English** so models follow structural constraints accurately and consistently. Final Peer reports, proposals, and user-facing messages are written in **Vietnamese**.

---

## Quick Selection Matrix

| Template | Role | Write access | Suggested model tier *(hint, not hardcoded)* | When to pull it |
|---|---|---|---|---|
| [peer-impl.md](peer-impl.md) | Engineer | **Yes** (assigned scope/branch only) | Balanced / strong coding model | Feature/module implementation, multi-file refactors, or parallel work in isolated git worktrees |
| [peer-scout.md](peer-scout.md) | Scout | Read-only | Fast / cheap tier | Unfamiliar or large codebase; map files, data flows, shared contracts, and safe parallel partitions before assigning `impl` |
| [peer-review.md](peer-review.md) | Reviewer | Read-only | High-reasoning *(prefer a different model family than author for risky work)* | Independent review of an exact `base..candidate` SHA (logic, edge cases, invariants, test quality, scope hygiene) |
| [peer-ui-qa.md](peer-ui-qa.md) | UI QA / Visual Tester | Read-only on code *(writes PNGs to `inbox/screenshots/`)* | **Vision-capable** model *(must inspect PNGs directly)* | After UI changes/rebuilds: capture & visually inspect desktop, mobile, light/dark, reduced motion, a11y, empty/loading/error states |
| [peer-security-db.md](peer-security-db.md) | Security & DB Auditor | Read-only | High-reasoning frontier tier | Auth/2FA, sessions/CSRF, RBAC/IDOR, payments, webhooks, licensing, uploads/archives, CSV exports, SQL/migrations/locks/triggers |
| [peer-integration.md](peer-integration.md) | Integrator | **Yes** (integration branch only) | Balanced / strong coding model | 2+ Lead/Peer branches must land together: merge in order, detect contract conflicts, run full verification suite before user merge approval |
| [peer-architect.md](peer-architect.md) | Architect *(Blind Design)* | Read-only *(writes design doc to `inbox/`)* | Diverse high-reasoning models *(2–3 different families)* | Irreversible or high-cost architecture decisions: independent designs scored against pre-written criteria |

---

## Verified Local Skills Wired into These Templates

Only existing, verified skills on this host are referenced:
- **High-rigour design & verification:** `/home/quantri/slp-toolkit/.agents/skills/ky-thuat-thiet-ke-kiem-chung/SKILL.md` (`references/statecharts.md`, `references/invariants-verification.md`) — wired into `peer-impl` (`Rigour: high`), `peer-scout` (stateful/concurrent scouting), `peer-review`, `peer-security-db`, `peer-integration`, `peer-architect`.
- **Visual QA (Playwright headless):** `/home/quantri/slp-toolkit/.agents/skills/slp-visual-qa/SKILL.md` — wired into `peer-ui-qa`.
- **Knowns UI design system (React 19 + Tailwind v4):** `/home/quantri/.agents/skills/knowns-ui/SKILL.md` (`references/components.md`, `visual.md`, `theming.md`, `patterns.md`, `motion.md`) — wired into `peer-impl` (UI tasks), `peer-review` (UI diffs), `peer-ui-qa`.
- **Session handoff:** `/home/quantri/slp-toolkit/.agents/skills/slp-handoff/SKILL.md` — wired into `peer-impl` when context budget runs low.
- **Academic/literature research *(optional)*:** `/home/quantri/slp-toolkit/.agents/skills/hoc-thuat-nghien-cuu/SKILL.md` — referenced in `peer-scout` only for literature/standards research tasks.

> *Portability note:* If running on another host where a skill path differs, replace the path in the launch assignment or mark it `N/A on this host`.

---

## Shared Operational Rules (All Templates)
1. **Naming & inbox routing (multi-Lead safe):**
   - Agent name: `<lead-slug>--<peer-slug>` (e.g. `lead-acc1-core--peer-review-auth`).
   - Report path: `<inbox>/<lead-slug>--<peer-slug>-report.md` (strictly `< 4000` chars; spill long tables/logs to sibling files in `<inbox>/`).
2. **Mandatory wake-up:** Before ending its turn, every Peer runs:
   `paseo send <lead-id> --no-wait "<KIND> - <one-line status> - report: <report-path>"`
   (and also sends to `<supervisor-id>` when listed in the assignment).
3. **One writer per worktree:** Parallel writers require separate git worktrees (`git worktree add ../<repo>-wt/<branch> -b <branch>`). Read-only Peers (`scout`, `review`, `ui-qa`, `security-db`, `architect`) can share the main workspace safely. Practical host cap: max `2–3` writers running heavy builds/tests simultaneously.
4. **Hard caps:**
   - Same external error twice → stop, report `BLOCKED` verbatim (no 3rd attempt).
   - Max **2 rework rounds** per task after Lead review; 3rd failure escalates to the user.
5. **User gates:** No Peer may edit contracts, merge into `main`/`master`, mark a task `done`, delete data, deploy, or install packages outside the project.
6. **Clean commits:** Zero AI attribution lines (`Co-Authored-By`, `Generated with`). Never commit `.env*`, secrets, keys, or PII.

---

## Prompt Calibration & Spot-Check (Optional)
Before trusting a new or edited template across a large project:
- **`peer-review` / `peer-security-db`:** test once on a historical commit with a known bug (e.g., missing ownership check or off-by-one) to verify it finds the real issue with `file:line` instead of noise.
- **`peer-ui-qa`:** confirm the assigned model actually opens and reads PNG images (ask it to quote one visible label/layout detail from a screenshot).
- **Keep templates versioned in Git** under `slp/templates/peers/`; when a failure pattern repeats twice, refine the checklist rather than writing longer prose.
