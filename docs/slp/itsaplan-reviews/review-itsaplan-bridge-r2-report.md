# Báo cáo review-itsaplan-bridge — slp-toolkit — rev 2
Loại: RESULT

## 1. Kết quả
v2 sửa đúng 5/6 điểm cao. Chưa đủ để bắt đầu P2. P0 và P1 làm được.

Sáu điểm cao:
1. State trước `slp run`, `dispatchedAt` trước khi có agent — đã sửa (mục 6 PRE_DISPATCH, bất biến 4 và 7).
2. Heartbeat từ claim tới result; recover trước claim — đã sửa (mục 3, mục 6).
3. `null`/404 không còn nghĩa là mất lease; có GET run; role có `ai_agents` read — đã sửa (mục 4, mục 6, K12).
4. `paseo wait` sớm và phân loại report — chưa đủ. Bất biến 5 đúng, nhưng AWAIT_HUMAN không chạy được như vẽ (ô 5).
5. Ready không tạo run; mặc định là delegate; mention external phải bật — đã sửa (mục 4).
6. K9 và P4 khớp `ROUND_CAP` 10, cắt output giữ đầu — đã sửa (K9, mục 12).

Mới, cao: AWAIT_HUMAN kẹt với `runTurn`. `takeNextRun` không nhận run khác khi cùng agent và cùng issue còn run `pending` trong lease, hoặc run cũ hơn vẫn `pending` (`run-queue.ts:56-63`, `runner/service.ts:212`). Heartbeat hay hết lease đều không nhả run reply. Sửa: lúc chờ, đọc comment bằng MCP rồi `paseo send` trên run cũ. `result(success)` run cũ chỉ sau khi agent đã nhận lời, và không được archive hay nhả khóa. Run reply, khi claim được, gắn cùng `agentId`, không `slp run`. Archive chỉ khi run đang sống kết thúc thật.

Mới, trung bình:
- Claim một `runId` đã có trong state (máy ngủ hơn 300 giây, claim chạy trước heartbeat) chỉ được cập nhật `attempt`, không PRE_DISPATCH. Ba lần vậy sẽ đốt `maxAttempts`.
- `paseo ls --label key=value` là lệnh thật, mặc định bỏ agent đã archive. Thấy agent thì lấy id, ghi `agentId`, sang WATCHING. Mục 6 chưa viết bước này.
- Role mục 4 thiếu `documents` read/edit trong khi P1 sync doc.
- Schedule Done có thể đóng Knowns trong lúc peer còn AWAIT_HUMAN.

Thấp: `--env` vào metadata vẫn phải thử ở P0 (đã ghi). R8 giữ khóa suốt lúc chờ là chủ đích; nên nhả khóa khi không ai ghi, lấy lại sau `paseo send`.

## 2. Candidate
base SHA: `2b3cbafe310ae9b283399b06e4696ef3d2e8804a` · candidate SHA: none · branch: không đổi · worktree: `D:\CODE\SetUpClaude`
Thiết kế chưa commit, 22301 byte, mtime 2026-12-03 15:09.

## 3. Phạm vi đã đụng
Chỉ file báo cáo này.

## 4. Đã kiểm chứng
Đọc v2. Đọc lại `runTurn` và `takeNextRun`. `paseo ls --help` tại `C:\Program Files\Paseo\resources\bin\paseo.cmd`: có `--label <key=value>`, mặc định không liệt kê agent đã archive. Không gọi instance, không dùng key.

## 5. Chưa rõ / rủi ro
Giữ run nhiều giờ: server không có trần ngoài lease. Heartbeat không tăng `attempts`. An toàn nếu nhịp 60 giây không gãy quá 300 giây. Máy ngủ lâu hơn lease mà vòng claim chạy trước thì tính thêm một attempt.
`paseo ls` đủ cho cửa sổ chết trước khi ghi `agentId`, nếu dùng id tìm được. Không đủ khi process vẫn sống mà claim lại.

## 6. Bàn giao
Lead sửa mục 6 (AWAIT_HUMAN, không archive khi nối run) rồi mới giao P2. P0 và P1 không bị kẹt này.
