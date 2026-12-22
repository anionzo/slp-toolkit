# SLP trên Paseo: hướng dẫn triển khai (Windows / macOS / Linux)

## 1. SLP là gì

Ba vai trò, **mỗi vai trò là một agent độc lập** chạy trên Paseo (không phải subagent bên trong một session):

| Vai trò | Việc | Gợi ý nhóm model | Không được làm |
|---|---|---|---|
| **Lead / nhạc trưởng** | Giữ định hướng, chia việc, cập nhật cấu hình provider, thiết kế mù, chốt quyết định | Model mạnh nhất khả dụng (Opus, Gemini 4 Neon, Codex frontier…) | Tự viết code tính năng; sửa contract khi người dùng chưa duyệt |
| **Peer** | Viết code và test, phản biện, đề xuất phương án C | Sonnet, Gemini 4 / 3.8 Flash, Codex, hoặc provider qua OpenCode/Pi/Grok | Sửa contract; tự đổi hướng; đóng task `done` |
| **Supervisor** | Kiểm tra theo nhịp tim, đặt câu hỏi trung tính | Model nhẹ/nhanh (Haiku, Gemini Flash, mini…) | Viết code; ra lệnh; gợi ý đáp án |

Prompt vai trò: `slp/roles/lead.md`, `peer.md`, `supervisor.md`. Chỉ có **một bản** cho mọi project, mọi hệ điều hành và mọi provider; `slp.ps1` / `slp.sh` truyền đường dẫn tuyệt đối vào prompt.

## 2. Kiến trúc hiện tại

```
 Người dùng ──► Nhạc trưởng (session Lead trong Paseo, bất kỳ provider nào)
                    │  slp use ...  (chọn provider/model theo vai trò hoặc theo project)
                    │  slp run <project> <việc | file | task-id Knowns>
                    │  paseo wait <id> (chạy nền) ──► được báo khi agent xong
                    ├──► Peer A      (provider theo config: claude / antigravity / codex / opencode…)
                    ├──► Peer B      (provider khác họ khi review chéo / thiết kế mù)
                    └──► Supervisor  (paseo schedule, 15–30 phút/lần)

 Repo project                 .knowns/  ← nguồn sự thật: docs, task, decision, memory (nếu có)
 <SLP_HOME> (mặc định ~/.slp) projects.json + config.json + projects/<tên>/{config.json, protocol.md, agents.md, inbox/, supervisor-notes.md}
 <slp-toolkit>                slp.ps1 + slp.sh + slp/roles/ + slp/templates/
```

Ba thành phần:
- **Paseo**: app desktop hoặc headless daemon (`npm i -g @getpaseo/cli`), mặc định daemon chạy ở `~/.paseo`. Mọi provider đã bật trong Paseo (`claude`, `antigravity`/`agy`, `codex`, `opencode`, `pi`, `grok`, `copilot`…) đều dùng được.
- **Thư mục dữ liệu (`SLP_HOME`, mặc định `~/.slp`)**: lưu sổ project (`projects.json`), cấu hình provider toàn cục (`config.json`) và trạng thái từng project (`projects/<tên>/`). Tách hoàn toàn khỏi mã nguồn project và repo bộ công cụ.
- **Knowns** (`.knowns/` trong repo project, CLI `knowns`): tùy chọn, đóng vai nguồn sự thật cho docs, task, decision, memory. Xem mục 5.

**Nguyên tắc:**
1. **File là nguồn sự thật.** Tin nhắn chỉ để báo và trỏ tới file. Khi context bị compact, thông tin không nằm trong file sẽ mất.
2. **Bất đồng bộ.** Không agent nào ngồi chờ agent khác; xong thì ghi báo cáo, `paseo send` một dòng báo Lead và Supervisor (ID có sẵn trong prompt) rồi kết thúc lượt. `paseo wait` chạy nền của Lead là dự phòng.
3. **Báo cáo chung cho mọi provider:** `<SLP_HOME>/projects/<tên>/inbox/<agent>-report.md`. Không phụ thuộc kênh nhắn tin riêng của một CLI nào.
4. **Cổng duyệt của người dùng:** sửa contract, merge, xóa dữ liệu, deploy, đóng task `done`.

## 3. Cài đặt theo hệ điều hành

### Windows
- PowerShell 5.1+ (có sẵn) hoặc PowerShell 7 (`pwsh`).
- Cài Paseo Desktop (CLI thường nằm ở `C:\Program Files\Paseo\resources\bin\paseo.cmd` hoặc `%LOCALAPPDATA%\Programs\Paseo\resources\bin\paseo.cmd`) hoặc `npm i -g @getpaseo/cli`.
- Chạy bằng `.\slp.ps1 ...`. Nếu Paseo ở đường dẫn khác, đặt `$env:PASEO_BIN`.

### macOS & Linux
- Chạy bằng `./slp.sh ...` (tương thích `bash` 3.2 mặc định của macOS và bash/zsh trên Linux; cần `python3` hoặc `node` cho xử lý JSON, không cần cài `jq`). Nếu đã cài PowerShell 7 (`pwsh`), `pwsh ./slp.ps1` cũng chạy được.
- Cài Paseo:
  - macOS Desktop app: `/Applications/Paseo.app/Contents/Resources/bin/paseo` (được `slp.sh` tự dò).
  - Hoặc cài CLI/daemon qua npm: `npm install -g @getpaseo/cli && paseo`.
- Cấp quyền thực thi lần đầu: `chmod +x ./slp.sh` (tùy chọn symlink: `ln -sf "$(pwd)/slp.sh" /usr/local/bin/slp`).
- Nếu Paseo ở vị trí tùy chỉnh, đặt `export PASEO_BIN=/path/to/paseo`.

## 4. Quản lý & đổi provider linh hoạt (`providers`, `models`, `use`, `config`)

Bộ công cụ **không khóa cứng một nhà cung cấp**. Mỗi vai trò (`lead`, `peer`, `supervisor`) có thể chạy một provider/model khác nhau, và từng project có thể ghi đè cấu hình riêng:

**Alias hỗ trợ:** `agy` → `antigravity` · `cc` → `claude` · `cx` → `codex` · `oc` → `opencode`.

**Thứ tự ưu tiên khi `run`:**
1. Cờ dòng lệnh (`-Provider`/`--provider`, `-Model`/`--model`, `-Mode`/`--mode`, `-Thinking`/`--thinking`) — chỉ tác dụng cho lượt chạy đó. Hỗ trợ cú pháp gộp `provider/model` (vd. `agy/gemini-4-neon`, `codex/gpt-5.4`).
2. File cấu hình riêng của project: `<SLP_HOME>/projects/<tên>/config.json`.
3. File cấu hình toàn cục: `<SLP_HOME>/config.json`.
4. **Session đang gọi lệnh** (`PASEO_AGENT_ID`, thường là Supervisor/Lead): dùng đúng provider/model/thinking của nó (`slp config` hiện `Source = caller:<id>`). Bộ công cụ không gắn cứng model nào; tắt bằng `SLP_NO_CALLER_DEFAULT=1`.
5. Tự dò provider đang `available` + `Enabled` đầu tiên trong `paseo provider ls --json` (không có thì báo lỗi, không đoán).

Cài vào một hub đã có (Supervision…) bằng prompt cho agent tự cài: [`cai-vao-hub.md`](cai-vao-hub.md).

**Mode mặc định theo từng provider (khi người dùng không truyền `-Mode` / `--mode`):**
- `claude`: `bypassPermissions` (để agent đọc/ghi được `<SLP_HOME>` ngoài `cwd`; muốn chặt hơn hãy thêm `SLP_HOME` vào `permissions.additionalDirectories` rồi dùng `-Mode acceptEdits`).
- `antigravity`: `full-access` (Paseo chạy Antigravity qua `agy acp`, dùng sẵn phiên đăng nhập `agy` trên máy).
- `codex`, `opencode`, `pi`, `grok`, `copilot`…: không ép mode kiểu Claude — để Paseo dùng `defaultMode` gốc của từng provider (vd. `auto-review` của Codex), trừ khi người dùng đặt rõ `-Mode` / `--mode`.

```powershell
# Windows (PowerShell) — trên macOS/Linux thay .\slp.ps1 bằng ./slp.sh và -Project/-Reset bằng --project/--reset
.\slp.ps1 providers
.\slp.ps1 models agy
.\slp.ps1 use all agy                              # đổi tất cả vai trò sang Antigravity
.\slp.ps1 use peer codex -Project my-api           # riêng my-api cho Peer chạy Codex
.\slp.ps1 use supervisor claude -Project my-api    # riêng my-api cho Supervisor chạy Claude
.\slp.ps1 config my-api                            # kiểm tra cấu hình hiệu lực của my-api
.\slp.ps1 config my-api -Reset                     # bỏ cấu hình riêng, quay về toàn cục
```

Khi chạy thật (không `-DryRun` / `--dry-run`), `slp` kiểm tra nhanh `paseo provider ls --json`: nếu provider đang chọn ở trạng thái `unavailable` hoặc `Disabled`, script báo ngay danh sách provider đang khả dụng và lệnh `slp use` để đổi.

**Quản lý `inbox` & tương thích sandbox (`slp inbox`):**
- Mặc định `inboxMode = home` (`<SLP_HOME>/projects/<tên>/inbox/`), giữ repo project sạch 100%.
- Với provider chạy sandbox chặt như **Codex** (`auto-review` / `workspace-write`), script **tự động** chọn `inboxMode = local` (`<repo>/.slp/inbox/`, tự thêm `.slp/` vào `.git/info/exclude` để không chạm `.gitignore` của team). Bạn cũng có thể chủ động đặt `slp inbox <project> -Mode local|home` (`--mode` trên macOS/Linux) hoặc ghi đè 1 lần lúc `run` bằng `-Inbox local|home` (`--inbox`).
- Dọn `inbox` sau khi nghiệm thu hoặc trước khi `paseo send` lượt mới cho Peer cũ: `slp inbox <project> -Archive` (`--archive`) sẽ chuyển các file cũ sang `inbox/archive/YYYY-MM/` để tránh ghi đè báo cáo và giữ `inbox/` gọn nhẹ.
- Mọi lệnh `run` đều gắn đủ 4 nhãn Paseo (`slp-project`, `slp-task`, `slp-origin`, `slp-report`) để Lead/Supervisor tra cứu, đồng thời truyền biến `SLP_*` để plugin Event-Bridge chép vào `metadata["slp"]` và đọc đúng báo cáo bất kể `home` hay `local`.

**Chế độ `Rigour: high` (Foundational Thinking + Statecharts + Invariants):**
- Với task rủi ro cao (concurrency, state machine, webhook/retry, auth, billing, thiết kế mù), khai báo các bất biến cốt lõi trong `protocol.md` và chạy `slp run <project> ... -Rigour high` (`--rigour high`).
- Script sẽ truyền đường dẫn skill `.agents/skills/ky-thuat-thiet-ke-kiem-chung/SKILL.md` vào prompt để Peer bám đúng statechart & invariants. Không dùng cho CRUD/UI đơn giản.

**Agent chạy ở đâu: thẳng trong repo project, MỘT workspace Paseo cho mỗi project:**
- `run` tìm workspace Paseo đang mở đúng thư mục chạy và **dùng lại**; chỉ tạo mới (tên `SLP <project>`) khi chưa có.
- **Mặc định (không `-Worktree` / `--worktree`)**: thư mục chạy là repo project; Lead và Peer commit thẳng lên nhánh làm việc (vd. `dev`).
- `-Worktree` / `--worktree` **chỉ dùng khi người dùng yêu cầu**: một worktree dùng chung duy nhất do Paseo tạo trong project (`paseo workspace create --isolation worktree`, slug `slp-<project>`, nhánh `slp/<project>`). Không tự `git worktree add` trong repo.
- Không tạo worktree/nhánh/workspace riêng cho từng agent. Agent xong việc thì `paseo archive <id>` (không `paseo delete`) để giữ lịch sử và tái sử dụng qua `paseo send`.
- **Bài giao việc quyết chỗ làm:** khi người dùng đã dựng sẵn worktree cho một đợt việc, Lead ghi worktree + nhánh vào dòng `Scope · Work in` của bài giao việc; Peer chỉ làm ở đó, bài giao việc đè mọi chỉ dẫn chung về thư mục làm việc (kể cả prompt của `slp run`). Agent vẫn được khởi chạy ở repo.
- Sau khi tạo, script kiểm `cwd` agent trả về; sai thì stop + archive ngay. Không giao việc bằng `paseo run` trực tiếp từ bên trong một agent Paseo vì Paseo sẽ bỏ qua `--cwd`.

## 5. Tích hợp Knowns (tùy chọn)

- Với project có `.knowns/`, kho dữ liệu SLP **không** chép lại docs, task hay decision; chỉ giữ `protocol.md`, `agents.md`, `inbox/`, `supervisor-notes.md` (và `config.json` nếu override provider).
- `slp run <project> <id>`: ID 6 ký tự (có hoặc không có tiền tố như `KN-`, `CDD-`…) được kiểm tra bằng `knowns task <id>` trước khi giao. Nếu task nằm ở một repo spec/BA khác, ghi đường dẫn repo đó vào `<SLP_HOME>/projects/<tên>/task-repo.txt`.
- Quy trình Peer với task Knowns: `in-progress` → `--plan` → `--append-notes` → `--check-ac` khi AC thật sự đạt → `in-review`. **Không bao giờ đặt `done`**.
- Project không có Knowns: dùng `notes/`, `contract.md`, `decisions.md`, `tasks.md` trong `<SLP_HOME>/projects/<tên>/`. Bộ công cụ **không** tự chạy `knowns init` hay `knowns migrate`.
- **Khởi tạo Knowns lần đầu** (người dùng làm, hoặc Lead làm sau khi người dùng đồng ý): cài `npm install -g knowns`, rồi trong repo project chạy `knowns init <tên> --git-tracked --task-prefix <XX> --no-wizard` (`--git-tracked` để `.knowns/` đi cùng git, có bản sao trên GitHub).

## 5b. Bàn giao giữa các session (handoff)

Skill chuẩn: [`.agents/skills/slp-handoff/SKILL.md`](../../.agents/skills/slp-handoff/SKILL.md). `slp run` (cả `slp.ps1` lẫn `slp.sh`) tự trỏ skill này trong prompt của agent mới cho mọi provider.

Handoff **không** phải nghi thức cho mọi Peer xong việc — báo cáo 6 ô là đủ. Dùng khi: thay Lead/Peer, khôi phục sau error/compaction, đổi provider/model, dừng giữa task, hoặc kết thúc batch mà còn việc chờ. Nguyên tắc: chốt state bền trước (git SHA, Knowns/`tasks.md`, `agents.md`, report), rồi ghi `inbox/handoff-<agent>-<yyyyMMdd-HHmm>.md`; session mới phải kiểm chứng lại thực tế, không tin handoff một cách mù. Skill kèm hướng dẫn cài Knowns (`npm i -g knowns`) và fallback khi project không có Knowns.

## 5c. Sổ session theo project (`slp session`)

`<SLP_HOME>/projects/<tên>/agents.md` là sổ bền ghi mọi session từng làm việc cho project (Lead, Peer, Supervisor, kể cả đã archive) để sau này đọc tiếp hoặc mở lại. Cột: thời điểm, tên, vai trò, provider, model, agent ID, task, trạng thái.

- `slp run` tự ghi agent mới; nếu được gọi từ bên trong một agent Paseo (có `PASEO_AGENT_ID`) thì ghi luôn session gọi lệnh làm `lead` ở lần đầu.
- Đăng ký thủ công (session nhạc trưởng/giám sát mở bằng tay, hoặc session của CLI khác như Claude Code): `slp session <tên> add [<agent-id>] -Role lead|supervisor|peer -Name <tên>` (mặc định lấy `PASEO_AGENT_ID`, vai trò `lead`; đăng ký lại cùng ID thì cập nhật dòng cũ).
- Đổi trạng thái: `slp session <tên> set <agent-id|tên|tiền-tố-id> -Status idle|archived|handed-off|...`.
- Xem: `slp session <tên>` (lọc bằng `-Role`, `-Status`). Mở lại: `paseo send <id> --prompt-file <file> --no-wait` rồi `paseo wait <id>`, hoặc `paseo attach <id>`.
- macOS/Linux: `./slp.sh session ...` với `--role`, `--name`, `--provider`, `--model`, `--task-id`, `--status`.
- **Dòng dõi máy đọc được:** mỗi `run` / `session add` / `session set` ghi thêm một dòng JSON vào `projects/<tên>/sessions.jsonl` (`event` = `created`/`registered`/`status`, `agentId`, `parentId` = session đã gọi `slp run`, `by`, role, provider/model, task, report, `hubId`, `host`). Đủ để dựng lại "session nào tạo agent nào" kể cả khi Paseo đã xóa agent.
- **Danh tính hub:** `slp hub register [-Name <tên>]` ghi `<SLP_HOME>/hub.json` (hubId, máy, OS, đường dẫn, toolkit remote/commit, ai cài, lúc nào, danh sách project); `slp hub` xem lại. Chạy ngay sau khi cài toolkit vào một hub và mỗi lần cập nhật toolkit.
- **Đẩy lên sổ đăng ký Itsaplan** (Workspace → team → Settings → SLP): tạo `<SLP_HOME>/cloud.json` `{ "url": "https://<api-canonical-origin>", "teamId": <id>, "registryKeyEnv": "ITSAPLAN_API_KEY", "sendPaths": true }` (không chứa key; **phải dùng origin chính thức không qua `301` redirect**, vì `fetch()` sẽ đổi `POST .../events` thành `GET` → `404`), đặt key `hub_machine` vào biến môi trường đó và bind `ownerKeyId` trên UI browser `/<workspace>/<team>/settings/slp` (rebind hub tự cập nhật luôn mirror binding trong cùng transaction).
  - **Nếu dùng `slp-agentd` (`bridge/agentd`):** đây là daemon đồng bộ chính (theo dõi `sessions.jsonl`, `cloud/outbox/`, `*-report.md`, `.knowns/` mirror). Đặt `--no-cloud-sync` cho cron `slp.sh watch --nudge` để không gọi trùng `slp-cloud.mjs sync` (đặc biệt khi cron không nạp env key). **Không xóa `bridge/itsaplan/slp-cloud.mjs`**: file này vẫn giữ lệnh `slp-cloud supervise` (mở phiên SLP khi issue vào cột Itsaplan) và đóng vai fallback khi máy chưa chạy `agentd`.
  - **Ghi chú `enableWs: false` (Paseo `0.21+`):** `paseoWs.ts` hiện gửi frame `{"type":"subscribe"}` chưa khớp handshake `hello` của Paseo `0.21.2` (`4002 Invalid hello`). Đặt `"enableWs": false` trong `cloud.json` để tránh vòng lặp reconnect ghi rác `daemon.log` — khi đó `wsState: disconnected` là **chủ đích**, không phải lỗi (event vẫn đi qua plugin `slp-event-bridge` → `cloud/outbox/` → `agentd`).
  - **Dead-letter `report_upload` (`spool.db`):** không xóa dead-letter để làm đẹp trạng thái `degraded` vì thường là report thật. Hai nguyên nhân phổ biến cần kiểm tra trước: (1) thiếu `origin.agentId` (project chưa có `sessions.jsonl` hoặc tên file không khớp session) → `403 D4_FORBIDDEN`; (2) Lead con gửi `report` lên Lead/Coordinator cha → `403 d4_lead_to_lead`. Khi replay hàng loạt `report_upload`, canary vài dòng trước và lưu ý rate-limit `LOOP_PING_PONG` (4 tin/10 phút/agent).
  - **Nếu không dùng `slp-agentd`:** `slp watch -Nudge` theo lịch tự chạy `node bridge/itsaplan/slp-cloud.mjs sync --once`; chạy tay cũng được, `... status` xem con trỏ / lỗi / dead-letter (`<SLP_HOME>/cloud/`).
- **Vòng đời session bắt buộc (tránh kẹt `Running` trên Itsaplan):**
  `slp run` chỉ ghi `"event":"registered","status":"đang làm"`, còn `paseo stop` / `paseo archive` / `paseo delete` **không** tự ghi event đóng vào `sessions.jsonl`, và `slp watch` chỉ quét các agent còn trả về từ `paseo ls`. Vì vậy hãy luôn thực hiện đủ cặp lệnh:

  | Sự kiện | Lệnh bắt buộc | Ghi chú |
  |---|---|---|
  | Thêm project mới vào hub | `slp add <tên> <repo>` → `slp hub register` | Đảm bảo đủ `projects.json`, `hub.json` và `sessions.jsonl` trước khi ghi report |
  | Bắt đầu Lead/Supervisor | `slp session <tên> add --role lead\|supervisor --name <slug>` | Ghi rõ slug duy nhất (vd `lead-acc1-core`) |
  | Xong lượt tạm nghỉ | `slp session <tên> set <id\|tên> --status idle` | Giữ agent để `paseo send` lại |
  | Đóng / archive session | `paseo stop <id>` → `paseo archive <id>` → `slp session <tên> set <id\|tên> --status archived` (hoặc `closed`) | Chống kẹt `Running` trên cloud |
  | Bàn giao session | Viết handoff theo `slp-handoff` → `slp session <tên> set <id\|tên> --status handed-off` | Đánh dấu session cũ đã dừng |
  | Đối chiếu session "ma" `Running` | So danh sách `running` trên cloud với `paseo ls -g -a --json` → nối dòng JSON `status: "closed"` (hoặc `"idle"` nếu còn sống) vào `sessions.jsonl` | Chỉ nối thêm dòng mới, không sửa/xóa lịch sử cũ |
- **Mở phiên SLP khi issue vào cột Itsaplan:** cài external agent, runner và `status` schedule theo [`supervise-dispatch.md`](supervise-dispatch.md).

## 5d. Watchdog không tốn token (`slp watch`)

Sự cố 04→05/12 (csdldc): writer xong lúc 23:04 nhưng bài giao việc thiếu dòng `paseo send`, Lead và Supervisor đều idle; 00:06 daemon Paseo thu hồi runtime agent idle (`Collected idle agent runtime`, trạng thái `closed`) và pipeline đứng 11 giờ. Tin nhắn `paseo send` tới agent `closed` vẫn mở lại được agent, nên chỉ cần **có ai đó gửi**.

`slp watch [<project>]` đọc `paseo ls -g -a --json` (không gọi model): agent SLP đã xong lượt (`idle`/`closed`, chưa archive) có report mới hơn lần hoạt động cuối của agent cha (`labels["paseo.parent-agent-id"]`, tức Lead) quá `-Grace` phút (mặc định 10) ⇒ **CHỜ LEAD**. Agent `running` mà > 90 phút không cập nhật ⇒ cảnh báo. Thêm `-Nudge` / `--nudge` thì `paseo send` một dòng trỏ tới report cho Lead và Supervisor đang hoạt động trong `agents.md`; mỗi report nhắc tối đa 3 lần, cách nhau ≥ 60 phút (trạng thái ở `<SLP_HOME>/watch-state.json`).

Đặt lịch chạy định kỳ:

| Hệ điều hành | Lệnh | Ghi chú |
|---|---|---|
| Windows | `.\slp.ps1 watch -Install [-Every 15]` / `-Uninstall` | Task Scheduler của user, `StartWhenAvailable` (chạy bù sau khi máy thức), log `<SLP_HOME>\watch.log` |
| Linux | `./slp.sh watch --install [--every 15]` / `--uninstall` | Thêm 1 dòng vào `crontab` của user (đánh dấu `# slp-watch <SLP_HOME>`), cần `python3`. Muốn dùng systemd: tạo `~/.config/systemd/user/slp-watch.{service,timer}` gọi `slp.sh watch --nudge` với `OnUnitActiveSec=15min`, rồi `systemctl --user enable --now slp-watch.timer`; máy không đăng nhập thì cần `loginctl enable-linger $USER` |
| macOS | `./slp.sh watch --install` (cron) | launchd (`~/Library/LaunchAgents/*.plist`, `StartInterval 900`) cũng được; máy sleep thì cron/launchd đều không chạy, dùng `caffeinate -s` hoặc `pmset` nếu cần chạy qua đêm |

Watchdog chỉ đánh thức, không quyết định thay Lead. Agent Paseo phải chạy cùng user với daemon (Paseo Desktop hoặc `paseo daemon`). Hướng phát triển một công cụ xem toàn luồng (cây agent, dòng thời gian, dashboard): [`theo-doi-luong.md`](theo-doi-luong.md).

## 6. Dùng lại Peer hay tạo mới

| Tình huống | Nên làm |
|---|---|
| Việc tiếp theo cùng task hoặc cùng module, Peer vừa xong, context còn gọn (< ~60%) | **Dùng lại** bằng `paseo send` |
| Sửa theo review hoặc fix bug phần Peer vừa viết | Dùng lại |
| Thiết kế mù, review chéo | **Agent mới**, nên chọn provider/model khác họ |
| Task khác hẳn, hoặc Peer đã compact nhiều lần | Agent mới; `paseo archive` con cũ |

## 7. Cơ chế "xong thì báo lại"

| Cơ chế | Dùng cho | Trạng thái |
|---|---|---|
| Peer tự `paseo send <id> --no-wait "<Loại> - <trạng thái> - report: <file>"` | Báo Lead (session gọi `slp run`) và Supervisor đang hoạt động trong `agents.md`; `slp run` đưa sẵn ID + đường dẫn Paseo vào prompt | **Bắt buộc**, cơ chế đánh thức chính |
| `paseo wait <id>` chạy nền | Mọi agent trên Paseo, mọi provider | Dự phòng khi tin nhắn không tới |
| `slp watch -Install` (lịch hệ điều hành) | Bắt trường hợp tin nhắn không tới và Lead đã idle/closed; nhắc Lead + Supervisor | Khuyến nghị cho mọi hub chạy qua đêm (mục 5d) |
| Lệnh shell chạy nền (`claude -p`, `agy -p`, `opencode run`) | Worker chạy một lần | Khả dụng |
| Hook `Stop` / plugin Paseo `agent.turn.after` | Báo tất định ra webhook ngoài | Xem `docs/slp/event-bridge.md` |

## 8. Sáu quy tắc cốt lõi & thiết kế mù

Sáu quy tắc tổng hợp từ 17 setup cộng đồng (đã đưa vào `slp/roles/*.md`):
1. **Báo cáo chuẩn 6 ô** (`RESULT` / `CHALLENGE` / `DECISION_REQUEST` / `BLOCKED`, < 4000 ký tự).
2. **Xong việc ≠ chấp nhận**: Lead review đúng candidate SHA; code đổi thì review lại. Với UI, khi hub/project có công cụ chụp màn hình thì nghiệm thu gồm cả ảnh thật theo skill `slp-visual-qa`, không chỉ test xanh.
3. **Giới hạn theo sự kiện**: tối đa 2 lần làm lại (lần 3 hỏi người dùng); lặp cùng lỗi 2 lần thì dừng `BLOCKED`.
4. **Ba tầng ưu tiên một chiều**: file vai trò → `protocol.md` (< 40 dòng) → bài giao việc (`assignment.md`).
5. **Supervisor chỉ đọc**: mỗi vòng trả về đúng `quiet` / `attention` / `partial` / `failed`.
6. **Phân quyền rõ**: Peer không có công cụ điều phối; mỗi phạm vi một người viết; trinh sát chỉ đọc trước khi chia việc lớn.

**Thiết kế mù (chỉ dùng khi khóa kiến trúc):** Lead viết spec trung tính kèm tiêu chí chấm → giao song song cho 2–3 Peer khác họ model (không đọc bài nhau) → Lead chấm theo tiêu chí đã viết trước rồi ghi quyết định.

## 9. Phân bổ model để tối ưu chi phí

| Việc | Gợi ý | Lý do |
|---|---|---|
| Nhạc trưởng (Lead) | Model mạnh nhất khả dụng (Opus, Gemini 4 Neon…) | Cần phán đoán; chỉ đọc báo cáo và `git diff`, không đọc toàn bộ code |
| Peer viết code phức tạp | Sonnet, Gemini 4, hoặc Codex | Tool use ổn định |
| Peer việc nhỏ / phạm vi rõ | `antigravity/gemini-4-hydrogen`, Sonnet, hoặc mini | Nhanh, tiết kiệm |
| Trinh sát chỉ đọc | Haiku hoặc `gemini-4-hydrogen` | Đọc nhiều, trả về ngắn |
| Supervisor | Haiku / Flash, `paseo schedule --every 30m` | Chỉ đọc log & notes |
| Review độc lập | Khác họ với người viết (vd. viết bằng Claude → review bằng Gemini/Codex) | Bắt lỗi mù điểm của từng họ model |

## 10. Rủi ro và cách giảm

| Rủi ro | Cách giảm |
|---|---|
| Hết hạn mức hoặc rate limit | Chạy 1 Peer ghi code mỗi lúc; đổi nhanh provider dự phòng bằng `slp use`; theo dõi `paseo usage` |
| Mất thông tin khi compact | Mọi thứ quan trọng lưu trong Knowns hoặc `SLP_HOME`; đặt `autoCompactWindow: 400000` cho Claude (`.claude/settings.json`) |
| Peer xung đột code | Một workspace/worktree dùng chung, mỗi lúc 1 người viết; Lead kiểm từng SHA |
| Agent treo chờ xin quyền | Claude mặc định `bypassPermissions`, Antigravity mặc định `full-access`, Codex dùng `auto-review`; hoặc `paseo attach` |
| Sai line ending khi chạy `slp.sh` trên macOS/Linux | `.gitattributes` đã khóa `*.sh` ở `LF` |

## Phụ lục. Gọi CLI agent trực tiếp (không qua Paseo)

- **Antigravity (`agy`)**: `agy -p "<việc>" --model gemini-4-hydrogen --add-dir <SLP_HOME> --dangerously-skip-permissions`
- **Claude Code**: `claude -p "<việc>" --model sonnet`
- **OpenCode**: `opencode run -m openrouter/<provider>/<model> --format json "<việc>"`
