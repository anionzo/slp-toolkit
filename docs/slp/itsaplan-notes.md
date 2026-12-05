# Ghi chép nghiên cứu Itsaplan + SLP (để làm tiếp ở máy/session khác)

Cập nhật 2026-12-03. Đi kèm thiết kế [`itsaplan-bridge.md`](itsaplan-bridge.md) (v3.1). File này ghi những gì đã kiểm, đã chốt với người dùng, trạng thái hiện tại và việc tiếp theo. Không chứa key hay địa chỉ instance thật: thay `<instance>` và `<key>` bằng giá trị của bạn.

## 1. Đã chốt với người dùng (2026-12-03)

- **Paseo trên máy là nơi duy nhất chạy agent.** Itsaplan (cloud) chỉ để giao việc, xem trạng thái, đọc report. Không chuyển việc thực thi lên cloud.
- **Knowns giữ nguyên vai trò nguồn gốc** cho task, doc, decision, memory: Knowns của project nếu có, không có thì Knowns của kho điều phối (tag `project:<tên>`). Cloud chỉ trỏ tới task Knowns và giữ bản mirror. Memory chỉ đẩy lên khi cần (tag `sync:cloud`).
- **Phát triển ở `slp-toolkit`** để mang đi nhiều máy. Kho điều phối riêng (vd. Supervision) để nguyên, không đồng bộ tự động.
- **Chạy được Windows và Linux**, nhiều máy cùng một instance.
- **Commit không có dòng ghi công AI** (`Co-Authored-By`, `Generated with`). Lịch sử cũ để nguyên.
- Thử nghiệm sơ bộ được dùng key hiện có của người dùng; key đó có role `god` và đã lộ trong một phiên chat, **phải rotate** và đổi sang key riêng của từng external agent trước khi dùng thật.

## 2. Itsaplan: những gì đã kiểm

**Instance đang dùng (2026-12-05):** `https://plan-api.anionzo.io.vn` — chính là repo `anionzo/itsaplan` build và đẩy lên host. MCP: `https://plan-api.anionzo.io.vn/mcp?tools=catalog` (POST không key trả `401` = đang chạy). Key để trong biến môi trường `ITSAPLAN_API_KEY`, không ghi vào repo. Chưa truy cập được thì chạy local từ repo đó (`http://localhost:3100/mcp?tools=catalog`). Kế hoạch bổ sung sổ đăng ký hub/session cho Itsaplan: [`itsaplan-slp-registry-plan.md`](itsaplan-slp-registry-plan.md).

Repo: `anionzo/itsaplan` (fork của `croffasia/itsaplan`). Bun + Turborepo, API Elysia, web Next.js, Drizzle + PostgreSQL. Fork có thêm agent workflows M1–M4 (`apps/api/src/pro/workflows/`), import Asana/Jira, SSO, portal, audit log, tiếng Việt.

### MCP

- Route `POST /mcp` trong chính API, transport HTTP stateless (mỗi request một server). `GET`/`DELETE /mcp` trả 405. Không cài gì trên máy: client chỉ cần URL và key.
- Xác thực: `Authorization: Bearer <key>` hoặc `x-api-key: <key>`. Có OAuth trong code nhưng trên instance đang dùng các endpoint discovery trả 404, nên dùng API key.
- Mặc định liệt kê **247 tool (~584 KB, ~146k token)**. `?tools=catalog` còn **13 tool (~14 KB, ~3,5k token)**: `discover`, `execute_read`, `execute_write`, `execute_destructive`, `get_current_user`, `list_projects`, `get_project`, `get_issue_by_number`, `search_issues`, `list_issues`, `create_issue`, `update_issue`, `add_comment`. Tool khác tìm bằng `discover` rồi chạy qua đúng `execute_*`; `execute_read` từ chối tool xóa (đã thử, không mất dữ liệu).
- Không có `resources/list`, `prompts/list` (trả "Method not found").
- **Client trên máy nên dùng `?tools=catalog`.** Mẫu cho client đọc `.mcp.json` (Claude Code, Pi):

```json
{
  "mcpServers": {
    "itsaplan": {
      "type": "http",
      "url": "http://<instance>:3100/mcp?tools=catalog",
      "headers": { "Authorization": "Bearer ${ITSAPLAN_API_KEY}" }
    }
  }
}
```

Mẫu cho Codex, opencode, Antigravity, Copilot: xem `docs/runner.md` của itsaplan.

### Hàng đợi run cho external agent (REST, header `x-api-key`)

| Route | Dùng để |
|---|---|
| `POST /agent-runs/claim` | lấy run kế tiếp của agent (`{ run }` hoặc `{ run: null }`) |
| `POST /agent-runs/:runId/heartbeat` body `{ attempt }` | gia hạn lease; `{ canceled: true }` khi bị Stop; 404 khi run đã kết thúc hoặc đã bị claim lại với attempt mới |
| `POST /agent-runs/:runId/result` body `{ status, attempt, output, error }` | kết thúc run một lần; `failed` không chạy lại |
| `GET /agent-runs/:runId` | trạng thái run (`queued/running/success/failed/canceled`), cần quyền đọc agent |
| `POST /agent-chats/claim` … | hàng chat, tách riêng, không dùng trong bridge |

Điểm quan trọng (chi tiết và nguồn ở bảng K của `itsaplan-bridge.md`):
- Lease mặc định 300 giây, `maxAttempts` 3; heartbeat mỗi 60 giây giữ run bao lâu cũng được (external không có `run_timeout_sec`).
- `runTurn`: một agent chỉ chạy một run tại một thời điểm trên mỗi issue; run mới chờ khi run cũ còn `pending`. Vì vậy không được giữ run trong lúc chờ người dùng trả lời.
- External agent tạo mới có `triggerOnMention = false` và `delegationDelaySec = 120`. Bridge cần `delegationDelaySec = 0`; agent Lead cần bật mention.
- Kéo issue vào một column chỉ tạo run khi có schedule `status` trên column đó. Cách mặc định để giao việc là **delegate** issue cho agent.
- Người trả lời (reply) vào comment của agent sinh run mới cho agent đó, kể cả không @. Comment không @ của chính agent và đổi column do chính user của agent không sinh run.
- Workflow: `ROUND_CAP = 10` vòng mỗi step; output cắt giữ phần đầu ở `maxAnswerChars` (mặc định 200000).
- `@itsaplan/runner` không dùng được trên Windows thuần (`sh -c`, `kill(-pid)`) và không biết SLP; bridge tự viết phần REST theo `packages/runner/src/client.ts`.

## 3. Paseo: những gì đã kiểm (0.18.1, Windows)

- CLI: `C:\Program Files\Paseo\resources\bin\paseo.cmd`. Provider available trên máy thử: `claude`, `opencode`, `pi`, `grok`, `devin`.
- `paseo run` có `--env k=v`, `--label k=v`, `--workspace`, `--cwd`, `--no-wait`, `--json`; **không có `--metadata`**. `paseo wait <id> [--timeout s]`, `paseo inspect <id> --json`, `paseo ls --label k=v` (mặc định bỏ agent đã archive), `paseo send <id> --prompt-file f --no-wait`, `paseo archive <id>`, `paseo plugin ls|add|logs`.
- Hook plugin: payload `agent.turn.after` là `{ agent, turnId, outcome }`, `agent` **không có labels**, chỉ có `metadata`. `agent.create.before` nhận `{ request: { config, env, metadata, workspaceId } }` và được đổi `metadata`. Vì vậy `slp run` truyền `--env SLP_*` và plugin chép vào `metadata.slp`.
- Gọi `paseo run` từ bên trong một agent Paseo (`PASEO_AGENT_ID` có giá trị) thì agent con bị gắn vào workspace của agent gọi và bỏ qua `--cwd`: luôn đi qua `slp run`, và bridge phải xóa biến session Paseo (giữ `PASEO_BIN`).

## 4. Bẫy môi trường đã gặp (Windows)

| Bẫy | Cách tránh |
|---|---|
| Lệnh gọi từ `cmd.exe`: dấu `"` trong đối số `rg`/`findstr`/`node -e`/`powershell -Command` bị tách sai | Viết script ra file (`.ps1`, `.mjs`) rồi chạy `-File` / `node file.mjs` |
| PowerShell 5.1 đọc `.ps1` không BOM theo mã ANSI, chữ tiếng Việt vỡ | Script tạm chỉ dùng ASCII, hoặc lưu UTF-8 có BOM (`slp.ps1` có BOM) |
| Biến PowerShell không phân biệt hoa thường: `$json` và switch `$Json` là một | Đặt tên khác (`$created`) |
| `git commit -F %TEMP%\commit-msg.txt` lấy nhầm file message của session khác | Đặt tên file message riêng cho từng repo/session; xem lại `git log -1` trước khi push |
| `.gitattributes` của toolkit: `*.ps1` CRLF, `*.sh/*.md/*.json` LF; công cụ sửa file có thể đổi line ending | Kiểm BOM/CRLF trước khi commit |
| Agent chạy trong sandbox (vd. Grok) có thể không thấy `C:\Program Files\Paseo` | Lead tự kiểm các sự thật về máy, ghi vào thiết kế |
| `bash` không nằm trong PATH | Git Bash: `C:\PROGRA~1\Git\bin\bash.exe`; chạy `bash file.sh`, không `bash -c "..."` từ cmd |

## 5. Quy trình đã dùng cho thiết kế

1. Lead đọc source itsaplan, runner, plugin, `slp.ps1`/`slp.sh`; gọi thử MCP trên instance (chỉ tool đọc).
2. Viết `itsaplan-bridge.md` v1, giao **Grok 4.7** review độc lập chỉ đọc bằng `slp run <project> <assignment.md> -Provider grok -Model grok-4.7`, đợi bằng `paseo wait`.
3. Vòng 1: 6 lỗi mức cao (thứ tự ghi state, heartbeat `null`, `paseo wait` trả sớm, cách tạo run, mention mặc định tắt, K9 sai). Sửa thành v2.
4. Vòng 2 (`paseo send` cùng agent): 5/6 đã sửa; lỗi mới `runTurn` chặn run reply khi run cũ còn giữ. Sửa thành v3 (run là một lượt, phiên giữ agent).
6. Rà lại v3 với hai báo cáo: còn ba chỗ hở (mục 8 "`git pull` lỗi thì giữ run" trái RESOLVE và `runTurn`; nút Stop không tới được phiên CHỜ; `canceled` chỉ vẽ ở WATCHING). Sửa thành v3.1: pull lỗi thì run `failed`, column Canceled có schedule `status` để đóng phiên CHỜ, bảng Stop cho mọi trạng thái.
5. Lead kiểm lại từng phát hiện trong source trước khi sửa; archive agent review sau khi xong.

Nguyên văn bài giao và báo cáo của cả hai vòng: [`itsaplan-reviews/`](itsaplan-reviews/README.md).

## 6. Trạng thái

Đã có trên `main`:
- Thiết kế `itsaplan-bridge.md` v3.1.
- `slp.ps1` / `slp.sh`: `-Json` / `--json` (một dòng JSON `agentId, name, role, project, cwd, reportPath, inboxDir, workspaceId, taskId, origin, provider, model`), `--env SLP_PROJECT/ROLE/NAME/TASK/ORIGIN/REPORT/HOME`.
- Plugin `bridge/paseo-plugin`: metadata từ env, sink `outbox` (mặc định), `worker`, `both`; test `node --test`.
- Worker: migration v2, sửa retry/route, CI (`.github/workflows/ci.yml`).
- `lead.md`: commit không ghi công AI.
- **Đã thử thật plugin** (2026-12-03, Windows, Paseo 0.18.1): `paseo plugin add bridge/paseo-plugin` → `slp-event-bridge running`. Agent Grok tạo bằng `slp.ps1 run … -TaskId PLUG-1 -Origin test:plugin -Json` (lần chạy thật đầu tiên của `-Json`, ra đúng một dòng JSON có `agentId`). Xong lượt, plugin ghi đúng một file `<SLP_HOME>/cloud/outbox/<event_id>.json` với `project`, `task_id`, `origin`, `report_path`, `turn_id`, `outcome: completed`; outbox theo `SLP_HOME` của `slp run` (thư mục tạm), không rơi vào `~/.slp`. Không có lỗi trong `events-failed.jsonl`. Kết luận: `--env` tới được `agent.create.before`, metadata tới được `agent.turn.after`.

- **Project điều phối trên cloud** (2026-12-03): `bridge/itsaplan/bootstrap.mjs` tạo `anionzo-ai.SLP` (tên Supervision): 8 column (Inbox, Ready, Queued, Running, In review, Blocked, Done, Canceled), 4 field (`knowns_ref`, `paseo_agent`, `candidate_sha`, `report_kind`), label `project:<tên>` cho mọi project, 85 issue mirror task `in-progress`/`in-review` của hub Knowns (tiêu đề bắt đầu bằng id Knowns, field `knowns_ref`), 7 doc ghim (cách làm việc, 3 vai trò, sổ project, thiết kế cầu nối, ghi chép này), toàn bộ doc của hub Knowns dưới "Knowns (kho điều phối)" giữ cây thư mục (45 doc, mỗi thư mục là một doc cha, tiêu đề có tiền tố thư mục, vd. `dyneq: Overview`), và `protocol.md` của mỗi project dưới "Protocol các project" (88 doc). Doc khớp theo `metadata.slpSource` (`knowns:<path>`, `protocol:<tên>`…), nên doc trùng tên không lẫn nhau. Chạy lại không tạo trùng; chỉ đọc `SLP_HOME`, không ghi gì ở máy.

  ```bash
  ITSAPLAN_URL=http://<instance>:3100 ITSAPLAN_API_KEY=<key> SLP_HOME=<kho-điều-phối> \
    node bridge/itsaplan/bootstrap.mjs --team <teamId> [--key SLP] [--name Supervision] [--status in-progress,in-review] [--dry-run]
  ```
  Chưa làm: task đã `done` không bị gỡ khỏi cloud khi chạy lại (tạm chuyển tay bằng MCP `update_issue`).

- **Mirror Knowns riêng của từng project** (2026-12-04): `bridge/itsaplan/mirror-project.mjs` — giống bootstrap nhưng cho một repo có `.knowns/` riêng, tạo một cloud project cho mỗi repo (8 column + 4 field giống nhau), mirror **mọi trạng thái** (`todo` → Ready, `in-progress` → Running, `in-review` → In review, `blocked` → Blocked, `done` → Done, `cancelled` → Canceled). Đã chạy cho 8 repo: `DAOTAO` (18 issue), `CTTSV` (86), `CONST` (24), `CSDL2` (0 task, 4 doc), `HYBCD` (24), `SHDK` (2), `PIVISA` (1), `CDDB` (986 task, 356 doc — project lớn nhất). Key `CSDL` đã bị team khác dùng nên cosodulieudungchung lấy `CSDL2`.

  ```bash
  ITSAPLAN_URL=https://<instance> ITSAPLAN_API_KEY=<key> \
    node bridge/itsaplan/mirror-project.mjs --team <teamId> --repo <đường-dẫn-repo> \
      --key DAOTAO --name daotao [--statuses todo,in-progress,...] [--concurrency 3] [--dry-run]
  ```

  Bẫy đã gặp khi mirror:
  - `knowns task list --json --status <s>` trả **`null`** (không phải `[]`) khi không có task nào ở status đó — phải `?? []`.
  - Server chịu tải kém ở concurrency 8: hàng loạt call trả response không có `result` (lỗi in ra là `undefined`). Concurrency 3 + retry backoff mũ (5 lần) thì sạch. Script mặc định retry cả response không đúng dạng, không chỉ lỗi mạng.
  - Repo báo "config needs migrating" (vd. pi-visage) vẫn đọc được task/doc bình thường.

Chưa làm:
1. **`bridge/itsaplan`** (P1–P2 trong thiết kế): claim, heartbeat, máy trạng thái run/phiên, khóa, outbox → cloud, `doctor`, service Windows/Linux, test.
2. **Cấu hình cloud còn lại** (mục 4 thiết kế): external agent theo máy (`delegationDelaySec = 0`, mention cho Lead), role không có quyền xóa, schedule `status` cho column Done/Canceled. Project, column, field, label đã có (bootstrap).
3. Rotate key god, cấp key riêng cho agent.
4. `slp.sh run --json` mới thử bằng `--dry-run` (Git Bash, paseo giả); chưa chạy thật trên Linux.

## 7. Bắt đầu lại ở máy/session khác

```bash
git clone https://github.com/anionzo/slp-toolkit && cd slp-toolkit
# đọc theo thứ tự
docs/slp/itsaplan-notes.md      # file này
docs/slp/itsaplan-bridge.md     # thiết kế v3.1
bridge/README.md                # plugin + worker
# kiểm nhanh
node --test bridge/paseo-plugin/test/plugin.test.ts
bash -n slp.sh
./slp.sh run <project> "<việc>" --dry-run --json          # Linux/macOS
.\slp.ps1 run <project> "<việc>" -DryRun -Json            # Windows
```

Muốn đọc source itsaplan để đối chiếu: `git clone https://github.com/anionzo/itsaplan` (các file đã dẫn trong bảng K của thiết kế).
