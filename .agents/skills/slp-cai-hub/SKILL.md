---
name: slp-cai-hub
description: Install or update the SLP toolkit (anionzo/slp-toolkit) inside an existing SLP hub — a coordination folder such as Supervision with projects.json and projects/<name>/ — without hardcoded models or absolute paths and without breaking agents that are running. Covers inventory of a hand-copied legacy slp.ps1/roles, git submodule + hub wrapper, hub identity (hub.json), Supervisor registration, Itsaplan MCP and registry sync, the token-free watchdog, and verification. Use when asked to set up, install, migrate or update SLP in a hub; not for ordinary slp run / review work.
compatibility: Any provider running on Paseo, Windows (PowerShell 5.1+), Linux or macOS (bash + python3 for watch). Requires git; node >= 20 only for the optional Itsaplan registry sync.
metadata:
  author: anionzo
  version: "1.0"
---

# Cài / cập nhật SLP toolkit vào một hub

Viết báo cáo bằng **tiếng Việt**. Không gắn cứng model hay đường dẫn tuyệt đối vào file nào của hub. Lệnh dưới đây ghi dạng `slp <lệnh>`: Windows là `./slp.ps1 <lệnh> -Cờ`, Linux/macOS là `./slp.sh <lệnh> --cờ`.

Nguyên tắc:
- **Không gắn cứng model.** Không tạo `config.json` chọn provider; khi không ai cấu hình, `slp run` dùng provider/model/thinking của **session đang gọi** (`slp config` hiện `Source = caller:<id>`). Chỉ `slp use ...` khi người dùng yêu cầu.
- **Không đường dẫn cứng.** Hub chỉ giữ wrapper `slp.ps1` / `slp.sh` (mẫu `toolkit/slp/templates/hub/`): `SLP_HOME` = thư mục hub; toolkit tìm ở `$SLP_TOOLKIT` → `<hub>/toolkit` → `<hub>/../slp-toolkit`; Paseo CLI tự dò.
- **Không phá luồng đang chạy.** Không stop/archive/send agent nào, không xóa file vai trò cũ khi còn agent dùng nó, không commit thay đổi của session khác. Hỏi người dùng trước khi xóa bất cứ thứ gì.

## Các bước

0. **Nhận diện:** hệ điều hành; thư mục hub (pwd); `git status --short`, `git log --oneline -3`; `paseo --version`; session của bạn: `paseo inspect $PASEO_AGENT_ID`. Không có `projects.json` hoặc `projects/` thì DỪNG và hỏi.
1. **An toàn:**
   - `paseo ls -g`, lọc theo các project trong `projects.json`: ghi lại agent running/idle của hub.
   - Có `.git/index.lock`: kiểm có tiến trình git nào chạy không và file có từ bao giờ; báo người dùng, chỉ xóa khi được đồng ý.
   - Chỉ commit đúng file của việc này (`git commit -- <đường dẫn>`).
2. **Kiểm kê bản cũ:** `slp.ps1` / `slp.sh` / `slp/roles` / `slp/templates` / `slp/start.ps1` / `slp/stop.ps1` nếu có. Lưu thay đổi chưa commit của chúng vào `slp-legacy/<yyyyMMdd>-uncommitted.patch`. So với toolkit (sau bước 3), liệt kê điểm RIÊNG của hub: luật chung → ghi vào báo cáo để đưa lên toolkit; luật của một project → `projects/<tên>/protocol.md`. Không tự bỏ luật nào.
3. **Toolkit:** `git submodule add https://github.com/anionzo/slp-toolkit.git toolkit` (đã có: `git submodule update --init --remote toolkit`). Không dùng được submodule thì clone vào `../slp-toolkit` và ghi rõ.
4. **Wrapper:** chép `toolkit/slp/templates/hub/slp.ps1` và `slp.sh` ra gốc hub (bản cũ vào `slp-legacy/`); Linux/macOS `chmod +x slp.sh`.
5. **Cấu hình:** `slp config` → xác nhận `Source = caller:<id của bạn>`.
6. **.gitignore** của hub thêm `cloud/`, `events-*.jsonl`, `watch.log`, `watch-state.json` (và `slp-legacy/*.patch` nếu người dùng không muốn commit patch).
7. **Danh tính hub:** `slp hub register -Name <tên-ngắn>` ghi `hub.json`. Chạy lại sau mỗi lần cập nhật toolkit. Không xóa `projects/*/sessions.jsonl` (nhật ký session nào tạo agent nào).
8. **Supervisor:** với mỗi project hub giám sát (hỏi nếu không rõ): `slp session <tên> add -Role supervisor -Name <tên-ngắn>`. Từ đó Peer do `slp run` tạo tự `paseo send` báo xong cho Lead và Supervisor.
9. **Itsaplan (tùy chọn, hỏi người dùng địa chỉ instance):** `POST <url>/mcp` body JSON-RPC `initialize` không key.
   - 401/403 = đang chạy. Hỏi key, để trong biến môi trường `ITSAPLAN_API_KEY` (không ghi vào file repo). MCP cho client của bạn: `<url>/mcp?tools=catalog`, header `Authorization: Bearer ${ITSAPLAN_API_KEY}`; thử `list_projects`.
   - Sổ đăng ký hub/session: hỏi teamId; tạo `cloud.json` ở gốc hub `{ "url": "<url>", "teamId": <id>, "registryKeyEnv": "ITSAPLAN_API_KEY", "sendPaths": true }`; chạy `node toolkit/bridge/itsaplan/slp-cloud.mjs sync --once` → accepted > 0, rejected = 0. Key cần quyền `slp_registry: edit`; mỗi máy một key.
   - Không kết nối được: hỏi người dùng đã deploy chưa; chưa thì chạy Itsaplan local theo README của `anionzo/itsaplan` (`http://localhost:3100`).
10. **Watchdog:** Windows `slp watch -Install -Every 15`; Linux/macOS `./slp.sh watch --install --every 15` (systemd/launchd: `toolkit/docs/slp/README.md` mục 5d). Chạy `slp watch` một lần, dán kết quả.
11. **Tài liệu hub** (CLAUDE.md / AGENTS.md / README.md): đường dẫn tương đối (`./slp.ps1`, `toolkit/docs/slp/README.md`, `toolkit/slp/roles/`), lệnh mới (session, watch, hub, use/config), nguyên tắc "model mặc định = theo session gọi".
12. **Kiểm chứng:** `slp ls`; `slp session <project>`; `slp run <project> "kiểm tra cài đặt" -DryRun` phải có `notify each of [lead <id>, supervisor <id>]` và `source=caller`; `slp watch`; `slp hub`.
13. **Bản cũ** `slp/roles`, `slp/templates`, `slp/start.ps1`, `slp/stop.ps1`: chỉ `git rm` khi bước 1 cho thấy không còn agent running/idle tạo bằng bản cũ; còn thì ghi "xóa sau".
14. **Commit** đúng các file của việc này, message không có dòng ghi công AI; không push khi chưa được bảo. **Báo cáo:** đã làm gì, điểm riêng của hub (bước 2), trạng thái Itsaplan, lịch watchdog, việc chờ người dùng.

## Cập nhật về sau
- `git submodule update --remote toolkit`, commit con trỏ submodule, rồi `slp hub register` (cập nhật bản toolkit trong hub.json).
- Kiểm nhanh: `slp config`, `slp watch`, `slp session <tên>`, `node toolkit/bridge/itsaplan/slp-cloud.mjs status`.
- Gỡ lịch: `slp watch -Uninstall` / `./slp.sh watch --uninstall`.
