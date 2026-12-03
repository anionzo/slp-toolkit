# Báo cáo review-itsaplan-bridge — slp-toolkit — review-itsaplan-bridge
Loại: RESULT

## 1. Kết quả
Thiết kế v1 chưa đủ để bắt đầu P0–P2. Chưa viết code. Bảng K1–K11, từng chỗ gãy của máy trạng thái, và đối chiếu Windows/Linux nằm ở `inbox/review-itsaplan-bridge-detail.md`.

Sự thật: K1 K2 K3 K4 K5 K6 K7 K10 đúng. K8 đúng phần giao thức (Bearer hoặc `x-api-key`, catalog 13 tool, không có tool claim); số 247 tool và token chưa kiểm được vì không gọi instance. K9 sai: `ROUND_CAP = 10` đã có trong `engine.ts`. K11 chưa kiểm được trên phiên này (không thấy `paseo`); Node `v24.22.1` đúng; hook từ 0.14 khớp docs.

Phải sửa thiết kế trước:
1. Ghi `{runId, attempt, dispatchedAt}` trước `slp run`, rồi mới điền `agentId`. Sơ đồ mục 5 ghi state sau `slp run`, trái bất biến 5: chết trong cửa sổ đó tạo agent thứ hai, và report thật có thể bị coi là report cũ.
2. Heartbeat từ lúc claim đến lúc có result, kể cả lúc `slp run` đang chạy. Sống lại thì xử lý run đang giữ trước vòng claim.
3. Heartbeat `null` / HTTP 404 không có nghĩa lease mất. Run đã `success`/`failed` cũng ra `null`. Cần `ai_agents:read` và `GET /agent-runs/:runId`. Run đã xong thì nhả, không chờ claim.
4. `paseo wait` trả sớm mà agent còn chờ: giữ lease và `paseo send` đúng agentId. Đừng `result(failed)` (failed không được chạy lại) và đừng `result(success)` cho BLOCKED, CHALLENGE, DECISION_REQUEST. Reply vào comment của agent tạo run mới dù không @mention.
5. P2 "kéo vào Ready" không tự tạo run. Cần delegate, hoặc status schedule trên cột đó. Agent external mặc định tắt `triggerOnMention`.
6. P4 không được mô tả send_back như không có trần. Verdict cuối chỉ mất khi output dài hơn `maxAnswerChars` (mặc định 200000, cắt giữ đầu).

## 2. Candidate
base SHA: `2b3cbafe310ae9b283399b06e4696ef3d2e8804a` · candidate SHA: none · branch: không đổi · worktree: `D:\CODE\SetUpClaude`
Thiết kế chưa commit: `docs/slp/itsaplan-bridge.md`, 15195 byte, mtime 2026-12-03 14:55.

## 3. Phạm vi đã đụng
Không sửa repo, không sửa clone Itsaplan. Chỉ ghi hai file inbox: `review-itsaplan-bridge-report.md` và `review-itsaplan-bridge-detail.md`.

## 4. Đã kiểm chứng
Bài đọc, không test/build. `git rev-parse HEAD` exit 0. Đối chiếu `runner/service.ts`, `run-queue.ts`, `run-admission.ts`, `execute.ts`, `mcp/mount.ts`, `mcp/catalog.ts`, `workflows/engine.ts`, `slp.ps1`, `slp.sh`, `bridge/paseo-plugin/index.server.ts`, docs hook Paseo. `paseo --version` exit 1 (không có trong PATH). `node -v` → `v24.22.1`. Không gọi instance, không dùng API key.

## 5. Chưa rõ / rủi ro
K10 theo code: hàng external không có `run_timeout_sec` (ghi null lúc tạo agent). Trần server là lease 300 giây cộng heartbeat, rồi `maxAttempts` 3. Timeout 30 phút là của `@itsaplan/runner`, bridge không được copy nếu muốn run dài. Chưa thử live.
Paseo không thấy ở PATH, Program Files, `%LOCALAPPDATA%\Programs\Paseo`, hay npm global. Provider trong K11 chưa đối chiếu được.
Đường mỏng hơn: giữ claim polling. REST bám `packages/runner` client và vòng heartbeat, không dùng `execute.ts` trên Windows. Vẫn phải có máy trạng thái vì `slp run --no-wait` trả về ngay và Stop chỉ hiện trên heartbeat.

## 6. Bàn giao
Lead sửa thiết kế theo sáu điểm ở ô 1, rồi mới giao code. Việc trung bình (khóa gồm Lead, `-Name` có runId, metadata cho plugin, không xóa `PASEO_BIN`, spawn `bash slp.sh`, map cờ hai OS) nằm trong file chi tiết. Không có handoff session.
