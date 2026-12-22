#!/usr/bin/env bash
# slp.sh - CLI điều phối SLP (Supervisor - Lead - Peer) trên Paseo cho macOS & Linux.
# Tương thích bash 3.2+ (macOS mặc định) và Linux; dùng python3 hoặc node cho JSON (không cần jq).
#
# Kho dữ liệu: mặc định ~/.slp, đổi qua biến môi trường SLP_HOME.
#   projects.json               sổ project (tên -> đường dẫn)
#   config.json                 cấu hình toàn cục: provider/model/mode/thinking theo vai trò + inboxMode (home|local)
#   projects/<tên>/             protocol.md, config.json (override riêng), agents.md, supervisor-notes.md, inbox/ (+ archive/)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB="$SCRIPT_DIR"
DATA="${SLP_HOME:-$HOME/.slp}"
REGISTRY="$DATA/projects.json"
GLOBAL_CONFIG="$DATA/config.json"
ROLES_DIR="$HUB/slp/roles"
TEMPLATES_DIR="$HUB/slp/templates"
RIGOUR_SKILL="$HUB/.agents/skills/ky-thuat-thiet-ke-kiem-chung/SKILL.md"
HANDOFF_SKILL="$HUB/.agents/skills/slp-handoff/SKILL.md"
VISUAL_QA_SKILL="$HUB/.agents/skills/slp-visual-qa/SKILL.md"

die() { echo "Lỗi: $*" >&2; exit 1; }

show_help() {
  cat <<'EOF'
slp.sh — CLI điều phối SLP (Supervisor – Lead – Peer) trên Paseo (macOS / Linux)

Cách dùng:
  ./slp.sh ls
  ./slp.sh add <tên> <đường-dẫn>
  ./slp.sh rm <tên>
  ./slp.sh providers
  ./slp.sh models <provider>
  ./slp.sh use <lead|peer|supervisor|all> <provider[/model]> [model] [--mode <m>] [--thinking <t>] [--project <tên>]
  ./slp.sh config [<tên>] [--reset]
  ./slp.sh inbox [<tên>] [--archive] [--mode home|local]
  ./slp.sh run <tên> <task-id | "việc" | file.md> [tùy chọn]
  ./slp.sh status [<tên>]
  ./slp.sh session <tên>                         Sổ session của project (agents.md): đọc tiếp / mở lại
  ./slp.sh session <tên> add [<agent-id>] [--role lead|supervisor|peer] [--name ..] [--provider ..] [--model ..] [--task-id ..]
                                                 Đăng ký session (mặc định: session Paseo hiện tại = $PASEO_AGENT_ID, vai trò lead)
  ./slp.sh session <tên> set <agent-id|tên> --status <đang làm|idle|archived|handed-off|...>
  ./slp.sh watch [<tên>] [--nudge] [--grace <phút>]   Watchdog không tốn token: agent đã xong (có report) mà Lead chưa nhặt;
                                                 --nudge thì paseo send nhắc Lead + Supervisor (cần python3)
  ./slp.sh watch --install [--every <phút>] | --uninstall   Đặt/gỡ cron chạy `watch --nudge` định kỳ (crontab của user)
  ./slp.sh hub [register [--name <tên-hub>]]     Danh tính hub (hub.json): máy, đường dẫn, bản toolkit, session đã cài

Tùy chọn cho run:
  --role <peer|lead|supervisor>    Vai trò (mặc định: peer)
  --provider <provider[/model]>    Alias: agy=antigravity, cc=claude, cx=codex, oc=opencode
  --model <model>                  Ghi đè model 1 lần
  --mode <mode>                    Ghi đè permission/execution mode 1 lần
  --thinking <id>                  Ghi đè mức thinking 1 lần
  --inbox <home|local>             home: SLP_HOME; local: <repo>/.slp/inbox (tự ignore qua .git/info/exclude; codex tự mặc định local)
  --rigour <standard|high>         high: đính kèm skill Foundational Thinking + Statechart + Invariants
  --task-id <id>                   Task ID tương quan (mặc định ID Knowns hoặc slp-<name>)
  --issue-key <KEY-N>              Khóa issue Itsaplan gắn với session (ghi vào sessions.jsonl)
  --origin <user|lead|bot:id>      Nguồn kích hoạt (cho Event-Bridge loop-guard)
  --name <tên-agent>               Tên agent (chữ thường, số, gạch ngang)
  --worktree [--base <nhánh>]      Dùng 1 worktree dùng chung do Paseo quản lý (chỉ khi cần)
  --wait                           Chờ xong rồi in báo cáo
  --dry-run                        Chỉ in lệnh, không tạo agent
  --json                           In đúng một dòng JSON {agentId, name, cwd, reportPath, ...} cho máy đọc (vd. bridge/itsaplan)

Biến môi trường:
  SLP_HOME                         Thư mục dữ liệu SLP (mặc định: ~/.slp)
  PASEO_BIN                        Đường dẫn tới binary paseo (nếu không có trong PATH)
EOF
}

resolve_paseo() {
  if [ -n "${PASEO_BIN:-}" ] && [ -f "$PASEO_BIN" ]; then
    echo "$PASEO_BIN"; return 0
  fi
  if command -v paseo >/dev/null 2>&1; then
    command -v paseo; return 0
  fi
  for cand in \
    "/Applications/Paseo.app/Contents/Resources/bin/paseo" \
    "/opt/homebrew/bin/paseo" \
    "/usr/local/bin/paseo" \
    "$HOME/.local/bin/paseo"
  do
    if [ -x "$cand" ]; then
      echo "$cand"; return 0
    fi
  done
  die "Không tìm thấy Paseo CLI. Cài Paseo (https://paseo.sh hoặc npm i -g @getpaseo/cli), thêm vào PATH, hoặc đặt biến PASEO_BIN."
}

# Tìm runtime JSON (kiểm tra chạy thật để tránh stub python3 chưa cài trên macOS/Windows)
if command -v python3 >/dev/null 2>&1 && python3 -c "import json" >/dev/null 2>&1; then
  JSON_RT="python3"
elif command -v node >/dev/null 2>&1 && node -e "JSON.parse('{}')" >/dev/null 2>&1; then
  JSON_RT="node"
else
  JSON_RT=""
fi

require_json_rt() {
  [ -n "$JSON_RT" ] || die "Cần có python3 hoặc node để đọc/ghi JSON."
}

# Chạy đoạn xử lý JSON bằng python3 hoặc node (truyền mã qua -c / -e để giữ nguyên stdin cho pipe).
slp_json() {
  require_json_rt
  if [ "$JSON_RT" = "python3" ]; then
    python3 -c '
import json, os, sys

op = sys.argv[1]
ALIASES = {"agy": "antigravity", "antigravity": "antigravity", "cc": "claude", "claude": "claude", "cx": "codex", "codex": "codex", "oc": "opencode", "opencode": "opencode"}

def norm_spec(raw_p, raw_m=""):
    p = (raw_p or "").strip()
    m = (raw_m or "").strip()
    if "/" in p:
        head, tail = p.split("/", 1)
        p = head.strip().lower()
        if not m and tail.strip():
            m = tail.strip()
    elif p:
        p = p.lower()
    if p in ALIASES:
        p = ALIASES[p]
    return p, m

def default_mode(p):
    if p == "claude": return "bypassPermissions"
    if p == "antigravity": return "full-access"
    if p == "devin": return "bypass"
    return ""

def load_json(path):
    if not path or not os.path.isfile(path): return {}
    with open(path, "r", encoding="utf-8") as f:
        s = f.read().strip()
        return json.loads(s) if s else {}

def save_json(path, obj):
    parent = os.path.dirname(path)
    if parent: os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write("\n")

def parse_mixed_json(raw, marker):
    idx = raw.find(marker)
    if idx < 0: return None
    try: return json.loads(raw[idx:])
    except Exception: return None

def get_role_entry(c, r):
    v = c.get(r)
    if isinstance(v, dict): return v
    d = c.get("default")
    return d if isinstance(d, dict) else {}

if op == "norm":
    p, m = norm_spec(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "")
    print(f"{p}|{m}")
elif op == "reg_ls":
    reg = load_json(sys.argv[2])
    if not reg:
        print("EMPTY")
    else:
        for k in sorted(reg.keys()):
            path = reg[k]
            ex = os.path.exists(path)
            gt = os.path.exists(os.path.join(path, ".git"))
            kn = os.path.exists(os.path.join(path, ".knowns"))
            print(f"{k}|{path}|{ex}|{gt}|{kn}")
elif op == "reg_add":
    reg = load_json(sys.argv[2])
    reg[sys.argv[3]] = os.path.realpath(sys.argv[4])
    save_json(sys.argv[2], reg)
    print(reg[sys.argv[3]])
elif op == "reg_rm":
    reg = load_json(sys.argv[2])
    if sys.argv[3] not in reg:
        sys.exit(2)
    del reg[sys.argv[3]]
    save_json(sys.argv[2], reg)
elif op == "reg_get":
    reg = load_json(sys.argv[2])
    if sys.argv[3] not in reg:
        sys.exit(2)
    print(reg[sys.argv[3]])
elif op == "cfg_set":
    cfg_path, role, prov, model, mode, thinking = sys.argv[2:8]
    cfg = load_json(cfg_path)
    roles = ["lead", "peer", "supervisor"] if role == "all" else [role]
    for r in roles:
        entry = {"provider": prov}
        if model: entry["model"] = model
        if mode: entry["mode"] = mode
        if thinking: entry["thinking"] = thinking
        cfg[r] = entry
    save_json(cfg_path, cfg)
elif op == "cfg_set_inbox":
    cfg_path, mode = sys.argv[2:4]
    cfg = load_json(cfg_path)
    cfg["inboxMode"] = mode
    save_json(cfg_path, cfg)
elif op == "cfg_resolve":
    g_path, p_path, proj_name, role, cli_p, cli_m, cli_mode, cli_think, avail_first = sys.argv[2:11]
    caller = (sys.argv[11:15] + ["", "", "", ""])[:4]
    g_cfg = load_json(g_path)
    p_cfg = load_json(p_path) if proj_name else {}
    p_e, g_e = get_role_entry(p_cfg, role), get_role_entry(g_cfg, role)
    cp, cm = norm_spec(cli_p, cli_m)
    if cp:
        ep, em, emode, ethink, src = cp, cm, cli_mode, cli_think, "cli"
    elif p_e.get("provider"):
        ep, em, emode, ethink, src = p_e.get("provider",""), cli_m or p_e.get("model",""), cli_mode or p_e.get("mode",""), cli_think or p_e.get("thinking",""), f"project:{proj_name}"
    elif g_e.get("provider"):
        ep, em, emode, ethink, src = g_e.get("provider",""), cli_m or g_e.get("model",""), cli_mode or g_e.get("mode",""), cli_think or g_e.get("thinking",""), "global"
    elif caller[0]:
        ep, em, emode, ethink, src = caller[0], cli_m or caller[1], cli_mode, cli_think or caller[2], "caller:" + caller[3][:7]
    else:
        ep, em, emode, ethink, src = avail_first, cli_m, cli_mode, cli_think, "auto"
    ep, em = norm_spec(ep, em)
    if not emode: emode = default_mode(ep)
    print(f"{ep}|{em}|{emode}|{ethink}|{src}")
elif op == "inbox_resolve":
    g_path, p_path, proj_name, cli_ib, eff_p = sys.argv[2:7]
    if cli_ib in ("home", "local"):
        print(f"{cli_ib}|cli")
    else:
        p_cfg = load_json(p_path) if proj_name else {}
        g_cfg = load_json(g_path)
        if p_cfg.get("inboxMode") in ("home", "local"):
            m = p_cfg["inboxMode"]
            print(f"{m}|project:{proj_name}")
        elif g_cfg.get("inboxMode") in ("home", "local"):
            m = g_cfg["inboxMode"]
            print(f"{m}|global")
        elif eff_p == "codex":
            print("local|auto:codex-sandbox")
        else:
            print("home|default")
elif op == "providers_parse":
    data = parse_mixed_json(sys.stdin.read(), "[") or []
    sub = sys.argv[2]
    if sub == "table":
        for x in data:
            print("|".join(str(x.get(k, "") or "") for k in ("provider", "status", "enabled", "defaultMode")))
    elif sub == "first_avail":
        for x in data:
            if x.get("status") == "available" and x.get("enabled") == "Enabled":
                print(x.get("provider","")); break
    elif sub == "check":
        want = sys.argv[3]
        avail = [x.get("provider","") for x in data if x.get("status") == "available" and x.get("enabled") == "Enabled"]
        hit = next((x for x in data if x.get("provider") == want), None)
        if not hit:
            print("MISSING|" + ", ".join(avail))
        elif hit.get("status") != "available" or hit.get("enabled") != "Enabled":
            st, en = hit.get("status"), hit.get("enabled")
            print(f"UNAVAIL|status={st}, enabled={en}; khả dụng: " + ", ".join(avail))
        else:
            print("OK")
elif op == "ws_find":
    data = parse_mixed_json(sys.stdin.read(), "[") or []
    want = os.path.realpath(sys.argv[2]).rstrip("/")
    for x in data:
        cwd = str(x.get("cwd") or "").rstrip("/")
        if cwd == want or (cwd and os.path.realpath(cwd).rstrip("/") == want):
            print(x.get("workspaceId","")); break
elif op == "ws_find_wt":
    data = parse_mixed_json(sys.stdin.read(), "[") or []
    slug = sys.argv[2]
    for x in data:
        cwd = str(x.get("cwd") or "").rstrip("/")
        if x.get("isolation") == "worktree" and os.path.basename(cwd) == slug:
            wid = x.get("workspaceId", "")
            print(f"{cwd}|{wid}"); break
elif op == "json_fields":
    obj = parse_mixed_json(sys.stdin.read(), "{") or {}
    print("|".join(str(obj.get(k, "") or "") for k in sys.argv[2:]))
elif op == "json_obj":
    kv = sys.argv[2:]
    obj = {}
    for i in range(0, len(kv) - 1, 2):
        k, v = kv[i], kv[i + 1]
        obj[k] = (v == "true") if k == "dryRun" else (v if v != "" else None)
    print(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))
' "$@"
  else
    node -e '
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(1);
const op = args[0];
const ALIASES = { agy: "antigravity", antigravity: "antigravity", cc: "claude", claude: "claude", cx: "codex", codex: "codex", oc: "opencode", opencode: "opencode" };
function normSpec(rawP, rawM = "") {
  let p = (rawP || "").trim(), m = (rawM || "").trim();
  if (p.includes("/")) {
    const i = p.indexOf("/");
    const head = p.slice(0, i).trim().toLowerCase(), tail = p.slice(i + 1).trim();
    p = head; if (!m && tail) m = tail;
  } else if (p) p = p.toLowerCase();
  if (ALIASES[p]) p = ALIASES[p];
  return [p, m];
}
function defaultMode(p) { return p === "claude" ? "bypassPermissions" : p === "antigravity" ? "full-access" : p === "devin" ? "bypass" : ""; }
function loadJson(f) { if (!f || !fs.existsSync(f)) return {}; const s = fs.readFileSync(f, "utf8").trim(); return s ? JSON.parse(s) : {}; }
function saveJson(f, o) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const sorted = Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));
  fs.writeFileSync(f, JSON.stringify(sorted, null, 2) + "\n", "utf8");
}
function parseMixed(raw, marker) { const i = raw.indexOf(marker); if (i < 0) return null; try { return JSON.parse(raw.slice(i)); } catch { return null; } }
function getRoleEntry(c, r) {
  if (c[r] && typeof c[r] === "object" && !Array.isArray(c[r])) return c[r];
  if (c.default && typeof c.default === "object" && !Array.isArray(c.default)) return c.default;
  return {};
}
const stdin = ["providers_parse","ws_find","ws_find_wt","json_fields"].includes(op) ? fs.readFileSync(0, "utf8") : "";

if (op === "norm") {
  const [p, m] = normSpec(args[1], args[2] || ""); console.log(`${p}|${m}`);
} else if (op === "reg_ls") {
  const reg = loadJson(args[1]); const keys = Object.keys(reg).sort();
  if (!keys.length) console.log("EMPTY");
  else for (const k of keys) {
    const d = reg[k];
    console.log(`${k}|${d}|${fs.existsSync(d)}|${fs.existsSync(path.join(d,".git"))}|${fs.existsSync(path.join(d,".knowns"))}`);
  }
} else if (op === "reg_add") {
  const reg = loadJson(args[1]); reg[args[2]] = fs.realpathSync(args[3]); saveJson(args[1], reg); console.log(reg[args[2]]);
} else if (op === "reg_rm") {
  const reg = loadJson(args[1]); if (!(args[2] in reg)) process.exit(2); delete reg[args[2]]; saveJson(args[1], reg);
} else if (op === "reg_get") {
  const reg = loadJson(args[1]); if (!(args[2] in reg)) process.exit(2); console.log(reg[args[2]]);
} else if (op === "cfg_set") {
  const [, cfgPath, role, prov, model, mode, thinking] = args;
  const cfg = loadJson(cfgPath);
  const roles = role === "all" ? ["lead", "peer", "supervisor"] : [role];
  for (const r of roles) {
    const e = { provider: prov };
    if (model) e.model = model; if (mode) e.mode = mode; if (thinking) e.thinking = thinking;
    cfg[r] = e;
  }
  saveJson(cfgPath, cfg);
} else if (op === "cfg_set_inbox") {
  const [, cfgPath, mode] = args;
  const cfg = loadJson(cfgPath);
  cfg.inboxMode = mode;
  saveJson(cfgPath, cfg);
} else if (op === "cfg_resolve") {
  const [, gPath, pPath, projName, role, cliP, cliM, cliMode, cliThink, availFirst, callerP = "", callerM = "", callerT = "", callerId = ""] = args;
  const gCfg = loadJson(gPath), pCfg = projName ? loadJson(pPath) : {};
  const ge = getRoleEntry(gCfg, role), pe = getRoleEntry(pCfg, role);
  const [cp, cm] = normSpec(cliP, cliM);
  let ep, em, emode, ethink, src;
  if (cp) { ep = cp; em = cm; emode = cliMode; ethink = cliThink; src = "cli"; }
  else if (pe.provider) { ep = pe.provider; em = cliM || pe.model || ""; emode = cliMode || pe.mode || ""; ethink = cliThink || pe.thinking || ""; src = `project:${projName}`; }
  else if (ge.provider) { ep = ge.provider; em = cliM || ge.model || ""; emode = cliMode || ge.mode || ""; ethink = cliThink || ge.thinking || ""; src = "global"; }
  else if (callerP) { ep = callerP; em = cliM || callerM; emode = cliMode; ethink = cliThink || callerT; src = `caller:${callerId.slice(0, 7)}`; }
  else { ep = availFirst || ""; em = cliM; emode = cliMode; ethink = cliThink; src = "auto"; }
  [ep, em] = normSpec(ep, em);
  if (!emode) emode = defaultMode(ep);
  console.log(`${ep}|${em}|${emode}|${ethink}|${src}`);
} else if (op === "inbox_resolve") {
  const [, gPath, pPath, projName, cliIb, effP] = args;
  if (cliIb === "home" || cliIb === "local") console.log(`${cliIb}|cli`);
  else {
    const pCfg = projName ? loadJson(pPath) : {}, gCfg = loadJson(gPath);
    if (pCfg.inboxMode === "home" || pCfg.inboxMode === "local") console.log(`${pCfg.inboxMode}|project:${projName}`);
    else if (gCfg.inboxMode === "home" || gCfg.inboxMode === "local") console.log(`${gCfg.inboxMode}|global`);
    else if (effP === "codex") console.log("local|auto:codex-sandbox");
    else console.log("home|default");
  }
} else if (op === "providers_parse") {
  const data = parseMixed(stdin, "[") || []; const sub = args[1];
  if (sub === "table") data.forEach(x => console.log(`${x.provider||""}|${x.status||""}|${x.enabled||""}|${x.defaultMode||""}`));
  else if (sub === "first_avail") { const h = data.find(x => x.status === "available" && x.enabled === "Enabled"); if (h) console.log(h.provider); }
  else if (sub === "check") {
    const want = args[2];
    const avail = data.filter(x => x.status === "available" && x.enabled === "Enabled").map(x => x.provider).join(", ");
    const hit = data.find(x => x.provider === want);
    if (!hit) console.log(`MISSING|${avail}`);
    else if (hit.status !== "available" || hit.enabled !== "Enabled") console.log(`UNAVAIL|status=${hit.status}, enabled=${hit.enabled}; khả dụng: ${avail}`);
    else console.log("OK");
  }
} else if (op === "ws_find") {
  const data = parseMixed(stdin, "[") || []; const want = fs.realpathSync(args[1]).replace(/\/+$/, "");
  for (const x of data) {
    const c = String(x.cwd || "").replace(/\/+$/, "");
    let rc = c; try { if (c && fs.existsSync(c)) rc = fs.realpathSync(c).replace(/\/+$/, ""); } catch {}
    if (c === want || rc === want) { console.log(x.workspaceId || ""); break; }
  }
} else if (op === "ws_find_wt") {
  const data = parseMixed(stdin, "[") || []; const slug = args[1];
  for (const x of data) {
    const c = String(x.cwd || "").replace(/\/+$/, "");
    if (x.isolation === "worktree" && path.basename(c) === slug) { console.log(`${c}|${x.workspaceId || ""}`); break; }
  }
} else if (op === "json_fields") {
  const obj = parseMixed(stdin, "{") || {};
  console.log(args.slice(1).map(k => obj[k] || "").join("|"));
} else if (op === "json_obj") {
  const kv = args.slice(1), obj = {};
  for (let i = 0; i + 1 < kv.length; i += 2) {
    const k = kv[i], v = kv[i + 1];
    obj[k] = k === "dryRun" ? v === "true" : (v !== "" ? v : null);
  }
  console.log(JSON.stringify(obj));
}
' "$@"
  fi
}

ensure_git_exclude_slp() {
  local repo_dir="$1"
  [ -e "$repo_dir/.git" ] || return 0
  local git_dir="$repo_dir/.git"
  if [ -f "$git_dir" ]; then
    local g
    g="$(sed -n 's/^gitdir:[[:space:]]*//p' "$git_dir" | tr -d '\r\n')"
    case "$g" in /*) git_dir="$g" ;; *) git_dir="$repo_dir/$g" ;; esac
    if [ -f "$git_dir/commondir" ]; then
      local c
      c="$(tr -d '\r\n' < "$git_dir/commondir")"
      case "$c" in /*) git_dir="$c" ;; *) git_dir="$git_dir/$c" ;; esac
    fi
  fi
  mkdir -p "$git_dir/info"
  local ex="$git_dir/info/exclude"
  if [ ! -f "$ex" ] || ! grep -Eq '^\.slp/?[[:space:]]*$' "$ex"; then
    printf '\n.slp/\n' >> "$ex"
  fi
}

resolve_inbox_dir() {
  local proj="$1" run_dir="$2" ib_mode="$3"
  if [ "$ib_mode" = "local" ]; then
    local d="$run_dir/.slp/inbox"
    mkdir -p "$d"
    ensure_git_exclude_slp "$run_dir"
    echo "$d"
  else
    local d="$DATA/projects/$proj/inbox"
    mkdir -p "$d"
    echo "$d"
  fi
}

get_project_path() {
  local name="$1"
  [ -n "$name" ] || die "Thiếu tên project. Xem: ./slp.sh ls"
  local p
  if ! p="$(slp_json reg_get "$REGISTRY" "$name")"; then
    die "Chưa nhớ project '$name'. Thêm bằng: ./slp.sh add $name <đường-dẫn>"
  fi
  [ -d "$p" ] || die "Đường dẫn của '$name' không còn tồn tại: $p"
  echo "$p"
}

init_state() {
  local name="$1"
  local state="$DATA/projects/$name"
  mkdir -p "$state/inbox"
  if [ ! -f "$state/supervisor-notes.md" ]; then
    printf '# supervisor-notes.md (%s)\n' "$name" > "$state/supervisor-notes.md"
  fi
  if [ ! -f "$state/protocol.md" ] && [ -f "$TEMPLATES_DIR/protocol.md" ]; then
    sed "s/<tên>/$name/g" "$TEMPLATES_DIR/protocol.md" > "$state/protocol.md"
  fi
  if [ ! -f "$state/agents.md" ]; then
    printf '# SLP agents (%s)\n\n| Thời điểm | Tên | Vai trò | Provider | Model | Agent ID | Task | Trạng thái |\n|---|---|---|---|---|---|---|---|\n' "$name" > "$state/agents.md"
  fi
  echo "$state"
}

# agents.md = sổ session bền của project: mỗi dòng một agent/session (Paseo agent id hoặc session id của CLI khác).
US="$(printf '\037')"

# In các dòng dữ liệu: số-dòng US thời-điểm US tên US vai-trò US provider US model US id US task US trạng-thái
agents_rows() {
  awk '
    { sub(/\r$/, "") }
    /^[[:space:]]*\|/ {
      if ($0 ~ /^[[:space:]]*\|[[:space:]|:-]+\|[[:space:]]*$/ || $0 ~ /\|[[:space:]]*Agent ID[[:space:]]*\|/) next
      n = split($0, c, "|")
      if (n < 10) next
      out = NR
      for (i = 2; i <= 9; i++) { v = c[i]; gsub(/^[[:space:]]+|[[:space:]]+$/, "", v); out = out "\037" v }
      print out
    }' "$1"
}

agents_row() {
  local out="|" v
  for v in "$@"; do
    v="$(printf '%s' "$v" | tr '|' '/' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [ -n "$v" ] || v="-"
    out="$out $v |"
  done
  printf '%s\n' "$out"
}

agents_replace_line() {
  local tmp="$1.tmp.$$"
  SLP_ROW="$3" awk -v n="$2" 'NR == n { print ENVIRON["SLP_ROW"]; next } { print }' "$1" > "$tmp" && mv "$tmp" "$1"
}

# Provider|model|thinking|id của session Paseo đang gọi lệnh (Supervisor/Lead) để làm mặc định, không gắn cứng model nào.
caller_spec() {
  if [ -z "${PASEO_AGENT_ID:-}" ] || [ -n "${SLP_NO_CALLER_DEFAULT:-}" ] || [ -z "${PASEO:-}" ]; then printf '|||'; return 0; fi
  "$PASEO" inspect "$PASEO_AGENT_ID" --json 2>/dev/null | slp_json json_fields Provider Model Thinking Id || printf '|||'
}

# Ai cần được báo khi agent mới xong lượt: "lead <caller>, supervisor <id>" (session gọi lệnh + Supervisor còn hoạt động mới nhất).
agents_notify_targets() {
  local file="$1" caller="$2" out="" sup=""
  [ -n "$caller" ] && out="lead $caller"
  if [ -f "$file" ]; then
    sup="$(agents_rows "$file" | SLP_C="$caller" awk -F"$US" '$4 == "supervisor" && $7 != ENVIRON["SLP_C"] && tolower($9) !~ /archiv|handed-off|closed|stopped/ { id = $7 } END { print id }')"
  fi
  if [ -n "$sup" ]; then out="${out:+$out, }supervisor $sup"; fi
  printf '%s' "$out"
}

# Danh tính hub (<SLP_HOME>/hub.json) + nhật ký dòng dõi session (projects/<tên>/sessions.jsonl): session nào tạo/đăng ký agent nào, ở hub/máy nào.
json_esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\r\n'; }
host_name() { hostname 2>/dev/null || uname -n; }
hub_field() { [ -f "$DATA/hub.json" ] && slp_json json_fields "$1" < "$DATA/hub.json" 2>/dev/null || true; }
session_event() {
  local proj="$1" dir="$DATA/projects/$1" out kv
  shift
  [ -d "$dir" ] || return 0
  out="{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"hubId\":\"$(json_esc "$(hub_field hubId)")\",\"host\":\"$(json_esc "$(host_name)")\",\"project\":\"$(json_esc "$proj")\",\"by\":\"$(json_esc "${PASEO_AGENT_ID:-}")\""
  for kv in "$@"; do out="$out,\"${kv%%=*}\":\"$(json_esc "${kv#*=}")\""; done
  printf '%s}\n' "$out" >> "$dir/sessions.jsonl"
}

agents_has_id() {
  agents_rows "$1" | SLP_T="$2" awk -F"$US" '$7 == ENVIRON["SLP_T"] { f = 1 } END { exit !f }'
}

CMD="${1:-help}"
if [ "$CMD" = "help" ] || [ "$CMD" = "-h" ] || [ "$CMD" = "--help" ]; then
  show_help; exit 0
fi
shift || true

mkdir -p "$DATA"
case "$CMD" in
  providers|models|use|config|run|status|watch) PASEO="$(resolve_paseo)" ;;
  *) PASEO="" ;;
esac

case "$CMD" in
  ls)
    out="$(slp_json reg_ls "$REGISTRY")"
    if [ "$out" = "EMPTY" ]; then
      echo "Chưa có project nào. Thêm bằng: ./slp.sh add <tên> <đường-dẫn>"
    else
      printf '%-20s %-45s %-7s %-6s %-6s\n' "Project" "Path" "Exists" "Git" "Knowns"
      printf '%-20s %-45s %-7s %-6s %-6s\n' "-------" "----" "------" "---" "------"
      printf '%s\n' "$out" | while IFS='|' read -r k p ex gt kn; do
        printf '%-20s %-45s %-7s %-6s %-6s\n' "$k" "$p" "$ex" "$gt" "$kn"
      done
    fi
    ;;

  add)
    name="${1:-}"; dir="${2:-}"
    [ -n "$name" ] && [ -n "$dir" ] || die "Dùng: ./slp.sh add <tên> <đường-dẫn>"
    printf '%s' "$name" | grep -Eq '^[a-z0-9-]+$' || die "Tên project chỉ gồm chữ thường, số và dấu gạch ngang."
    [ -d "$dir" ] || die "Không tìm thấy thư mục: $dir"
    full="$(slp_json reg_add "$REGISTRY" "$name" "$dir")"
    echo "Đã nhớ: $name -> $full"
    ;;

  rm)
    name="${1:-}"
    [ -n "$name" ] || die "Dùng: ./slp.sh rm <tên>"
    slp_json reg_rm "$REGISTRY" "$name" || die "Chưa nhớ project '$name'."
    echo "Đã bỏ nhớ '$name' (không đụng vào project và projects/$name/)."
    ;;

  providers)
    raw="$("$PASEO" provider ls --json 2>&1 || true)"
    table="$(printf '%s' "$raw" | slp_json providers_parse table)"
    [ -n "$table" ] || die "Không đọc được danh sách provider từ Paseo (kiểm tra Paseo đang chạy)."
    printf '%-15s %-13s %-10s %s\n' "Provider" "Status" "Enabled" "DefaultMode"
    printf '%-15s %-13s %-10s %s\n' "--------" "------" "-------" "-----------"
    printf '%s\n' "$table" | while IFS='|' read -r p st en dm; do
      printf '%-15s %-13s %-10s %s\n' "$p" "$st" "$en" "$dm"
    done
    echo ""
    echo "Alias hỗ trợ: agy -> antigravity | cc -> claude | cx -> codex | oc -> opencode"
    echo "Xem model:    ./slp.sh models <provider>"
    echo "Đổi mặc định: ./slp.sh use <lead|peer|supervisor|all> <provider[/model]> [model] [--project <tên>]"
    ;;

  models)
    raw_p="${1:-}"
    [ -n "$raw_p" ] || die "Dùng: ./slp.sh models <provider>  (vd: agy, claude, codex, opencode, pi, grok)"
    IFS='|' read -r p _ <<EOF
$(slp_json norm "$raw_p" "")
EOF
    "$PASEO" provider models "$p"
    ;;

  use)
    target_role="${1:-}"; raw_p="${2:-}"; raw_m=""
    [ -n "$target_role" ] && [ -n "$raw_p" ] || die "Dùng: ./slp.sh use <lead|peer|supervisor|all> <provider[/model]> [model] [--mode ...] [--thinking ...] [--project <tên>]"
    shift 2
    target_role="$(printf '%s' "$target_role" | tr '[:upper:]' '[:lower:]')"
    case "$target_role" in
      lead|peer|supervisor|all) ;;
      *) die "Vai trò phải là: lead | peer | supervisor | all" ;;
    esac
    mode=""; thinking=""; proj=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --mode) mode="${2:-}"; shift 2 ;;
        --thinking) thinking="${2:-}"; shift 2 ;;
        --project|-p) proj="${2:-}"; shift 2 ;;
        --*) die "Cờ không hợp lệ: $1" ;;
        *) if [ -z "$raw_m" ]; then raw_m="$1"; shift; else die "Tham số thừa: $1"; fi ;;
      esac
    done
    IFS='|' read -r prov model <<EOF
$(slp_json norm "$raw_p" "$raw_m")
EOF
    [ -n "$prov" ] || die "Provider không hợp lệ."

    raw_prov="$("$PASEO" provider ls --json 2>&1 || true)"
    chk="$(printf '%s' "$raw_prov" | slp_json providers_parse check "$prov")"
    case "$chk" in
      MISSING\|*) echo "Cảnh báo: Provider '$prov' không có trong 'paseo provider ls'. Đang khả dụng: ${chk#MISSING|}" >&2 ;;
      UNAVAIL\|*) echo "Cảnh báo: Provider '$prov' hiện chưa sẵn sàng (${chk#UNAVAIL|})." >&2 ;;
    esac

    cfg_path="$GLOBAL_CONFIG"; scope_label="toàn cục"
    if [ -n "$proj" ]; then
      get_project_path "$proj" >/dev/null
      cfg_path="$DATA/projects/$proj/config.json"
      scope_label="project '$proj'"
    fi
    slp_json cfg_set "$cfg_path" "$target_role" "$prov" "$model" "$mode" "$thinking"
    msg="Đã cập nhật ($scope_label): $target_role -> provider=$prov"
    [ -n "$model" ] && msg="$msg model=$model"
    [ -n "$mode" ] && msg="$msg mode=$mode"
    [ -n "$thinking" ] && msg="$msg thinking=$thinking"
    echo "$msg"
    ;;

  config)
    proj=""; reset=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --reset) reset=1; shift ;;
        --project|-p) proj="${2:-}"; shift 2 ;;
        --*) die "Cờ không hợp lệ: $1" ;;
        *) proj="$1"; shift ;;
      esac
    done
    if [ "$reset" -eq 1 ]; then
      if [ -n "$proj" ]; then
        p_cfg="$DATA/projects/$proj/config.json"
        if [ -f "$p_cfg" ]; then rm -f "$p_cfg"; echo "Đã xóa cấu hình riêng của '$proj' (quay về dùng toàn cục)."; else echo "'$proj' chưa có cấu hình riêng."; fi
      else
        if [ -f "$GLOBAL_CONFIG" ]; then rm -f "$GLOBAL_CONFIG"; echo "Đã xóa cấu hình toàn cục (quay về tự dò provider)."; else echo "Chưa có cấu hình toàn cục."; fi
      fi
      exit 0
    fi
    [ -z "$proj" ] || get_project_path "$proj" >/dev/null
    raw_prov="$("$PASEO" provider ls --json 2>&1 || true)"
    first_avail="$(printf '%s' "$raw_prov" | slp_json providers_parse first_avail)"
    if [ -n "$proj" ]; then echo "Cấu hình hiệu lực cho project '$proj' (SLP_HOME = $DATA):"; else echo "Cấu hình hiệu lực toàn cục (SLP_HOME = $DATA):"; fi
    printf '%-12s %-14s %-28s %-18s %-10s %s\n' "Role" "Provider" "Model" "Mode" "Thinking" "Source"
    printf '%-12s %-14s %-28s %-18s %-10s %s\n' "----" "--------" "-----" "----" "--------" "------"
    peer_prov=""
    IFS='|' read -r c_p c_m c_t c_id <<EOF
$(caller_spec)
EOF
    for r in lead peer supervisor; do
      IFS='|' read -r ep em emode ethink src <<EOF
$(slp_json cfg_resolve "$GLOBAL_CONFIG" "$DATA/projects/$proj/config.json" "$proj" "$r" "" "" "" "" "$first_avail" "$c_p" "$c_m" "$c_t" "$c_id")
EOF
      [ "$r" = "peer" ] && peer_prov="$ep"
      printf '%-12s %-14s %-28s %-18s %-10s %s\n' "$r" "$ep" "$em" "$emode" "$ethink" "$src"
    done
    IFS='|' read -r ib_mode ib_src <<EOF
$(slp_json inbox_resolve "$GLOBAL_CONFIG" "$DATA/projects/$proj/config.json" "$proj" "" "$peer_prov")
EOF
    echo "InboxMode: $ib_mode (source=$ib_src)   [đổi bằng: ./slp.sh inbox ${proj:+$proj }--mode home|local]"
    ;;

  inbox)
    proj=""; ib_set=""; arch=0; cli_ib=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --archive) arch=1; shift ;;
        --mode) ib_set="${2:-}"; shift 2 ;;
        --inbox) cli_ib="${2:-}"; shift 2 ;;
        --project|-p) proj="${2:-}"; shift 2 ;;
        --*) die "Cờ không hợp lệ: $1" ;;
        *) proj="$1"; shift ;;
      esac
    done
    if [ -n "$ib_set" ]; then
      ib_set="$(printf '%s' "$ib_set" | tr '[:upper:]' '[:lower:]')"
      case "$ib_set" in home|local) ;; *) die "Inbox mode chỉ nhận: home | local" ;; esac
      cfg_path="$GLOBAL_CONFIG"; label="toàn cục"
      if [ -n "$proj" ]; then
        p_path="$(get_project_path "$proj")"
        cfg_path="$DATA/projects/$proj/config.json"
        label="project '$proj'"
        [ "$ib_set" = "local" ] && ensure_git_exclude_slp "$p_path"
      fi
      slp_json cfg_set_inbox "$cfg_path" "$ib_set"
      echo "Đã đặt inboxMode ($label) -> $ib_set"
      exit 0
    fi
    [ -n "$proj" ] || die "Dùng: ./slp.sh inbox <tên-project> [--archive] [--mode home|local]"
    p_path="$(get_project_path "$proj")"
    IFS='|' read -r peer_p _ _ _ _ <<EOF
$(slp_json cfg_resolve "$GLOBAL_CONFIG" "$DATA/projects/$proj/config.json" "$proj" "peer" "" "" "" "" "")
EOF
    IFS='|' read -r ib_mode ib_src <<EOF
$(slp_json inbox_resolve "$GLOBAL_CONFIG" "$DATA/projects/$proj/config.json" "$proj" "$cli_ib" "$peer_p")
EOF
    inbox_dir="$(resolve_inbox_dir "$proj" "$p_path" "$ib_mode")"
    if [ "$arch" -eq 1 ]; then
      arch_dir="$inbox_dir/archive/$(date +%Y-%m)"
      count=0
      for f in "$inbox_dir"/*; do
        [ -f "$f" ] || continue
        mkdir -p "$arch_dir"
        base="$(basename "$f")"
        dst="$arch_dir/$base"
        if [ -e "$dst" ]; then
          stem="${base%.*}"; ext="${base##*.}"
          [ "$stem" = "$base" ] && dst="$arch_dir/${base}-$(date +%d%H%M%S)" || dst="$arch_dir/${stem}-$(date +%d%H%M%S).${ext}"
        fi
        mv "$f" "$dst"
        count=$((count + 1))
      done
      if [ "$count" -eq 0 ]; then echo "Inbox trống ($inbox_dir)."; else echo "Đã chuyển $count file từ $inbox_dir -> $arch_dir"; fi
      exit 0
    fi
    echo "Inbox '$proj' (mode=$ib_mode, source=$ib_src): $inbox_dir"
    found=0
    for f in "$inbox_dir"/*; do
      [ -f "$f" ] || continue
      ls -lh "$f" | awk '{print "  " $9 " (" $5 ")"}'
      found=1
    done
    [ "$found" -eq 1 ] || echo "  (trống)"
    ;;

  status)
    proj="${1:-}"
    if [ -n "$proj" ]; then
      "$PASEO" ls -g --label "slp-project=$proj" | grep -E '^AGENT ID|SLP ' || true
    else
      "$PASEO" ls -g | grep -E '^AGENT ID|SLP ' || true
    fi
    [ -z "$proj" ] || echo "Sổ session (kể cả đã archive, để đọc tiếp / mở lại): ./slp.sh session $proj"
    ;;

  hub)
    action="${1:-}"; hub_name=""
    [ $# -gt 0 ] && shift
    while [ $# -gt 0 ]; do
      case "$1" in
        --name) hub_name="${2:-}"; shift 2 ;;
        *) die "Tham số thừa: $1. Dùng: ./slp.sh hub [register [--name <tên-hub>]]" ;;
      esac
    done
    hf="$DATA/hub.json"
    case "$action" in
      register)
        IFS='|' read -r o_id o_name o_at o_by o_byp o_server <<EOF
$(if [ -f "$hf" ]; then slp_json json_fields hubId name installedAt installedByAgent installedByProvider paseoServerId < "$hf"; else printf '|||||'; fi)
EOF
        PASEO="$(resolve_paseo 2>/dev/null)" || PASEO=""
        IFS='|' read -r c_p c_m c_t c_id <<EOF
$(caller_spec)
EOF
        server_id=""
        if [ -n "$PASEO" ]; then
          server_id="$(printf '%s' "$("$PASEO" status --json 2>/dev/null || true)" | slp_json json_fields serverId 2>/dev/null || true)"
        fi
        if [ -z "$server_id" ] && [ -f "$HOME/.paseo/server-id" ] && [ -r "$HOME/.paseo/server-id" ]; then
          server_id="$(tr -d '[:space:]' < "$HOME/.paseo/server-id")"
        fi
        [ -n "$server_id" ] || server_id="$o_server"
        now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        if [ -z "$o_id" ]; then
          o_id="$(uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid 2>/dev/null || python3 -c 'import uuid; print(uuid.uuid4())' 2>/dev/null || node -e 'console.log(require("crypto").randomUUID())')"
          o_id="$(printf '%s' "$o_id" | tr '[:upper:]' '[:lower:]' | tr -d '\r\n')"
        fi
        [ -n "$hub_name" ] || hub_name="${o_name:-$(basename "$DATA" | tr '[:upper:]' '[:lower:]')}"
        case "$(uname -s)" in Darwin) os=macos ;; Linux) os=linux ;; MINGW*|MSYS*|CYGWIN*) os=windows ;; *) os="$(uname -s)" ;; esac
        projs_json="$(slp_json reg_ls "$REGISTRY" | awk -F'|' '$0 != "EMPTY" { print $1 }' | while read -r p; do printf '"%s",' "$(json_esc "$p")"; done)"
        by_p="$o_byp"; [ -n "$by_p" ] || { [ -n "$c_p" ] && by_p="$c_p${c_m:+/$c_m}"; }
        server_json=""
        [ -z "$server_id" ] || server_json="  \"paseoServerId\": \"$(json_esc "$server_id")\","$'\n'
        printf '{\n  "hubId": "%s",\n  "name": "%s",\n  "host": "%s",\n  "os": "%s",\n  "path": "%s",\n  "toolkitPath": "%s",\n  "toolkitRemote": "%s",\n  "toolkitCommit": "%s",\n  "installedAt": "%s",\n  "installedByAgent": "%s",\n  "installedByProvider": "%s",\n  "updatedAt": "%s",\n  "updatedByAgent": "%s",\n%s  "projects": [%s]\n}\n' \
          "$(json_esc "$o_id")" "$(json_esc "$hub_name")" "$(json_esc "$(host_name)")" "$os" "$(json_esc "$DATA")" "$(json_esc "$HUB")" \
          "$(json_esc "$(git -C "$HUB" remote get-url origin 2>/dev/null || true)")" "$(json_esc "$(git -C "$HUB" rev-parse --short HEAD 2>/dev/null || true)")" \
          "${o_at:-$now}" "$(json_esc "${o_by:-${PASEO_AGENT_ID:-}}")" "$(json_esc "$by_p")" "$now" "$(json_esc "${PASEO_AGENT_ID:-}")" "$server_json" "${projs_json%,}" > "$hf"
        echo "Đã ghi danh tính hub '$hub_name' ($o_id) -> $hf"
        ;;
      "") ;;
      *) die "Dùng: ./slp.sh hub [register [--name <tên-hub>]]" ;;
    esac
    if [ -f "$hf" ]; then cat "$hf"; else echo "Hub chưa có hub.json. Ghi bằng: ./slp.sh hub register [--name <tên-hub>]"; fi
    ;;

  watch)
    # Watchdog không tốn token: agent đã xong lượt (idle/closed) và có report mới hơn lần hoạt động cuối của agent cha (Lead)
    # => Lead chưa nhặt kết quả. --nudge thì paseo send nhắc Lead + Supervisor đang hoạt động (agents.md), mỗi report tối đa 3 lần, cách nhau >= 60 phút.
    proj=""; nudge=0; grace=10; every=15; w_install=0; w_uninstall=0; no_cloud_sync=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --nudge) nudge=1; shift ;;
        --grace) grace="${2:-}"; shift 2 ;;
        --every) every="${2:-}"; shift 2 ;;
        --no-cloud-sync) no_cloud_sync=1; shift ;;
        --install) w_install=1; shift ;;
        --uninstall) w_uninstall=1; shift ;;
        --project|-p) proj="${2:-}"; shift 2 ;;
        --*) die "Cờ không hợp lệ: $1" ;;
        *) proj="$1"; shift ;;
      esac
    done
    printf '%s' "$grace$every" | grep -Eq '^[0-9]+$' || die "--grace và --every phải là số phút."
    marker="# slp-watch $DATA"
    if [ "$w_uninstall" -eq 1 ] || [ "$w_install" -eq 1 ]; then
      command -v crontab >/dev/null 2>&1 || die "Không có crontab. Dùng systemd timer hoặc launchd (xem docs/slp/README.md, mục watch)."
      current="$(crontab -l 2>/dev/null | grep -vF "$marker" || true)"
      if [ "$w_uninstall" -eq 1 ]; then
        printf '%s\n' "$current" | sed '/^$/d' | crontab -
        echo "Đã gỡ cron slp watch cho SLP_HOME=$DATA."
      else
        line="*/$every * * * * SLP_HOME='$DATA' PATH='$PATH' '$HUB/slp.sh' watch --nudge --grace $grace >> '$DATA/watch.log' 2>&1 $marker"
        { printf '%s\n' "$current" | sed '/^$/d'; printf '%s\n' "$line"; } | crontab -
        echo "Đã đặt cron: mỗi $every phút chạy watch --nudge (grace $grace phút), log: $DATA/watch.log. Gỡ: ./slp.sh watch --uninstall"
      fi
      exit 0
    fi
    command -v python3 >/dev/null 2>&1 && python3 -c "import json" >/dev/null 2>&1 || die "watch cần python3 (macOS: xcode-select --install), hoặc dùng: pwsh ./slp.ps1 watch"
    if [ -n "$proj" ]; then
      get_project_path "$proj" >/dev/null; projs="$proj"
    else
      projs="$(slp_json reg_ls "$REGISTRY" | grep -v '^EMPTY$' | cut -d'|' -f1 | tr '\n' ' ')"
    fi
    sups=""
    for p in $projs; do
      s="$(agents_notify_targets "$DATA/projects/$p/agents.md" "" | sed -n 's/^supervisor //p')"
      [ -z "$s" ] || sups="$sups$p=$s;"
    done
    tmp_json="$(mktemp)"
    "$PASEO" ls -g -a --json > "$tmp_json" 2>&1 || { rm -f "$tmp_json"; die "Không đọc được danh sách agent từ Paseo."; }
    out="$(PYTHONIOENCODING=utf-8 python3 -X utf8 - "$tmp_json" "$DATA" "$grace" "$nudge" "$projs" "$sups" <<'PY'
import datetime as dt, json, os, re, socket, sys, tempfile
raw_path, data, grace, nudge, projs, sups = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4] == "1", sys.argv[5].split(), sys.argv[6]
raw = open(raw_path, encoding="utf-8", errors="replace").read()
agents = json.loads(raw[raw.find("["):]) if "[" in raw else []
sup = dict(x.split("=", 1) for x in sups.split(";") if "=" in x)
def utc(s):
    return dt.datetime.fromisoformat(str(s).replace("Z", "+00:00")).astimezone(dt.timezone.utc)
def local(t):
    return t.astimezone().strftime("%d/%m %H:%M")
def iso_ms(t):
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"
def read_report_kind(report):
    pat = re.compile(r"^[\s>#-]*[*_`]*\s*(loại|loai|kind)\s*[*_`]*\s*:\s*[*_`]*\s*[*_`]*(RESULT|CHALLENGE|DECISION_REQUEST|BLOCKED)\s*[*_`]*\s*$", re.IGNORECASE)
    try:
        with open(report, encoding="utf-8", errors="replace") as fh:
            for i, line in enumerate(fh):
                if i >= 30:
                    break
                m = pat.match(line)
                if m:
                    return m.group(2).upper()
    except Exception:
        pass
    return None
def append_report_kind_event(project, agent, name, report, kind, when):
    lab = agent.get("labels") or {}
    hub_id = ""
    try:
        with open(os.path.join(data, "hub.json"), encoding="utf-8") as fh:
            hub_id = json.load(fh).get("hubId", "")
    except Exception:
        pass
    ev = {
        "ts": iso_ms(when), "hubId": hub_id, "host": socket.gethostname(), "project": project,
        "by": os.environ.get("PASEO_AGENT_ID", ""), "event": "status", "agentId": str(agent.get("id", "")),
        "name": name, "report": report, "status": str(agent.get("status", "")), "reportKind": kind,
    }
    if lab.get("slp"):
        ev["role"] = str(lab.get("slp"))
    out_dir = os.path.join(data, "projects", project)
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "sessions.jsonl"), "a", encoding="utf-8") as fh:
        fh.write(json.dumps(ev, ensure_ascii=False, separators=(",", ":")) + "\n")
now = dt.datetime.now(dt.timezone.utc)
by_id = {a.get("id"): a for a in agents}
state_path = os.path.join(data, "watch-state.json")
try:
    with open(state_path, encoding="utf-8") as fh:
        state = json.load(fh)
except Exception:
    state = {}
if not isinstance(state, dict):
    state = {}
state_dirty = False
found = sent = 0
for p in projs:
    for a in agents:
        lab = a.get("labels") or {}
        if lab.get("slp-project") != p or not a.get("updatedAt") or utc(a["updatedAt"]) < now - dt.timedelta(hours=48):
            continue
        name = lab.get("slp-name", "")
        report = lab.get("slp-report") or os.path.join(data, "projects", p, "inbox", f"{name}-report.md")
        report_exists = os.path.isfile(report)
        rt = None
        if report_exists:
            rt = dt.datetime.fromtimestamp(os.path.getmtime(report), dt.timezone.utc)
            if rt >= utc(a["createdAt"]):
                kind = read_report_kind(report)
                if kind:
                    rk_key = f"reportKind|{a['id']}|{int(rt.timestamp())}|{kind}"
                    if rk_key not in state:
                        append_report_kind_event(p, a, name, report, kind, now)
                        state[rk_key] = now.isoformat()
                        state_dirty = True
                        print(f"[{p}] REPORT {name}: {kind}")
        if a.get("status") == "running":
            idle = (now - utc(a["updatedAt"])).total_seconds() / 60
            if idle > 90:
                print(f"[{p}] {name} ({a.get('shortId')}) đang chạy nhưng {idle:.0f} phút chưa cập nhật")
            continue
        if a.get("archivedAt") or not name or not report_exists or rt < utc(a["createdAt"]):
            continue
        parent = lab.get("paseo.parent-agent-id", "")
        lead = by_id.get(parent)
        if not lead or lead.get("status") == "running" or utc(lead["updatedAt"]) >= rt or (now - rt).total_seconds() < grace * 60:
            continue
        found += 1
        print(f"[{p}] CHỜ LEAD: {name} ({a.get('shortId')}) xong {local(rt)}, Lead {lead.get('shortId')} [{lead.get('status')}] hoạt động cuối {local(utc(lead['updatedAt']))}")
        if not nudge:
            continue
        key = f"{a['id']}|{int(rt.timestamp())}"
        last, count = (state.get(key, "|0").split("|") + ["0"])[:2]
        count = int(count or 0)
        if count >= 3 or (count and (now - utc(last)).total_seconds() < 3600):
            continue
        msg = f"[slp watch] {name} ({a.get('shortId')}, project {p}) đã xong lượt lúc {local(rt)}, report: {report} - chưa thấy Lead xử lý. Đọc report và đi tiếp pipeline (nếu cần dừng thì ghi lý do vào handoff)."
        fd, msg_file = tempfile.mkstemp(suffix=".md")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(msg)
        for target in [parent] + [s for s in [sup.get(p)] if s and s != parent]:
            print(f"SEND|{target}|{msg_file}")
        state[key] = f"{now.isoformat()}|{count + 1}"
        state_dirty = True
        sent += 1
if state_dirty:
    fd, tmp_state = tempfile.mkstemp(prefix="watch-state-", suffix=".tmp", dir=data)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(state, fh, ensure_ascii=False, indent=2)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_state, state_path)
    except Exception:
        try:
            os.unlink(tmp_state)
        except OSError:
            pass
        raise
print(f"SUMMARY|{found}|{sent}")
PY
)" || { rm -f "$tmp_json"; die "watch lỗi: $out"; }
    rm -f "$tmp_json"
    printf '%s\n' "$out" | while IFS='|' read -r kind a1 a2 _; do
      case "$kind" in
        SEND) "$PASEO" send "$a1" --prompt-file "$a2" --no-wait >/dev/null 2>&1 && echo "  -> đã nhắc $a1" || echo "  -> nhắc $a1 LỖI" ;;
        SUMMARY) echo "[$(date '+%Y-%m-%d %H:%M')] watch: $a1 agent chờ Lead, đã nhắc $a2" ;;
        *) printf '%s\n' "$kind${a1:+|$a1}${a2:+|$a2}" ;;
      esac
    done
    printf '%s\n' "$out" | sed -n 's/^SEND|[^|]*|//p' | sort -u | while read -r f; do rm -f "$f"; done
    # Hub có <SLP_HOME>/cloud.json thì cùng lịch đẩy hub.json + sessions.jsonl lên sổ đăng ký SLP của Itsaplan (bỏ qua nếu truyền --no-cloud-sync khi slp-agentd đang đảm nhiệm).
    if [ "$nudge" -eq 1 ] && [ "$no_cloud_sync" -eq 0 ] && [ -f "$DATA/cloud.json" ] && [ -f "$HUB/bridge/itsaplan/slp-cloud.mjs" ]; then
      if command -v node >/dev/null 2>&1; then
        SLP_HOME="$DATA" node "$HUB/bridge/itsaplan/slp-cloud.mjs" sync --once 2>&1 | sed 's/^/  /' || true
      else
        echo "  slp-cloud sync bỏ qua: không có node trong PATH"
      fi
    fi
    ;;

  session)
    proj=""; action=""; target=""; s_role=""; s_name=""; s_p=""; s_m=""; s_task=""; s_status=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --role) s_role="${2:-}"; shift 2 ;;
        --name) s_name="${2:-}"; shift 2 ;;
        --provider) s_p="${2:-}"; shift 2 ;;
        --model) s_m="${2:-}"; shift 2 ;;
        --task-id) s_task="${2:-}"; shift 2 ;;
        --status) s_status="${2:-}"; shift 2 ;;
        --project|-p) proj="${2:-}"; shift 2 ;;
        --*) die "Cờ không hợp lệ: $1" ;;
        *)
          if [ -z "$proj" ]; then proj="$1"
          elif [ -z "$action" ]; then action="$1"
          elif [ -z "$target" ]; then target="$1"
          else die "Tham số thừa: $1"
          fi
          shift ;;
      esac
    done
    [ -z "$s_role" ] || case "$s_role" in lead|peer|supervisor) ;; *) die "Role không hợp lệ: $s_role" ;; esac
    [ -z "$s_name" ] || printf '%s' "$s_name" | grep -Eq '^[a-z0-9-]+$' || die "Tên session chỉ gồm chữ thường, số và dấu gạch ngang."
    get_project_path "$proj" >/dev/null
    agents_file="$(init_state "$proj")/agents.md"

    case "$action" in
      add)
        id="${target:-${PASEO_AGENT_ID:-}}"
        [ -n "$id" ] || die "Thiếu agent id (không có \$PASEO_AGENT_ID). Dùng: ./slp.sh session $proj add <agent-id> [--role lead|supervisor|peer]"
        prov=""; model=""
        if [ -n "$s_p" ] || [ -n "$s_m" ]; then
          IFS='|' read -r prov model <<EOF
$(slp_json norm "$s_p" "$s_m")
EOF
        fi
        hit="$(agents_rows "$agents_file" | SLP_T="$id" awk -F"$US" '$7 == ENVIRON["SLP_T"]' | tail -n 1)"
        if [ -n "$hit" ]; then
          IFS="$US" read -r ln r_time r_name r_role r_p r_m r_id r_task r_status <<EOF
$hit
EOF
          [ -z "$s_role" ] || r_role="$s_role"
          [ -z "$s_name" ] || r_name="$s_name"
          [ -z "$prov" ] || r_p="$prov"
          [ -z "$model" ] || r_m="$model"
          [ -z "$s_task" ] || r_task="$s_task"
          r_status="${s_status:-đang làm}"
          agents_replace_line "$agents_file" "$ln" "$(agents_row "$r_time" "$r_name" "$r_role" "$r_p" "$r_m" "$r_id" "$r_task" "$r_status")"
          verb="Đã cập nhật"
        else
          r_role="${s_role:-lead}"
          r_name="${s_name:-$r_role-$(date +%m%d-%H%M%S)}"
          agents_row "$(date '+%Y-%m-%d %H:%M')" "$r_name" "$r_role" "$prov" "$model" "$id" "$s_task" "${s_status:-đang làm}" >> "$agents_file"
          verb="Đã đăng ký"
        fi
        session_event "$proj" "event=registered" "agentId=$id" "name=$r_name" "role=$r_role" "provider=${prov:-${r_p:-}}" "model=${model:-${r_m:-}}" "task=${s_task:-${r_task:-}}" "status=${s_status:-đang làm}"
        echo "$verb session '$r_name' ($r_role, $id) cho '$proj' -> $agents_file"
        ;;

      set)
        [ -n "$target" ] && [ -n "$s_status" ] || die "Dùng: ./slp.sh session $proj set <agent-id|tên> --status <đang làm|idle|archived|handed-off|...>"
        rows="$(agents_rows "$agents_file")"
        hits="$(printf '%s\n' "$rows" | SLP_T="$target" awk -F"$US" 'NF > 1 && ($3 == ENVIRON["SLP_T"] || $7 == ENVIRON["SLP_T"])')"
        if [ -z "$hits" ] && [ "${#target}" -ge 6 ]; then
          hits="$(printf '%s\n' "$rows" | SLP_T="$target" awk -F"$US" 'NF > 1 && index($7, ENVIRON["SLP_T"]) == 1')"
        fi
        [ -n "$hits" ] || die "Không thấy session '$target' trong $agents_file (xem: ./slp.sh session $proj)"
        ids="$(printf '%s\n' "$hits" | awk -F"$US" '{ print $7 }' | sort -u)"
        [ "$(printf '%s\n' "$ids" | wc -l | tr -d ' ')" -le 1 ] || die "'$target' khớp nhiều session: $(printf '%s' "$ids" | tr '\n' ' '). Dùng agent id đầy đủ."
        IFS="$US" read -r ln r_time r_name r_role r_p r_m r_id r_task r_status <<EOF
$(printf '%s\n' "$hits" | tail -n 1)
EOF
        agents_replace_line "$agents_file" "$ln" "$(agents_row "$r_time" "$r_name" "$r_role" "$r_p" "$r_m" "$r_id" "$r_task" "$s_status")"
        session_event "$proj" "event=status" "agentId=$r_id" "name=$r_name" "role=$r_role" "status=$s_status"
        echo "Đã đặt trạng thái '$s_status' cho session '$r_name' ($r_id)."
        ;;

      ""|ls)
        rows="$(agents_rows "$agents_file" | SLP_R="$s_role" SLP_S="$s_status" awk -F"$US" '(ENVIRON["SLP_R"] == "" || $4 == ENVIRON["SLP_R"]) && (ENVIRON["SLP_S"] == "" || $9 == ENVIRON["SLP_S"])')"
        if [ -z "$rows" ]; then
          echo "Chưa có session nào khớp trong $agents_file. Đăng ký session hiện tại: ./slp.sh session $proj add --role lead"
        else
          printf '%-16s  %-18s  %-10s  %-12s  %-14s  %-36s  %-12s  %s\n' "Thời điểm" "Tên" "Vai trò" "Provider" "Model" "Agent ID" "Trạng thái" "Task"
          printf '%s\n' "$rows" | while IFS="$US" read -r _ r_time r_name r_role r_p r_m r_id r_task r_status; do
            printf '%-16s  %-18s  %-10s  %-12s  %-14s  %-36s  %-12s  %s\n' "$r_time" "$r_name" "$r_role" "$r_p" "$r_m" "$r_id" "$r_status" "$r_task"
          done
          echo "Đọc tiếp: báo cáo inbox/<Tên>-report.md, handoff inbox/handoff-*.md. Mở lại: paseo send <id> --prompt-file <file> --no-wait rồi paseo wait <id> (hoặc paseo attach <id>)."
        fi
        ;;

      *) die "Hành động không hợp lệ: '$action'. Dùng: ./slp.sh session <tên> [ls|add|set]" ;;
    esac
    ;;

  run)
    proj=""; task_arg=""; role="peer"; name=""; cli_p=""; cli_m=""; cli_mode=""; cli_think=""
    cli_ib=""; rigour="standard"; task_id=""; issue_key=""; origin="user"
    worktree=0; base_branch=""; wait_flag=0; dry_run=0; json_out=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --json) json_out=1; shift ;;
        --role) role="${2:-}"; shift 2 ;;
        --provider) cli_p="${2:-}"; shift 2 ;;
        --model) cli_m="${2:-}"; shift 2 ;;
        --mode) cli_mode="${2:-}"; shift 2 ;;
        --thinking) cli_think="${2:-}"; shift 2 ;;
        --inbox) cli_ib="${2:-}"; shift 2 ;;
        --rigour) rigour="${2:-}"; shift 2 ;;
        --task-id) task_id="${2:-}"; shift 2 ;;
        --issue-key)
          issue_key="${2:-}"
          case "$issue_key" in ""|--*) die "--issue-key cần một khóa issue không rỗng, ví dụ ITSAP-2" ;; esac
          [ -n "$(printf '%s' "$issue_key" | tr -d '[:space:]')" ] || die "--issue-key không được chỉ gồm khoảng trắng"
          shift 2 ;;
        --origin) origin="${2:-}"; shift 2 ;;
        --name) name="${2:-}"; shift 2 ;;
        --project|-p) proj="${2:-}"; shift 2 ;;
        --worktree) worktree=1; shift ;;
        --base) base_branch="${2:-}"; shift 2 ;;
        --wait) wait_flag=1; shift ;;
        --dry-run) dry_run=1; shift ;;
        --*) die "Cờ không hợp lệ: $1" ;;
        *)
          if [ -z "$proj" ]; then proj="$1"
          elif [ -z "$task_arg" ]; then task_arg="$1"
          else die "Tham số thừa: $1"
          fi
          shift ;;
      esac
    done
    case "$role" in lead|peer|supervisor) ;; *) die "Role không hợp lệ: $role" ;; esac
    case "$rigour" in standard|high) ;; *) die "Rigour chỉ nhận: standard | high" ;; esac
    [ -z "$cli_ib" ] || case "$cli_ib" in home|local) ;; *) die "Inbox chỉ nhận: home | local" ;; esac

    proj_path="$(get_project_path "$proj")"
    has_knowns=0; [ -d "$proj_path/.knowns" ] && has_knowns=1
    state="$(init_state "$proj")"
    [ -n "$name" ] || name="${role}-$(date +%m%d-%H%M%S)"

    raw_prov="$("$PASEO" provider ls --json 2>&1 || true)"
    first_avail="$(printf '%s' "$raw_prov" | slp_json providers_parse first_avail)"
    IFS='|' read -r c_p c_m c_t c_id <<EOF
$(caller_spec)
EOF
    IFS='|' read -r eff_p eff_m eff_mode eff_think eff_src <<EOF
$(slp_json cfg_resolve "$GLOBAL_CONFIG" "$state/config.json" "$proj" "$role" "$cli_p" "$cli_m" "$cli_mode" "$cli_think" "$first_avail" "$c_p" "$c_m" "$c_t" "$c_id")
EOF
    [ -n "$eff_p" ] || die "Không có provider nào khả dụng trên Paseo. Kiểm tra: paseo provider ls; hoặc truyền --provider."

    if [ "$dry_run" -eq 0 ] && [ -n "$raw_prov" ]; then
      chk="$(printf '%s' "$raw_prov" | slp_json providers_parse check "$eff_p")"
      if [ "$chk" != "OK" ]; then
        die "Provider '$eff_p' hiện không sẵn sàng trên Paseo ($chk). Đổi nhanh bằng: ./slp.sh use $role <provider>"
      fi
    fi

    run_dir="$proj_path"; wt_note=""; wt_ws=""
    if [ "$worktree" -eq 1 ]; then
      [ -e "$proj_path/.git" ] || die "$proj_path chưa là git repo, không tạo worktree được."
      slug="slp-$proj"; branch="slp/$proj"
      if [ -z "$base_branch" ]; then
        if git -C "$proj_path" show-ref --verify --quiet refs/heads/dev; then
          base_branch="dev"
        else
          base_branch="$(git -C "$proj_path" rev-parse --abbrev-ref HEAD)"
        fi
      fi
      ws_raw="$("$PASEO" workspace ls --json 2>&1 || true)"
      wt_hit="$(printf '%s' "$ws_raw" | slp_json ws_find_wt "$slug")"
      if [ -n "$wt_hit" ]; then
        IFS='|' read -r run_dir wt_ws <<EOF
$wt_hit
EOF
      elif [ "$dry_run" -eq 1 ]; then
        echo "[DryRun] paseo workspace create --isolation worktree --path $proj_path --new-branch $branch --base $base_branch --worktree-slug $slug"
        run_dir="<paseo worktree $slug>"
      else
        if git -C "$proj_path" show-ref --verify --quiet "refs/heads/$branch"; then
          ws_out="$("$PASEO" workspace create --isolation worktree --path "$proj_path" --mode checkout-branch --branch "$branch" --worktree-slug "$slug" --title "SLP $proj" --json 2>&1)" || die "Paseo không tạo được worktree $slug: $ws_out"
        else
          ws_out="$("$PASEO" workspace create --isolation worktree --path "$proj_path" --mode branch-off --new-branch "$branch" --base "$base_branch" --worktree-slug "$slug" --title "SLP $proj" --json 2>&1)" || die "Paseo không tạo được worktree $slug: $ws_out"
        fi
        IFS='|' read -r run_dir wt_ws <<EOF
$(printf '%s' "$ws_out" | slp_json json_fields cwd workspaceId)
EOF
        run_dir="${run_dir%/}"
      fi
      wt_note=" (the single shared SLP worktree of the repo, branch $branch, based on $base_branch; agents use it one writer at a time)"
    fi

    IFS='|' read -r ib_mode ib_src <<EOF
$(slp_json inbox_resolve "$GLOBAL_CONFIG" "$state/config.json" "$proj" "$cli_ib" "$eff_p")
EOF
    if [ "$dry_run" -eq 1 ]; then
      if [ "$ib_mode" = "local" ]; then inbox_dir="${run_dir}/.slp/inbox"; else inbox_dir="$state/inbox"; fi
    else
      inbox_dir="$(resolve_inbox_dir "$proj" "$run_dir" "$ib_mode")"
    fi

    task_file=""; knowns_task=""; task_text=""
    task_repo="$proj_path"
    if [ -f "$state/task-repo.txt" ]; then task_repo="$(tr -d '\r\n' < "$state/task-repo.txt")"; fi
    task_repo_knowns=0; [ -d "$task_repo/.knowns" ] && task_repo_knowns=1

    if [ -n "$task_arg" ] && [ "$task_repo_knowns" -eq 1 ] && [ ! -f "$task_arg" ] && printf '%s' "$task_arg" | grep -Eq '^([A-Za-z]+-)?[A-Za-z0-9]{6}$'; then
      if (cd "$task_repo" && knowns task "$task_arg" --plain >/dev/null 2>&1); then
        knowns_task="$task_arg"
      else
        die "Không tìm thấy task Knowns '$task_arg' trong $task_repo (xem: knowns task list --plain)"
      fi
    elif [ -n "$task_arg" ]; then
      if [ -f "$task_arg" ]; then
        task_file="$(cd "$(dirname "$task_arg")" && pwd)/$(basename "$task_arg")"
      else
        task_file="$inbox_dir/task-${name}.md"
        task_text="# Task ${name} (${proj})"$'\n\n'"${task_arg}"$'\n'
      fi
    elif [ "$role" = "peer" ]; then
      die 'Peer cần việc cần làm: ./slp.sh run <tên> "<việc>" hoặc <file.md>'
    fi

    eff_task_id="$task_id"
    [ -n "$eff_task_id" ] || eff_task_id="${knowns_task:-slp-$name}"

    role_file="$ROLES_DIR/$role.md"
    proto_file="$state/protocol.md"
    report_file="$inbox_dir/${name}-report.md"

    prompt="You are SLP $role '$name' for project '$proj' (task_id: $eff_task_id). Role instructions: $role_file - read and follow them first. Handoff instructions: $HANDOFF_SKILL - read and follow them when continuing prior work, replacing another session, approaching context compaction, or stopping mid-task. Visual QA instructions: $VISUAL_QA_SKILL - read before implementing or reviewing UI when screenshots are needed. SLP toolkit folder: $HUB. SLP orchestration folder for this project (protocol, agents): $state. Inbox folder for this run (mode=$ib_mode): $inbox_dir - write your report and any proposal/design files here. Short project protocol (test commands, forbidden areas, invariants, anti-patterns): $proto_file - read it once before starting. Project repo: $proj_path. Default working directory: ${run_dir}${wt_note}. First check your working directory; if it is not $run_dir, do not change anything unless your assignment explicitly designates another worktree or path: write a BLOCKED report and end your turn. Never create another worktree, branch-per-agent or Paseo workspace yourself. For where to work, the assignment is supreme: if it names an existing worktree or branch, that is the only place you work, overriding every general instruction about the working directory (including this prompt)."
    if [ "$rigour" = "high" ] && [ -f "$RIGOUR_SKILL" ]; then
      prompt="$prompt Rigour=high: before coding, read $RIGOUR_SKILL (Foundational Thinking -> Statecharts -> Invariants & Verification) and verify all critical invariants and state transitions."
    fi
    if [ "$has_knowns" -eq 1 ]; then
      prompt="$prompt This project uses Knowns (.knowns/) as the source of truth for docs, tasks and decisions - see the 'Knowns' section of your role file. Before starting, pull relevant context with: knowns retrieve 'TOPIC' --plain (also: knowns doc list --plain, knowns doc 'PATH' --plain). Do not copy project docs into the SLP folder."
    else
      prompt="$prompt This project has no Knowns of its own; read notes/, contract.md, decisions.md, tasks.md in $state (or hub Knowns at $DATA if present)."
    fi
    if [ -n "$knowns_task" ] && [ "$task_repo" != "$proj_path" ]; then
      prompt="$prompt Your task is Knowns task $knowns_task, stored in the Knowns of ANOTHER repo: $task_repo. Read and update it from there: cd $task_repo; knowns task $knowns_task --plain. Write code only in $run_dir (or the worktree your assignment designates). Follow the Knowns task workflow in your role file (in-progress -> plan/notes -> check ACs -> in-review; never set done)."
    elif [ -n "$knowns_task" ]; then
      prompt="$prompt Your task is Knowns task $knowns_task - read it with: knowns task $knowns_task --plain. Follow the Knowns task workflow in your role file (in-progress -> plan/notes -> check ACs -> in-review; never set done)."
    fi
    if [ -n "$task_file" ]; then
      prompt="$prompt Your task is in $task_file - read it fully before starting."
    fi
    # Đánh thức bắt buộc: agent tự `paseo send` báo xong cho Lead (session gọi lệnh) và Supervisor đang hoạt động (theo agents.md);
    # `paseo wait` chạy nền của Lead chỉ còn là dự phòng.
    who="$(agents_notify_targets "$state/agents.md" "${PASEO_AGENT_ID:-}")"
    if [ -n "$who" ]; then
      only_cmd=""
      [ "$role" = "peer" ] && only_cmd=" This notification is the only paseo command you may run."
      prompt="$prompt When finished, write your report to $report_file, then BEFORE ending your turn notify each of [$who] (mandatory wake-up; do not rely on the conductor's background paseo wait): paseo send <id> --no-wait 'LOAI - one-line status - report: $report_file' (LOAI = RESULT/CHALLENGE/DECISION_REQUEST/BLOCKED; Paseo CLI: $PASEO).$only_cmd If it fails, say so in the report and end your turn."
    else
      prompt="$prompt When finished, write your report to $report_file and end your turn; the conductor is notified automatically."
    fi

    ws_id="$wt_ws"
    if [ -z "$ws_id" ] && [ -d "$run_dir" ]; then
      ws_raw="$("$PASEO" workspace ls --json 2>&1 || true)"
      ws_id="$(printf '%s' "$ws_raw" | slp_json ws_find "$run_dir")"
    fi

    # paseo.cmd trên Windows (Git Bash) đi qua cmd.exe: dấu " trong prompt làm lệch trích dẫn.
    prompt="${prompt//\"/\'}"
    args=(run --no-wait --json --title "SLP $proj $role $name" --label "slp=$role" --label "slp-project=$proj" --label "slp-name=$name" --label "slp-task=$eff_task_id" --label "slp-origin=$origin" --label "slp-report=$report_file" --provider "$eff_p" --cwd "$run_dir")
    # Hook plugin Paseo không thấy label, chỉ thấy env lúc tạo agent: bridge/paseo-plugin chép các biến này vào metadata.
    args+=(--env "SLP_PROJECT=$proj" --env "SLP_ROLE=$role" --env "SLP_NAME=$name" --env "SLP_TASK=$eff_task_id" --env "SLP_ORIGIN=$origin" --env "SLP_REPORT=$report_file" --env "SLP_HOME=$DATA")
    [ -n "$eff_m" ] && args+=(--model "$eff_m")
    [ -n "$eff_mode" ] && args+=(--mode "$eff_mode")
    [ -n "$eff_think" ] && args+=(--thinking "$eff_think")
    if [ -n "$ws_id" ]; then args+=(--workspace "$ws_id"); else args+=(--new-workspace local); fi
    args+=("$prompt")

    run_json() {
      slp_json json_obj agentId "$1" name "$name" role "$role" project "$proj" cwd "$2" reportPath "$report_file" \
        inboxDir "$inbox_dir" workspaceId "$3" taskId "$eff_task_id" issueKey "$issue_key" origin "$origin" provider "$eff_p" model "$eff_m" dryRun "$4"
    }
    if [ "$dry_run" -eq 1 ] && [ "$json_out" -eq 1 ]; then
      run_json "" "$run_dir" "$ws_id" true
      exit 0
    fi
    if [ "$dry_run" -eq 1 ]; then
      echo "[DryRun] Role=$role Provider=$eff_p Model=$eff_m Mode=$eff_mode Thinking=$eff_think Inbox=${ib_mode}(${ib_src}) Rigour=$rigour TaskId=$eff_task_id IssueKey=$issue_key Origin=$origin (source=$eff_src)"
      printf '[DryRun] paseo'; printf ' | %s' "${args[@]}"; printf '\n'
      exit 0
    fi
    if [ -n "$task_text" ]; then printf '%s' "$task_text" > "$task_file"; fi

    out="$("$PASEO" "${args[@]}" 2>&1)" || die "paseo run lỗi: $out"
    IFS='|' read -r agent_id agent_cwd <<EOF
$(printf '%s' "$out" | slp_json json_fields agentId cwd)
EOF
    if [ -z "$ws_id" ]; then
      ws_raw="$("$PASEO" workspace ls --json 2>&1 || true)"
      new_ws="$(printf '%s' "$ws_raw" | slp_json ws_find "$run_dir")"
      [ -z "$new_ws" ] || ws_id="$new_ws"
      [ -n "$new_ws" ] && "$PASEO" workspace rename "$new_ws" "SLP $proj" >/dev/null 2>&1 || true
    fi
    real_run="$(cd "$run_dir" && pwd)"
    real_cwd="$agent_cwd"
    [ -d "$agent_cwd" ] && real_cwd="$(cd "$agent_cwd" && pwd)"
    if [ "${real_cwd%/}" != "${real_run%/}" ]; then
      "$PASEO" stop "$agent_id" >/dev/null 2>&1 || true
      "$PASEO" archive "$agent_id" >/dev/null 2>&1 || true
      die "Agent $agent_id chạy sai thư mục (cwd='$agent_cwd', cần '$run_dir'). Đã stop + archive, không giao việc."
    fi

    task_rel="$eff_task_id"
    if [ -n "$knowns_task" ]; then task_rel="knowns:$knowns_task"
    elif [ -n "$task_file" ]; then task_rel="${task_file#$DATA/}"
    fi
    # Session gọi `slp run` từ bên trong Paseo (thường là Lead/nhạc trưởng) được ghi sổ một lần để sau này đọc tiếp / mở lại.
    caller="${PASEO_AGENT_ID:-}"
    if [ -n "$caller" ] && [ "$caller" != "$agent_id" ] && ! agents_has_id "$state/agents.md" "$caller"; then
      caller_name="lead-$(date +%m%d-%H%M%S)"
      agents_row "$(date '+%Y-%m-%d %H:%M')" "$caller_name" "lead" "" "" "$caller" "conductor (tự ghi khi slp run)" "đang làm" >> "$state/agents.md"
      session_event "$proj" "event=registered" "agentId=$caller" "name=$caller_name" "role=lead" "task=conductor (tự ghi khi slp run)" "status=đang làm"
      [ "$json_out" -eq 1 ] || echo "Đã ghi sổ session gọi lệnh ($caller) làm lead của '$proj'. Sửa bằng: ./slp.sh session $proj add $caller --role <vai-trò> --name <tên>"
    fi
    agents_row "$(date '+%Y-%m-%d %H:%M')" "$name" "$role" "$eff_p" "$eff_m" "$agent_id" "$task_rel" "đang làm" >> "$state/agents.md"
    event_fields=("event=created" "agentId=$agent_id" "parentId=${PASEO_AGENT_ID:-}" "name=$name" "role=$role" "provider=$eff_p" "model=$eff_m" "thinking=$eff_think" "task=$task_rel" "report=$report_file" "cwd=$run_dir")
    [ -z "$ws_id" ] || event_fields+=("workspaceId=$ws_id")
    [ -z "$issue_key" ] || event_fields+=("issueKey=$issue_key")
    session_event "$proj" "${event_fields[@]}"
    if [ "$json_out" -eq 1 ]; then
      if [ -z "$ws_id" ]; then
        ws_id="$(printf '%s' "$("$PASEO" workspace ls --json 2>&1 || true)" | slp_json ws_find "$run_dir")"
      fi
      run_json "$agent_id" "$agent_cwd" "$ws_id" false
      exit 0
    fi
    echo "Đã tạo agent '$name' ($eff_p${eff_m:+/$eff_m}, inbox=$ib_mode) cho '$proj' trên Paseo: $agent_id"

    if [ "$wait_flag" -eq 1 ]; then
      "$PASEO" wait "$agent_id" >/dev/null
      if [ -f "$report_file" ]; then cat "$report_file"; else echo "Agent đã xong nhưng chưa thấy báo cáo $report_file"; fi
    else
      echo "$agent_id"
    fi
    ;;

  *)
    die "Lệnh không hợp lệ: $CMD. Xem: ./slp.sh help"
    ;;
esac
