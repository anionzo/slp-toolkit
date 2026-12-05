# Kế hoạch cho Itsaplan: sổ đăng ký hub SLP và dòng dõi session

Gửi cho nhóm phát triển [`anionzo/itsaplan`](https://github.com/anionzo/itsaplan) (instance đang chạy: bản deploy từ repo này). Ngày 2026-12-05.

## 1. Vấn đề

SLP chạy agent trên Paseo ở nhiều máy, mỗi máy có một hoặc nhiều **hub** (kho điều phối, vd. `Supervision`). Hiện thông tin "hub nào ở máy nào, cài bản toolkit nào, session nào tạo agent nào, agent đó làm task gì, giờ ở trạng thái nào" chỉ nằm ở máy:

| Nơi lưu | Có gì | Hạn chế |
|---|---|---|
| `<hub>/hub.json` (`slp hub register`) | hubId, tên, máy, OS, đường dẫn, toolkit remote/commit, ai cài, lúc nào, danh sách project | chỉ ở máy đó |
| `<hub>/projects/<p>/sessions.jsonl` | một dòng mỗi sự kiện: `created` (agent mới, có `parentId` = session đã gọi `slp run`), `registered`, `status` | chỉ ở máy đó, không tìm xuyên hub |
| `<hub>/projects/<p>/agents.md` | sổ cho người đọc | chữ tự do |
| DB của daemon Paseo (`labels["paseo.parent-agent-id"]`) | cây cha → con | chỉ máy đó, mất khi cài lại Paseo |

Cần **một nơi trung tâm** để: liệt kê mọi hub đã triển khai; xem cây Supervisor → Lead → Peer của từng project; tìm lại session cũ (theo tên, task, id) để mở lại (`paseo send <id>` / `paseo agent open <id>`) trên đúng máy.

## 2. Dữ liệu phía máy gửi lên (đã có trong toolkit)

`hub.json`:
```json
{ "hubId": "uuid", "name": "supervision", "host": "HUIT-ANIONZO", "os": "windows",
  "path": "D:\\CODE\\Supervision", "toolkitRemote": "https://github.com/anionzo/slp-toolkit.git",
  "toolkitCommit": "2f0b19f", "installedAt": "ISO", "installedByAgent": "paseo-agent-id",
  "installedByProvider": "devin/swe-2-1-medium", "updatedAt": "ISO", "updatedByAgent": "id",
  "projects": ["cosodulieudungchung", "dyneq"] }
```
Một dòng `sessions.jsonl` (mọi trường là chuỗi; trường không có thì vắng mặt):
```json
{ "ts": "ISO", "hubId": "uuid", "host": "...", "project": "cosodulieudungchung", "by": "agent gọi lệnh",
  "event": "created|registered|status", "agentId": "uuid", "parentId": "uuid", "name": "peer-1204-210931",
  "role": "lead|peer|supervisor", "provider": "devin", "model": "swe-2-1-medium", "thinking": "medium",
  "task": "knowns:XXXX | projects/.../task-x.md", "report": "đường dẫn report", "cwd": "repo", "status": "chữ tự do" }
```

## 3. Đề xuất thay đổi trong Itsaplan

### 3.1 Schema (Drizzle, `packages/db/src/schema/app.ts` + migration)
- `slp_hubs`: `id` (uuid = hubId từ máy), `workspace_id`, `name`, `host`, `os`, `path`, `toolkit_remote`, `toolkit_commit`, `installed_at`, `installed_by_agent`, `installed_by_provider`, `projects` (text[]), `last_seen_at`, `created_at`, `updated_at`. Khóa duy nhất `(workspace_id, id)`.
- `slp_sessions`: `hub_id` (FK), `agent_id` (Paseo id), `workspace_id`, `project_key`, `role`, `name`, `provider`, `model`, `thinking`, `parent_agent_id` (nullable), `task_ref`, `report_path`, `cwd`, `status_text` (chữ tự do), `state` (enum: `running|idle|closed|archived|handed_off|unknown`, suy từ status_text + sự kiện), `issue_id` (nullable, liên kết issue Itsaplan), `run_id` (nullable, liên kết agent-run), `created_at`, `last_event_at`, `archived_at`. Khóa duy nhất `(hub_id, agent_id)`; index `(workspace_id, project_key)`, `(parent_agent_id)`, `name`.
- `slp_session_events` (append-only): `id`, `hub_id`, `agent_id`, `kind`, `payload` (jsonb nguyên dòng), `ts`, `dedup_key` = sha256(`hubId|agentId|event|ts|status`) **unique** để gửi lại không nhân đôi.

### 3.2 REST (module mới `apps/api/src/modules/slp`, xác thực `x-api-key` / Bearer của external agent, ví dụ `slp-sync-<máy>`)
| Route | Việc |
|---|---|
| `PUT /slp/hubs/:hubId` | upsert từ `hub.json`, cập nhật `last_seen_at` |
| `POST /slp/hubs/:hubId/events` | nhận lô ≤ 500 dòng `sessions.jsonl`; ghi `slp_session_events` (bỏ trùng theo `dedup_key`), upsert `slp_sessions`; trả `{accepted, duplicates, rejected:[{line, reason}]}` |
| `GET /slp/hubs` · `GET /slp/hubs/:hubId` | danh sách / chi tiết hub, kèm số session theo state |
| `GET /slp/sessions?hub=&project=&role=&state=&q=` | tìm session (q: id/tiền tố id/tên/task) |
| `GET /slp/sessions/:agentId/tree` | tổ tiên + con cháu (theo `parent_agent_id`, trong cùng workspace) |

Quyền: thêm `slp_registry: read/write` vào role (hoặc tái dùng `ai_agents`), key của máy chỉ cần write cho hub của nó; không có quyền xóa.

### 3.3 MCP (thêm vào `apps/api/src/mcp`, lộ qua `discover` + `execute_read`; giữ `?tools=catalog` gọn)
`slp_list_hubs`, `slp_list_sessions`, `slp_session_tree`, `slp_find_session`. Chỉ đọc. Ghi chỉ qua REST.

### 3.4 Web (`apps/web`)
Trang Workspace → **SLP**: bảng hub (máy, OS, toolkit commit, lần thấy cuối, lệch bản toolkit); chọn project → cây Supervisor → Lead → Peer với state, provider/model, task, report, giờ; nút "chép lệnh mở lại" (`paseo send <id> --prompt-file …` / `paseo agent open <id>`) kèm tên máy; liên kết sang issue khi `task_ref` khớp field `knowns_ref` của issue.

### 3.5 Liên kết với phần đã có
- Bridge Itsaplan (`slp-toolkit/bridge/itsaplan`) khi chạy `slp run` cho một agent-run thì đẩy kèm `run_id` → `slp_sessions.run_id`.
- Field `paseo_agent` trên issue (đã có trong thiết kế bridge) trỏ sang `slp_sessions`.

## 4. Phía toolkit (bên mình làm sau khi API có)
`slp-cloud sync` (trong `bridge/itsaplan`): đọc `hub.json` + các dòng mới của mọi `projects/*/sessions.jsonl` (con trỏ byte ở `<SLP_HOME>/cloud/sync-cursor.json`), gọi `PUT /slp/hubs/:id` rồi `POST …/events`, chạy cùng lịch `slp watch`. Không gửi key/secret; `path`/`cwd` có cờ tắt (`cloud.json: "sendPaths": false`).

## 5. Tiêu chí nghiệm thu
1. Gửi lại cùng một lô sự kiện 2 lần: `duplicates` = số dòng, không đổi dữ liệu.
2. Sự kiện `created` có `parentId` dựng đúng cây 3 tầng (Supervisor → Lead → Peer); `tree` trả đủ tổ tiên và con cháu.
3. Hai hub khác máy cùng tên project không lẫn dữ liệu (khóa theo `hub_id`).
4. Key của máy A không ghi được vào hub của máy B.
5. `slp_find_session` tìm được theo tiền tố id 7 ký tự, theo tên `peer-1204-210931` và theo `task_ref`.
6. Dòng thiếu `agentId`/`event` bị từ chối từng dòng, không làm hỏng cả lô.
7. Test: unit cho dedup + suy `state`; integration REST với Postgres; MCP tool trả JSON đúng schema.

## 6. Trước khi có API (không cần sửa Itsaplan)
Có thể tạm mirror bằng tính năng có sẵn: mỗi hub một document `SLP hub <name>` (bảng session) cập nhật qua tool `document` của MCP. Chỉ để xem; không tìm/cây được như mục 3.
