# Giao việc giám sát từ Itsaplan

`slp-cloud supervise` mở một phiên SLP trên máy chạy Paseo khi một issue vào cột kích hoạt. Lệnh này chỉ điều phối: ghi bài giao việc, gọi `slp run`, in kết quả ngắn rồi kết thúc. Phiên dài chạy trong Paseo.

## Điều kiện

- Máy chạy Paseo có Node 20 trở lên, Paseo CLI và bản sao `slp-toolkit`.
- `SLP_HOME` đã có `projects.json`; đăng ký project bằng `./slp.sh add <tên> <đường-dẫn-repo>`.
- Instance Itsaplan có quyền `slp_registry` và project điều phối có external agent.
- Runner chạy trên Linux hoặc macOS. Trên Windows, cài runner và toolkit trong WSL2 vì runner gọi lệnh tùy ý qua `sh -c`.

## 1. Tạo role và external agent

1. Tạo một role, ví dụ `SLP dispatch`.
2. Cho role quyền `work_items` `read` và `edit`. Quyền `edit` cần để đăng comment.
3. Cho role quyền `slp_registry` `read`; chỉ thêm `edit` nếu cùng key cũng chạy `slp-cloud sync`.
4. Không cho quyền `delete` trên tài nguyên nào. Không cho `danger_zone`.
5. Tạo external agent, ví dụ `slp-supervise-<máy>`, trong team vận hành.
6. Đặt `delegationDelaySec = 0` cho agent. Giá trị mặc định là 120 giây.
7. Thêm agent vào project điều phối với role `SLP dispatch`.
8. Chép API key của agent vào biến môi trường của tiến trình runner. Không ghi key vào `cloud.json` hay tài liệu.

## 2. Cấu hình hub

Tạo `<SLP_HOME>/cloud.json` không chứa secret:

```json
{
  "url": "https://plan-api.example.com",
  "teamId": 4,
  "registryKeyEnv": "ITSAPLAN_API_KEY",
  "sendPaths": true,
  "projectMap": {
    "ITSAP": "itsaplan-private",
    "DAOTAO": "daotao"
  }
}
```

- `url` là địa chỉ API của instance.
- `teamId` là team sở hữu sổ đăng ký SLP.
- `registryKeyEnv` là tên biến môi trường chứa key. Runner đặt `ITSAPLAN_API_KEY` cho lệnh của mỗi run.
- Khóa của `projectMap` là tiền tố issue, ví dụ `ITSAP` của `ITSAP-14`. So khớp không phân biệt hoa thường.
- Giá trị của `projectMap` phải là đúng một tên project trong `<SLP_HOME>/projects.json`.

Khi một issue không khớp `projectMap`, dispatcher tìm label `project:<tên>`, rồi tìm tiền tố `[<tên>]` ở đầu tiêu đề. Tên phân giải được phải tồn tại trong `projects.json`. Dispatcher từ chối tên có ký tự đường dẫn.

## 3. Cài và chạy runner

Cài runner trên máy chạy Paseo:

```sh
npm install -g @itsaplan/runner
```

Tạo `itsaplan-runner-slp.json`. Thay `/opt/slp-toolkit` và `/var/lib/slp` bằng đường dẫn thật:

```json
{
  "url": "https://plan-api.example.com",
  "command": "node /opt/slp-toolkit/bridge/itsaplan/slp-cloud.mjs supervise",
  "cwd": "/opt/slp-toolkit",
  "env": {
    "SLP_HOME": "/var/lib/slp"
  },
  "outputFormat": "text",
  "concurrency": 1,
  "timeoutMs": 300000
}
```

Chạy runner với key trong môi trường:

```sh
ITSAPLAN_API_KEY=<api-key-của-agent> itsaplan-runner /path/to/itsaplan-runner-slp.json
```

Runner đưa nội dung run vào stdin và đặt `ITSAPLAN_ISSUE`, `ITSAPLAN_ISSUE_ID`, `ITSAPLAN_RUN_ID`, `ITSAPLAN_URL`, `ITSAPLAN_API_KEY` cho lệnh. `timeoutMs` chỉ giới hạn lượt dispatch. Nó không giới hạn phiên Paseo đã mở.

## 4. Tạo schedule cho cột kích hoạt

1. Mở project điều phối trên Itsaplan.
2. Tạo một `status` schedule cho external agent `slp-supervise-<máy>`.
3. Chọn cột kích hoạt, ví dụ `Supervision`.
4. Đặt `delaySec`, ví dụ 120 giây. Issue rời cột trong khoảng này thì run bị hủy.
5. Nhập prompt ngắn, ví dụ `Mở phiên SLP cho issue này.` Prompt này đi vào bài giao việc qua stdin.
6. Bật schedule.

## 5. Kiểm thử lần đầu

1. Tạo issue thử có project khớp `projectMap`, ví dụ `ITSAP-100`.
2. Kéo issue vào cột kích hoạt. Sau `delaySec`, runner phải báo run thành công.
3. Kiểm một file `supervise-ITSAP-100-*.md` trong `<SLP_HOME>/projects/<project>/inbox/`.
4. Kiểm Paseo có đúng một phiên mới trong repo của `<project>`.
5. Kéo một issue thử khác vào cột rồi kéo ra trước khi hết `delaySec`. Không được có phiên mới.
6. Chờ sự kiện tạo phiên xuất hiện trong sổ đăng ký, hoặc chạy `node /opt/slp-toolkit/bridge/itsaplan/slp-cloud.mjs sync --once` thành công. Kéo issue thứ nhất ra rồi vào lại. Khi phiên cũ còn `running` hoặc `idle`, dispatcher in `agentId` cũ và không mở phiên trùng.
7. Tạo issue trong một project không khớp `projectMap`, không có label `project:<tên>` và không có tiền tố `[<tên>]`. Issue phải nhận một comment tiếng Việt giải thích, run kết thúc thành công và không có phiên mới.

Khi `slp.sh run` lỗi, dispatcher đăng comment lỗi đã che secret và kết thúc khác 0. Itsaplan ghi run đó là `failed`.
