# SLP Event-Bridge (Cloudflare Workers + D1 Free Tier & Paseo Plugin)

Cầu nối sự kiện **0 đồng ($0/tháng)** chạy trên **Cloudflare Free Tier** (Workers + D1 SQLite + Cron Trigger retry), kết nối máy chạy Paseo (`slp.ps1` / `slp.sh`) với **Grok Bot Webhook Routine** (hoặc Telegram/Discord/Slack webhook bất kỳ).

## Thành phần
- `bridge/worker/`: Cloudflare Worker + D1 SQLite
  - `schema.sql`: 2 bảng `tasks` (`PRIMARY KEY(project, task_id)` để tách project) và `events` (`event_id PRIMARY KEY` chống trùng nguyên tử).
  - `src/state.ts`: Statechart thuần, kiểm HMAC-SHA256 + chống replay (±5 phút), loop guard (`origin=bot:*`), strict correlation, retry backoff tối đa 3 lần, payload `data_only_not_command` (< 2 KB).
  - `src/index.ts`: Endpoint `/health`, `/tasks/register`, `/tasks/<project>/<task_id>`, `/events` + Cron `*/5 * * * *` tự retry khi Bot trả `429`/`5xx` hoặc event bị kẹt `PENDING`/`SENDING`.
  - `test/state.test.ts`: Kiểm thử tự động (chạy bằng `node --test`, không cần cài thêm thư viện).
- `bridge/paseo-plugin/`: Plugin Paseo (`>= 0.18`) chép biến `SLP_*` vào `metadata["slp"]`, lắng nghe `agent.turn.after` cho **mọi provider**; mặc định ghi sink `outbox` cho bridge/Itsaplan, khi đặt `sink: "worker"` thì ký HMAC và đẩy lên Worker, hoặc `sink: "both"` để làm đồng thời cả hai.

---

## Triển khai trong 5 phút (100% Free Tier, không cần gắn thẻ tín dụng)

### Bước 1: Tạo D1 database và chạy schema
```bash
cd bridge/worker
npm install
npx wrangler login
npx wrangler d1 create slp-bridge
```
Chép `database_id` vừa in ra vào `bridge/worker/wrangler.toml`, sau đó khởi tạo bảng:
```bash
npm run db:init
```

Nếu bạn đã deploy bản v1 trước khi schema đổi sang composite key `(project, task_id)`, chạy migration một lần thay vì `db:init`:
```bash
npm run db:migrate:v2
```

### Bước 2: Đặt Secrets trên Cloudflare (không lưu key trong repo)
```bash
# 1. Chuỗi bí mật chung để máy local (Paseo plugin) ký HMAC
npx wrangler secret put SLP_HMAC_SECRET

# 2. Bearer token để Bot gọi /tasks/register và /tasks/<project>/<task_id>
npx wrangler secret put BRIDGE_API_TOKEN

# 3. Bản đồ bot_id -> Webhook URL + token (có thể khai báo nhiều Bot + key "default")
npx wrangler secret put BOT_WEBHOOKS_JSON
```
Mẫu JSON cho `BOT_WEBHOOKS_JSON` (dán khi Wrangler hỏi):
```json
{
  "grok-code": { "url": "https://api.example/webhook/grok-code", "token": "YOUR_GROK_WEBHOOK_KEY" },
  "default":   { "url": "https://api.example/webhook/default",   "token": "YOUR_DEFAULT_KEY" }
}
```
*(Tùy chọn: đặt thêm `npx wrangler secret put ALLOWED_PROJECTS` ví dụ `my-app,my-api` để giới hạn project được phép bắn sự kiện.)*

### Bước 3: Deploy Worker
```bash
npm run deploy
```
Kiểm tra nhanh: `curl https://slp-event-bridge.<subdomain>.workers.dev/health` → `{"ok":true,"service":"slp-event-bridge"}`.

### Bước 4: Cấu hình Paseo Plugin trên máy riêng
1. Chép `bridge/paseo-plugin/bridge.config.example.json` sang `~/.slp/bridge.json` (hoặc `%USERPROFILE%\.slp\bridge.json` trên Windows), đặt `sink: "worker"` và điền `workerUrl` + `hmacSecret` trùng với `SLP_HMAC_SECRET`. Sink mặc định `outbox` dành cho cầu nối Itsaplan; dùng `both` nếu muốn đồng thời báo Cloudflare Worker.
2. Cài plugin từ thư mục (cần Paseo >= 0.18.1; `paseo-plugin.json` mang id `slp-event-bridge`):
   ```bash
   paseo plugin add <đường-dẫn-slp-toolkit>/bridge/paseo-plugin
   paseo plugin ls                      # slp-event-bridge  running  yes
   paseo plugin logs slp-event-bridge   # [paseo] Plugin ready
   ```
   Plugin chạy trực tiếp từ thư mục đó: sau `git pull` thì cài lại (hoặc khởi động lại daemon) để nạp bản mới. Đã thử trên Windows, Paseo 0.18.1 (2026-12-03): agent tạo bằng `slp.ps1 run ... -Json` có `metadata["slp"]`, xong lượt thì có một file sự kiện trong `<SLP_HOME>/cloud/outbox/` (theo `SLP_HOME` của lệnh `slp run`, không theo môi trường của daemon).
3. `slp.ps1 run` / `slp.sh run` truyền correlation qua biến `SLP_*`; plugin chép vào `metadata["slp"]` ở `agent.create.before` và khi agent xong lượt sẽ ký HMAC gửi tóm tắt về đúng Bot.

**Yêu cầu với webhook Bot:** luôn dedupe theo header `x-slp-event-id`. Worker cố gắng tránh gọi trùng bằng claim/lease và backoff, nhưng không hệ phân tán nào tự bảo đảm được exactly-once khi mạng hoặc worker chết giữa chừng; `x-slp-event-id` là khoá idempotency bắt buộc ở phía nhận.

**Khi mạng local lỗi:** plugin retry ngay tối đa `sendAttempts` lần (mặc định 2), sau đó giữ payload ở `~/.slp/events-failed.jsonl` và tự flush lại mỗi phút khi daemon còn chạy. File này không chứa HMAC secret nhưng có thể chứa tóm tắt báo cáo, nên cần giữ trong thư mục private của user. Lỗi ghi outbox/hook được giữ riêng ở `~/.slp/events-hook-errors.jsonl` để không làm hỏng hàng retry của Worker.

---

## Kiểm thử cục bộ (không cần tài khoản Cloudflare)
```bash
cd bridge/worker
npm install
npm run typecheck
npm test

cd ../paseo-plugin
npm install
npm run typecheck
npm test
```
