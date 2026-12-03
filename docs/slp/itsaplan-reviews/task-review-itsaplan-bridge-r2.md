# Assignment review-itsaplan-bridge — slp-toolkit — rev 2 (re-review)
Role: Reviewer (read-only)

## Outcome
Lead đã sửa `D:\CODE\SetUpClaude\docs\slp\itsaplan-bridge.md` thành phiên bản 2 theo báo cáo của bạn. Kiểm lại: 6 vấn đề mức cao đã được sửa đúng chưa, các mục trung bình đã có chưa, và bản v2 có sinh lỗi mới không (nhất là mục 4 cấu hình cloud, mục 6 máy trạng thái với AWAIT_HUMAN và PRE_DISPATCH, bất biến 1–2, mục 9).

## Must hold
Như rev 1: chỉ đọc, không gọi instance, không dùng key, không sửa file nào ngoài báo cáo.

## Decided
Như rev 1. Ghi thêm: K14 do Lead kiểm trực tiếp (Paseo 0.18.1 có ở `C:\Program Files\Paseo\resources\bin\paseo.cmd`; sandbox của bạn không thấy đường đó), không cần kiểm lại.

## Unknown
- Cách dùng `paseo ls --label slp-name=...` để chống agent trùng khi chết giữa PRE_DISPATCH và lúc ghi agentId có đủ không?
- AWAIT_HUMAN: run mới do người reply có thể đến khi run cũ vẫn đang giữ. Thứ tự "gắn run mới vào agent cũ, rồi trả result run cũ" có lỗ hổng không?
- Giữ run nhiều giờ ở AWAIT_HUMAN với heartbeat có vấn đề gì phía server không?

## Scope
- Write: chỉ `D:\CODE\Supervision\projects\slp-toolkit\inbox\review-itsaplan-bridge-r2-report.md`.
- Read-only: như rev 1.
- Stop and ask nếu: như rev 1.

## Acceptance criteria
1. Bảng 6 vấn đề cao của rev 1: `đã sửa` / `chưa đủ` / `sai`, kèm mục của v2.
2. Danh sách vấn đề mới (nếu có) theo mức cao / trung bình / thấp, có đề xuất sửa.
3. Kết luận: v2 đủ để bắt đầu P0–P2 chưa.

## Out of scope
Như rev 1.

## Verification
Chỉ lệnh đọc. Ghi mtime của file thiết kế v2.

## Reply
Báo cáo 6 ô, `Loại: RESULT`, dưới 3000 ký tự, rồi kết thúc lượt.
