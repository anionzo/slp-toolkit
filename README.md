# slp-toolkit — Bộ công cụ điều phối AI Agent (SLP) & Skill Học Thuật Đa Nền Tảng

Kho mẫu công khai, chạy được trên **Windows, macOS và Linux**, dùng chung cho nhiều AI coding agent (**Antigravity `agy`**, **Claude Code**, **OpenAI Codex**, **OpenCode**, **Pi**, **Grok**, **Cursor**, **GitHub Copilot**…):

1. **Bộ công cụ SLP (Supervisor – Lead – Peer) trên [Paseo](https://paseo.sh)**: Điều phối nhiều AI agent độc lập trên nhiều project, **đổi provider/model linh hoạt theo từng vai trò hoặc từng project** (`use` / `config`), quản lý `inbox` thông minh (`home` / `local` tương thích sandbox Codex + `archive/`), gắn sẵn nhãn Event-Bridge (`slp-task`, `slp-origin`, `slp-report`).
2. **4 Skill chuẩn mở (`.agents/skills/`)**:
   - **2 skill học thuật**: viết/dịch/trích dẫn/trình bày & quy trình nghiên cứu/công bố/phản biện/bảo vệ/AI.
   - **1 skill kỹ thuật** (`ky-thuat-thiet-ke-kiem-chung`): Foundational Thinking, Statecharts & Invariant Verification cho task rủi ro cao (`-Rigour high`), lấy cảm hứng từ [`backnotprop/pstack`](https://github.com/backnotprop/pstack).
   - **1 skill vận hành SLP** (`slp-handoff`): bàn giao ngữ cảnh giữa các session — khi nào cần handoff, lưu context ở đâu (git/SHA, Knowns, inbox), khuôn file bàn giao và checklist khôi phục cho session mới. `slp run` tự trỏ skill này trong prompt của agent mới cho mọi provider.
3. **Cầu nối sự kiện miễn phí (`bridge/`)**: Bộ khung **Cloudflare Worker + D1 SQLite ($0 Free Tier)** + **Paseo plugin (`agent.turn.after`)** để bắn kết quả đã ký HMAC về đúng Bot (Grok Bot / Telegram / Slack…) theo `task_id` mà không cần polling — xem [`bridge/README.md`](bridge/README.md).

---

## Phần 1: Bộ công cụ SLP trên Paseo

### Kiến trúc
```
 Bạn ──► Lead / Nhạc trưởng (session bất kỳ trong Paseo: Claude, Antigravity, Codex…)
             │  slp use ...                        (chọn provider/model theo vai trò hoặc theo project)
             │  slp run <project> <task | file>    (tự áp dụng cấu hình đã chọn)
             │  paseo wait <id>                    (chạy nền → báo lại khi xong)
             ├──► Peer A      antigravity / claude / codex / opencode…   cwd = repo project
             ├──► Peer B      khác họ model (review độc lập / thiết kế mù)
             └──► Supervisor  model nhẹ theo nhịp (chỉ đọc)

 <repo project>/.knowns/             (tùy chọn) nguồn sự thật: docs, task, decision
 $SLP_HOME (mặc định ~/.slp)         projects.json + config.json + projects/<tên>/{config.json, protocol.md, agents.md, inbox/, supervisor-notes.md}
 <slp-toolkit>/                      slp.ps1 (Windows/pwsh) + slp.sh (macOS/Linux) + slp/roles/ + slp/templates/
```

### Yêu cầu theo hệ điều hành
| Hệ điều hành | Script dùng | Yêu cầu |
|---|---|---|
| **Windows** | `.\slp.ps1` | PowerShell 5.1+ (có sẵn) hoặc PowerShell 7 (`pwsh`); [Paseo](https://paseo.sh) Desktop hoặc `@getpaseo/cli` |
| **macOS** | `./slp.sh` (hoặc `pwsh ./slp.ps1`) | `bash`/`zsh` (có sẵn) + `python3` hoặc `node` (không cần `jq`); Paseo Desktop (`/Applications/Paseo.app`) hoặc `npm i -g @getpaseo/cli` |
| **Linux** | `./slp.sh` (hoặc `pwsh ./slp.ps1`) | `bash` + `python3` hoặc `node`; `npm i -g @getpaseo/cli` (hoặc Paseo binary trong `PATH` / `PASEO_BIN`) |

- Bật ít nhất 1 provider trong Paseo (`paseo provider ls`): `claude`, `antigravity` (`agy`), `codex`, `opencode`, `pi`, `grok`, `copilot`…
- [Knowns](https://www.npmjs.com/package/knowns) là tùy chọn (chỉ cần nếu project có `.knowns/`): cài một lần cho cả máy bằng `npm install -g knowns` (cho cả 2 lệnh `knowns` và `kn`).

### Cài đặt nhanh
**Windows (PowerShell):**
```powershell
# Tùy chọn: đặt thư mục lưu dữ liệu điều phối (mặc định: ~/.slp)
$env:SLP_HOME = "$HOME\.slp"

.\slp.ps1 providers                              # xem các provider đang bật trên Paseo
.\slp.ps1 add my-app C:\path\to\my-app           # đăng ký project
```

**macOS / Linux (`bash` / `zsh`):**
```bash
chmod +x ./slp.sh
# Tùy chọn: tạo lệnh ngắn `slp` dùng ở mọi nơi
# ln -sf "$(pwd)/slp.sh" /usr/local/bin/slp

./slp.sh providers                               # xem các provider đang bật trên Paseo
./slp.sh add my-app ~/code/my-app                # đăng ký project
```

---

### Chọn & đổi provider linh hoạt (theo vai trò, toàn bộ, hoặc theo từng project)

Không cần gõ lại `-Provider` / `-Model` ở mỗi lần chạy. Bạn đổi một lần, mọi lệnh `run` sau tự áp dụng — đồng thời có thể phối nhiều nhà cung cấp khác nhau giữa các vai trò và giữa các project:

- **Alias ngắn gọn**: `agy` → `antigravity`, `cc` → `claude`, `cx` → `codex`, `oc` → `opencode` (hỗ trợ cả cú pháp `provider/model`, ví dụ `agy/gemini-4-neon`, `codex/gpt-5.4`).
- **Thứ tự ưu tiên khi chạy `run`**:
  1. Cờ truyền trực tiếp lúc `run` (`-Provider` / `--provider`, `-Model`, `-Mode`, `-Thinking`) — ghi đè 1 lượt.
  2. Cấu hình riêng của project (`<SLP_HOME>/projects/<tên>/config.json`).
  3. Cấu hình toàn cục (`<SLP_HOME>/config.json`).
  4. Tự động dò provider đang `available` đầu tiên trên Paseo (không khóa cứng Claude).
- **Mode mặc định theo từng provider — quyền rất cao, cần hiểu trước khi dùng**: `claude` → `bypassPermissions`, `antigravity` → `full-access` để agent có thể tự chạy/test không bị chặn prompt; đây **không phải chế độ an toàn tối thiểu** và chỉ nên dùng trên repo/môi trường bạn tin cậy. Còn `codex`/`opencode`/`pi`/`grok`… tự dùng `defaultMode` gốc của provider trên Paseo. Luôn có thể siết lại bằng `-Mode` / `--mode` hoặc cấu hình `use ... --mode`.

**Ví dụ (Windows PowerShell — trên macOS/Linux thay `.\slp.ps1` bằng `./slp.sh` và `-Project` bằng `--project`):**
```powershell
# 1. Xem các provider & model hiện có trên máy
.\slp.ps1 providers
.\slp.ps1 models agy

# 2. Đổi TOÀN BỘ vai trò sang 1 nhà cung cấp (báo một câu là đổi hết)
.\slp.ps1 use all agy                            # tất cả lead/peer/supervisor dùng Antigravity
.\slp.ps1 use all claude                         # hoặc chuyển hết sang Claude
.\slp.ps1 use all codex                          # hoặc chuyển hết sang Codex

# 3. Phối nhiều nhà theo vai trò (toàn cục)
.\slp.ps1 use lead claude                        # Lead dùng Claude
.\slp.ps1 use peer agy gemini-4-hydrogen          # Peer dùng Antigravity Gemini 4 Hydrogen
.\slp.ps1 use supervisor agy gemini-4-hydrogen    # Supervisor dùng model nhẹ

# 4. Đổi RIÊNG cho một project (không ảnh hưởng project khác)
.\slp.ps1 use peer codex -Project my-api
.\slp.ps1 use supervisor claude -Project my-api

# 5. Kiểm tra cấu hình hiệu lực (hoặc đặt lại về mặc định)
.\slp.ps1 config                                 # xem cấu hình toàn cục
.\slp.ps1 config my-api                          # xem cấu hình hiệu lực của my-api
.\slp.ps1 config my-api -Reset                   # bỏ override riêng của my-api
```

### Giao việc (`run`) & quản lý `inbox`
```powershell
# Windows (PowerShell)
.\slp.ps1 run my-app "sửa lỗi đăng nhập"                                          # dùng provider/model đã cấu hình cho peer
.\slp.ps1 run my-app abc123                                                       # giao task Knowns theo ID
.\slp.ps1 run my-app "thiết kế retry webhook" -Rigour high                        # bật Foundational Thinking + Statechart + Invariants
.\slp.ps1 run my-app "review bảo mật" -Provider agy/gemini-4-neon -Thinking high  # ghi đè 1 lượt
.\slp.ps1 run my-app "tái cấu trúc" -Worktree                                     # bật 1 worktree dùng chung (chỉ khi cần)
.\slp.ps1 inbox my-app                                                            # xem các file đang mở trong inbox
.\slp.ps1 inbox my-app -Archive                                                   # cất báo cáo/task cũ vào inbox/archive/YYYY-MM/
.\slp.ps1 inbox my-api -Mode local                                                # đặt inbox trong <repo>/.slp/inbox/ (cho Codex/sandbox; tự ignore qua .git/info/exclude)
.\slp.ps1 status my-app                                                           # xem agent SLP đang có trên Paseo
.\slp.ps1 session my-app                                                          # sổ session của project (kể cả đã archive) để đọc tiếp / mở lại
.\slp.ps1 session my-app add -Role lead -Name lead-chinh                          # đăng ký session hiện tại ($env:PASEO_AGENT_ID)
.\slp.ps1 session my-app set peer-0412-101500 -Status archived                    # cập nhật trạng thái
.\slp.ps1 watch                                                                   # watchdog: agent đã xong mà Lead chưa nhặt (không tốn token)
.\slp.ps1 watch -Install -Every 15                                                # đặt lịch Task Scheduler chạy watch -Nudge mỗi 15 phút
.\slp.ps1 hub register -Name supervision                                          # ghi hub.json: máy, đường dẫn, bản toolkit, session đã cài
```
```bash
# macOS / Linux
./slp.sh run my-app "sửa lỗi đăng nhập"
./slp.sh run my-app "thiết kế retry webhook" --rigour high
./slp.sh run my-app "review bảo mật" --provider agy/gemini-4-neon --thinking high
./slp.sh inbox my-app --archive
./slp.sh inbox my-api --mode local
./slp.sh status my-app
./slp.sh session my-app add --role lead --name lead-chinh
./slp.sh session my-app
./slp.sh watch --install --every 15      # cron chạy watch --nudge (cần python3)
```

> **Tương thích sandbox tự động:** Mặc định `inboxMode` là `home` (`<SLP_HOME>/projects/<tên>/inbox/`). Nếu provider hiệu lực là `codex` và bạn chưa ép `inboxMode`, script tự chuyển sang `local` (`<repo>/.slp/inbox/`, tự thêm `.slp/` vào `.git/info/exclude` để không chạm `.gitignore`) nhằm tránh lỗi bị sandbox chặn ghi ngoài `cwd`. Mọi lần `run` đều gắn nhãn Paseo `slp-task`, `slp-origin`, `slp-report` để sẵn sàng nối với Event-Bridge.

Agent xong việc tự `paseo send` báo nhạc trưởng (và Supervisor đã đăng ký trong `agents.md`); nhạc trưởng vẫn chạy nền `paseo wait <id>` làm dự phòng, rồi đọc `<SLP_HOME>/projects/<tên>/inbox/<agent>-report.md`. Giao việc tiếp cho agent cũ: `paseo send <id> --prompt-file <file> --no-wait`.

Lần `run` đầu tiên cho một project sẽ tạo sẵn `projects/<tên>/protocol.md` từ mẫu; **hãy điền file này** (lệnh test, vùng cấm sửa, anti-pattern) trước khi giao việc thật.

### Ba vai trò & quy tắc cốt lõi
Prompt vai trò viết bằng tiếng Anh để mọi LLM đọc ổn định, dùng chung cho mọi project và provider: [`slp/roles/lead.md`](slp/roles/lead.md), [`slp/roles/peer.md`](slp/roles/peer.md), [`slp/roles/supervisor.md`](slp/roles/supervisor.md).

| Vai trò | Làm | Không làm |
|---|---|---|
| **Lead** (nhạc trưởng) | Chia việc theo mẫu bài giao, cập nhật provider qua `slp use` khi người dùng yêu cầu, nghiệm thu đúng commit SHA | Tự viết code; sửa contract khi chưa được duyệt; đóng task `done` |
| **Peer** | Viết code & test trong phạm vi giao, nộp báo cáo khuôn 6 ô, được phản biện | Gọi `paseo`; sửa contract; tự đổi hướng |
| **Supervisor** | Đọc log, git, Knowns theo nhịp; hỏi câu trung tính; trả về `quiet` / `attention` / `partial` / `failed` | Viết code; ra lệnh; gợi ý đáp án |

Quy tắc vận hành chính (chi tiết ở [`docs/slp/README.md`](docs/slp/README.md)):
1. **Một workspace Paseo / project**: Agent chạy thẳng trong repo project (trừ khi bật `-Worktree` / `--worktree`), kiểm `cwd` sau khi tạo; mỗi lúc một Peer ghi code; không xóa Peer sau khi xong (chỉ `paseo archive` để giữ ngữ cảnh và `paseo send`).
2. **Báo cáo chuẩn 6 ô**: Loại chỉ gồm `RESULT` / `CHALLENGE` / `DECISION_REQUEST` / `BLOCKED`, dưới 4000 ký tự.
3. **Xong việc ≠ nghiệm thu**: Lead review đúng candidate SHA; code đổi thì review lại.
4. **Giới hạn theo sự kiện**: Làm lại tối đa 2 lần (lần 3 hỏi người dùng); lặp cùng lỗi 2 lần thì dừng `BLOCKED`.
5. **Ba tầng ưu tiên một chiều**: File vai trò → giao thức project (`protocol.md`) → bài giao việc (`assignment.md`).
6. **Cổng duyệt người dùng**: Sửa contract, merge vào nhánh chính, xóa dữ liệu, deploy, đóng task `done`.

---

## Phần 2: Bộ 4 Skill chuẩn mở đa nền tảng (`.agents/skills/`)

Toàn bộ hướng dẫn được tinh gọn thành **4 skill chuẩn mở** theo đặc tả [Agent Skills](https://agentskills.io/specification) (giữ đầy đủ tài liệu chuyên sâu trong `references/` để agent chỉ nạp đúng file cần thiết, không phình context):

| Skill | Phạm vi |
|---|---|
| **[`hoc-thuat-viet-trinh-bay`](.agents/skills/hoc-thuat-viet-trinh-bay/SKILL.md)** | Văn phong học thuật tiếng Việt (giọng văn, thuật ngữ, lỗi dịch lệch, định dạng, mẫu câu VN↔EN, lỗi tiếng Việt, quy trình LLM tự soát), dịch thuật học thuật EN↔VI (chiến lược câu, thuật ngữ ngành, học vụ/tên riêng), trích dẫn & tài liệu tham khảo (IEEE, APA 7, Harvard, Vancouver, Chicago, quy ước VN, BibTeX/Zotero), trình bày luận văn/đề án Word & LaTeX theo Thông tư 23/2021. |
| **[`hoc-thuat-nghien-cuu`](.agents/skills/hoc-thuat-nghien-cuu/SKILL.md)** | Tìm & kiểm nguồn (chống trích dẫn AI bịa, tạp chí săn mồi/bài rút lại, đạo văn), tổng quan tài liệu & SLR (PRISMA 2020, Kitchenham, khoảng trống nghiên cứu), đề cương nghiên cứu & thuyết minh đề tài, báo cáo thực nghiệm/thống kê/LLM-as-a-judge & chuẩn báo cáo, viết/nộp/trả lời phản biện bài báo khoa học, viết nhận xét phản biện (COPE), bảo vệ luận văn/đề án & slide, sử dụng & khai báo AI tạo sinh đúng quy định. |
| **[`ky-thuat-thiet-ke-kiem-chung`](.agents/skills/ky-thuat-thiet-ke-kiem-chung/SKILL.md)** | Kỹ thuật thiết kế & kiểm chứng cho task rủi ro cao (`-Rigour high` / `--rigour high`): **Foundational Thinking** (chốt cấu trúc dữ liệu, ownership, invariants trước khi code), **Statecharts** (thay cờ boolean rời rạc bằng máy trạng thái rõ ràng), **Invariants & Verification** (types → assertions → property tests → model checking, phản ví dụ counterexample). Lấy cảm hứng từ [`backnotprop/pstack`](https://github.com/backnotprop/pstack) (có thể cài thêm trọn bộ TLA+ gốc bằng `npx skills add backnotprop/pstack`). |
| **[`slp-handoff`](.agents/skills/slp-handoff/SKILL.md)** | Bàn giao ngữ cảnh giữa các session agent: khi nào cần handoff (thay Lead/Peer, khôi phục sau error/compaction, đổi provider, dừng giữa task, kết thúc batch) và khi nào không; context lưu ở đâu (git/SHA, Knowns — kèm cách cài `npm i -g knowns` và fallback khi không có Knowns); khuôn file `handoff-<agent>-<timestamp>.md`; quy trình người đi/người đến; quy tắc riêng cho Lead/Peer/Supervisor. |

### Cài skill cho từng công cụ (Windows & macOS / Linux)
- **Antigravity (`agy`) / OpenAI Codex / OpenCode / Cursor / GitHub Copilot**:
  - Mở trực tiếp repo này: tự nhận diện ngay từ `.agents/skills/`.
  - Cài toàn cục cho mọi project:
    ```powershell
    # Windows (PowerShell)
    New-Item -ItemType Directory -Force "$HOME\.agents\skills" | Out-Null
    Copy-Item -Recurse -Force ".\.agents\skills\*" "$HOME\.agents\skills\"
    ```
    ```bash
    # macOS / Linux
    mkdir -p ~/.agents/skills && cp -R .agents/skills/* ~/.agents/skills/
    ```
- **Claude Code**:
  ```powershell
  # Windows (PowerShell)
  New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
  Copy-Item -Recurse -Force ".\.agents\skills\*" "$HOME\.claude\skills\"
  ```
  ```bash
  # macOS / Linux
  mkdir -p ~/.claude/skills && cp -R .agents/skills/* ~/.claude/skills/
  ```
- **Gemini CLI / Antigravity config toàn cục** (tùy chọn): chép vào `~/.gemini/config/skills/` (hoặc `~/.agents/skills/`).

---

## Cài mới & Cập nhật vào kho điều phối riêng (Hub / Supervision)

Kho `slp-toolkit` này luôn giữ **trắng tinh** (chỉ chứa bộ công cụ, vai trò, khuôn mẫu, 4 skill và mã nguồn cầu nối — **không chứa dữ liệu project hay key bí mật**).

### Cách 1: Tách kho khuôn và kho dữ liệu *(khuyên dùng)*
1. Clone `slp-toolkit` về một thư mục cố định (vd. `~/tools/slp-toolkit` hoặc `C:\tools\slp-toolkit`).
2. Dữ liệu điều phối riêng lưu ở thư mục chỉ định bởi `SLP_HOME` (mặc định `~/.slp`, có thể khởi tạo thành 1 repo git **private** riêng).
3. Khi `slp-toolkit` có bản mới: chỉ cần `git pull` trong `slp-toolkit` và chép lại `.agents/skills/*` sang `~/.agents/skills/` (và `~/.claude/skills/` nếu dùng Claude Code) — dữ liệu trong `SLP_HOME` không bị đụng chạm.

### Cách 2: Đồng bộ vào một kho điều phối riêng (kiểu hub/supervision đã có sẵn)
Nếu bạn để bản chạy của bộ công cụ nằm chung trong kho điều phối riêng (private):
- **Chỉ chép đè nhóm file bộ công cụ**:
  - `slp.ps1`, `slp.sh`, `slp/roles/`, `slp/templates/`, `docs/slp/`, `.agents/skills/`
  - `bridge/worker/` (chép sang thư mục deploy riêng ngoài repo công khai; giữ nguyên `database_id` nếu đã tạo D1) và `bridge/paseo-plugin/`
- **Tuyệt đối KHÔNG ghi đè nhóm file dữ liệu riêng**:
  - `projects.json`, `config.json`, `bridge.json`, `cloud.json`, `cloud/` (outbox, state của cầu nối Itsaplan)
  - `projects/<tên>/{protocol.md, config.json, agents.md, supervisor-notes.md, task-repo.txt, inbox/}`
  - `.knowns/` (nếu kho điều phối có Knowns riêng)

### Cách 3: Dán 1 prompt để AI Agent tự cài / tự cập nhật cho bạn
Mở bất kỳ AI agent nào (Antigravity `agy`, Claude Code, Codex, OpenCode…) tại thư mục kho điều phối của bạn và dán:

```text
Hãy đọc README.md của repo slp-toolkit tại <đường-dẫn-hoặc-URL-slp-toolkit> để cài đặt (hoặc cập nhật) bộ công cụ SLP và bộ 4 skill vào máy / kho điều phối này:
1. Chỉ đồng bộ các file bộ công cụ (slp.ps1, slp.sh, slp/roles/, slp/templates/, docs/slp/) và cài 4 skill từ .agents/skills/ cho các công cụ AI đang có trên máy.
2. Tuyệt đối KHÔNG ghi đè dữ liệu riêng (projects.json, config.json, projects/*, inbox/, .knowns/, bridge.json).
3. Chạy `slp providers` để kiểm tra các provider đang bật trên Paseo, rồi hỏi tôi chọn provider/model mặc định cho Lead, Peer, Supervisor (và inboxMode home/local nếu dùng Codex) để lưu bằng `slp use`.
4. Hỏi tôi có cần dựng thêm Cloudflare Worker Event-Bridge (bridge/) không; nếu có thì chép sang thư mục riêng ngoài repo công khai và hướng dẫn deploy Free Tier.
```

---

## Cấu trúc repo
```
.agents/skills/
  hoc-thuat-viet-trinh-bay/      Skill 1: viết, dịch, trích dẫn & trình bày học thuật (+ references/)
  hoc-thuat-nghien-cuu/          Skill 2: tìm nguồn, tổng quan, đề cương, kết quả, bài báo, phản biện, bảo vệ, AI (+ references/)
  ky-thuat-thiet-ke-kiem-chung/  Skill 3: Foundational Thinking, Statecharts & Invariants (+ references/)
  slp-handoff/                   Skill 4: bàn giao ngữ cảnh giữa các session (slp run tự trỏ vào prompt agent mới)
slp.ps1                          CLI điều phối SLP cho Windows (PowerShell 5.1+) và pwsh đa nền tảng
slp.sh                           CLI điều phối SLP cho macOS & Linux (bash 3.2+, dùng python3 hoặc node)
slp/roles/                       lead.md, peer.md, supervisor.md (tiếng Anh, dùng chung mọi provider)
slp/templates/                   protocol.md (<40 dòng), assignment.md (mẫu bài giao việc), hub/ (wrapper slp.ps1/slp.sh cho hub)
bridge/itsaplan/                 Script bootstrap/mirror project lên Itsaplan
bridge/worker/                   Cloudflare Worker + D1 SQLite ($0 Free Tier): HMAC, dedup, task correlation, cron retry
bridge/paseo-plugin/             Paseo plugin bắt `agent.turn.after` cho mọi provider
bridge/README.md                 Hướng dẫn deploy Event-Bridge miễn phí trong 5 phút
docs/slp/README.md               Tài liệu kiến trúc, quy tắc, phân bổ model, ghi chú Windows/macOS/Linux
docs/slp/event-bridge.md         Thiết kế kiến trúc cầu nối sự kiện (Statechart + 4 Invariants)
docs/slp/itsaplan-bridge.md      Thiết kế cầu nối Itsaplan ↔ SLP: cloud giao việc, Paseo chạy ở máy
docs/slp/itsaplan-notes.md       Ghi chép nghiên cứu Itsaplan/MCP/Paseo, quyết định đã chốt, trạng thái, việc tiếp theo
docs/slp/cai-vao-hub.md          Prompt cho agent tự cài toolkit vào một hub đã có (Supervision…)
docs/slp/theo-doi-luong.md       Thiết kế dự kiến công cụ theo dõi toàn luồng (chưa triển khai)
AGENTS.md                        Hướng dẫn chung cho mọi AI agent
CLAUDE.md                        Hướng dẫn tương thích cho Claude Code
.claude/settings.json            Cấu hình mẫu tùy chọn cho Claude Code (autoCompactWindow 400k, worktree từ HEAD)
.gitattributes                   Giữ chuẩn LF cho slp.sh, .md, .json khi phát triển đa hệ điều hành
```
