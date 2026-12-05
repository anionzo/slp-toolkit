---
name: slp-handoff
description: Preserve and recover SLP work across agent sessions without losing context — handoff file format, storage hierarchy, outgoing and incoming procedures. Use when replacing a Lead or Peer, continuing after an error or context compaction, changing provider/model, stopping mid-task, ending a batch with work still waiting, or recovering orphaned agents; do not use it as a substitute for a normal finished-peer report, a blind review, or a small fresh assignment.
compatibility: Designed for SLP (Supervisor-Lead-Peer) agents running on Paseo with any provider (claude, antigravity, codex, opencode, pi, grok). Requires git. Uses the optional knowns CLI only when the project has a .knowns/ directory.
metadata:
  author: anionzo
  version: "1.0"
---

# SLP Session Handoff

A handoff lets the **next session** continue real work without relying on the previous conversation. The handoff file is not the source of truth by itself: it is a compact index into durable state in git, Knowns, `agents.md`, assignments, reports, and `supervisor-notes.md`.

**Write handoff files in the user's language** (Vietnamese in this deployment). Keep them operational and concise. Never paste a transcript, large log, wholesale diff, secret, or vague summary such as "continue the work".

## When a handoff is appropriate

| Situation | Handoff? | Correct action |
|---|---:|---|
| A Lead/console session is long-lived, has compacted, or is approaching the context window and work will continue | Yes | Hand off at the next safe boundary, before quality drops. If context usage is measurable, use the thresholds for the Lead's own model in `lead.md` ("Context budget & succession": e.g. plan at ~40% and hand off by ~55% of a 262k window, earlier on smaller windows) rather than waiting for repeated compactions. |
| A batch is launched and the Lead is waiting on Peers, review, push approval, or a user decision | Yes | This is a good boundary: record exactly what is in flight and what wakes the Lead next. |
| A session errors, becomes stuck, is orphaned, or must be replaced by another provider/model | Yes | Write `RECOVERY` state from files and verified reality; do not reconstruct from memory. |
| A Peer must stop mid-task because of context loss, repeated external failure, environment damage, or ownership change | Yes | Commit what is safely committable if allowed, then write `PEER_CONTINUATION` or `BLOCKED` state with exact remainder. |
| End of day/end of operator session with unfinished work | Yes | Write `END_OF_BATCH`; make the next session's first actions explicit. |
| A Peer finished its bounded assignment normally | No | The six-cell report is enough. Most Peers are short-lived; do not add ceremony. |
| The same Peer is reused with `paseo send` for a small follow-up in the same module | No | Write the delta assignment file and send it. The live session already carries context. |
| Blind design or independent review | No | Use a fresh agent and a neutral spec. A handoff can contaminate independence. |
| The tree is mid-write and the current session has not recorded what changed | Not yet | First commit if allowed, or write the exact uncommitted state/diff location. Then hand off. |

## Persistence layers and prerequisites

Context survives only if it is written to the right layer. Check what the project has before relying on it:

| Layer | Present when | How to use |
|---|---|---|
| git | Always required | SHAs, branches, commits are the spine of every handoff. |
| Knowns CLI | The project repo has `.knowns/` | Install once per machine with `npm install -g knowns` (npm package `knowns`, also exposes the `kn` binary). Then use `knowns task list --plain`, `knowns task <id> --plain`, `knowns decision list --plain`, `knowns memory list`, always with `--plain`. Never run `knowns init` or `knowns migrate` yourself. |
| Knowns of the hub | The project has no `.knowns/` but the orchestration hub does | Run `knowns ... --plain` from the hub directory (the toolkit data folder, `$SLP_HOME`), filtering by the project tag `project:<name>`. |
| Plain files fallback | Neither project nor hub has Knowns | Use `contract.md`, `decisions.md`, `tasks.md`, `notes/` inside the project's SLP folder. Do not invent a Knowns store. |

If the `knowns` command is missing (`command not found` / not recognized) but the project has `.knowns/`: report it in the handoff or `BLOCKED` report, fall back to plain files for the immediate step, and do not attempt installation mid-task unless the user asked.

## Where context belongs

Use this hierarchy. Do not duplicate long content upward.

1. **Durable project truth:** git commits/branches/SHAs, project Knowns tasks/decisions/docs/memory. Update these first.
2. **SLP operational truth:** `<SLP_HOME>/projects/<project>/agents.md`, assignments and reports in the run inbox, `protocol.md`, `supervisor-notes.md`.
3. **Handoff artifact:** a short file that points to the above and records only the live coordination state that is not already recorded.
4. **Messages:** only wake or point to the file. A message is never the only copy.

For a project-scoped handoff write into the project's inbox (the same inbox the run uses; default home mode):

```text
<SLP_HOME>/projects/<project>/inbox/handoff-<agent-name>-<yyyyMMdd-HHmm>.md
```

When the run uses `inboxMode = local`, write to `<repo>/.slp/inbox/` instead. For cross-project console work, write one handoff in each affected project's inbox. Keep each file project-scoped; link the sibling files instead of creating one global mixed-state file.

## Handoff file shape

Keep the file under about 6000 characters. Put logs, long diffs, screenshots, or large lists in separate files and point to them.

```markdown
# Bàn giao <agent-name> — <project> — <yyyy-MM-dd HH:mm>
Loại: LEAD_SUCCESSION | PEER_CONTINUATION | RECOVERY | END_OF_BATCH
Trạng thái: IN_PROGRESS | ACTIVE_WAITING | READY_FOR_REVIEW | BLOCKED
Lý do: <safe boundary, context risk, error, provider replacement, operator stop>

## 1. Đọc trước
- Vai trò + protocol: <paths>
- Task/decision/context: <knowns commands or docs>
- Bài giao/báo cáo mới nhất: <paths>

## 2. Trạng thái nguồn sự thật
- Repo/cwd/worktree: <paths>
- Branch: <branch> · base SHA: <sha> · HEAD: <sha> · candidate SHA: <sha|none>
- Chưa commit: <none|exact files + diff/patch location + why uncommitted>
- Knowns tasks: <id=status, one per line — or "none, project has no Knowns">

## 3. Agent đang sống
| Agent | ID | Provider/model | Việc | Trạng thái | Chờ gì |
|---|---|---|---|---|---|

## 4. Đã xong và đã kiểm chứng
- <result + exact verification command/gate + SHA>

## 5. Đang chờ / cổng người dùng
- <pending user decision, push/merge/deploy approval, unanswered DECISION_REQUEST/CHALLENGE>

## 6. Việc tiếp theo, đúng thứ tự
1. <first action, with file/command>
2. <next action>
3. <what not to do before these>

## 7. Không lặp lại / rủi ro
- <failed attempts, exact errors, dead ends, lock files, environment caveats>

## 8. Nghiệm thu bàn giao
Incoming session phải xác nhận được:
- [ ] cwd/repo/branch/HEAD đúng
- [ ] trạng thái task Knowns (hoặc tasks.md) và agents.md khớp thực tế
- [ ] không có hai writer cùng scope
- [ ] mọi `paseo wait` cần thiết đã chạy nền
```

Fill every section. Write `none` rather than omitting a section.

## Outgoing-session procedure

1. **Choose a boundary.** Prefer: assignment launched, candidate ready for review, waiting on the user, end of batch, or a cleanly committed stopping point. Avoid mid-write.
2. **Settle durable state.** Commit what should be committed according to the project protocol. Update Knowns task status/plan/notes and acceptance checks truthfully when the project has Knowns — otherwise update `tasks.md`/`decisions.md`. Update `agents.md` statuses with `slp session <project> set <id|name> -Status <idle|archived|handed-off>` (`--status` in `slp.sh`); mark your own session `handed-off`.
3. **Record hazardous residue.** Name lock files, uncommitted files, local environment changes, running processes, failed commands, and exact SHAs.
4. **Write the handoff file.** Do not say details are "in the conversation".
5. **Transfer wakeups.** If the incoming Lead must react to Peers, state exactly which `paseo wait <id>` commands it must start.
6. **Point, then stop.** Send or report only the file path and one-line state. The outgoing session must not continue writing in parallel.

## Incoming-session recovery checklist

Do not trust the handoff blindly. It is a claim to verify.

1. Read the handoff, then the files in its **Đọc trước** section.
2. Verify reality:
   - `git status --short`, `git log --oneline -10`, current branch, base/HEAD/candidate SHAs.
   - `knowns task list --plain` or the exact task IDs named in the handoff (skip and use `tasks.md` when the project has no Knowns).
   - `paseo ls` / `paseo inspect <id>` for every live agent claimed in the handoff.
   - new reports or replies in the inbox that arrived after the handoff timestamp.
3. Reconcile drift before acting. If the handoff and reality disagree, record the correction in the next report or `agents.md`; do not silently follow stale state.
4. Confirm there is only one writer per scope. Archive or leave agents only according to the normal Lead rules and user gates.
5. Start the required background `paseo wait` commands before ending the turn.
6. Register yourself in the project's session ledger so a later session can find and reopen you: `slp session <project> add -Role <role> -Name <name>` (defaults to `$PASEO_AGENT_ID`; `--role`/`--name` in `slp.sh`). `slp session <project>` lists every registered session, archived ones included.
7. If ownership, contract scope, or the next irreversible action is unclear, stop and ask the user or Lead. Do not improvise.

## Role-specific rules

### Lead
- The Lead owns Lead succession. A Lead handoff must include every active Peer, every waiting review, every pending user gate, and the exact next orchestration action.
- Replace a Lead proactively when the session is degrading, not after it starts forgetting decisions. Re-reading file-backed state is normal; repeated confusion is not.
- The old and new Lead must never orchestrate the same batch at the same time. Make the successor explicit in `agents.md` or the handoff before the old Lead stops.
- For a normal finished Peer, use the report; do not manufacture a handoff.

### Peer
- First try to reach a normal report boundary. A completed bounded assignment needs only the six-cell report.
- If stopping mid-task, preserve the partial state before writing: commit if allowed, or name the exact uncommitted files and where a patch/diff is stored.
- Reference the handoff file in report section 6 (`Bàn giao`) and use kind `BLOCKED` when the stop is caused by an external or unrecoverable condition.
- Do not use a handoff to expand scope or pass along an unsupported preference.

### Supervisor
- The Supervisor does not order or perform implementation handoff. It records observed handoff risk and asks a neutral question.
- Useful signals: a Lead repeatedly re-asks settled decisions, `agents.md` and reality diverge, a recovery starts without reading reports, or two sessions claim the same write scope.
- If a Lead cannot recover, report the evidence to the user; replacement is a user/Lead orchestration decision.

## Quality bar

A good handoff lets a cold session answer, within a few minutes:

1. What outcome is being pursued?
2. What is already verified, at which SHA?
3. Who is alive, waiting, or allowed to write?
4. What exactly happens next?
5. What must not be repeated or touched?

If any answer is missing, the handoff is incomplete.
