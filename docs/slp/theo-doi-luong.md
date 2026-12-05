# Theo dõi toàn luồng SLP (thiết kế dự kiến, CHƯA triển khai)

Trạng thái: ghi chép nghiên cứu ngày 2026-12-05. Phần đã có thật: `slp session` (sổ session), peer tự `paseo send` báo xong, `slp watch` (watchdog không tốn token). Tài liệu này là hướng cho bước sau: một chỗ nhìn được **toàn bộ luồng đang chạy ra sao, đã chạy ra sao, kẹt ở đâu**.

## 1. Câu hỏi công cụ phải trả lời trong vài giây
1. Project nào đang có việc? Ai là Lead, ai là Supervisor, Peer nào đang chạy / đã xong / kẹt?
2. Mỗi Peer: giao lúc nào, bài giao việc nào, worktree/nhánh nào, report loại gì (`RESULT`/`BLOCKED`…), candidate SHA nào?
3. Lead đã nhặt report chưa? Nếu chưa thì đã bao lâu, watchdog đã nhắc mấy lần?
4. Lead còn bao nhiêu context (theo ngưỡng trong `lead.md`)?
5. Dòng thời gian một đợt việc (wave): giao → chạy → báo → review → tích hợp, mỗi bước mất bao lâu.

## 2. Nguồn dữ liệu đã kiểm chứng trên máy thật (Paseo 0.19.1)
| Nguồn | Cho biết | Ghi chú |
|---|---|---|
| `paseo ls -g -a --json` | id, name, provider/model, status (`running`/`idle`/`closed`), `createdAt`/`updatedAt`/`archivedAt`, `labels` (có `slp-*` và `paseo.parent-agent-id`), cwd | Dựng được **cây cha → con** (Supervisor → Lead → Peer). ~1500 agent vẫn đọc nhanh |
| `paseo inspect <id> --json` | `ParentAgentId`, `Mode`, `PendingPermissions`, `LastUsage` | Biết agent có đang treo chờ xin quyền không |
| `paseo logs <id> --json [--tail n]` | timeline: tool call, text, lỗi, `[Message received]` | Không có timestamp trên từng item: chỉ dùng để xem chi tiết, không làm dòng thời gian |
| `~/.paseo/*daemon.log` (JSON lines) | `Created agent`, `Collected idle agent runtime`, `Agent resumed from persistence`, `Shutdown requested` + `time` | Nguồn duy nhất cho **thời điểm** agent bị thu hồi/đóng; định dạng log khác nhau giữa 0.18 (epoch ms) và 0.19 (ISO) |
| `<SLP_HOME>/projects/<p>/agents.md` | sổ session: ai, vai trò, task, trạng thái do Lead ghi | Lead ghi trạng thái bằng chữ tự do (vd. "RESULT 4a7d98ea, đã archive") |
| `inbox/*-report.md`, `task-*.md`, `handoff-*.md`, `msg-*.md` | nội dung từng bước; mtime = thời điểm | Dòng `Loại:` ở đầu report cho biết kết quả |
| Outbox plugin `<SLP_HOME>/cloud/outbox/*.json` | mỗi lượt kết thúc 1 sự kiện: project, role, name, task, outcome, error, ts | Chỉ có khi agent được tạo bằng toolkit (`--env SLP_*`); hub đang dùng slp.ps1 cũ thì trống |
| `<SLP_HOME>/watch-state.json`, `watch.log` | các lần watchdog phát hiện / nhắc | Có từ `slp watch` |
| git của repo / worktree | HEAD, nhánh `refactor/*`, file chưa commit | Đã có mẫu trong `Supervision\theo-doi-csdldc.ps1` (viết cứng cho 1 project) |

## 3. Mô hình dữ liệu đề xuất
Gộp mọi nguồn vào **một dòng sự kiện chuẩn** (JSON lines, `<SLP_HOME>/events.jsonl`), mỗi dòng:
`{ts, project, agentId, parentId, role, name, kind, detail}` với `kind` ∈ `created | turn_ended | report_written | message_sent | collected_idle | resumed | archived | nudged | stuck`.
- `created`/`collected_idle`/`resumed`: đọc từ daemon log (con trỏ theo byte offset để không đọc lại).
- `turn_ended`: từ outbox plugin.
- `report_written`: mtime của report + dòng `Loại:`.
- `nudged`/`stuck`: từ `slp watch`.
Từ dòng sự kiện tính ra trạng thái hiện tại của từng agent và từng wave (một wave = cặp writer + reviewer cùng task/nhánh).

## 4. Các mức giao diện (làm dần)
1. **`slp watch --live`** (TUI trong terminal, PowerShell + bash): làm mới mỗi 15 s, cây Supervisor → Lead → Peer, cột trạng thái / phút từ lần cập nhật / report cuối / cảnh báo. Thay `theo-doi-csdldc.ps1` bằng bản dùng chung cho mọi project.
2. **`slp trace <project> [--since 24h]`**: in dòng thời gian từ `events.jsonl` (giao → xong → nhặt), đánh dấu khoảng hở > N phút.
3. **Trang HTML tĩnh** `<SLP_HOME>/dashboard.html` sinh mỗi lần `watch` chạy: không cần server, mở trên trình duyệt; có thể đẩy lên cloud qua cầu nối Itsaplan đã có (`bridge/itsaplan`) để xem từ điện thoại.
4. (Tùy chọn) Plugin Paseo ghi thẳng `events.jsonl` ở `agent.create.before` / `agent.turn.after`, bỏ bước đọc daemon log.

## 5. Quy tắc cảnh báo (đã có 2 quy tắc đầu trong `slp watch`)
- Peer xong (có report mới) mà Lead không hoạt động sau đó quá `Grace` phút → **CHỜ LEAD**, nhắc Lead + Supervisor.
- Agent `running` > 90 phút không cập nhật → **KẸT?**
- Agent `PendingPermissions` khác rỗng → **CHỜ QUYỀN** (Paseo sẽ treo tới khi có người bấm).
- Lead vượt ngưỡng context của model (`lead.md`) → **CẦN THAY LEAD** (cần nguồn đo context: `LastUsage` hoặc log provider).
- Bài giao việc mới không có lệnh báo xong (với hub chưa cài toolkit) → **THIẾU ĐÁNH THỨC** (chính lỗi ngày 04/12).

## 6. Linux / macOS
- Toàn bộ nguồn ở mục 2 giống hệt trên Linux/macOS (`~/.paseo`, `paseo ... --json`). Lịch chạy: cron (`./slp.sh watch --install`), systemd user timer (+ `loginctl enable-linger` nếu máy không đăng nhập), launchd trên macOS. Máy sleep thì không lịch nào chạy; Windows có `StartWhenAvailable` chạy bù, Linux/macOS cần `anacron` hoặc giữ máy thức.
- Bản bash dùng `python3` cho phần JSON/thời gian; macOS không có sẵn python3 thì dùng `pwsh ./slp.ps1 watch` hoặc cài Command Line Tools.

## 7. Thứ tự đề xuất khi triển khai
1. `events.jsonl` + đọc daemon log có con trỏ.
2. `slp watch --live` (thay script riêng của từng project).
3. `slp trace`.
4. Dashboard HTML (+ đẩy cloud nếu cần xem từ xa).
