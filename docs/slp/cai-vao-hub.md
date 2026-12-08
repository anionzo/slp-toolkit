# Cài toolkit vào một hub SLP đã có (agent tự cài)

Dùng khi đã có một **hub điều phối** (thư mục kiểu `Supervision`: `projects.json`, `projects/<tên>/`, có thể có `slp.ps1` / `slp/roles/` chép tay từ trước) và muốn hub đó dùng bộ công cụ này, cập nhật bằng `git`, không còn bản fork. Không cài tay: mở **một agent bất kỳ (provider/model nào cũng được) ngay trong thư mục hub** và dán prompt dưới đây. Agent làm theo skill [`slp-cai-hub`](../../.agents/skills/slp-cai-hub/SKILL.md): tự dò hệ điều hành, provider, agent đang chạy; không gắn cứng model hay đường dẫn; hỏi trước khi xóa bất cứ thứ gì.

```text
Bạn đang ở thư mục gốc của một hub SLP. Cài (hoặc cập nhật) bộ công cụ SLP vào hub này: trước hết `git submodule add https://github.com/anionzo/slp-toolkit.git toolkit` (đã có thì `git submodule update --init --remote toolkit`), rồi đọc và làm ĐÚNG từng bước của skill toolkit/.agents/skills/slp-cai-hub/SKILL.md. Itsaplan instance: <URL hoặc "không dùng">. Tự thích ứng theo hệ điều hành và provider của chính bạn; không gắn cứng model hay đường dẫn tuyệt đối; không đụng agent đang chạy; chỉ commit file của việc này; hỏi tôi trước khi xóa bất cứ thứ gì (kể cả .git/index.lock). Báo cáo bằng tiếng Việt.
```

Đã cài skill vào `~/.agents/skills/` (hoặc `.claude/skills/`) thì chỉ cần nói với agent: "dùng skill slp-cai-hub để cài SLP vào hub này".
