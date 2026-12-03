# Assignment review-itsaplan-bridge — slp-toolkit — rev 1
Role: Reviewer (read-only)
Knowns task: none

Rules: every section has content. Write the report in Vietnamese.

## Outcome
Review độc lập bản thiết kế `D:\CODE\SetUpClaude\docs\slp\itsaplan-bridge.md` (cầu nối Itsaplan cloud ↔ SLP/Paseo chạy ở máy) trước khi viết code. Tìm chỗ sai, chỗ thiếu, chỗ nguy hiểm trong luồng; kiểm từng "sự thật" K1–K11 với source thật; đề xuất sửa cụ thể. Không viết code, không sửa file nào ngoài báo cáo của mình.

## Must hold
- Chỉ đọc. Không sửa, không tạo file trong `D:\CODE\SetUpClaude` hay `C:\Users\Maitr\AppData\Local\Temp\itsaplan-research`. Không chạy `git commit`, `git push`, `paseo`, `knowns ... edit/create`.
- Không gọi mạng tới instance Itsaplan, không dùng API key nào.
- Báo cáo khuôn 6 ô của `slp/roles/peer.md`, dưới 4000 ký tự; phần chi tiết dài đặt ở file riêng `review-itsaplan-bridge-detail.md` cùng thư mục inbox.

## Decided (with reasons)
- Paseo trên máy vẫn là nơi duy nhất chạy agent; Itsaplan chỉ là phiếu điều phối và mirror.
- Task/doc/memory ở Knowns của project, không có thì Knowns của kho điều phối (tag `project:<tên>`).
- Chiều cloud → máy dùng claim polling (REST), không dùng webhook/tunnel.
- Phải chạy được Windows và Linux; nhiều máy, mỗi máy một external agent.
Không mở lại các điểm này, trừ khi bạn thấy chúng sai về kỹ thuật (khi đó ghi rõ là `CHALLENGE`).

## Unknown
- K10: hàng đợi run external có giới hạn thời gian phía server ngoài lease không?
- Máy trạng thái mục 5 có lỗ hổng nào khi bridge chết ở từng bước, khi lease hết giữa chừng, khi `paseo wait` trả về sớm?
- Có cách nào đơn giản hơn đạt cùng mục tiêu không?

## Scope
- Write: chỉ `D:\CODE\Supervision\projects\slp-toolkit\inbox\review-itsaplan-bridge-report.md` (đường dẫn báo cáo do prompt cho, nếu khác thì theo prompt) và `review-itsaplan-bridge-detail.md` cùng thư mục.
- Read-only:
  - Thiết kế: `D:\CODE\SetUpClaude\docs\slp\itsaplan-bridge.md`
  - Toolkit: `D:\CODE\SetUpClaude\slp.ps1`, `slp.sh`, `slp\roles\*.md`, `bridge\paseo-plugin\index.server.ts`, `docs\slp\event-bridge.md`, `docs\slp\README.md`
  - Itsaplan (bản clone đọc): `C:\Users\Maitr\AppData\Local\Temp\itsaplan-research\` — nhất là `apps\api\src\modules\agents\runner\service.ts`, `apps\api\src\modules\agents\runner\index.ts`, `apps\api\src\modules\agents\core\run-queue.ts`, `apps\api\src\mcp\mount.ts`, `apps\api\src\pro\workflows\engine.ts`, `packages\runner\src\*.ts`, `docs\runner.md`, `docs\agent-endpoint.md`
  - Paseo hooks: https://paseo.sh/docs/plugins/hooks (nếu đọc được web)
- Stop and ask (`DECISION_REQUEST`) if: cần ghi file ngoài hai file báo cáo; cần gọi mạng tới instance; không đọc được thư mục clone itsaplan.

## Acceptance criteria
1. Mỗi sự thật K1–K11: ghi `đúng` / `sai` / `chưa kiểm được`, kèm file:dòng hoặc nguồn.
2. Máy trạng thái mục 5: liệt kê từng trường hợp hỏng (bridge chết ở mỗi trạng thái, lease hết, canceled, report cũ, `paseo wait` trả sớm) và thiết kế đã xử lý đúng hay chưa.
3. Danh sách vấn đề xếp theo mức nghiêm trọng (cao / trung bình / thấp), mỗi vấn đề có đề xuất sửa cụ thể.
4. Kiểm phần Windows/Linux (mục 8) với cách `slp.ps1`, `slp.sh`, `packages/runner` thực sự spawn tiến trình.
5. Kết luận: thiết kế có đủ để bắt đầu P0–P2 không; nếu không, cần sửa gì trước.

## Out of scope
- Sửa code, sửa thiết kế, viết test.
- Review UI Itsaplan, tính năng import/SSO/portal.
- Đánh giá bridge/worker Cloudflare ngoài phần liên quan.

## Verification
- Commands: chỉ lệnh đọc (`rg`, `cat`/`type`, `git log`, `git show`) trong các thư mục read-only.
- Base SHA: ghi `git -C D:\CODE\SetUpClaude rev-parse HEAD` lúc bắt đầu (thiết kế là file chưa commit, ghi cả mtime của nó).

## Reply
Báo cáo 6 ô theo `slp/roles/peer.md`, `Loại:` là `RESULT` (hoặc `CHALLENGE` nếu bạn phản đối một điểm trong mục Decided), dưới 4000 ký tự, rồi kết thúc lượt.
