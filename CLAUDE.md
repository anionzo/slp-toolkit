# CLAUDE.md

Đọc và tuân theo [`AGENTS.md`](AGENTS.md) (quy tắc chung cho mọi AI agent khi dùng bộ công cụ SLP và bộ skill học thuật trong kho `slp-toolkit`).

## Ghi chú riêng cho Claude Code
- **Bộ 6 Skill chuẩn mở**: Nằm tại `.agents/skills/` (`hoc-thuat-viet-trinh-bay`, `hoc-thuat-nghien-cuu`, `ky-thuat-thiet-ke-kiem-chung`, `slp-handoff`, `slp-cai-hub`, `slp-visual-qa`). Để Claude Code tự nạp, chép chúng vào `~/.claude/skills/` hoặc `.claude/skills/`.
- **Cấu hình mẫu** (`.claude/settings.json`): `autoCompactWindow: 400000`, `worktree.baseRef: "head"`.
- **CLI SLP**: `./slp.ps1` (Windows / pwsh) hoặc `./slp.sh` (macOS / Linux) — lệnh chính: `ls`, `add`, `rm`, `providers`, `models`, `use`, `config`, `inbox`, `run`, `status`, `session`, `watch`, `hub`.
- **Tài liệu đầy đủ**: `docs/slp/README.md` và `slp/roles/{lead,peer,supervisor}.md`.
