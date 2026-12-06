# Cài toolkit vào một hub SLP đã có (agent tự cài)

Dùng khi bạn đã có một **hub điều phối** (thư mục kiểu `Supervision`: `projects.json`, `projects/<tên>/`, có thể có bản `slp.ps1` / `slp/roles/` chép tay từ trước) và muốn hub đó dùng bộ công cụ này, cập nhật được bằng `git`, không còn bản fork. Không cài tay: **mở một agent (bất kỳ provider/model) ngay trong thư mục hub, dán prompt bên dưới**, agent tự dò và tự cài theo máy (Windows / Linux / macOS).

Nguyên tắc của bản cài:
- **Không gắn cứng model.** Không ghi `config.json` provider mặc định. Khi không ai cấu hình, `slp run` dùng đúng provider/model/thinking của **session đang gọi** (Supervisor/Lead) — xem `slp config` cột `Source = caller:<id>`. Muốn khác thì người dùng tự `slp use ...`.
- **Không đường dẫn cứng.** Hub chỉ giữ wrapper `slp.ps1` / `slp.sh` (mẫu ở `slp/templates/hub/`): `SLP_HOME` = thư mục hub, toolkit tìm ở `$SLP_TOOLKIT` → `<hub>/toolkit` (git submodule) → `<hub>/../slp-toolkit`; Paseo CLI tự dò (`PATH`, chỗ cài mặc định, hoặc `PASEO_BIN`).
- **Không phá luồng đang chạy.** Không xóa file vai trò cũ khi còn agent đang chạy trỏ vào nó; không commit thay đổi của session khác.

## Prompt để dán vào agent (mở agent ở thư mục gốc của hub)

Thay `<MCP_URL>` bằng địa chỉ MCP Itsaplan của bạn (bỏ cả bước 8 nếu không dùng).

```text
Bạn đang ở thư mục gốc của một hub SLP (kho điều phối: projects.json, projects/<tên>/...). Nhiệm vụ: cài bộ công cụ SLP (https://github.com/anionzo/slp-toolkit) vào hub này theo đúng tài liệu toolkit/docs/slp/cai-vao-hub.md, tự thích ứng theo hệ điều hành và provider của chính bạn. Viết báo cáo bằng tiếng Việt. Không gắn cứng model hay đường dẫn tuyệt đối vào file nào của hub.

0. Nhận diện: hệ điều hành; thư mục hub (pwd); `git status --short` và `git log --oneline -3` của hub; Paseo CLI (paseo --version); session của bạn: `paseo inspect $PASEO_AGENT_ID` (provider/model). Nếu không thấy projects.json hoặc projects/ thì DỪNG và hỏi người dùng.
1. An toàn trước khi đụng gì:
   - `paseo ls -g` lọc theo các project trong projects.json: ghi lại agent đang running/idle của hub. Không stop/archive/send cho agent nào trừ khi người dùng bảo.
   - Nếu `.git/index.lock` tồn tại: kiểm có tiến trình git nào đang chạy không và file có từ bao giờ; báo người dùng, CHỈ xóa khi người dùng đồng ý.
   - Chỉ commit đúng các file bạn tạo/sửa trong việc này (`git commit -- <đường dẫn>`), không đụng thay đổi dở của session khác.
2. Kiểm kê bản cũ trong hub: slp.ps1 / slp.sh / slp/roles / slp/templates / slp/start.ps1 / slp/stop.ps1 (nếu có). Lưu thay đổi chưa commit của các file đó thành patch trong `slp-legacy/<yyyyMMdd>-uncommitted.patch`. So với toolkit (sau bước 3) và liệt kê điểm RIÊNG của hub (luật, đường dẫn, prompt). Điểm nào là luật chung thì ghi vào báo cáo để đưa lên toolkit; điểm riêng của project thì chuyển vào projects/<tên>/protocol.md. Không tự bỏ luật nào; chưa rõ thì hỏi.
3. Thêm toolkit: `git submodule add https://github.com/anionzo/slp-toolkit.git toolkit` (đã có thì `git submodule update --init --remote toolkit`). Trên máy không có quyền git submodule thì clone vào `../slp-toolkit` và ghi rõ trong báo cáo.
4. Wrapper: chép `toolkit/slp/templates/hub/slp.ps1` và `toolkit/slp/templates/hub/slp.sh` ra gốc hub (thay bản cũ; bản cũ giữ trong slp-legacy/). Trên Linux/macOS: chmod +x slp.sh.
5. Cấu hình: KHÔNG tạo config.json chọn provider. Chạy `slp config` và xác nhận Source = caller:<id của bạn> khi gọi từ trong Paseo. Chỉ `slp use ...` nếu người dùng yêu cầu.
6. `.gitignore` của hub thêm: `cloud/`, `events-*.jsonl`, `watch.log`, `watch-state.json`, `slp-legacy/*.patch` (nếu người dùng không muốn commit patch).
6b. Danh tính hub: `slp hub register -Name <tên-ngắn-của-hub>` (Linux/macOS: --name) để ghi hub.json (máy, đường dẫn, bản toolkit, session của bạn đã cài). Chạy lại sau mỗi lần cập nhật toolkit. Không xóa projects/*/sessions.jsonl: đó là nhật ký "session nào tạo agent nào".
7. Đăng ký Supervisor: với mỗi project hub đang giám sát (hỏi người dùng nếu không rõ), `slp session <tên> add -Role supervisor -Name <tên-ngắn>` (Linux/macOS: --role/--name). Từ đây mọi Peer do `slp run` tạo sẽ tự `paseo send` báo xong cho Lead (session gọi) và Supervisor này.
8. MCP Itsaplan (tùy chọn): thử `POST <MCP_URL>` với body JSON-RPC `initialize` không kèm key.
   - 401/403 = server đang chạy, cần key: hỏi người dùng key, lưu vào biến môi trường `ITSAPLAN_API_KEY` (không ghi key vào file trong repo), cấu hình MCP cho đúng client của bạn với URL `<MCP_URL>?tools=catalog` và header `Authorization: Bearer ${ITSAPLAN_API_KEY}`; thử `list_projects`.
   - Sổ đăng ký hub/session: hỏi người dùng teamId, tạo `cloud.json` ở gốc hub `{ "url": "<gốc của MCP_URL, bỏ /mcp>", "teamId": <id>, "registryKeyEnv": "ITSAPLAN_API_KEY", "sendPaths": true }` (không ghi key), chạy `node toolkit/bridge/itsaplan/slp-cloud.mjs sync --once` và xác nhận accepted > 0, rejected = 0; từ đó `slp watch` theo lịch tự đồng bộ.
   - Không kết nối được / 5xx / DNS lỗi: hỏi người dùng (hoặc session đang phát triển Itsaplan) đã deploy chưa; nếu chưa thì chạy Itsaplan local theo README của repo anionzo/itsaplan và dùng `http://localhost:3100/mcp?tools=catalog`.
9. Watchdog (không tốn token): Windows `slp watch -Install -Every 15`; Linux/macOS `./slp.sh watch --install --every 15` (cần python3; muốn systemd/launchd thì làm theo toolkit/docs/slp/README.md mục 5d). Chạy `slp watch` một lần và dán kết quả.
10. Tài liệu của hub (CLAUDE.md / AGENTS.md / README.md): thay đường dẫn tuyệt đối bằng đường dẫn tương đối (`./slp.ps1`, `./slp.sh`, `toolkit/docs/slp/README.md`, `toolkit/slp/roles/`), ghi lệnh mới (session, watch, use/config) và nguyên tắc "model mặc định = theo session gọi".
11. Kiểm chứng: `slp ls`; `slp session <một project>`; `slp run <một project> "kiểm tra cài đặt" -DryRun` (Linux/macOS: --dry-run) phải thấy prompt có "notify each of [lead <id>, supervisor <id>]" và source=caller; `slp watch`.
12. Bản cũ slp/roles, slp/templates, slp/start.ps1, slp/stop.ps1: CHỈ `git rm` khi bước 1 cho thấy không còn agent running/idle nào được tạo bằng bản cũ; còn thì để nguyên và ghi vào báo cáo "xóa sau".
13. Commit đúng các file của việc này với message không có dòng ghi công AI; không push nếu người dùng chưa bảo. Báo cáo: đã làm gì, điểm riêng của hub tìm được ở bước 2, trạng thái MCP, lịch watchdog, việc còn chờ người dùng.
```

## Sau khi cài
- Cập nhật toolkit cho hub: `git submodule update --remote toolkit`, rồi commit con trỏ submodule.
- Kiểm tra nhanh: `slp config` (nguồn provider), `slp watch` (agent chờ Lead), `slp session <tên>` (sổ session).
- Gỡ lịch watchdog: `slp watch -Uninstall` / `./slp.sh watch --uninstall`.
