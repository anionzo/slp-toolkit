# Cầu nối sự kiện (Event-Bridge): Paseo ↔ Cloudflare Workers (Free) ↔ Bot

Trạng thái: **đã có sẵn mã nguồn triển khai tại [`bridge/`](../../bridge/README.md)** (`bridge/worker/` cho Cloudflare Workers + D1 Free Tier và `bridge/paseo-plugin/` cho Paseo daemon `>= 0.18`). CLI `slp.ps1` và `slp.sh` truyền tương quan qua biến `SLP_*`; plugin chép các biến này vào `metadata["slp"]` rồi dùng chúng ở `agent.turn.after`.

## 1. Mục tiêu
- **Không polling** định kỳ (tiết kiệm token, không tạo nhiễu context).
- **Tách Orchestration và Execution**: Bot trên cloud (ví dụ Grok Bot, Telegram, Slack…) làm tầng điều phối và thu thập nguồn ngoài; máy riêng chạy **Paseo + `slp-toolkit`** gánh phần coding/test/build nặng.
- **Nhiều project, nhiều Bot**: một Cloudflare Worker duy nhất chạy ở **gói Free ($0/tháng)** đứng giữa để xác thực, khớp đúng Bot đã giao task (*task correlation*), chống chạy trùng (*idempotency/deduplication*), và bảo vệ khỏi vòng lặp vô hạn.

## 2. Stack Cloudflare Free Tier ($0/tháng)

| Dịch vụ | Hạn mức Free Tier | Vai trò trong Event-Bridge |
|---|---|---|
| **Workers** | 100.000 req/ngày, 10 ms CPU/req, 50 subreq | Nhận webhook từ Paseo plugin, kiểm HMAC, định tuyến về đúng Bot |
| **D1 (SQLite)** | 5 triệu row đọc/ngày, 100.000 row ghi/ngày, 5 GB | Lưu `tasks` (task correlation) và `events` (dedup mạnh bằng `PRIMARY KEY(event_id)` + `INSERT OR IGNORE`) |
| **Durable Objects (SQLite)** *(tùy chọn)* | Có trên Free Tier (~3M req/tháng, 5 GB) | State per-task + **Alarm API** làm debounce / retry backoff khi Bot trả `429` |
| **Cloudflare Tunnel (`cloudflared`)** *(tùy chọn)* | Miễn phí cho dùng cá nhân | Mở chiều ngược Cloud → máy riêng an toàn mà không mở port router |

> **Lưu ý quan trọng:** Tránh dùng Workers KV cho dedup/idempotency vì KV chỉ có 1.000 writes/ngày và là *eventual consistency* (2 sự kiện sát nhau vẫn có thể lọt trùng). **D1 SQLite** cho strong consistency + 100.000 writes/ngày.

## 3. Kiến trúc tổng thể (4 mảnh)

```
[Grok Bot / Bot bất kỳ — có thể nhiều Bot]
      │ 1. POST /tasks/register (task_id, project, bot_id)    ▲ 4. POST payload gọn (<2 KB)
      │    + giao task xuống máy riêng                        │    về ĐÚNG Webhook Routine của Bot
      ▼                                                       │
[Cloudflare Worker + D1 (Free $0)]                            │
      │ 2. Chiều xuống (local exec / Tunnel / pull queue)     │ 3. Paseo Plugin `agent.turn.after`
      ▼                                                       │    đọc metadata + tóm tắt report → HMAC POST /events
[Dedicated Machine: Paseo + slp-toolkit]
  • Agent chạy (Claude / Antigravity agy / Codex / OpenCode / Pi / Grok)
  • `slp run` truyền correlation bằng `--env SLP_*`; plugin chép vào `metadata["slp"]`
```

### Mảnh 1 — Paseo Plugin cục bộ (`agent.turn.after`)
- Paseo ≥ 0.18 cho `agent.create.before` chỉnh `metadata` và `agent.turn.after` đọc `agent.metadata`, bắt được **mọi provider** (không bị giới hạn chỉ Claude).
- `slp.ps1`/`slp.sh` truyền `SLP_PROJECT`, `SLP_ROLE`, `SLP_NAME`, `SLP_TASK`, `SLP_ORIGIN`, `SLP_REPORT`, `SLP_HOME` qua `--env`; plugin chép vào `metadata["slp"]`. Agent không có `metadata.slp` thì thoát ngay (`0` mạng).
- Sink mặc định là `outbox` cho luồng Itsaplan; khi cấu hình `sink: "worker"` plugin POST trực tiếp lên Cloudflare Worker; `sink: "both"` vừa ghi outbox vừa POST Worker.
- Ở sink `worker`/`both`, plugin đọc tối đa một phần đầu report (bounded), sinh `event_id` ổn định theo `turnId` (hoặc UUID khi thiếu `turnId`), ký `X-SLP-Signature: HMAC-SHA256(secret, timestamp + body)` và POST `/events`.

### Mảnh 2 — Cloudflare Worker + D1
Hai bảng tối giản:
```sql
CREATE TABLE tasks (
  project TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent_id TEXT,
  bot_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  state TEXT NOT NULL,
  current_event_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project, task_id)
);

CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  task_id TEXT NOT NULL,
  delivery_status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL
);
```
Xử lý tại `POST /events`:
1. Xác thực HMAC-SHA256 + kiểm tra timestamp (chống replay, lệch < 5 phút).
2. **Dedup ingress nguyên tử**: `INSERT OR IGNORE INTO events(...)` — nếu `changes == 0` thì trả `200 {dedup: true}` ngay (0 gọi Bot, 0 tốn token).
3. **Loop guard**: kiểm tra `origin` (chặn đệ quy vô hạn khi lượt do chính Bot kích hoạt).
4. **Strict project + task correlation**: tra `tasks` theo `(project, task_id)`; fallback theo `(project, agent_id)` chỉ khi đúng một bản ghi khớp. Không bao giờ cho task cùng ID ở project khác dùng chung correlation.
5. Claim event sang `SENDING` rồi POST payload gọn (< 2 KB) sang Webhook của Bot; nếu nhận `429`/`5xx`, chuyển sang `RETRY_PENDING` để retry có backoff. Cron cũng quét `PENDING`/`SENDING` bị kẹt quá 10 phút để khôi phục sau worker crash.

### Mảnh 3 — Statechart & 4 bất biến (áp dụng `ky-thuat-thiet-ke-kiem-chung`)
```mermaid
stateDiagram-v2
    [*] --> REGISTERED: register_task
    REGISTERED --> RUNNING: agent_started
    RUNNING --> TURN_ENDED: turn_after [valid_hmac & new_event_id]
    TURN_ENDED --> DELIVERED: webhook_200
    TURN_ENDED --> RETRY_PENDING: webhook_429_or_5xx [attempts < 3]
    RETRY_PENDING --> DELIVERED: retry_200
    RETRY_PENDING --> DEAD_LETTER: retry_failed [attempts >= 3]
    DELIVERED --> ACKED: bot_ack
```
1. **Effectively-once tại điểm nhận**: bridge cố gắng gọi ít nhất một lần và tránh duplicate bằng claim/lease, nhưng Bot bắt buộc phải dedupe `x-slp-event-id` vì exactly-once tuyệt đối là không khả thi khi mạng/worker chết giữa chừng.
2. **Strict correlation**: kết quả task nào chỉ quay về đúng Bot đã đăng ký `(project, task_id)` đó.
3. **Loop-free**: có `origin=bot:<cmd_id>` và giới hạn số lần retry (`attempts <= 3`).
4. **Payload chỉ là dữ liệu, không phải lệnh**: giữ nguyên cổng duyệt người dùng của SLP (merge, deploy, xóa dữ liệu, đóng `done`).

### Mảnh 4 — Chiều ngược lại (Bot Cloud → Paseo trên máy riêng)
Chọn 1 trong 3 đường tùy môi trường:
1. **Grok Bot Desktop `local exec`**: đơn giản nhất nếu máy bật sẵn desktop app.
2. **Cloudflare Tunnel (`cloudflared`)** hoặc **`paseo plugin add lyhu/tunnel`**: trỏ vào micro-endpoint chỉ mở đúng allowlist (`slp run`, `paseo send`), xác thực HMAC + allowlist project được phép nhận lệnh từ Bot.
3. **Outbound Pull**: thêm bảng `commands` trong D1 + tiến trình nhẹ trên PC kéo lệnh đã được người dùng duyệt về thực thi (không mở cổng vào nào trên PC, 0 token LLM).

## Nguồn tham khảo
- Paseo: [CLI](https://paseo.sh/docs/cli), [Plugin hooks](https://paseo.sh/docs/plugins/hooks), [SDK events](https://paseo.sh/docs/sdk/events)
- Cloudflare Free Tier: Workers, D1, Durable Objects (SQLite), Cloudflare Tunnel (`cloudflared`)
- xAI: [Grok Bot Skills & Routines Webhook](https://docs.x.ai/grok-bot/skills-routines-and-automations)
- Statecharts & Verification: [`backnotprop/pstack`](https://github.com/backnotprop/pstack) và skill nội bộ `.agents/skills/ky-thuat-thiet-ke-kiem-chung/SKILL.md`
