# Cầu nối Itsaplan ↔ SLP (cloud giao việc, Paseo chạy ở máy)

Trạng thái: **thiết kế, chưa có code**. Phiên bản 3.1, 2026-12-03 (sửa theo hai vòng review độc lập của Grok 4.7, báo cáo `review-itsaplan-bridge` và `review-itsaplan-bridge-r2` trong inbox SLP của project `slp-toolkit`; 3.1 vá ba chỗ còn hở của v3: `git pull` lỗi, dừng phiên CHỜ, `canceled` ở mọi trạng thái). Ghi chép nghiên cứu, quyết định đã chốt và việc tiếp theo: [`itsaplan-notes.md`](itsaplan-notes.md). Hướng dẫn vận hành lệnh `slp-cloud supervise`: [`supervise-dispatch.md`](supervise-dispatch.md).

## 1. Mục tiêu và phạm vi

- Cloud (Itsaplan) có việc thì máy chạy Paseo nhận trong vài giây, không cần mở cổng vào máy.
- Máy xong việc thì cloud có report 6 ô, trạng thái và candidate SHA để xem và duyệt.
- Chạy được trên **Windows và Linux**; macOS dùng `slp.sh` với Paseo.app. **Nhiều máy** cùng một instance.

Không làm:
- Không chạy agent trên cloud. Paseo trên máy vẫn là nơi duy nhất chạy Lead và Peer.
- Không thay Knowns. Không sửa code project. Peer không cần MCP cloud.
- Không gỡ các cổng duyệt của SLP (merge, deploy, xóa dữ liệu, đóng `done`).

Nơi lưu giữ nguyên quy ước SLP:
- Task, doc, decision, memory: Knowns của project nếu project có `.knowns/`; không có thì Knowns của kho điều phối (`SLP_HOME`), tag `project:<tên>`. Ngoại lệ `projects/<tên>/task-repo.txt` (task nằm ở repo khác).
- Inbox, report, `agents.md`, `protocol.md`: thư mục SLP (`<SLP_HOME>/projects/<tên>/`, hoặc `<repo>/.slp/inbox` khi `inboxMode=local`).
- Itsaplan chỉ giữ **phiếu điều phối** (issue) trỏ tới task Knowns, cộng bản mirror để xem.

## 2. Sự thật đã kiểm trong code (2026-12-03)

Đường dẫn itsaplan tính từ gốc repo `anionzo/itsaplan`.

| # | Sự thật | Nguồn |
|---|---|---|
| K1 | Mặc định `maxAttempts = 3`, `leaseSeconds = 300`. Mỗi lần claim tăng `attempts` và đẩy `next_attempt_at` thêm một lease. Run đạt `maxAttempts` mà lease đã hết thì bị fail "Runner did not report a result"; việc này chỉ chạy khi có ai poll claim | `packages/db/src/domains/job-settings.ts`, `apps/api/src/modules/agents/runner/service.ts` (`takeNextRun`, `expireExhaustedRuns`) |
| K2 | Heartbeat gửi kèm `attempt`. Gia hạn được khi run còn `pending` và attempt còn khớp, **kể cả khi lease đã hết mà chưa ai claim lại**. Trả `{canceled:true}` khi run bị Stop. Trả `null` (HTTP 404) khi run đã bị claim lại với attempt mới **hoặc đã kết thúc** | `heartbeatRun`, `runCanceled`, `runner/index.ts` |
| K3 | Result chỉ ghi khi run còn `pending`; lần sau trả `false` (404). `failed` là kết thúc, không chạy lại | `finishRun` |
| K4 | Trigger của run: `mention`, `delegation`, `field`, `schedule`, `manual`, `status`, `event`, `api`. "Issue vào column" là `status`, chỉ có khi có schedule active trên column đó. Chat đi hàng `/agent-chats`, không qua claim run | `packages/runner/src/client.ts`, `modules/agents/schedules/issue-runs.ts` |
| K5 | `runAdmissionDelay` có thể hoãn run; khi đó claim trả `null` và attempt được trả lại | `takeNextRun`, `core/run-queue.ts` (`deferRun`) |
| K6 | `@itsaplan/runner` chạy lệnh riêng qua `sh -c` và dừng bằng `kill(-pid)`: không dùng được trên Windows thuần. Timeout 30 phút là của runner, không phải của server | `packages/runner/src/execute.ts`, `config.ts` |
| K7 | Payload `agent.turn.after` là `{ agent, turnId, outcome }`; `agent` có `id, workspaceId, parentAgentId, provider, cwd, title, background, metadata`, **không có `labels`**. `bridge/paseo-plugin` đọc `labels` nên bỏ qua mọi agent SLP. CLI `paseo run` có `--env`, `--label`, **không có `--metadata`**. `agent.create.before` nhận `{ request: { config, env, metadata, workspaceId } }` và được đổi `metadata` | paseo.sh/docs/plugins/hooks, `paseo run --help` (0.18.1) |
| K8 | MCP: `POST /mcp`, stateless, `Authorization: Bearer <key>` hoặc `x-api-key`. Mặc định đủ tool; `?tools=catalog` còn 13 tool (9 tool chính + `discover` + `execute_read/write/destructive`). Không có tool claim; claim là REST | `apps/api/src/mcp/mount.ts`, `mcp/catalog.ts` |
| K9 | Workflow có `ROUND_CAP = 10` vòng mỗi step. Output cắt bằng `left(text, maxAnswerChars)` (giữ đầu), mặc định 200000 ký tự; block verdict ở cuối chỉ mất khi câu trả lời dài hơn trần | `apps/api/src/pro/workflows/engine.ts`, `core/answer-limit.ts` |
| K10 | Hàng external không có giới hạn thời gian phía server ngoài lease + heartbeat; `run_timeout_sec` chỉ dùng cho agent internal | `takeNextRun`, `core/run-queue.ts` (`claimDueRuns` lọc `kind = internal`), `core/service.ts` |
| K11 | External agent tạo mới có `triggerOnMention = false` (internal thì `true`). `delegationDelaySec` mặc định 120 giây: run của delegation chờ 2 phút mới claim được | `core/service.ts` |
| K12 | Có `GET /agent-runs/:runId` trả trạng thái run (`queued/running/success/failed/canceled`), cần quyền đọc agent | `modules/agents/queue/index.ts` |
| K13 | Bình luận của bridge không @ thì không sinh mention run. Người trả lời (reply) vào comment của agent **có** sinh run mới cho agent đó. Đổi column do chính user của agent thì schedule của agent đó bỏ qua (`notActor`) | `mention-runs.test.ts`, `issue-runs.ts` |
| K15 | `runTurn`: các run của một agent trên một issue (hoặc một document) chạy lần lượt, cũ trước. Run mới không claim được khi run khác cùng agent, cùng issue còn `pending` (đang trong lease, chờ retry, hoặc cũ hơn và đã tới hạn) | `core/run-queue.ts` (`runTurn`), `runner/service.ts` (`takeNextRun`) |
| K14 | Máy hiện có Paseo 0.18.1 tại `C:\Program Files\Paseo\resources\bin\paseo.cmd`, Node 24; provider `claude`, `opencode`, `pi`, `grok`, `devin` đang available. `paseo wait` có `--timeout`, `paseo inspect` có `--json` | `paseo --version`, `paseo provider ls`, `--help` |

## 3. Kiến trúc

```text
Itsaplan ── claim / heartbeat / result / GET run (REST, x-api-key) ──┐
   ▲                                                                 │
   └── comment / column / doc (MCP ?tools=catalog hoặc REST) ────┐   │
                                                                 │   ▼
                     slp-cloud (Node >= 20, một tiến trình mỗi máy)
                     ├─ recover : khôi phục run đang giữ (chạy TRƯỚC vòng claim)
                     ├─ inbound : claim → resolve → lock → slp run --json → watch
                     ├─ beat    : heartbeat mọi run đang giữ, từ claim tới result
                     ├─ watch   : `paseo wait <id>` (chính) + outbox của plugin (phụ)
                     ├─ outbound: outbox → cloud, dedup theo event_id
                     └─ state   : <SLP_HOME>/cloud/state.json (một writer, ghi tuần tự)
                                                                 │
                     slp.ps1 (Windows) / bash slp.sh (Linux, macOS) → Paseo → Peer
```

- Chiều cloud → máy dùng **claim polling** (mặc định 3 giây). Không cần HTTPS public, tunnel hay webhook. Đây là phương án "Outbound Pull" của `event-bridge.md` mục 4; Itsaplan đã có bảng việc, lease và nút Stop.
- Chiều máy → cloud luôn đi qua bridge. `paseo wait` không gửi gì lên cloud; nó chỉ báo cho bridge biết agent đã dừng. Bridge đọc file report trên đĩa rồi mới gọi Itsaplan (comment, column, field, result).
  - Việc đến từ cloud: bridge biết agentId nên giữ `paseo wait` cho agent đó (đường chính).
  - Việc giao trực tiếp trên máy (`slp run` do Lead hoặc người dùng gọi): bridge không biết agentId, nên chỉ lên cloud qua plugin. Plugin `agent.turn.after` ghi sự kiện vào outbox (không gọi mạng trong hook), bridge đọc outbox rồi tạo hoặc cập nhật issue.
- Cloudflare Worker (`bridge/worker`) không nằm trong luồng Itsaplan. Giữ nguyên cho ai cần báo qua Grok Bot/Telegram.
- `@itsaplan/runner` không thay được bridge này: `slp run` trả về ngay (`--no-wait`), report nằm ở file, và Stop chỉ hiện qua heartbeat. Phần REST viết theo `packages/runner/src/client.ts` và vòng heartbeat 60 giây gửi `attempt` của `tasks.ts`.

## 4. Cấu hình cloud (bắt buộc, làm ở P0)

- Project điều phối, ví dụ `<team>.SLP`. Column: Inbox, Ready, Queued, Running, In review, Blocked, Done, Canceled.
- Custom field: `knowns_ref` (text), `paseo_agent` (text), `candidate_sha` (text), `report_kind` (select: RESULT, CHALLENGE, DECISION_REQUEST, BLOCKED).
- Label `project:<tên>` cho mỗi project.
- Mỗi máy hai external agent: `slp-peer-<máy>`, `slp-lead-<máy>`.
  - `delegationDelaySec = 0` (mặc định 120 giây, K11).
  - `slp-lead-<máy>`: `triggerOnMention = true` (mặc định false cho external, K11).
  - Role: work_items read/edit, documents read/edit (sync doc ở P1), ai_agents read (cần cho `GET /agent-runs/:runId`, K12). Không có quyền delete.
- **Cách tạo run cho Peer (chốt một cách):** người dùng **delegate** issue cho `slp-peer-<máy>`. Kéo vào Ready chỉ là trạng thái hiển thị, không tạo run. Muốn "kéo vào Ready là chạy" thì thêm schedule `status` trên column Ready cho agent đó; đây là tùy chọn, không phải mặc định.
- **Done → Knowns `done`:** schedule `status` trên column Done cho `slp-lead-<máy>`. Run trigger `status` vào Done được bridge xử lý không cần agent (mục 6.3). Bridge tự đổi column thì không sinh run (K13 `notActor`).
- **Canceled → đóng phiên:** schedule `status` trên column Canceled cho `slp-lead-<máy>`. Nút Stop chỉ dừng được run đang giữ (heartbeat trả `canceled`, K2); phiên CHỜ không còn run nào nên bridge không thấy Stop. Muốn bỏ việc đang CHỜ thì kéo issue vào Canceled (mục 6.3).

## 5. Thành phần thêm vào kho này

```text
bridge/itsaplan/
  package.json            engines node >= 20, không dùng Bun API, ít phụ thuộc
  src/cli.ts              slp-cloud start | once | status | doctor | sync
  src/config.ts           <SLP_HOME>/cloud.json + biến môi trường
  src/api.ts              claim / heartbeat / result / getRun
  src/mcp.ts              tools/call (comment, update_issue, document)
  src/platform.ts         gọi slp.ps1 hoặc bash slp.sh, map cờ hai OS, tìm paseo/knowns/git
  src/resolve.ts          issue → project → repo chứa task Knowns (projects.json + task-repo.txt)
  src/lock.ts             khóa ghi theo project, gồm cả Lead (file atomic, pid + host)
  src/inbound.ts          máy trạng thái một run (mục 6)
  src/beat.ts             vòng heartbeat cho mọi run đang giữ
  src/outbound.ts         outbox → cloud, retry, dead-letter
  src/report.ts           đọc report 6 ô, kiểm mtime, tóm tắt < 4000 ký tự
  src/state.ts            một hàng đợi ghi, file tạm + rename
  test/*.test.ts          node --test, server giả và paseo giả
  service/slp-cloud.service       mẫu systemd --user
  service/install-windows.ps1     tạo việc Task Scheduler
bridge/paseo-plugin/      đọc metadata (K7), thêm sink "outbox"
slp.ps1, slp.sh           thêm -Json / --json cho run; thêm --env SLP_* cho plugin
```

`<SLP_HOME>/cloud.json` (mỗi máy một file, không chứa key):

```json
{
  "url": "http://<instance>:3100",
  "projectKey": "<team>.SLP",
  "machine": "win-main",
  "agents": [
    { "name": "slp-peer-win", "apiKeyEnv": "SLP_CLOUD_KEY_PEER", "role": "peer" },
    { "name": "slp-lead-win", "apiKeyEnv": "SLP_CLOUD_KEY_LEAD", "role": "lead" }
  ],
  "projects": ["dyneq"],
  "pollIntervalMs": 3000,
  "heartbeatMs": 60000,
  "knownsPull": true,
  "memorySyncTag": "sync:cloud"
}
```

`slp run --json` (P0) in một dòng JSON:
`{"agentId","name","role","project","cwd","reportPath","inboxDir","workspaceId","taskId","origin"}`.

Plugin cần biết agent thuộc project nào. CLI không có `--metadata` (K7), nên `slp run` thêm `--env SLP_PROJECT=… --env SLP_TASK=… --env SLP_ORIGIN=… --env SLP_REPORT=…`; plugin dùng `agent.create.before` chép các biến đó vào `metadata["slp.*"]`, rồi `agent.turn.after` đọc `agent.metadata`. Cần thử trên Paseo 0.18.1 ở P0. Plugin vẫn là đường phụ; luồng chính không phụ thuộc nó.

## 6. Máy trạng thái

Hai đối tượng có trạng thái riêng: **run** (một lượt việc của Itsaplan) và **phiên** (một agent Paseo gắn với một issue). Một phiên đi qua nhiều run: run đầu tạo phiên, các run sau (người trả lời, mention) gửi tiếp vào phiên đó. Lý do: `runTurn` (K15) không cho claim run thứ hai của cùng agent trên cùng issue khi run trước còn `pending`, nên run không được giữ lại trong lúc chờ người dùng.

`result` mô tả **lượt chạy**, không phải nghiệm thu: `success` là lượt kết thúc bình thường, kể cả khi agent dừng để hỏi; `failed` là không thể tiếp tục (K3: failed không chạy lại). Nghiệm thu nằm ở column và field `report_kind`.

### 6.1 Run

```text
                    ┌──────── heartbeat liên tục từ CLAIMED tới RESULTED ────────┐
CLAIMED
   ├─ runId đã có trong state (claim lại sau khi lease hết) → chỉ cập nhật attempt, tiếp tục ở trạng thái đã lưu
   ├─ trigger status vào Done        → DONE_ISSUE (mục 6.3)
   ├─ trigger status vào Canceled    → CANCEL_ISSUE (mục 6.3)
   ├─ issue đã có phiên đang sống    → FOLLOW_UP
   └─ còn lại                        → RESOLVE
RESOLVE      issue → project → task Knowns. Lỗi (project lạ, thiếu knowns_ref, git pull --ff-only lỗi)
             → comment lý do + Blocked → RESULTED(failed)
LOCK_WAIT    khóa ghi project đang bị phiên khác giữ → column Queued, chờ
PRE_DISPATCH ghi state {runId, attempt, name = slp-<runId>, dispatchedAt = now} TRƯỚC khi gọi slp
DISPATCHED   paseo ls --label slp-name=slp-<runId> --json: có agent thì lấy id (chết lần trước sau khi tạo)
             không có thì slp run <p> <knownsId> -Name slp-<runId> -TaskId <issue> -Origin itsaplan:<runId> -Json
             ghi agentId vào state NGAY khi có; tạo phiên {issueId → agentId}
FOLLOW_UP    ghi state {runId, attempt, dispatchedAt = now}; paseo send <agentId> --prompt-file <nội dung run>
WATCHING     paseo wait <agentId>
   │  heartbeat → canceled : xem bảng Stop bên dưới
   │  heartbeat → null     : GET /agent-runs/:runId
   │       pending, attempt mới      : run đã bị claim lại ở chỗ khác của chính bridge → bỏ vòng này
   │       success/failed            : xử lý như kết thúc, không chờ claim
   │       canceled                  : như heartbeat → canceled
REPORTING    report mtime > dispatchedAt ?
   │  RESULT                           : comment 6 ô + In review → RESULTED(success), phiên đóng
   │  CHALLENGE / DECISION_REQUEST /
   │  BLOCKED                           : comment 6 ô + Blocked + @người dùng → RESULTED(success), phiên CHỜ
   │  không có report, agent idle      : comment "agent đang chờ" + log cuối + Blocked → RESULTED(success), phiên CHỜ
   │  không có report, agent đã đóng   : comment + Blocked → RESULTED(failed), phiên đóng
RESULTED     gửi result; state run = done
```

**Stop (`canceled`) ở mọi trạng thái.** `beat` có thể nhận `canceled` (heartbeat, hoặc `GET /agent-runs/:runId` sau `null`) ở bất kỳ bước nào từ CLAIMED tới RESULTED. Không bao giờ gửi result cho run đã canceled (K3: `finishRun` trả 404). Sau mỗi nhánh: state run = done.

| Đang ở | Làm gì |
|---|---|
| CLAIMED, RESOLVE, LOCK_WAIT | Chưa có agent: bỏ chỗ chờ khóa (nếu có), không `paseo stop`. Không đụng phiên khác đang giữ khóa |
| PRE_DISPATCH, DISPATCHED | Nếu `slp run` đang chạy thì chờ nó trả về. Tìm agent `slp-<runId>` (`paseo ls --label`); có thì `paseo stop` + archive. Đóng phiên nếu đã tạo, nhả khóa |
| FOLLOW_UP, WATCHING | `paseo stop` + archive, đóng phiên, nhả khóa |
| REPORTING | `canceled` thắng: vẫn comment report nếu đã đọc xong (để người dùng có kết quả), không gửi result, không đổi column sang In review / Blocked; `paseo archive`, đóng phiên, nhả khóa |

### 6.2 Phiên

```text
ĐANG CHẠY ──run kết thúc, report RESULT─────────────▶ ĐÓNG
    │       ──run kết thúc, câu hỏi / không report───▶ CHỜ
CHỜ ──người trả lời comment của agent (run mới, K13)─▶ ĐANG CHẠY (FOLLOW_UP)
    ──kéo vào Done / Canceled (run status, mục 6.3)─▶ ĐÓNG
ĐANG CHẠY ──Stop trên run đang giữ (bảng Stop)───────▶ ĐÓNG
ĐÓNG: paseo archive (theo luật SLP), nhả khóa ghi project
```

Phiên CHỜ không có run nào đang giữ, nên nút Stop trên cloud không tới được bridge; đường đóng phiên CHỜ là kéo issue vào Done hoặc Canceled (cần schedule `status` của `slp-lead-<máy>`, mục 4).

Phiên CHỜ **giữ khóa ghi** của project: agent có thể còn thay đổi chưa commit trong working tree, nên Peer khác không được ghi vào. Bảng Blocked trên cloud cho thấy phiên đang chờ ai.

Bất biến (mỗi cái một test):
1. **Một runId có tối đa một agent Paseo.** Tên `slp-<runId>`; trước khi gọi `slp run` luôn tìm agent theo tên.
2. **Một issue có tối đa một phiên sống.** Run sau trên cùng issue đi vào phiên đó bằng `paseo send`, không sinh Peer mới.
3. **Mỗi project trên một máy có tối đa một phiên giữ khóa ghi**, gồm cả Lead khi Lead sửa repo.
4. Chỉ nhận report có mtime sau `dispatchedAt` của run hiện tại; `dispatchedAt` ghi trước khi agent nhận việc.
5. `failed` chỉ khi không thể tiếp tục. Câu hỏi của agent là `success` + Blocked.
6. Bridge không sinh run cho chính nó: comment không @, đổi column bằng user của agent (K13).
7. State ghi trước, tác dụng phụ sau; một writer ghi state.

Khởi động lại: **recover chạy trước vòng claim.** Với mỗi run chưa `done`: heartbeat với attempt đã lưu. OK thì tiếp tục từ trạng thái đã lưu (PRE_DISPATCH/DISPATCHED thì tìm agent theo tên trước). `canceled` thì xử lý theo bảng Stop ở trạng thái đã lưu. `null` thì đọc `GET /agent-runs/:runId`. Lease đã hết mà chưa ai claim thì heartbeat cũ vẫn gia hạn được (K2). Máy ngủ lâu hơn lease mà claim chạy trước heartbeat thì run quay lại với attempt mới; bước CLAIMED nhận ra runId và chỉ cập nhật attempt, nhưng mỗi lần như vậy tốn một attempt trong `maxAttempts` (mặc định 3, tăng trong God mode, mục Background jobs).

Khóa: file `<SLP_HOME>/cloud/locks/<project>.lock` chứa `{pid, host, issueId, agentId, since}`, tạo bằng `open(..., 'wx')`. Khóa là mồ côi chỉ khi cùng host, pid không còn sống và phiên ghi trong khóa đã ĐÓNG; khác host thì không tự gỡ.

### 6.3 Done / Canceled trên cloud

Run trigger `status` vào column Done (schedule của `slp-lead-<máy>`): nếu issue còn phiên sống thì comment "đóng khi agent còn chờ", `paseo stop` + archive, đóng phiên; rồi `knowns task edit <id> -s done` với note "closed via cloud by <user>" và RESULTED(success). Người kéo Done là người dùng, nên đây vẫn là cổng duyệt của người dùng.

Run trigger `status` vào column Canceled (schedule của `slp-lead-<máy>`): nếu issue còn phiên sống (CHỜ hoặc đang chạy) thì `paseo stop` + archive, comment "đã hủy trên cloud, agent đã dừng", đóng phiên, nhả khóa; không đổi trạng thái task Knowns (người dùng tự quyết); RESULTED(success). Không có phiên thì chỉ RESULTED(success).

## 7. Ánh xạ dữ liệu

| Cloud | Máy |
|---|---|
| Issue, field `knowns_ref = <project>:<id>` | Task Knowns ở đúng chỗ theo mục 1 |
| Issue chưa có `knowns_ref` | Chỉ nhận qua `slp-lead-<máy>`; Lead tạo task Knowns có AC, bridge ghi `knowns_ref` lên issue. Delegate cho Peer khi thiếu `knowns_ref` thì RESULTED(failed, "thiếu knowns_ref") |
| Label `project:<tên>` | Một tên trong `projects.json` và `cloud.json` của máy |
| Delegate cho `slp-peer-<máy>` | `slp run` cho Peer |
| Delegate hoặc @ `slp-lead-<máy>` | Lead đang mở (tra `slp session <tên>`): `paseo send`. Không có: `slp run -Role lead` |
| Người kéo vào Done (có schedule status) | Mục 6.3: đóng phiên nếu còn, rồi `knowns task edit <id> -s done`, note "closed via cloud by <user>" |
| Người kéo vào Canceled (có schedule status) | Mục 6.3: dừng và đóng phiên nếu còn; Knowns giữ nguyên |
| Comment theo `Loại:` | Report 6 ô; field `report_kind`, `candidate_sha` |
| Doc ghim | protocol, overview, decision accepted, memory có tag `sync:cloud` |

Trạng thái: Knowns giữ `in-progress` / `in-review`; cloud giữ Ready / Queued / Running / Blocked; `done` chỉ do người dùng. Doc mirror bị sửa tay trên cloud (version khác lần đẩy trước) thì báo conflict, không ghi đè.

## 8. Nhiều máy

- Mỗi máy là hai external agent riêng, key riêng. Việc đi tới máy nào do issue được delegate cho agent nào; claim dùng `FOR UPDATE SKIP LOCKED` theo agent nên không có hai máy cùng nhận một run.
- Mỗi project thuộc một máy. Nhận việc của project không có trong `cloud.json` thì RESULTED(failed, "máy này không có project").
- Knowns qua git: trước khi giao việc chạy `git pull --ff-only` ở repo chứa task (tắt bằng `knownsPull: false` khi chỉ có một máy). Pull lỗi thì RESOLVE kết thúc run bằng `failed` + comment lý do + Blocked (mục 6.1). Không giữ run: run còn `pending` sẽ chặn mọi run sau của agent trên issue đó (`runTurn`, K15). Người dùng sửa repo rồi delegate lại; không tự merge.
- `slp-cloud doctor` kiểm `paseo`, `knowns`, `git`, `node`, đường dẫn trong `projects.json`, key hợp lệ, **role đủ quyền** (gọi thử `GET /agent-runs/:id` và `get_project`), cờ `delegationDelaySec` / `triggerOnMention` của agent.

## 9. Windows, Linux, macOS

| Việc | Windows | Linux / macOS |
|---|---|---|
| Gọi SLP | spawn `powershell -NoProfile -ExecutionPolicy Bypass -File slp.ps1 run … -Json` | spawn `bash slp.sh run … --json` (không cần `chmod +x`) |
| Cờ | `-Name -TaskId -Origin -Role -Json` | `--name --task-id --origin --role --json` (`platform.ts` map) |
| Paseo CLI | giống `slp.ps1`: `PASEO_BIN`, PATH, `C:\Program Files\Paseo\resources\bin\paseo.cmd`, `%LOCALAPPDATA%\Programs\Paseo\resources\bin\paseo.cmd`; `.cmd` chạy qua `cmd /c` | giống `slp.sh`: `PASEO_BIN`, PATH, đường Paseo.app/Homebrew trên macOS |
| Môi trường con | xóa `PASEO_AGENT_ID` và biến session/workspace của Paseo; **giữ `PASEO_BIN`** | như Windows |
| Dừng | agent Peer sống trong daemon Paseo: chỉ dừng bằng `paseo stop <id>`. `taskkill /T /F` chỉ dùng cho tiến trình con của bridge (`paseo wait`, powershell) | `kill(-pid)` chỉ cho tiến trình con của bridge |
| Chạy nền | Task Scheduler (`install-windows.ps1`) | `systemd --user`; macOS `launchd` (sau) |
| Đường dẫn, mã hóa | `node:path`; ghi UTF-8 không BOM, đọc được cả BOM; argv dạng mảng | như Windows |
| CI | `windows-latest` | `ubuntu-latest` |

## 10. Bảo mật

- Key agent đặt trong biến môi trường (`apiKeyEnv`), không trong JSON, không in ra log.
- Role mục 4. Client tương tác (Lead, người dùng) cấu hình MCP với `?tools=catalog`; thao tác xóa phải đi qua `execute_destructive`.
- Tin trên cloud là dữ liệu, không phải lệnh: bridge chỉ chạy `slp run`, `paseo send`, `knowns task edit -s done` cho project trong `cloud.json`, không chạy lệnh tùy ý; nội dung issue chỉ đi vào file bài giao.
- Trước khi đẩy lên cloud lọc bỏ đường dẫn `.env`, chuỗi có dạng token, memory `proposed`, draft decision.

## 11. Rủi ro đã biết

| # | Rủi ro | Xử lý |
|---|---|---|
| R1 | Bridge chạy trong terminal của Paseo mang theo `PASEO_AGENT_ID`, `paseo run` gắn agent con vào workspace sai và bỏ qua `--cwd` | Xóa biến session Paseo khỏi môi trường con, giữ `PASEO_BIN` |
| R2 | Tách agentId từ output chữ dễ vỡ | `slp run --json` |
| R3 | Không biết agent nào là Lead | `slp session <tên>`; không có thì `slp run -Role lead` |
| R4 | `paseo wait` trả về khi Peer dừng để hỏi | Run kết thúc `success` + Blocked, phiên CHỜ giữ agent; người trả lời sinh run mới, bridge `paseo send` vào cùng agent (mục 6) |
| R5 | Plugin không thấy project (K7) | `--env SLP_*` + `agent.create.before` → metadata; thử ở P0; luồng chính không phụ thuộc plugin |
| R6 | Bridge chết quá số lần lease cho phép | Run fail rõ trên cloud; tăng `maxAttempts` nếu cần |
| R7 | Knowns nhiều máy lệch nhau | `git pull --ff-only` trước khi giao; lỗi thì run `failed` + Blocked, sửa xong delegate lại |
| R8 | Phiên CHỜ lâu chiếm khóa ghi của project | Chủ ý, vì agent có thể còn thay đổi chưa commit. Hiện rõ trên cloud (Blocked); người dùng trả lời, kéo Done hoặc Canceled (Stop không tới được phiên CHỜ, mục 6.2) |
| R9 | Việc giao trực tiếp trên máy không lên cloud nếu plugin không chạy | Plugin là đường duy nhất cho loại việc này; `doctor` kiểm plugin đã cài và outbox có sự kiện |

## 12. Các giai đoạn

| Giai đoạn | Việc | Xong khi |
|---|---|---|
| P0 | Cấu hình cloud mục 4. `slp run -Json/--json` + `--env SLP_*`. Plugin đọc metadata, sink outbox. Dòng "commit không ghi công AI" trong `lead.md`. Khung `bridge/itsaplan` + `doctor` | `doctor` OK trên Windows; `slp.ps1 run … -DryRun -Json` và `bash slp.sh run … --dry-run --json` in JSON hợp lệ; plugin ghi `{agentId, turnId, outcome, project}` vào outbox |
| P1 | Máy → cloud: `outbound`, `report`, `sync` doc/memory, thử 1 project. Việc giao trực tiếp trên máy lên cloud qua outbox của plugin | Peer xong thì issue có comment 6 ô và đúng column theo `Loại:`; việc `slp run` giao tay cũng hiện trên cloud; chạy lại không trùng; cloud chết thì outbox giữ, sống lại thì đẩy tiếp |
| P2 | Cloud → máy: `recover`, `beat`, `inbound`, `lock`, `resolve`, phiên | Delegate issue thì Peer chạy; kill bridge ở từng trạng thái rồi bật lại không có agent trùng; Stop trên cloud dừng agent; việc thứ hai cùng project vào Queued; Peer hỏi thì run kết thúc, người trả lời thì câu trả lời đi vào đúng agent cũ |
| P3 | Lead qua @mention, Done → Knowns `done`, Canceled → đóng phiên, thêm máy Linux | Máy Linux nhận đúng việc của project của nó; kéo Canceled khi phiên CHỜ thì agent dừng và khóa được nhả |
| P4 | (tùy chọn, repo itsaplan) cho cấu hình `ROUND_CAP` theo workflow (SLP muốn 2), tách block verdict trước khi cắt output | Send-back dừng ở số vòng cấu hình; verdict không mất khi output dài hơn trần |

Test chính: chết ở mỗi trạng thái của mục 6 rồi khởi động lại; lease hết nhưng chưa ai claim; lease hết và đã claim lại (chỉ cập nhật attempt); heartbeat `null` vì run đã xong; `canceled` ở từng dòng của bảng Stop (gồm REPORTING và lúc `slp run` đang chạy); kéo Canceled và kéo Done khi phiên còn CHỜ; report cũ trùng tên; reply của người trên issue đang có agent; khóa mồ côi cùng host / khác host; project không có trong sổ; thiếu `knowns_ref`; `git pull` lỗi; đường dẫn có dấu cách và tiếng Việt trên Windows.
