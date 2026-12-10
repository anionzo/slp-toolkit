# AGENTS.md — Hướng dẫn chung cho AI Agent

Kho `slp-toolkit` là bộ khuôn công khai, dùng được trên **Windows, macOS và Linux** với nhiều AI coding agent (Antigravity `agy`, Claude Code, OpenAI Codex, OpenCode, Pi, Grok, Cursor, GitHub Copilot…):

1. **Bộ công cụ SLP (Supervisor – Lead – Peer)** trên Paseo (`slp.ps1` cho Windows/pwsh, `slp.sh` cho macOS/Linux, `slp/roles/`, `slp/templates/`).
2. **6 Skill chuẩn mở đa nền tảng** tại `.agents/skills/`:
   - `hoc-thuat-viet-trinh-bay`: văn phong, dịch thuật, trích dẫn, trình bày Word/LaTeX.
   - `hoc-thuat-nghien-cuu`: tìm & kiểm nguồn, tổng quan/SLR, đề cương, thực nghiệm, bài báo, phản biện, bảo vệ, đạo đức AI.
   - `ky-thuat-thiet-ke-kiem-chung`: Foundational Thinking, Statecharts & Invariant Verification cho task kỹ thuật `Rigour: high` (lấy cảm hứng từ `backnotprop/pstack`).
   - `slp-handoff`: bàn giao ngữ cảnh giữa các session — khi nào handoff, context lưu ở đâu, khuôn file và checklist khôi phục. `slp run` tự trỏ skill này trong prompt agent mới.
   - `slp-cai-hub`: cài / cập nhật toolkit vào một hub đã có (Supervision…) không gắn cứng model hay đường dẫn, không phá agent đang chạy.
   - `slp-visual-qa`: chụp và tự kiểm ảnh màn hình thật cho review UI trên server/headless; không coi code hay test xanh là đủ bằng chứng thẩm mỹ.

## Quy tắc cốt lõi khi vận hành SLP (Lead / Nhạc trưởng)
- **Model mặc định = theo session gọi**: không ai cấu hình thì `slp run` dùng provider/model/thinking của chính session Supervisor/Lead đang gọi; không ghi cứng model vào bài giao việc hay script. Cài vào hub đã có: dán prompt trong `docs/slp/cai-vao-hub.md` cho agent tự cài.
- **Không khóa cứng một provider**: Luôn tôn trọng lựa chọn provider/model của người dùng. Khi người dùng đổi nhà cung cấp cho 1 vai trò, toàn bộ vai trò, hoặc riêng 1 project (vd. *"Peer chạy agy, Supervisor chạy claude, project kia chạy codex"*), cập nhật ngay bằng `slp use` (`./slp.ps1 use ...` hoặc `./slp.sh use ...`) để các lần `run` sau tự áp dụng. Kiểm tra provider hiện có bằng `slp providers` và `slp config [project]`.
- **Quản lý `inbox` & tương thích sandbox**: Mặc định `inboxMode = home` (`<SLP_HOME>/projects/<tên>/inbox/`); với provider chạy sandbox như Codex, dùng `inboxMode = local` (`<repo>/.slp/inbox/`, tự thêm `.slp/` vào `.git/info/exclude`). Cất gọn báo cáo cũ bằng `slp inbox <project> -Archive` (`--archive`) sau khi nghiệm thu hoặc trước khi `paseo send` lượt mới.
- **Task rủi ro cao (`-Rigour high` / `--rigour high`)**: Với concurrency, state machine, webhook/retry, auth/billing hoặc thiết kế mù, chốt cấu trúc dữ liệu, statechart và invariants trước khi chia việc; không dùng cho CRUD/UI đơn giản.
- **Dữ liệu tách khỏi bộ công cụ**: Dữ liệu điều phối (`projects.json`, `config.json`, `projects/<tên>/`) lưu ở thư mục chỉ định bởi `SLP_HOME` (mặc định `~/.slp`), không ghi vào repo bộ công cụ này.
- **Một workspace Paseo / project**: Luôn gọi `slp run <project> ...` (không gọi `paseo run` trực tiếp từ bên trong agent Paseo vì sẽ bỏ qua `--cwd`). Mặc định agent chạy thẳng trong repo project; chỉ bật `-Worktree` / `--worktree` khi người dùng yêu cầu.
- **Một Peer ghi code mỗi lúc**: Không xóa Peer sau khi xong — dùng `paseo archive <id>` để giữ ngữ cảnh và gọi lại bằng `paseo send` khi cần.
- **Sổ session theo project**: Mọi session làm việc cho project được ghi ở `<SLP_HOME>/projects/<tên>/agents.md` (`slp run` tự ghi agent mới và session gọi lệnh). Lead tự đăng ký khi bắt đầu bằng `slp session <tên> add -Role lead -Name <tên>`, đổi trạng thái bằng `slp session <tên> set <id|tên> -Status archived|handed-off`, xem lại để đọc tiếp / mở lại bằng `slp session <tên>`.
- **Đánh thức bằng tin nhắn, `paseo wait` làm dự phòng**: `slp run` đưa ID của session gọi lệnh (Lead) và Supervisor đang hoạt động (theo `agents.md`) vào prompt; Peer xong việc phải `paseo send` báo cho họ, kèm tên file báo cáo. Lead vẫn chạy nền `paseo wait <id>` sau mỗi `run`/`paseo send` để dự phòng, không poll, rồi đọc báo cáo tại `<SLP_HOME>/projects/<tên>/inbox/<agent>-report.md`. **Tuyệt đối không chạy `paseo wait` foreground trong shell của lượt làm việc**: lệnh này chặn tới khi peer xong, khóa cứng cả lượt — tin nhắn steering không đọc được, agent trông vẫn "running" nhưng thực chất đã kẹt. Phải chạy nền hẳn (`run_in_background` hoặc `nohup ... &`).
- **Biết hub nào ở đâu, session nào tạo agent nào**: `slp hub register` ghi `hub.json` (máy, đường dẫn, bản toolkit, ai cài); mỗi `run`/`session add`/`session set` ghi một dòng vào `projects/<tên>/sessions.jsonl` (có `parentId`). Đừng xóa hai file này.
- **Watchdog cho hub chạy qua đêm**: `slp watch -Install` (Windows) / `./slp.sh watch --install` (cron) chạy `watch -Nudge` định kỳ, không tốn token: thấy agent đã xong mà Lead chưa nhặt thì `paseo send` nhắc Lead + Supervisor.
- **Bài giao việc quyết chỗ làm**: Mặc định agent làm thẳng trong repo; nếu bài giao việc ghi rõ một worktree/nhánh có sẵn (dòng `Scope · Work in`) thì Peer chỉ làm ở đó, bài giao việc đè mọi chỉ dẫn chung về thư mục làm việc.
- **Knowns (nếu project có `.knowns/`)**: Lấy docs, task, decision, memory trực tiếp từ Knowns (`knowns ... --plain`). Không tạo bản trùng, không tự chạy `knowns init` hay `knowns migrate`.
- **Cổng duyệt của người dùng**: Dừng hỏi người dùng trước khi sửa contract, merge vào nhánh chính, xóa dữ liệu, deploy hoặc đóng task `done`.

Xem tài liệu đầy đủ tại `docs/slp/README.md` và các file vai trò trong `slp/roles/`.
