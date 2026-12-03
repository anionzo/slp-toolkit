# Chi tiết review itsaplan-bridge — 2026-12-03

Base: `2b3cbafe310ae9b283399b06e4696ef3d2e8804a` tại `D:\CODE\SetUpClaude`.
Thiết kế chưa commit: `docs/slp/itsaplan-bridge.md`, 15195 byte, mtime `2026-12-03 14:55` (dir /T:W).
Clone đọc: `C:\Users\Maitr\AppData\Local\Temp\itsaplan-research`. Không gọi instance, không dùng API key.

## K1–K11

| # | Kết | Chỗ kiểm |
|---|---|---|
| K1 | đúng | `packages/db/src/domains/job-settings.ts:116` mặc định `maxAttempts: 3`, `leaseSeconds: 300`. `runner/service.ts:134-154` fail đúng câu "Runner did not report a result" khi `attempts >= maxAttempts` và lease đã tới hạn. `takeNextRun` `service.ts:205-208` tăng `attempts` và đẩy `next_attempt_at` thêm lease. Expire chỉ chạy khi có poll claim, không có job nền riêng. |
| K2 | đúng | `heartbeatRun` `service.ts:292-317`: attempt lệch hoặc status không còn `pending` thì không gia hạn. `runCanceled` `322-338` chỉ đúng khi status `canceled` và đúng attempt → `{canceled:true}`. Lease hết nhưng **chưa** bị claim lại thì attempt chưa tăng, heartbeat cũ vẫn gia hạn được. Null chỉ chắc sau khi đã bị claim lại, hoặc run đã kết thúc khác Stop. HTTP biến null thành 404 (`runner/index.ts:41-42`). |
| K3 | đúng | `finishRun` `service.ts:344-380` chỉ UPDATE khi status còn `pending`. Lần sau trả `false` (HTTP 404). Comment `341-342`: failure là kết thúc, không chạy lại. |
| K4 | đúng | `docs/agent-endpoint.md:11-12` và union `packages/runner/src/client.ts:11`: `mention`, `delegation`, `field`, `schedule`, `manual`, `status`, `event`, `api`. "Custom field" = `field`. "Issue vào column" = `status` (`schedules/issue-runs.ts:55-94`), chỉ khi có schedule active trên cột đó. Chat là hàng `/agent-chats`, không đi claim run. |
| K5 | đúng | `run-admission.ts:16-29`: delay > 0 thì chưa chạy. `takeNextRun` `service.ts:245-248` gọi `deferRun` và trả null. `deferRun` `run-queue.ts:521-537` **trả lại attempt** (`attempts - 1`). Self-host mặc định `startNow` = 0. |
| K6 | đúng | `packages/runner/src/execute.ts:45-47` `kill(-pid, SIGKILL)`; `:61` lệnh không preset là `sh -c`. Preset thì spawn thẳng binary (`:62-64`) nhưng kill group vẫn là Unix. Windows thuần không có `sh` và không có process group kiểu này. |
| K7 | đúng | Docs `https://paseo.sh/docs/plugins/hooks`: `agent.turn.after` = `{ agent, turnId, outcome }`. `PluginHookAgent` có `id, workspaceId, parentAgentId, provider, cwd, title, background, metadata`, không có `labels`. Plugin `bridge/paseo-plugin/index.server.ts:91-108` đọc `labels` rồi bỏ qua agent không có `slp` + `slp-project`. `slp.ps1:719-721` và `slp.sh:952` chỉ gắn `--label`, không ghi metadata. |
| K8 | đúng (số đo chưa kiểm) | `mcp/mount.ts:15-19,40-52`: POST, `Authorization: Bearer` hoặc `x-api-key`; `?tools=catalog` là mode phụ duy nhất. Catalog = 9 `PRIMARY_TOOLS` (`mcp/catalog.ts:10-20`) + `discover` + 3 `execute_*` = 13. Không có tool claim trong cây `mcp/` (claim là REST `runner/index.ts:27`). Số "247 tool / ~146k token / ~3,5k token" là lần gọi instance trong thiết kế; phiên này không gọi lại nên chưa xác nhận các số đó. |
| K9 | sai | `pro/workflows/engine.ts:12` `ROUND_CAP = 10`. `startStep` `:139-150` và nhánh `send_back` `:346-354` dừng khi đủ 10 vòng của bước, không phải không trần. Cắt output: `answer-limit.ts:7-9` dùng `left(text, maxAnswerChars)` (giữ đầu). Mặc định `maxAnswerChars` 200000 (`settings/service.ts:98`). Verdict cuối chỉ rơi khi câu trả lời dài hơn trần. `docs/pro-research/workflows-design.md` D3 nói block cuối "survives any real run" vì trần lớn, không nói là đang mất. P4 "thêm trần send_back" là đổi 10 thành 2, không phải vá vòng vô hạn. |
| K10 | đúng | Hàng external: `takeNextRun` chỉ dùng `agentRuns.leaseSeconds`, không dùng `maxRunSeconds`. `runTimeoutSec` bị ghi `null` với agent không internal (`core/service.ts:755`). `run_timeout_sec` chỉ được SELECT trong `claimDueRuns` (`run-queue.ts:321`), và claim đó lọc `kind = internal` (`:293`). Heartbeat gia hạn lease không tăng attempts. Trần thời gian phía client 30 phút là `@itsaplan/runner` (`packages/runner/src/config.ts:67`), không phải hàng đợi server. Chưa chạy một run dài trên instance. |
| K11 | chưa kiểm được | `paseo` không có trong PATH (exit 1). Không có `C:\Program Files\Paseo\resources\bin\paseo.cmd`, không có `%LOCALAPPDATA%\Programs\Paseo\resources\bin`, `npm list -g @getpaseo/cli` trống. Node có: `v24.22.1`. "Hook có từ 0.14" khớp docs Paseo. Danh sách provider available không đọc được. |

## Máy trạng thái (mục 5)

Lease mặc định 300s. Heartbeat thiết kế 60s. `slp run` dùng `paseo run --no-wait` (`slp.ps1:719`, `slp.sh:952`) nên lệnh trả về sau khi tạo agent, không chờ peer xong. Agent sống trong daemon Paseo, không phải con của process bridge.

| Tình huống | Thiết kế | Đủ chưa |
|---|---|---|
| Chết ở CLAIMED, chưa có agent | Chưa ghi state. Lease hết, attempts đã +1, lần claim sau nhận lại. Không trùng agent. | Tạm đủ. Tốn một attempt. |
| Chết ở LOCK_WAIT | Heartbeat chỉ khi process còn. Chết thì mất lease như trên. Khóa file: có câu "gỡ khóa mồ côi" nhưng không có mốc (pid + thời điểm). | Thiếu mốc gỡ khóa. |
| Chết sau `slp run` thành công, trước khi ghi state | Sơ đồ mục 5 ghi state **sau** `slp run`, trong lúc bất biến 5 nói ghi state trước tác dụng phụ. Restart không có agentId. | Không. Agent trùng. Cao. |
| `slp run` treo lâu hơn lease (DISPATCHED) | Heartbeat chỉ vẽ ở LOCK_WAIT và WATCHING. | Không. Phải heartbeat từ lúc nhận claim đến lúc result. |
| Chết ở WATCHING, lease còn | Đoạn "Khởi động lại" đúng: heartbeat đúng attempt, rồi `paseo wait` tiếp. | Đủ **chỉ khi** việc này chạy trước vòng claim. Thiết kế không khóa thứ tự. Poll trước sẽ claim lại và có thể `slp run` lần hai. Cao. |
| Lease hết, chưa ai claim | Attempt chưa đổi. Heartbeat cũ vẫn được. Không phải null. | Ổn nếu cứ heartbeat. Đừng coi mọi lỗi mạng là LEASE_LOST. |
| Heartbeat null vì run đã success/failed/canceled-nhầm-attempt | Thiết kế: giữ agent, chờ claim lại. Run đã xong thì claim không bao giờ trả run đó. | Không. Treo. Phải đọc `GET /agent-runs/:runId` (`queue/index.ts:104-110`, trạng thái `queued/running/success/failed/canceled`). Role mục 9 thiếu `ai_agents:read`, key hiện tại có thể bị 403. |
| Stop → canceled | `paseo stop` + archive → RELEASED. `finishRun` trên run canceled trả false. Không cần result. | Đủ ở WATCHING. LOCK_WAIT không có agent: chỉ nhả khóa, không gọi stop. REPORTING không có nhánh. |
| `paseo wait` trả sớm, agent idle, chưa có report mới | R4: BLOCKED "agent đang chờ". Không nói có gọi result hay không. `failed` không được chạy lại (K3). `success` thì cloud coi là xong. Reply vào comment của agent tạo run mới **không cần @** (`mention-runs.test.ts:176-192`). | Không. Giữ lease, `paseo send` vào đúng agentId. Run mới cùng issue phải gắn vào agent cũ nếu còn sống. |
| `paseo wait` trả, agent đã đóng, có report mtime mới | Đọc `Loại:` rồi `result(success)` cho mọi loại. | Sai với BLOCKED, CHALLENGE, DECISION_REQUEST. Chỉ RESULT là success. Các loại kia comment + cột, và status failed hoặc để người đóng, không success. |
| `paseo wait` trả, agent đóng, không report | `result(failed)` + cột Blocked. | Đủ. |
| Report cũ trùng tên | Bất biến 3 (mtime > dispatchedAt). | Đủ về ý, hỏng nếu dispatchedAt lấy **sau** khi agent đã ghi file. Bắt `-Name` chứa runId (`slp` mặc định tên theo giây, `slp.ps1:627`). |
| maxAttempts = 3 | Hai lần chết còn được claim lại; lần claim thứ 3 là cơ hội cuối; poll sau khi lease lần đó hết thì fail. | Đúng với code. Không đúng nếu chết ở lần 3 mà không ai poll: run nằm `pending` đến poll kế. |
| Khóa một peer / project | Bất biến 2. Lead `paseo send` hoặc `slp run -Role lead` không nằm trong khóa đó. | Hai writer nếu Lead cũng sửa repo. Khóa theo project cho mọi agent ghi, không chỉ peer. |
| Comment / đổi cột của bridge | Comment không @ thì không tạo mention (`mention-runs.test.ts:226-232`). Đổi cột do chính user của agent thì schedule của agent đó bị `notActor` bỏ qua (`issue-runs.ts:32-35,92`). | Vòng tự kích của bridge được chặn. Reply của người vào comment agent thì không. "Origin itsaplan:*" là nhãn Paseo, cloud không biết; không dùng nó làm chặn claim. |
| Kéo thẻ sang Ready (tiêu chí P2) | Mục 6 lại nói delegate. Hai cơ chế khác nhau. Kéo cột chỉ tạo run nếu có status schedule. | Thiếu cấu hình cloud trong thiết kế. |
| @mention Lead (P3) | External `triggerOnMention` mặc định false (`core/service.ts:758`). Test external phải bật cờ (`mention-runs.test.ts:235-243`). | Phải ghi vào bước tạo agent. |
| Xong → Done trên cloud (P3) | "Người kéo Done thì `knowns task edit -s done`". Claim không báo sự kiện kéo thẻ. | Không có nguồn sự kiện, trừ status schedule trên cột Done (và schedule đó lại bị bỏ nếu actor là chính agent). |

## Windows / Linux (mục 8) đối chiếu code

| Việc | Thực tế | Lệch với thiết kế |
|---|---|---|
| Gọi SLP | `slp.ps1` là script PowerShell, tự gọi paseo bằng `& $Paseo` (`slp.ps1:121-124`). `slp.sh` shebang `bash`, gọi `"$PASEO"` trực tiếp. | `powershell -NoProfile -File slp.ps1` (file exe, không qua shell) là đúng. `slp.sh` spawn thẳng sẽ EACCES nếu chưa `chmod +x` (README nói chmod là tùy chọn). Nên spawn `bash slp.sh ...`. |
| Cờ | PS: `-TaskId -Origin -DryRun`. sh: `--task-id --origin --dry-run`. Chưa có `-Json`/`--json` (cờ lạ bị từ chối, `slp.sh:824`). Paseo bên trong đã có `--json`. | Máy trạng thái mục 5 chỉ viết cờ PowerShell. `platform.ts` phải map. JSON ra phải có `agentId`, `reportPath` (không parse chữ). |
| Tìm paseo | PS: `PASEO_BIN`, `Get-Command`, rồi `Program Files` và `%LOCALAPPDATA%\Programs\Paseo\...\paseo.cmd` (`slp.ps1:72-87`). sh: `PASEO_BIN`, PATH, rồi đường macOS/Homebrew (`slp.sh:65-82`), không có đường Windows. | Bridge tự gọi `paseo.cmd` thì đúng là cần `cmd /c`. Đừng để `slp.ps1` và bridge mỗi nơi một đường. |
| R1 xóa `PASEO_*` | `PASEO_BIN` cũng mang tiền tố đó (`slp.ps1:73`, `slp.sh:66`). | Xóa nhầm đường dẫn CLI. Chỉ xóa biến session (`PASEO_AGENT_ID` và biến workspace/session), rồi set lại `PASEO_BIN` nếu cần. |
| Dừng cây | `taskkill /T` và `kill(-pid)` giết con của bridge (powershell, `paseo wait`). Peer `--no-wait` nằm trong daemon. | Dừng peer chỉ bằng `paseo stop <id>`, như nhánh canceled. Mục 8 dễ bị hiểu thành cách dừng agent. |
| Nền | Task Scheduler / systemd user. | Khớp cách chạy lâu. Chưa nói service chết giữa `DISPATCHED` (xem bảng trên). |
| UTF-8 | `slp.ps1:60` ghi UTF-8 không BOM. sh dùng redirect của shell. | Hướng UTF-8 không BOM là đúng với `slp.ps1`. Test đường có dấu cách: nên có, vì `Invoke-Paseo` truyền mảng argv, không qua một chuỗi shell. |

## Mức việc

Cao (sửa thiết kế trước P0–P2):

1. Thứ tự state: ghi `{runId, attempt, dispatchedAt}` trước `slp run`; `dispatchedAt` trước thời điểm agent có thể ghi report; điền `agentId` ngay khi JSON trả về. Heartbeat liên tục từ claim đến result.
2. Sống lại: khôi phục run đang giữ trước poll claim. Một runId một agent.
3. Phân biệt heartbeat null. Đọc trạng thái run. Thêm quyền `ai_agents:read`. Run đã kết thúc thì nhả, không chờ claim.
4. `paseo wait` sớm: không đóng run bằng success/failed khi agent còn chờ. `paseo send` cùng agentId. Reply của người không được đẻ peer mới.
5. Chốt một cách tạo run cho P2 (delegate, hoặc status schedule cột Ready) và ghi vào thiết kế. Bật `triggerOnMention` nếu P3 dùng @.
6. Sửa K9/P4 cho khớp `ROUND_CAP = 10` và `left()`.

Trung bình:

- Kết quả cloud theo `Loại:` (không success cho mọi report).
- Khóa ghi gồm Lead nếu Lead cũng sửa repo.
- `-Name` có runId. Plugin đọc `metadata` (và `slp run` phải ghi metadata), vì sửa plugin mà vẫn chỉ có `--label` thì hook vẫn không thấy project.
- Không xóa `PASEO_BIN`. Spawn `bash slp.sh`. Map cờ hai OS.
- `state.json` một file cho nhiều run: ghi tuần tự, không read-modify-write chồng.
- `resolve` theo `task-repo.txt` (mục 1 đã nói, mục 4 chưa nhắc).
- Gỡ khóa mồ côi theo pid chết, không theo tuổi file.

Thấp:

- K4 ghi thêm trigger `status`/`event` và chat là hàng khác.
- K8 đo lại số tool/token khi được phép gọi instance, hoặc bỏ số khỏi thiết kế.
- macOS dùng `slp.sh` (Paseo.app), không phải bản Linux nguyên xi.
- `doctor` kiểm role, không chỉ "key còn hợp lệ".

## Có đường nào mỏng hơn không

Giữ claim polling (đã chốt). Phần REST nên bám `packages/runner/src/client.ts` và vòng heartbeat của `tasks.ts` (60s, gửi `attempt`). Không dùng `execute.ts` trên Windows. Không bỏ máy trạng thái: `slp run` trả về ngay, report nằm ở file, và Stop chỉ hiện trên heartbeat. Runner upstream không thay bridge này được.
