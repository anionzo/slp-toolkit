---
name: slp-visual-qa
description: Capture and inspect real browser screenshots for visual design review in SLP work, especially on headless Linux servers. Use after UI changes or rebuilds, when reviewing spacing, alignment, contrast, overflow, responsive states, or empty states; not a replacement for code review, tests, or production deployment checks.
compatibility: Any SLP agent running on Paseo. Requires a locally installed browser capture tool in the hub or project. The idx-dev-03 hub already provides Playwright + headless Chromium at tools/slp-pw.
metadata:
  author: anionzo
  version: "1.0"
---

# SLP Visual QA bằng ảnh chụp màn hình

Không kết luận giao diện "ổn" chỉ từ code hoặc test. Với thay đổi UI, phải chụp màn hình thật sau khi app chạy lại, rồi **mở file PNG và tự nhìn** trước khi nghiệm thu hoặc báo cáo.

## Nguyên tắc

- Chụp đúng màn/trạng thái vừa sửa: desktop tối thiểu `1440x900`; thêm mobile/narrow khi thay đổi layout responsive.
- Nếu cần mở tab/dialog/sheet trước khi chụp, dùng tham số click của script hoặc viết script capture riêng trong thư mục capture của hub.
- Lưu ảnh trong inbox của project, thường `<SLP_HOME>/projects/<project>/inbox/screenshots/<issue-or-wave>/`, không để ảnh rác ở `/tmp` khi cần làm bằng chứng.
- Tự đánh giá ảnh: spacing, alignment, contrast, typography, chữ tràn, nút chồng nhau, scroll kép, empty state, loading/error state, dark/light nếu project có cả hai.
- Không in hay commit secret. Không dùng session/cookie thật của người dùng. Không vượt quyền truy cập production.
- Nếu không chụp được, báo rõ lệnh đã chạy, exit code và lỗi; không nói "visual QA pass" khi chưa nhìn ảnh.

## Trên hub `idx-dev-03` (`/home/quantri/Supervision`)

Đã có sẵn Playwright headless Chromium trong `/home/quantri/Supervision/tools/slp-pw`; không cần GUI, sudo hay cài thêm gói hệ thống. Browser ở `~/.cache/ms-playwright`, thư viện hệ thống kèm theo ở `/home/quantri/Supervision/tools/pwlibs/x86_64-linux-gnu`.

### Trang dev cần đăng nhập của itsaplan-private

`capture-dev.ts` tạo một session tạm trong dev DB, chụp ảnh, rồi xóa session đó. Chạy từ thư mục tool:

```bash
cd /home/quantri/Supervision/tools/slp-pw
bun --env-file=/home/quantri/projects/anionzo/itsaplan-private/.env \
  capture-dev.ts <path-or-url> <out.png> [width] [height] [clickText]
```

Ví dụ:

```bash
cd /home/quantri/Supervision/tools/slp-pw
bun --env-file=/home/quantri/projects/anionzo/itsaplan-private/.env \
  capture-dev.ts /console \
  /home/quantri/Supervision/projects/itsaplan-private/inbox/screenshots/itsap30/console.png \
  1440 900
```

Chụp sau khi mở một tab/button theo text:

```bash
cd /home/quantri/Supervision/tools/slp-pw
bun --env-file=/home/quantri/projects/anionzo/itsaplan-private/.env \
  capture-dev.ts /console \
  /home/quantri/Supervision/projects/itsaplan-private/inbox/screenshots/itsap30/console-tree.png \
  1440 900 "Cây"
```

Mặc định `DEV_WEB_URL` là `http://192.168.2.235:3001`; có thể override bằng biến môi trường khi dev web chạy origin khác.

### Trang public hoặc trang không cần auth

```bash
/home/quantri/Supervision/tools/slp-pw/shot.sh <url> <out.png>
```

## Checklist trước khi báo cáo

1. App dev đã chạy bản mới nhất của đúng branch/worktree.
2. Ảnh capture không phải trang lỗi, màn trắng, trang login hoặc dữ liệu cũ.
3. Đã mở PNG và tự nhìn ở đủ kích thước cần thiết.
4. Các vấn đề thẩm mỹ rõ ràng đã sửa trong phạm vi assignment.
5. Report/ghi chú nghiệm thu trỏ đúng đường dẫn ảnh và nêu những gì đã kiểm bằng mắt.
