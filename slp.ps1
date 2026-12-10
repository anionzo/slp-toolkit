<#
  slp.ps1 - CLI điều phối SLP (Supervisor - Lead - Peer) trên Paseo (Windows / pwsh).
  Kho dữ liệu tách khỏi bộ công cụ: mặc định ~/.slp, hoặc biến môi trường SLP_HOME
    projects.json                 sổ project (tên -> đường dẫn)
    config.json                   cấu hình toàn cục: provider/model/mode/thinking theo vai trò + inboxMode (home|local)
    projects\<tên>\               protocol.md, config.json (override riêng), agents.md, supervisor-notes.md, inbox\ (+ archive\)
    .knowns\                      (tùy chọn) Knowns chung cho project không có .knowns riêng

  Lệnh cơ bản:
    .\slp.ps1 ls                                            # xem project đã đăng ký
    .\slp.ps1 add <tên> <đường-dẫn>                         # đăng ký project
    .\slp.ps1 rm <tên>                                      # bỏ đăng ký (không xóa dữ liệu)
    .\slp.ps1 providers                                     # xem các provider khả dụng trên Paseo + alias
    .\slp.ps1 models <provider>                             # xem model của một provider (nhận alias: agy, cc, cx, oc)
    .\slp.ps1 use <lead|peer|supervisor|all> <provider[/model]> [model] [-Mode ...] [-Thinking ...] [-Project <tên>]
    .\slp.ps1 config [<tên>] [-Reset]                       # xem (hoặc đặt lại) cấu hình provider & inboxMode
    .\slp.ps1 inbox [<tên>] [-Archive] [-Mode home|local]   # xem/dọn inbox sang archive/ hoặc đặt vị trí inbox (home|local)
    .\slp.ps1 run <tên> <task-id | "việc" | file.md> [cờ]   # khởi chạy agent trên Paseo
    .\slp.ps1 status [<tên>]                                # xem agent SLP đang có trên Paseo
    .\slp.ps1 session <tên>                                 # sổ session của project (agents.md): đọc tiếp / mở lại
    .\slp.ps1 session <tên> add [<agent-id>] [-Role lead|supervisor|peer] [-Name ..] [-Provider ..] [-Model ..] [-TaskId ..]
                                                            # đăng ký session (mặc định: session Paseo hiện tại = $env:PASEO_AGENT_ID, vai trò lead)
    .\slp.ps1 session <tên> set <agent-id|tên> -Status <đang làm|idle|archived|handed-off|...>
    .\slp.ps1 watch [<tên>] [-Nudge] [-Grace <phút>]       # watchdog không tốn token: tìm agent đã xong (có report) mà Lead chưa nhặt; -Nudge thì paseo send nhắc Lead + Supervisor
    .\slp.ps1 watch -Install [-Every <phút>] | -Uninstall  # đặt/gỡ lịch chạy `watch -Nudge` định kỳ (Windows Task Scheduler)
    .\slp.ps1 hub [register [-Name <tên-hub>]]              # danh tính hub (hub.json): máy, đường dẫn, bản toolkit, session đã cài

  Tùy chọn cho run:
    -Role peer|supervisor|lead                              (mặc định peer)
    -Provider <provider[/model]>                            (alias: agy=antigravity, cc=claude, cx=codex, oc=opencode)
    -Model <model>   -Mode <mode>   -Thinking <id>          (ghi đè 1 lần; không truyền sẽ lấy từ project -> global -> tự dò)
    -Inbox home|local                                       (home: SLP_HOME; local: <repo>/.slp/inbox, tự ignore qua .git/info/exclude; codex tự mặc định local)
    -Rigour standard|high                                   (high: đính kèm skill Foundational Thinking + Statechart + Invariants)
    -TaskId <id>   -IssueKey <KEY-N>                        (khóa issue Itsaplan gắn với session, ghi vào sessions.jsonl)
    -Origin <user|lead|bot:id>                              (nhãn tương quan sẵn cho Event-Bridge)
    -Name <tên-agent>   -Wait   -DryRun
    -Json                                                   (in đúng một dòng JSON {agentId, name, cwd, reportPath, ...} cho máy đọc, vd. bridge/itsaplan)
    -Worktree [-Base <nhánh>]                               (chỉ khi người dùng yêu cầu: 1 worktree dùng chung do Paseo quản lý)
#>
param(
  [Parameter(Position = 0)][ValidateSet('ls', 'add', 'rm', 'providers', 'models', 'use', 'config', 'inbox', 'run', 'status', 'session', 'watch', 'hub', 'help')][string]$Cmd = 'help',
  [Parameter(Position = 1)][string]$Arg1,
  [Parameter(Position = 2)][string]$Arg2,
  [Parameter(Position = 3)][string]$Arg3,
  [ValidateSet('peer', 'supervisor', 'lead')][string]$Role = 'peer',
  [ValidatePattern('^[a-z0-9-]*$')][string]$Name,
  [string]$Project,
  [string]$Provider,
  [string]$Model,
  [string]$Mode,
  [string]$Thinking,
  [ValidateSet('', 'home', 'local')][string]$Inbox = '',
  [ValidateSet('standard', 'high')][string]$Rigour = 'standard',
  [string]$TaskId,
  [string]$IssueKey,
  [string]$Origin = 'user',
  [string]$Status,
  [switch]$Worktree,
  [string]$Base,
  [switch]$Wait,
  [switch]$DryRun,
  [switch]$Json,
  [switch]$Reset,
  [switch]$Archive,
  [switch]$Nudge,
  [switch]$Install,
  [switch]$Uninstall,
  [ValidateRange(1, 1440)][int]$Every = 15,
  [ValidateRange(0, 1440)][int]$Grace = 10
)
$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object Text.UTF8Encoding $false
$IsWin = ($env:OS -eq 'Windows_NT') -or ($PSVersionTable.PSEdition -eq 'Desktop')

$Hub = $PSScriptRoot
$Data = if ($env:SLP_HOME) { $env:SLP_HOME } else { Join-Path $HOME '.slp' }
if ($Cmd -ne 'help' -and -not (Test-Path $Data)) { New-Item -ItemType Directory -Force $Data | Out-Null }
$Registry = Join-Path $Data 'projects.json'
$GlobalConfigPath = Join-Path $Data 'config.json'
$RolesDir = Join-Path (Join-Path $Hub 'slp') 'roles'
$RigourSkillPath = Join-Path (Join-Path (Join-Path (Join-Path $Hub '.agents') 'skills') 'ky-thuat-thiet-ke-kiem-chung') 'SKILL.md'
$HandoffSkillPath = Join-Path (Join-Path (Join-Path (Join-Path $Hub '.agents') 'skills') 'slp-handoff') 'SKILL.md'
$VisualQaSkillPath = Join-Path (Join-Path (Join-Path (Join-Path $Hub '.agents') 'skills') 'slp-visual-qa') 'SKILL.md'

function Resolve-PaseoPath {
  if ($env:PASEO_BIN -and (Test-Path $env:PASEO_BIN)) { return $env:PASEO_BIN }
  $cmd = Get-Command paseo -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    'C:\Program Files\Paseo\resources\bin\paseo.cmd',
    $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\Paseo\resources\bin\paseo.cmd' }),
    '/Applications/Paseo.app/Contents/Resources/bin/paseo',
    '/opt/homebrew/bin/paseo',
    '/usr/local/bin/paseo',
    (Join-Path $HOME '.local/bin/paseo')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  throw "Không tìm thấy Paseo CLI. Cài Paseo (https://paseo.sh hoặc npm i -g @getpaseo/cli), thêm vào PATH, hoặc đặt biến PASEO_BIN."
}

$NeedsPaseo = $Cmd -in @('providers', 'models', 'use', 'config', 'run', 'status', 'watch')
$Paseo = if ($NeedsPaseo) { Resolve-PaseoPath } else { 'paseo' }

$ProviderAliases = @{
  'agy'         = 'antigravity'
  'antigravity' = 'antigravity'
  'cc'          = 'claude'
  'claude'      = 'claude'
  'cx'          = 'codex'
  'codex'       = 'codex'
  'oc'          = 'opencode'
  'opencode'    = 'opencode'
}

function Normalize-ProviderSpec([string]$rawProvider, [string]$rawModel) {
  $p = if ($rawProvider) { $rawProvider.Trim() } else { '' }
  $m = if ($rawModel) { $rawModel.Trim() } else { '' }
  if ($p -and $p.Contains('/')) {
    $idx = $p.IndexOf('/')
    $head = $p.Substring(0, $idx).Trim().ToLowerInvariant()
    $tail = $p.Substring($idx + 1).Trim()
    $p = $head
    if (-not $m -and $tail) { $m = $tail }
  }
  elseif ($p) {
    $p = $p.ToLowerInvariant()
  }
  if ($p -and $ProviderAliases.ContainsKey($p)) { $p = $ProviderAliases[$p] }
  return @{ Provider = $p; Model = $m }
}

function Invoke-Paseo([string[]]$argList) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $o = & $Paseo @argList 2>&1 | ForEach-Object { "$_" } | Out-String } finally { $ErrorActionPreference = $prev }
  return $o
}

function Get-PaseoProviders {
  $raw = Invoke-Paseo @('provider', 'ls', '--json')
  if ($LASTEXITCODE -ne 0 -or -not $raw.Trim()) { return @() }
  $idx = $raw.IndexOf('[')
  if ($idx -lt 0) { return @() }
  # ForEach-Object trải mảng: PowerShell 5.1 trả cả mảng JSON thành MỘT phần tử.
  try { return @($raw.Substring($idx) | ConvertFrom-Json | ForEach-Object { $_ }) } catch { return @() }
}

function Get-DefaultModeForProvider([string]$prov) {
  switch ($prov) {
    'claude'      { return 'bypassPermissions' }
    'antigravity' { return 'full-access' }
    'devin'       { return 'bypass' }
    default       { return '' }
  }
}

# Provider/model/thinking của session Paseo đang gọi lệnh ($env:PASEO_AGENT_ID), hoặc $null.
$script:CallerSpec = $null; $script:CallerSpecDone = $false
function Get-CallerAgentSpec {
  if ($script:CallerSpecDone) { return $script:CallerSpec }
  $script:CallerSpecDone = $true
  if (-not $env:PASEO_AGENT_ID -or $env:SLP_NO_CALLER_DEFAULT) { return $null }
  $raw = Invoke-Paseo @('inspect', $env:PASEO_AGENT_ID, '--json')
  $idx = $raw.IndexOf('{')
  if ($LASTEXITCODE -ne 0 -or $idx -lt 0) { return $null }
  try { $o = $raw.Substring($idx) | ConvertFrom-Json } catch { return $null }
  $prov = [string]$o.Provider
  if (-not $prov) { return $null }
  $id = [string]$o.Id
  $script:CallerSpec = [pscustomobject]@{ Provider = $prov; Model = [string]$o.Model; Thinking = [string]$o.Thinking; ShortId = $(if ($id.Length -ge 7) { $id.Substring(0, 7) } else { $id }) }
  return $script:CallerSpec
}

function Read-JsonMap([string]$path) {
  $h = [ordered]@{}
  if (Test-Path $path) {
    $raw = Get-Content $path -Raw -Encoding utf8
    if ($raw -and $raw.Trim()) {
      $obj = $null
      try { $obj = $raw | ConvertFrom-Json -ErrorAction Stop } catch { $obj = $null }
      if ($obj -is [System.Collections.IDictionary]) {
        foreach ($k in $obj.Keys) { $h[[string]$k] = $obj[$k] }
      }
      elseif ($obj -is [pscustomobject]) {
        foreach ($prop in $obj.PSObject.Properties) { $h[$prop.Name] = $prop.Value }
      }
    }
  }
  return $h
}

function Write-JsonFile([string]$path, $obj) {
  $parent = Split-Path $path -Parent
  if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Force $parent | Out-Null }
  $leaf = Split-Path $path -Leaf
  $tmp = if ($parent) { Join-Path $parent ($leaf + ".$PID." + [guid]::NewGuid().ToString('N') + '.tmp') } else { $path + ".$PID." + [guid]::NewGuid().ToString('N') + '.tmp' }
  try {
    [IO.File]::WriteAllText($tmp, ($obj | ConvertTo-Json -Depth 6), $Utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $path -Force
  }
  finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

function Get-ObjProp($obj, [string]$name) {
  if ($null -eq $obj) { return $null }
  $prop = $obj.PSObject.Properties[$name]
  if ($null -ne $prop) { return $prop.Value }
  return $null
}

function Read-Config([string]$path) {
  $cfg = [ordered]@{}
  if (Test-Path $path) {
    $raw = Get-Content $path -Raw -Encoding utf8
    if ($raw -and $raw.Trim()) {
      ($raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object {
        if ($_.Value -is [string] -or $_.Value -is [bool] -or $_.Value -is [int]) {
          $cfg[$_.Name] = [string]$_.Value
        }
        elseif ($_.Value) {
          $entry = [ordered]@{}
          $_.Value.PSObject.Properties | ForEach-Object { $entry[$_.Name] = [string]$_.Value }
          $cfg[$_.Name] = $entry
        }
      }
    }
  }
  return $cfg
}

function Get-RoleEntry($cfg, [string]$roleName) {
  if ($cfg.Contains($roleName) -and ($cfg[$roleName] -is [System.Collections.IDictionary])) { return $cfg[$roleName] }
  if ($cfg.Contains('default') -and ($cfg['default'] -is [System.Collections.IDictionary])) { return $cfg['default'] }
  return $null
}

function Resolve-EffectiveRoleConfig([string]$projName, [string]$roleName, [string]$cliProvider, [string]$cliModel, [string]$cliMode, [string]$cliThinking) {
  $gCfg = Read-Config $GlobalConfigPath
  $pCfg = if ($projName) { Read-Config (Join-Path $Data "projects\$projName\config.json") } else { [ordered]@{} }

  $gEntry = Get-RoleEntry $gCfg $roleName
  $pEntry = Get-RoleEntry $pCfg $roleName

  $spec = Normalize-ProviderSpec $cliProvider $cliModel
  $effProv = ''; $effModel = ''; $effMode = ''; $effThink = ''; $source = 'auto'

  if ($spec.Provider) {
    $effProv = $spec.Provider; $effModel = $spec.Model; $effMode = $cliMode; $effThink = $cliThinking; $source = 'cli'
  }
  elseif ($pEntry -and $pEntry['provider']) {
    $effProv = $pEntry['provider']; $effModel = $pEntry['model']; $effMode = $pEntry['mode']; $effThink = $pEntry['thinking']; $source = "project:$projName"
    if ($cliModel) { $effModel = $cliModel }
    if ($cliMode) { $effMode = $cliMode }
    if ($cliThinking) { $effThink = $cliThinking }
  }
  elseif ($gEntry -and $gEntry['provider']) {
    $effProv = $gEntry['provider']; $effModel = $gEntry['model']; $effMode = $gEntry['mode']; $effThink = $gEntry['thinking']; $source = 'global'
    if ($cliModel) { $effModel = $cliModel }
    if ($cliMode) { $effMode = $cliMode }
    if ($cliThinking) { $effThink = $cliThinking }
  }
  elseif (($caller = Get-CallerAgentSpec)) {
    # Không ai cấu hình: dùng đúng provider/model/thinking của session đang gọi (Supervisor/Lead), không gắn cứng model nào.
    $effProv = $caller.Provider; $effModel = $caller.Model; $effThink = $caller.Thinking; $source = "caller:$($caller.ShortId)"
    if ($cliModel) { $effModel = $cliModel }
    if ($cliMode) { $effMode = $cliMode }
    if ($cliThinking) { $effThink = $cliThinking }
  }
  else {
    $avail = @(Get-PaseoProviders | Where-Object { $_.status -eq 'available' -and $_.enabled -eq 'Enabled' })
    if ($avail.Count -eq 0) { throw "Không có provider nào khả dụng trên Paseo. Kiểm tra: paseo provider ls; hoặc truyền -Provider." }
    $effProv = [string]$avail[0].provider
    $effModel = $cliModel; $effMode = $cliMode; $effThink = $cliThinking; $source = 'auto'
  }

  $norm = Normalize-ProviderSpec $effProv $effModel
  $effProv = $norm.Provider
  $effModel = $norm.Model
  if (-not $effMode) { $effMode = Get-DefaultModeForProvider $effProv }

  return [pscustomobject]@{
    Role     = $roleName
    Provider = $effProv
    Model    = $effModel
    Mode     = $effMode
    Thinking = $effThink
    Source   = $source
  }
}

function Resolve-InboxMode([string]$projName, [string]$cliInbox, [string]$effProvider) {
  if ($cliInbox) { return @{ Mode = $cliInbox; Source = 'cli' } }
  if ($projName) {
    $pCfg = Read-Config (Join-Path $Data "projects\$projName\config.json")
    if ($pCfg.Contains('inboxMode') -and $pCfg['inboxMode'] -in @('home', 'local')) {
      return @{ Mode = $pCfg['inboxMode']; Source = "project:$projName" }
    }
  }
  $gCfg = Read-Config $GlobalConfigPath
  if ($gCfg.Contains('inboxMode') -and $gCfg['inboxMode'] -in @('home', 'local')) {
    return @{ Mode = $gCfg['inboxMode']; Source = 'global' }
  }
  if ($effProvider -eq 'codex') { return @{ Mode = 'local'; Source = 'auto:codex-sandbox' } }
  return @{ Mode = 'home'; Source = 'default' }
}

function Ensure-GitExcludeSlp([string]$repoDir) {
  $gitPath = Join-Path $repoDir '.git'
  if (-not (Test-Path $gitPath)) { return }
  $gitDir = $gitPath
  if (Test-Path $gitPath -PathType Leaf) {
    # Worktree: .git là file "gitdir: ..."
    $line = (Get-Content $gitPath -Raw -Encoding utf8).Trim()
    if ($line -match '^gitdir:\s*(.+)$') {
      $g = $Matches[1].Trim()
      $gitDir = if ([IO.Path]::IsPathRooted($g)) { $g } else { Join-Path $repoDir $g }
      $commonFile = Join-Path $gitDir 'commondir'
      if (Test-Path $commonFile) {
        $c = (Get-Content $commonFile -Raw -Encoding utf8).Trim()
        $gitDir = if ([IO.Path]::IsPathRooted($c)) { $c } else { Join-Path $gitDir $c }
      }
    }
  }
  $infoDir = Join-Path $gitDir 'info'
  $excludeFile = Join-Path $infoDir 'exclude'
  if (-not (Test-Path $infoDir)) { New-Item -ItemType Directory -Force $infoDir | Out-Null }
  $existing = if (Test-Path $excludeFile) { Get-Content $excludeFile -Raw -Encoding utf8 } else { '' }
  if ($existing -notmatch '(?m)^\.slp/?\s*$') {
    $prefix = if ($existing -and -not $existing.EndsWith("`n")) { "`n" } else { '' }
    [IO.File]::AppendAllText($excludeFile, "${prefix}.slp/`n", $Utf8NoBom)
  }
}

function Resolve-InboxDir([string]$projName, [string]$runDir, [string]$inboxMode) {
  if ($inboxMode -eq 'local') {
    $dir = Join-Path (Join-Path $runDir '.slp') 'inbox'
    New-Item -ItemType Directory -Force $dir | Out-Null
    Ensure-GitExcludeSlp $runDir
    return $dir
  }
  $dir = Join-Path (Join-Path $Data "projects\$projName") 'inbox'
  New-Item -ItemType Directory -Force $dir | Out-Null
  return $dir
}

function Normalize-PathForCompare([string]$p) {
  $trimmed = ([string]$p).TrimEnd('\', '/')
  if ($IsWin) { return $trimmed.ToLowerInvariant() }
  return $trimmed
}

function Find-Workspace([string]$dir) {
  $raw = Invoke-Paseo @('workspace', 'ls', '--json')
  if ($LASTEXITCODE -ne 0 -or -not $raw.Trim()) { return $null }
  $idx = $raw.IndexOf('[')
  if ($idx -lt 0) { return $null }
  $want = Normalize-PathForCompare $dir
  $hit = ($raw.Substring($idx) | ConvertFrom-Json) | ForEach-Object { $_ } | Where-Object { (Normalize-PathForCompare $_.cwd) -eq $want } | Select-Object -First 1
  if ($hit) { return $hit.workspaceId } else { return $null }
}

function Get-SharedWorktree([string]$repo, [string]$proj, [string]$baseBranch, [bool]$dry) {
  if (-not (Test-Path (Join-Path $repo '.git'))) { throw "$repo chưa là git repo, không tạo worktree được." }
  $slug = "slp-$proj"; $branch = "slp/$proj"
  if (-not $baseBranch) {
    & git -C $repo show-ref --verify --quiet refs/heads/dev
    $baseBranch = if ($LASTEXITCODE -eq 0) { 'dev' } else { (& git -C $repo rev-parse --abbrev-ref HEAD).Trim() }
  }
  $raw = Invoke-Paseo @('workspace', 'ls', '--json')
  $hit = $null
  $idx = $raw.IndexOf('[')
  if ($LASTEXITCODE -eq 0 -and $idx -ge 0) {
    $hit = ($raw.Substring($idx) | ConvertFrom-Json) | ForEach-Object { $_ } | Where-Object { $_.isolation -eq 'worktree' -and (Split-Path ([string]$_.cwd) -Leaf) -eq $slug } | Select-Object -First 1
  }
  if ($hit) { return @{ Path = ([string]$hit.cwd).TrimEnd('\', '/'); Branch = $branch; Base = $baseBranch; WorkspaceId = $hit.workspaceId } }
  if ($dry) {
    Write-Host "[DryRun] paseo workspace create --isolation worktree --path $repo --new-branch $branch --base $baseBranch --worktree-slug $slug"
    return @{ Path = "<paseo worktree $slug>"; Branch = $branch; Base = $baseBranch; WorkspaceId = $null }
  }
  & git -C $repo show-ref --verify --quiet "refs/heads/$branch"
  $wsArgs = if ($LASTEXITCODE -eq 0) { @('--mode', 'checkout-branch', '--branch', $branch) } else { @('--mode', 'branch-off', '--new-branch', $branch, '--base', $baseBranch) }
  $out = Invoke-Paseo (@('workspace', 'create', '--isolation', 'worktree', '--path', $repo) + $wsArgs + @('--worktree-slug', $slug, '--title', "SLP $proj", '--json'))
  if ($LASTEXITCODE -ne 0) { throw "Paseo không tạo được worktree ${slug}: $out" }
  $ws = $out.Substring([Math]::Max(0, $out.IndexOf('{'))) | ConvertFrom-Json
  return @{ Path = ([string]$ws.cwd).TrimEnd('\', '/'); Branch = $branch; Base = $baseBranch; WorkspaceId = $ws.workspaceId }
}

function Read-Registry { Read-JsonMap $Registry }
function Save-Registry($h) {
  $sorted = [ordered]@{}; $h.Keys | Sort-Object | ForEach-Object { $sorted[$_] = $h[$_] }
  Write-JsonFile $Registry $sorted
}
function Get-ProjectPath($name) {
  $reg = Read-Registry
  if (-not $name) { throw "Thiếu tên project. Xem: .\slp.ps1 ls" }
  if (-not $reg.Contains($name)) { throw "Chưa nhớ project '$name'. Thêm bằng: .\slp.ps1 add $name <đường-dẫn>" }
  $p = $reg[$name]
  if (-not (Test-Path $p)) { throw "Đường dẫn của '$name' không còn tồn tại: $p" }
  return $p
}
function Initialize-State($name) {
  $state = Join-Path $Data "projects\$name"
  New-Item -ItemType Directory -Force (Join-Path $state 'inbox') | Out-Null
  $notes = Join-Path $state 'supervisor-notes.md'
  if (-not (Test-Path $notes)) { Set-Content -Path $notes -Value "# supervisor-notes.md ($name)`n" -Encoding utf8 }
  $proto = Join-Path $state 'protocol.md'
  if (-not (Test-Path $proto)) {
    $tpl = Join-Path (Join-Path (Join-Path $Hub 'slp') 'templates') 'protocol.md'
    if (Test-Path $tpl) { (Get-Content $tpl -Raw -Encoding utf8).Replace('<tên>', $name) | Set-Content $proto -Encoding utf8 -NoNewline }
  }
  $agents = Join-Path $state 'agents.md'
  if (-not (Test-Path $agents)) {
    Set-Content $agents "# SLP agents ($name)`n`n| Thời điểm | Tên | Vai trò | Provider | Model | Agent ID | Task | Trạng thái |`n|---|---|---|---|---|---|---|---|" -Encoding utf8
  }
  return $state
}

# agents.md = sổ session bền của project: mỗi dòng một agent/session (Paseo agent id hoặc session id của CLI khác).
function Read-AgentRows([string]$file) {
  $lines = @(Get-Content $file -Encoding utf8)
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $l = $lines[$i].Trim()
    if ($l -notmatch '^\|' -or $l -match '^\|[\s|:-]+\|$' -or $l -match '\|\s*Agent ID\s*\|') { continue }
    $c = @($l.Trim('|').Split('|') | ForEach-Object { $_.Trim() })
    if ($c.Count -lt 8) { continue }
    [pscustomobject]@{ Line = $i; Time = $c[0]; Name = $c[1]; Role = $c[2]; Provider = $c[3]; Model = $c[4]; Id = $c[5]; Task = $c[6]; Status = $c[7] }
  }
}

function Format-AgentRow($r) {
  $cells = @($r.Time, $r.Name, $r.Role, $r.Provider, $r.Model, $r.Id, $r.Task, $r.Status) | ForEach-Object {
    $v = ([string]$_).Replace('|', '/').Trim(); if ($v) { $v } else { '-' }
  }
  return '| ' + ($cells -join ' | ') + ' |'
}

function Save-AgentRow([string]$file, $row) {
  if ($null -eq $row.Line) {
    $raw = [IO.File]::ReadAllText($file)
    $prefix = if ($raw -and -not $raw.EndsWith("`n")) { [Environment]::NewLine } else { '' }
    [IO.File]::AppendAllText($file, $prefix + (Format-AgentRow $row) + [Environment]::NewLine, $Utf8NoBom)
    return
  }
  $lines = New-Object Collections.Generic.List[string]
  @(Get-Content $file -Encoding utf8) | ForEach-Object { $lines.Add([string]$_) }
  $lines[$row.Line] = Format-AgentRow $row
  [IO.File]::WriteAllLines($file, $lines, $Utf8NoBom)
}

# Ai cần được báo khi agent mới xong lượt: session gọi `slp run` (Lead) + Supervisor còn hoạt động mới nhất trong agents.md.
function Get-NotifyTargets([string]$file, [string]$callerId) {
  $targets = @()
  if ($callerId) { $targets += [pscustomobject]@{ Id = $callerId; Role = 'lead' } }
  if (Test-Path $file) {
    $sup = @(Read-AgentRows $file | Where-Object { $_.Role -eq 'supervisor' -and $_.Id -ne $callerId -and $_.Status -notmatch '(?i)archiv|handed-off|closed|stopped' }) | Select-Object -Last 1
    if ($sup) { $targets += [pscustomobject]@{ Id = $sup.Id; Role = 'supervisor' } }
  }
  return ,$targets
}

# Danh tính hub (<SLP_HOME>/hub.json) và nhật ký dòng dõi session theo project (projects/<tên>/sessions.jsonl):
# ai (session nào) tạo/đăng ký agent nào, ở hub/máy nào. Máy đọc được, để sau này móc lại hoặc đẩy lên cloud.
$HubFile = Join-Path $Data 'hub.json'
function Get-HostName { if ($env:COMPUTERNAME) { return $env:COMPUTERNAME }; return [Environment]::MachineName }
function Read-HubInfo { if (Test-Path $HubFile) { try { return (Get-Content $HubFile -Raw -Encoding utf8 | ConvertFrom-Json) } catch { } }; return $null }
function Add-SessionEvent([string]$projName, $fields) {
  $hubInfo = Read-HubInfo
  $ev = [ordered]@{ ts = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"); hubId = $(if ($hubInfo) { [string]$hubInfo.hubId } else { '' }); host = (Get-HostName); project = $projName; by = [string]$env:PASEO_AGENT_ID }
  foreach ($k in $fields.Keys) { $ev[$k] = [string]$fields[$k] }
  $dir = Join-Path $Data "projects\$projName"
  if (-not (Test-Path $dir)) { return }
  [IO.File]::AppendAllText((Join-Path $dir 'sessions.jsonl'), ($ev | ConvertTo-Json -Compress) + "`n", $Utf8NoBom)
}

function Read-ReportKind([string]$path) {
  $pattern = '(?i)^[\s>#-]*[*_`]*\s*(loại|loai|kind)\s*[*_`]*\s*:\s*[*_`]*\s*[*_`]*(RESULT|CHALLENGE|DECISION_REQUEST|BLOCKED)\s*[*_`]*\s*$'
  try {
    foreach ($line in @(Get-Content -LiteralPath $path -TotalCount 30 -Encoding utf8 -ErrorAction Stop)) {
      $m = [regex]::Match([string]$line, $pattern)
      if ($m.Success) { return $m.Groups[2].Value.ToUpperInvariant() }
    }
  } catch { }
  return $null
}

function Add-ReportKindEvent([string]$projName, $agent, [string]$agentName, [string]$report, [string]$kind, [datetime]$when) {
  $hubInfo = Read-HubInfo
  $hubId = ''
  if ($hubInfo -and $hubInfo.PSObject.Properties['hubId'] -and $hubInfo.hubId) { $hubId = [string]$hubInfo.hubId }
  $agentId = ''
  if ($agent.PSObject.Properties['id'] -and $agent.id) { $agentId = [string]$agent.id }
  $agentStatus = ''
  if ($agent.PSObject.Properties['status'] -and $agent.status) { $agentStatus = [string]$agent.status }
  $ev = [ordered]@{
    ts = $when.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"); hubId = $hubId; host = (Get-HostName); project = $projName
    by = [string]$env:PASEO_AGENT_ID; event = 'status'; agentId = $agentId; name = $agentName; report = $report; status = $agentStatus; reportKind = $kind
  }
  if ($agent.PSObject.Properties['labels'] -and $agent.labels -and $agent.labels.PSObject.Properties['slp'] -and $agent.labels.'slp') { $ev.role = [string]$agent.labels.'slp' }
  $dir = Join-Path $Data "projects\$projName"
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
  [IO.File]::AppendAllText((Join-Path $dir 'sessions.jsonl'), ($ev | ConvertTo-Json -Compress) + "`n", $Utf8NoBom)
}

function New-AgentRow([string]$id, [string]$roleName, [string]$agentName, [string]$prov, [string]$mdl, [string]$task, [string]$st) {
  return [pscustomobject]@{ Line = $null; Time = (Get-Date -Format 'yyyy-MM-dd HH:mm'); Name = $agentName; Role = $roleName; Provider = $prov; Model = $mdl; Id = $id; Task = $task; Status = $st }
}

switch ($Cmd) {
  'help' { Get-Help $PSCommandPath -Detailed | Out-String | Write-Host; break }

  'ls' {
    $reg = Read-Registry
    if ($reg.Count -eq 0) { Write-Host "Chưa có project nào. Thêm bằng: .\slp.ps1 add <tên> <đường-dẫn>"; break }
    $reg.Keys | ForEach-Object {
      [pscustomobject]@{ Project = $_; Path = $reg[$_]; Exists = (Test-Path $reg[$_]); Git = (Test-Path (Join-Path $reg[$_] '.git')); Knowns = (Test-Path (Join-Path $reg[$_] '.knowns')) }
    } | Format-Table -AutoSize
    break
  }

  'add' {
    if (-not $Arg1 -or -not $Arg2) { throw 'Dùng: .\slp.ps1 add <tên> <đường-dẫn>' }
    if ($Arg1 -notmatch '^[a-z0-9-]+$') { throw 'Tên project chỉ gồm chữ thường, số và dấu gạch ngang.' }
    $full = (Resolve-Path $Arg2).Path
    $reg = Read-Registry; $reg[$Arg1] = $full; Save-Registry $reg
    Write-Host "Đã nhớ: $Arg1 -> $full"
    break
  }

  'rm' {
    $reg = Read-Registry
    if (-not $Arg1 -or -not $reg.Contains($Arg1)) { throw "Chưa nhớ project '$Arg1'." }
    $reg.Remove($Arg1); Save-Registry $reg
    Write-Host "Đã bỏ nhớ '$Arg1' (không đụng vào project và projects\$Arg1\)."
    break
  }

  'providers' {
    $list = Get-PaseoProviders
    if ($list.Count -eq 0) { throw "Không đọc được danh sách provider từ Paseo (kiểm tra Paseo đang chạy)." }
    $list | Select-Object @{n='Provider';e={$_.provider}}, @{n='Status';e={$_.status}}, @{n='Enabled';e={$_.enabled}}, @{n='DefaultMode';e={$_.defaultMode}} | Format-Table -AutoSize
    Write-Host "Alias hỗ trợ: agy -> antigravity | cc -> claude | cx -> codex | oc -> opencode"
    Write-Host "Xem model:    .\slp.ps1 models <provider>"
    Write-Host "Đổi mặc định: .\slp.ps1 use <lead|peer|supervisor|all> <provider[/model]> [model] [-Project <tên>]"
    break
  }

  'models' {
    if (-not $Arg1) { throw 'Dùng: .\slp.ps1 models <provider>  (vd: agy, claude, codex, opencode, pi, grok)' }
    $norm = Normalize-ProviderSpec $Arg1 ''
    & $Paseo provider models $norm.Provider
    break
  }

  'use' {
    $targetRole = if ($Arg1) { $Arg1.ToLowerInvariant() } else { '' }
    if ($targetRole -notin @('lead', 'peer', 'supervisor', 'all')) {
      throw 'Dùng: .\slp.ps1 use <lead|peer|supervisor|all> <provider[/model]> [model] [-Mode ...] [-Thinking ...] [-Project <tên>]'
    }
    if (-not $Arg2) { throw 'Thiếu tên provider (vd: agy, claude, codex, opencode, pi, grok).' }
    $spec = Normalize-ProviderSpec $Arg2 $Arg3
    if (-not $spec.Provider) { throw 'Provider không hợp lệ.' }

    $pList = Get-PaseoProviders
    if ($pList.Count -gt 0) {
      $match = $pList | Where-Object { $_.provider -eq $spec.Provider } | Select-Object -First 1
      if (-not $match) {
        $availNames = ($pList | Where-Object { $_.status -eq 'available' -and $_.enabled -eq 'Enabled' } | ForEach-Object { $_.provider }) -join ', '
        Write-Warning "Provider '$($spec.Provider)' không có trong 'paseo provider ls'. Đang khả dụng: $availNames"
      }
      elseif ($match.status -ne 'available' -or $match.enabled -ne 'Enabled') {
        Write-Warning "Provider '$($spec.Provider)' hiện có trạng thái status=$($match.status), enabled=$($match.enabled) trên Paseo."
      }
    }

    $targetProj = if ($Project) { $Project } else { '' }
    $cfgPath = $GlobalConfigPath
    $scopeLabel = 'toàn cục'
    if ($targetProj) {
      $null = Get-ProjectPath $targetProj
      $cfgPath = Join-Path $Data "projects\$targetProj\config.json"
      $scopeLabel = "project '$targetProj'"
    }

    $cfg = Read-Config $cfgPath
    $rolesToSet = if ($targetRole -eq 'all') { @('lead', 'peer', 'supervisor') } else { @($targetRole) }
    foreach ($r in $rolesToSet) {
      $entry = [ordered]@{ provider = $spec.Provider }
      if ($spec.Model) { $entry['model'] = $spec.Model }
      if ($Mode) { $entry['mode'] = $Mode }
      if ($Thinking) { $entry['thinking'] = $Thinking }
      $cfg[$r] = $entry
    }
    Write-JsonFile $cfgPath $cfg
    Write-Host "Đã cập nhật ($scopeLabel): $($rolesToSet -join ', ') -> provider=$($spec.Provider)$(if($spec.Model){" model=$($spec.Model)"})$(if($Mode){" mode=$Mode"})$(if($Thinking){" thinking=$Thinking"})"
    break
  }

  'config' {
    $targetProj = if ($Project) { $Project } elseif ($Arg1) { $Arg1 } else { '' }
    if ($Reset) {
      if ($targetProj) {
        $pPath = Join-Path $Data "projects\$targetProj\config.json"
        if (Test-Path $pPath) { Remove-Item -Force $pPath; Write-Host "Đã xóa cấu hình riêng của '$targetProj' (quay về dùng cấu hình toàn cục)." }
        else { Write-Host "'$targetProj' chưa có cấu hình riêng." }
      }
      else {
        if (Test-Path $GlobalConfigPath) { Remove-Item -Force $GlobalConfigPath; Write-Host "Đã xóa cấu hình toàn cục (quay về tự dò provider khả dụng)." }
        else { Write-Host "Chưa có cấu hình toàn cục." }
      }
      break
    }
    if ($targetProj) { $null = Get-ProjectPath $targetProj }
    $scopeTitle = if ($targetProj) { "Cấu hình hiệu lực cho project '$targetProj'" } else { "Cấu hình hiệu lực toàn cục" }
    Write-Host "$scopeTitle (SLP_HOME = $Data):"
    $rows = @('lead', 'peer', 'supervisor') | ForEach-Object { Resolve-EffectiveRoleConfig $targetProj $_ '' '' '' '' }
    $rows | Format-Table Role, Provider, Model, Mode, Thinking, Source -AutoSize
    $peerProv = ($rows | Where-Object { $_.Role -eq 'peer' }).Provider
    $ib = Resolve-InboxMode $targetProj '' $peerProv
    Write-Host "InboxMode: $($ib.Mode) (source=$($ib.Source))   [đổi bằng: .\slp.ps1 inbox $(if($targetProj){$targetProj}) -Mode home|local]"
    break
  }

  'inbox' {
    $targetProj = if ($Project) { $Project } elseif ($Arg1) { $Arg1 } else { '' }
    # Đặt chế độ inboxMode (home|local)
    if ($Mode) {
      $m = $Mode.ToLowerInvariant()
      if ($m -notin @('home', 'local')) { throw 'Inbox mode chỉ nhận: home | local' }
      $cfgPath = $GlobalConfigPath; $label = 'toàn cục'
      if ($targetProj) {
        $projPath = Get-ProjectPath $targetProj
        $cfgPath = Join-Path $Data "projects\$targetProj\config.json"
        $label = "project '$targetProj'"
        if ($m -eq 'local') { Ensure-GitExcludeSlp $projPath }
      }
      $cfg = Read-Config $cfgPath
      $cfg['inboxMode'] = $m
      Write-JsonFile $cfgPath $cfg
      Write-Host "Đã đặt inboxMode ($label) -> $m"
      break
    }
    if (-not $targetProj) { throw 'Dùng: .\slp.ps1 inbox <tên-project> [-Archive] [-Mode home|local]' }
    $projPath = Get-ProjectPath $targetProj
    $peerEff = Resolve-EffectiveRoleConfig $targetProj 'peer' '' '' '' ''
    $ib = Resolve-InboxMode $targetProj $Inbox $peerEff.Provider
    $inboxDir = Resolve-InboxDir $targetProj $projPath $ib.Mode

    if ($Archive) {
      $files = @(Get-ChildItem $inboxDir -File -ErrorAction SilentlyContinue)
      if ($files.Count -eq 0) { Write-Host "Inbox trống ($inboxDir)."; break }
      $archDir = Join-Path (Join-Path $inboxDir 'archive') (Get-Date -Format 'yyyy-MM')
      New-Item -ItemType Directory -Force $archDir | Out-Null
      foreach ($f in $files) {
        $dst = Join-Path $archDir $f.Name
        if (Test-Path $dst) { $dst = Join-Path $archDir ("{0}-{1}{2}" -f [IO.Path]::GetFileNameWithoutExtension($f.Name), (Get-Date -Format 'ddHHmmss'), $f.Extension) }
        Move-Item -Path $f.FullName -Destination $dst
      }
      Write-Host "Đã chuyển $($files.Count) file từ $inboxDir -> $archDir"
      break
    }

    Write-Host "Inbox '$targetProj' (mode=$($ib.Mode), source=$($ib.Source)): $inboxDir"
    $openFiles = @(Get-ChildItem $inboxDir -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
    if ($openFiles.Count -eq 0) { Write-Host "  (trống)" }
    else { $openFiles | Select-Object Name, Length, LastWriteTime | Format-Table -AutoSize }
    break
  }

  'status' {
    $cliArgs = @('ls', '-g')
    $projFilter = if ($Project) { $Project } else { $Arg1 }
    if ($projFilter) { $cliArgs += @('--label', "slp-project=$projFilter") }
    & $Paseo @cliArgs | Where-Object { $_ -match '^AGENT ID' -or $_ -match 'SLP ' }
    if ($projFilter) { Write-Host "Sổ session (kể cả đã archive, để đọc tiếp / mở lại): .\slp.ps1 session $projFilter" }
    break
  }

  'session' {
    $projName = if ($Project) { $Project } else { $Arg1 }
    $action = if ($Project) { $Arg1 } else { $Arg2 }
    $target = if ($Project) { $Arg2 } else { $Arg3 }
    $null = Get-ProjectPath $projName
    $agentsFile = Join-Path (Initialize-State $projName) 'agents.md'
    $rows = @(Read-AgentRows $agentsFile)
    $roleGiven = $PSBoundParameters.ContainsKey('Role')

    if ($action -eq 'add') {
      $id = if ($target) { $target } else { $env:PASEO_AGENT_ID }
      if (-not $id) { throw "Thiếu agent id (không có `$env:PASEO_AGENT_ID). Dùng: .\slp.ps1 session $projName add <agent-id> [-Role lead|supervisor|peer]" }
      $spec = Normalize-ProviderSpec $Provider $Model
      $row = $rows | Where-Object { $_.Id -eq $id } | Select-Object -Last 1
      if ($row) {
        if ($roleGiven) { $row.Role = $Role }
        if ($Name) { $row.Name = $Name }
        if ($spec.Provider) { $row.Provider = $spec.Provider }
        if ($spec.Model) { $row.Model = $spec.Model }
        if ($TaskId) { $row.Task = $TaskId }
        $row.Status = if ($Status) { $Status } else { 'đang làm' }
        $verb = 'Đã cập nhật'
      }
      else {
        $r = if ($roleGiven) { $Role } else { 'lead' }
        $n = if ($Name) { $Name } else { "$r-" + (Get-Date -Format 'MMdd-HHmmss') }
        $st = if ($Status) { $Status } else { 'đang làm' }
        $row = New-AgentRow $id $r $n $spec.Provider $spec.Model $TaskId $st
        $verb = 'Đã đăng ký'
      }
      Save-AgentRow $agentsFile $row
      Add-SessionEvent $projName ([ordered]@{ event = 'registered'; agentId = $id; name = $row.Name; role = $row.Role; provider = $row.Provider; model = $row.Model; task = $row.Task; status = $row.Status })
      Write-Host "$verb session '$($row.Name)' ($($row.Role), $id) cho '$projName' -> $agentsFile"
      break
    }

    if ($action -eq 'set') {
      if (-not $target -or -not $Status) { throw "Dùng: .\slp.ps1 session $projName set <agent-id|tên> -Status <đang làm|idle|archived|handed-off|...>" }
      $hits = @($rows | Where-Object { $_.Id -eq $target -or $_.Name -eq $target })
      if ($hits.Count -eq 0 -and $target.Length -ge 6) { $hits = @($rows | Where-Object { $_.Id.StartsWith($target) }) }
      if (@($hits | Select-Object -ExpandProperty Id -Unique).Count -gt 1) { throw "'$target' khớp nhiều session: $(($hits | Select-Object -ExpandProperty Id -Unique) -join ', '). Dùng agent id đầy đủ." }
      if ($hits.Count -eq 0) { throw "Không thấy session '$target' trong $agentsFile (xem: .\slp.ps1 session $projName)" }
      $row = $hits[-1]; $row.Status = $Status
      Save-AgentRow $agentsFile $row
      Add-SessionEvent $projName ([ordered]@{ event = 'status'; agentId = $row.Id; name = $row.Name; role = $row.Role; status = $Status })
      Write-Host "Đã đặt trạng thái '$Status' cho session '$($row.Name)' ($($row.Id))."
      break
    }

    if ($action -and $action -ne 'ls') { throw "Hành động không hợp lệ: '$action'. Dùng: .\slp.ps1 session <tên> [ls|add|set]" }
    if ($roleGiven) { $rows = @($rows | Where-Object { $_.Role -eq $Role }) }
    if ($Status) { $rows = @($rows | Where-Object { $_.Status -eq $Status }) }
    if ($rows.Count -eq 0) { Write-Host "Chưa có session nào khớp trong $agentsFile. Đăng ký session hiện tại: .\slp.ps1 session $projName add -Role lead"; break }
    Write-Host ($rows | Select-Object Time, Name, Role, Provider, Model, Id, Task, Status | Format-Table -AutoSize | Out-String -Width 4096).Trim()
    Write-Host "Đọc tiếp: báo cáo inbox\<Tên>-report.md, handoff inbox\handoff-*.md. Mở lại: paseo send <id> --prompt-file <file> --no-wait rồi paseo wait <id> (hoặc paseo attach <id>)."
    break
  }

  'hub' {
    if ($Arg1 -and $Arg1 -ne 'register') { throw "Dùng: .\slp.ps1 hub [register [-Name <tên-hub>]]" }
    $info = Read-HubInfo
    if ($Arg1 -eq 'register') {
      $caller = $null
      try { $Paseo = Resolve-PaseoPath; $caller = Get-CallerAgentSpec } catch { }
      $serverId = ''
      try {
        $prevEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        try { $statusRaw = (& $Paseo 'status' '--json' 2>$null | Out-String) } finally { $ErrorActionPreference = $prevEap }
        $statusIdx = $statusRaw.IndexOf('{')
        if ($statusIdx -ge 0) {
          $statusInfo = $statusRaw.Substring($statusIdx) | ConvertFrom-Json
          $serverId = [string]$statusInfo.serverId
        }
      } catch { $serverId = '' }
      if (-not $serverId) {
        $serverIdFile = Join-Path (Join-Path $HOME '.paseo') 'server-id'
        if (Test-Path -LiteralPath $serverIdFile -PathType Leaf) {
          $rawServerId = Get-Content -LiteralPath $serverIdFile -Raw -Encoding utf8 -ErrorAction SilentlyContinue
          $serverId = ([string]$rawServerId) -replace '\s', ''
        }
      }
      if (-not $serverId -and $info -and $info.PSObject.Properties['paseoServerId'] -and $info.paseoServerId) { $serverId = [string]$info.paseoServerId }
      $git = { param($a) try { $o = & git -C $Hub @a 2>$null; if ($LASTEXITCODE -eq 0) { ($o | Select-Object -First 1) } else { '' } } catch { '' } }
      $now = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'")
      $os = if ($IsWin) { 'windows' } elseif ($IsMacOS) { 'macos' } else { 'linux' }
      $obj = [ordered]@{
        hubId               = $(if ($info -and $info.hubId) { [string]$info.hubId } else { [guid]::NewGuid().ToString() })
        name                = $(if ($Name) { $Name } elseif ($info -and $info.name) { [string]$info.name } else { (Split-Path $Data -Leaf).ToLowerInvariant() })
        host                = (Get-HostName)
        os                  = $os
        path                = $Data
        toolkitPath         = $Hub
        toolkitRemote       = [string](& $git @('remote', 'get-url', 'origin'))
        toolkitCommit       = [string](& $git @('rev-parse', '--short', 'HEAD'))
        installedAt         = $(if ($info -and $info.installedAt) { [string]$info.installedAt } else { $now })
        installedByAgent    = $(if ($info -and $info.installedByAgent) { [string]$info.installedByAgent } else { [string]$env:PASEO_AGENT_ID })
        installedByProvider = $(if ($info -and $info.installedByProvider) { [string]$info.installedByProvider } elseif ($caller) { "$($caller.Provider)/$($caller.Model)" } else { '' })
        updatedAt           = $now
        updatedByAgent      = [string]$env:PASEO_AGENT_ID
        projects            = @((Read-Registry).Keys)
      }
      if ($serverId) { $obj['paseoServerId'] = $serverId }
      Write-JsonFile $HubFile $obj
      Write-Host "Đã ghi danh tính hub '$($obj.name)' ($($obj.hubId)) -> $HubFile"
      $info = Read-HubInfo
    }
    if (-not $info) { Write-Host "Hub chưa có hub.json. Ghi bằng: .\slp.ps1 hub register [-Name <tên-hub>]"; break }
    Write-Host ($info | Format-List | Out-String -Width 300).Trim()
    break
  }

  'watch' {
    # Watchdog không tốn token: agent đã xong lượt (idle/closed) và có report mới hơn lần hoạt động cuối của agent cha (Lead)
    # => Lead chưa nhặt kết quả. -Nudge thì paseo send nhắc Lead + Supervisor đang hoạt động (agents.md), mỗi report tối đa 3 lần, cách nhau >= 60 phút.
    $taskName = 'SLP watch (' + (Split-Path $Data -Leaf) + ')'
    if ($Uninstall) {
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
      Write-Host "Đã gỡ lịch '$taskName'."; break
    }
    if ($Install) {
      if (-not $IsWin) { throw 'Lịch tự động của slp.ps1 chỉ dùng Windows Task Scheduler. Trên macOS/Linux dùng: ./slp.sh watch --install' }
      $log = Join-Path $Data 'watch.log'
      $cmdLine = "`$env:SLP_HOME='$Data'; & '$PSCommandPath' watch -Nudge -Grace $Grace *>&1 | Out-File -FilePath '$log' -Append -Encoding utf8"
      $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"$cmdLine`""
      $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $Every) -RepetitionDuration (New-TimeSpan -Days 3650)
      $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
      $null = Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "slp watch -Nudge cho SLP_HOME=$Data" -Force
      Write-Host "Đã đặt lịch '$taskName': mỗi $Every phút chạy watch -Nudge (Grace $Grace phút), log: $log. Gỡ: .\slp.ps1 watch -Uninstall"
      break
    }

    $reg = Read-Registry
    $projFilter = if ($Project) { $Project } else { $Arg1 }
    $projs = if ($projFilter) { $null = Get-ProjectPath $projFilter; @($projFilter) } else { @($reg.Keys) }
    $raw = Invoke-Paseo @('ls', '-g', '-a', '--json')
    $idx = $raw.IndexOf('[')
    if ($LASTEXITCODE -ne 0 -or $idx -lt 0) { throw "Không đọc được danh sách agent từ Paseo: $raw" }
    $all = @($raw.Substring($idx) | ConvertFrom-Json | ForEach-Object { $_ })
    function To-Utc($v) { if ($v -is [datetime]) { return $v.ToUniversalTime() }; return [DateTimeOffset]::Parse([string]$v, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime }
    $byId = @{}
    foreach ($a in $all) {
      $aid = [string](Get-ObjProp $a 'id')
      if ($aid) { $byId[$aid] = $a }
    }
    $now = [DateTime]::UtcNow
    $statePath = Join-Path $Data 'watch-state.json'
    $wstate = Read-JsonMap $statePath
    $stateDirty = $false
    $found = 0; $sent = 0
    foreach ($p in $projs) {
      $agentsFile = Join-Path $Data "projects\$p\agents.md"
      $sups = @(if (Test-Path $agentsFile) { Get-NotifyTargets $agentsFile '' | Where-Object { $_.Role -eq 'supervisor' } })
      $mine = @($all | Where-Object {
        $itemLabels = Get-ObjProp $_ 'labels'
        $itemProject = Get-ObjProp $itemLabels 'slp-project'
        $itemUpdated = Get-ObjProp $_ 'updatedAt'
        $itemProject -eq $p -and $itemUpdated -and (To-Utc $itemUpdated) -gt $now.AddHours(-48)
      })
      foreach ($a in $mine) {
        $labels = Get-ObjProp $a 'labels'
        $agentName = [string](Get-ObjProp $labels 'slp-name')
        $agentId = [string](Get-ObjProp $a 'id')
        $agentStatus = [string](Get-ObjProp $a 'status')
        $agentShortId = [string](Get-ObjProp $a 'shortId')
        $upd = To-Utc (Get-ObjProp $a 'updatedAt')
        $createdRaw = Get-ObjProp $a 'createdAt'
        $createdUtc = if ($createdRaw) { To-Utc $createdRaw } else { $null }
        $reportLabel = Get-ObjProp $labels 'slp-report'
        $report = if ($reportLabel) { [string]$reportLabel } else { Join-Path $Data "projects\$p\inbox\$agentName-report.md" }
        $reportExists = Test-Path -LiteralPath $report
        $rt = $null
        if ($reportExists) {
          $rt = (Get-Item -LiteralPath $report).LastWriteTimeUtc
          if ($createdUtc -and $rt -ge $createdUtc) {
            $kind = Read-ReportKind $report
            if ($kind) {
              $mtimeSec = [DateTimeOffset]::new($rt).ToUnixTimeSeconds()
              $rkKey = "reportKind|$agentId|$mtimeSec|$kind"
              if (-not $wstate.Contains($rkKey)) {
                Add-ReportKindEvent $p $a $agentName $report $kind $now
                $wstate[$rkKey] = $now.ToString('o')
                $stateDirty = $true
                Write-Host "[$p] REPORT $agentName`: $kind"
              }
            }
          }
        }
        if ($agentStatus -eq 'running') {
          if (($now - $upd).TotalMinutes -gt 90) { Write-Host ("[{0}] {1} ({2}) đang chạy nhưng {3:N0} phút chưa cập nhật" -f $p, $agentName, $agentShortId, ($now - $upd).TotalMinutes) }
          continue
        }
        if ((Get-ObjProp $a 'archivedAt') -or -not $agentName -or -not $reportExists -or -not $createdUtc -or $rt -lt $createdUtc) { continue }
        $parentId = [string](Get-ObjProp $labels 'paseo.parent-agent-id')
        $lead = if ($parentId) { $byId[$parentId] } else { $null }
        $leadStatus = [string](Get-ObjProp $lead 'status')
        $leadUpdated = Get-ObjProp $lead 'updatedAt'
        if (-not $lead -or $leadStatus -eq 'running' -or -not $leadUpdated -or (To-Utc $leadUpdated) -ge $rt -or ($now - $rt).TotalMinutes -lt $Grace) { continue }
        $leadShortId = [string](Get-ObjProp $lead 'shortId')
        $found++
        $msg = "[slp watch] $agentName ($agentShortId, project $p) đã xong lượt lúc $($rt.ToLocalTime().ToString('dd/MM HH:mm')), report: $report - chưa thấy Lead xử lý. Đọc report và đi tiếp pipeline (nếu cần dừng thì ghi lý do vào handoff)."
        Write-Host "[$p] CHỜ LEAD: $agentName ($agentShortId) xong $($rt.ToLocalTime().ToString('dd/MM HH:mm')), Lead $leadShortId [$leadStatus] hoạt động cuối $((To-Utc $leadUpdated).ToLocalTime().ToString('dd/MM HH:mm'))"
        if (-not $Nudge) { continue }
        $key = "$agentId|$($rt.Ticks)"
        $prev = if ($wstate.Contains($key)) { ([string]$wstate[$key]).Split('|') } else { @() }
        $count = if ($prev.Count -eq 2) { [int]$prev[1] } else { 0 }
        if ($count -ge 3 -or ($count -gt 0 -and ($now - (To-Utc $prev[0])).TotalMinutes -lt 60)) { continue }
        # Gửi qua --prompt-file để tiếng Việt không bị vỡ khi đi qua paseo.cmd.
        $msgFile = [IO.Path]::GetTempFileName()
        [IO.File]::WriteAllText($msgFile, $msg, $Utf8NoBom)
        foreach ($target in @($parentId) + @($sups | ForEach-Object { $_.Id } | Where-Object { $_ -ne $parentId })) {
          $null = Invoke-Paseo @('send', $target, '--prompt-file', $msgFile, '--no-wait')
          Write-Host "  -> đã nhắc $target (exit $LASTEXITCODE)"
        }
        Remove-Item -LiteralPath $msgFile -ErrorAction SilentlyContinue
        $wstate[$key] = "$($now.ToString('o'))|$($count + 1)"
        $stateDirty = $true
        $sent++
      }
    }
    if ($stateDirty) { Write-JsonFile $statePath $wstate }
    Write-Host ("[{0}] watch: {1} agent chờ Lead, đã nhắc {2}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm'), $found, $sent)
    # Hub có <SLP_HOME>/cloud.json thì cùng lịch đẩy hub.json + sessions.jsonl lên sổ đăng ký SLP của Itsaplan.
    $syncScript = Join-Path $Hub 'bridge\itsaplan\slp-cloud.mjs'
    if ($Nudge -and (Test-Path (Join-Path $Data 'cloud.json')) -and (Test-Path $syncScript)) {
      if (Get-Command node -ErrorAction SilentlyContinue) {
        $prevEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        try { $env:SLP_HOME = $Data; & node $syncScript sync --once 2>&1 | ForEach-Object { Write-Host "  $_" } } finally { $ErrorActionPreference = $prevEap }
      }
      else { Write-Host '  slp-cloud sync bỏ qua: không có node trong PATH' }
    }
    break
  }

  'run' {
    $issueKeyCompact = ([string]$IssueKey) -replace '\s', ''
    if ($PSBoundParameters.ContainsKey('IssueKey') -and $issueKeyCompact.Length -eq 0) {
      throw '-IssueKey không được rỗng hoặc chỉ gồm khoảng trắng (ví dụ ITSAP-2).'
    }
    $projName = if ($Project) { $Project } else { $Arg1 }
    $taskArg = if ($Project) { $Arg1 } else { $Arg2 }
    $projPath = Get-ProjectPath $projName
    $hasKnowns = Test-Path (Join-Path $projPath '.knowns')
    $state = Initialize-State $projName
    if (-not $Name) { $Name = "$Role-" + (Get-Date -Format 'MMdd-HHmmss') }

    $eff = Resolve-EffectiveRoleConfig $projName $Role $Provider $Model $Mode $Thinking
    $effProvider = $eff.Provider
    $effModel = $eff.Model
    $effMode = $eff.Mode
    $effThinking = $eff.Thinking

    if (-not $DryRun) {
      $pList = Get-PaseoProviders
      if ($pList.Count -gt 0) {
        $match = $pList | Where-Object { $_.provider -eq $effProvider } | Select-Object -First 1
        if (-not $match -or $match.status -ne 'available' -or $match.enabled -ne 'Enabled') {
          $availNames = ($pList | Where-Object { $_.status -eq 'available' -and $_.enabled -eq 'Enabled' } | ForEach-Object { $_.provider }) -join ', '
          throw "Provider '$effProvider' hiện không sẵn sàng trên Paseo. Đang khả dụng: $availNames. Đổi nhanh bằng: .\slp.ps1 use $Role <provider>"
        }
      }
    }

    # Thư mục chạy: repo, hoặc worktree DÙNG CHUNG của project (một cái duy nhất, chỉ khi -Worktree).
    $runDir = $projPath; $wtNote = ''; $wtWs = $null
    if ($Worktree) {
      $wt = Get-SharedWorktree $projPath $projName $Base $DryRun.IsPresent
      $runDir = $wt.Path; $wtWs = $wt.WorkspaceId
      $wtNote = " (the single shared SLP worktree of the repo, branch $($wt.Branch), based on $($wt.Base); agents use it one writer at a time)"
    }

    # Vị trí inbox (home | local; codex tự động local để tránh bị chặn sandbox ngoài cwd)
    $ib = Resolve-InboxMode $projName $Inbox $effProvider
    $inboxDir = if ($DryRun -and $ib.Mode -eq 'local' -and $runDir.StartsWith('<')) { "<worktree>/.slp/inbox" }
                elseif ($DryRun -and $ib.Mode -eq 'local') { Join-Path (Join-Path $runDir '.slp') 'inbox' }
                elseif ($DryRun) { Join-Path $state 'inbox' }
                else { Resolve-InboxDir $projName $runDir $ib.Mode }

    # Việc cần làm: ID task Knowns, file có sẵn, hoặc chữ -> ghi ra file UTF-8
    $taskFile = $null; $knownsTask = $null; $taskText = $null
    $taskRepo = $projPath
    $taskRepoFile = Join-Path $state 'task-repo.txt'
    if (Test-Path $taskRepoFile) { $taskRepo = (Get-Content $taskRepoFile -Raw -Encoding utf8).Trim() }
    $taskRepoHasKnowns = Test-Path (Join-Path $taskRepo '.knowns')
    # Chữ giao việc có thể chứa ký tự không hợp lệ cho đường dẫn (| < > " ...) hoặc wildcard ([ ] *): không được làm Test-Path ném lỗi.
    $taskIsFile = $false
    if ($taskArg) { try { $taskIsFile = Test-Path -LiteralPath $taskArg -PathType Leaf } catch { $taskIsFile = $false } }
    if ($taskArg -and $taskRepoHasKnowns -and -not $taskIsFile -and $taskArg -match '^([A-Za-z]+-)?[A-Za-z0-9]{6}$') {
      Push-Location $taskRepo
      $prevEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      try { $null = & knowns task $taskArg --plain 2>&1; $ok = ($LASTEXITCODE -eq 0) } finally { $ErrorActionPreference = $prevEap; Pop-Location }
      if (-not $ok) { throw "Không tìm thấy task Knowns '$taskArg' trong $taskRepo (xem: knowns task list --plain)" }
      $knownsTask = $taskArg
    }
    if ($knownsTask) { }
    elseif ($taskArg) {
      if ($taskIsFile) { $taskFile = (Resolve-Path -LiteralPath $taskArg).Path }
      else {
        $taskFile = Join-Path $inboxDir "task-$Name.md"
        $taskText = "# Task $Name ($projName)`n`n$taskArg`n"
      }
    }
    elseif ($Role -eq 'peer') { throw 'Peer cần việc cần làm: .\slp.ps1 run <tên> "<việc>" hoặc <file.md>' }

    $effTaskId = if ($TaskId) { $TaskId } elseif ($knownsTask) { $knownsTask } else { "slp-$Name" }
    $roleFile = Join-Path $RolesDir "$Role.md"
    $protoFile = Join-Path $state 'protocol.md'
    $reportFile = Join-Path $inboxDir "$Name-report.md"

    $prompt = "You are SLP $Role '$Name' for project '$projName' (task_id: $effTaskId). " +
    "Role instructions: $roleFile - read and follow them first. " +
    "Handoff instructions: $HandoffSkillPath - read and follow them when continuing prior work, replacing another session, approaching context compaction, or stopping mid-task. " +
    "Visual QA instructions: $VisualQaSkillPath - read before implementing or reviewing UI when screenshots are needed. " +
    "SLP toolkit folder: $Hub. " +
    "SLP orchestration folder for this project (protocol, agents): $state. " +
    "Inbox folder for this run (mode=$($ib.Mode)): $inboxDir - write your report and any proposal/design files here. " +
    "Short project protocol (test commands, forbidden areas, invariants, anti-patterns): $protoFile - read it once before starting. " +
    "Project repo: $projPath. Default working directory: $runDir$wtNote. First check your working directory; if it is not $runDir, do not change anything unless your assignment explicitly designates another worktree or path: write a BLOCKED report and end your turn. Never create another worktree, branch-per-agent or Paseo workspace yourself. For where to work, the assignment is supreme: if it names an existing worktree or branch, that is the only place you work, overriding every general instruction about the working directory (including this prompt)."
    if ($Rigour -eq 'high' -and (Test-Path $RigourSkillPath)) {
      $prompt += " Rigour=high: before coding, read $RigourSkillPath (Foundational Thinking -> Statecharts -> Invariants & Verification) and verify all critical invariants and state transitions."
    }
    if ($hasKnowns) {
      $prompt += " This project uses Knowns (.knowns/) as the source of truth for docs, tasks and decisions - see the 'Knowns' section of your role file. " +
      "Before starting, pull relevant context with: knowns retrieve 'TOPIC' --plain (also: knowns doc list --plain, knowns doc 'PATH' --plain). Do not copy project docs into the SLP folder."
    }
    else {
      $prompt += " This project has no Knowns of its own; read notes/, contract.md, decisions.md, tasks.md in $state (or hub Knowns at $Data if present)."
    }
    if ($knownsTask -and $taskRepo -ne $projPath) {
      $prompt += " Your task is Knowns task $knownsTask, stored in the Knowns of ANOTHER repo: $taskRepo. Read and update it from there: cd $taskRepo; knowns task $knownsTask --plain. Write code only in $runDir (or the worktree your assignment designates). Follow the Knowns task workflow in your role file (in-progress -> plan/notes -> check ACs -> in-review; never set done)."
    }
    elseif ($knownsTask) {
      $prompt += " Your task is Knowns task $knownsTask - read it with: knowns task $knownsTask --plain. Follow the Knowns task workflow in your role file (in-progress -> plan/notes -> check ACs -> in-review; never set done)."
    }
    if ($taskFile) { $prompt += " Your task is in $taskFile - read it fully before starting." }
    # Đánh thức bắt buộc: agent tự `paseo send` báo xong cho Lead (session gọi lệnh) và Supervisor đang hoạt động (theo agents.md);
    # `paseo wait` chạy nền của Lead chỉ còn là dự phòng.
    $notify = Get-NotifyTargets (Join-Path $state 'agents.md') $env:PASEO_AGENT_ID
    if ($notify.Count -gt 0) {
      $who = ($notify | ForEach-Object { "$($_.Role) $($_.Id)" }) -join ', '
      $prompt += " When finished, write your report to $reportFile, then BEFORE ending your turn notify each of [$who] (mandatory wake-up; do not rely on the conductor's background paseo wait): paseo send <id> --no-wait 'LOAI - one-line status - report: $reportFile' (LOAI = RESULT/CHALLENGE/DECISION_REQUEST/BLOCKED; Paseo CLI: $Paseo).$(if ($Role -eq 'peer') { ' This notification is the only paseo command you may run.' }) If it fails, say so in the report and end your turn."
    }
    else {
      $prompt += " When finished, write your report to $reportFile and end your turn; the conductor is notified automatically."
    }

    # paseo.cmd đi qua cmd.exe: dấu " trong prompt làm lệch trích dẫn và biến < > thành chuyển hướng (run lỗi "cannot find the file").
    $prompt = $prompt.Replace('"', "'")
    $cliArgs = @('run', '--no-wait', '--json', '--title', "SLP $projName $Role $Name",
      '--label', "slp=$Role", '--label', "slp-project=$projName", '--label', "slp-name=$Name",
      '--label', "slp-task=$effTaskId", '--label', "slp-origin=$Origin", '--label', "slp-report=$reportFile",
      # Hook plugin Paseo không thấy label, chỉ thấy env lúc tạo agent: bridge/paseo-plugin chép các biến này vào metadata.
      '--env', "SLP_PROJECT=$projName", '--env', "SLP_ROLE=$Role", '--env', "SLP_NAME=$Name",
      '--env', "SLP_TASK=$effTaskId", '--env', "SLP_ORIGIN=$Origin", '--env', "SLP_REPORT=$reportFile", '--env', "SLP_HOME=$Data",
      '--provider', $effProvider, '--cwd', $runDir)
    if ($effModel) { $cliArgs += @('--model', $effModel) }
    if ($effMode) { $cliArgs += @('--mode', $effMode) }
    if ($effThinking) { $cliArgs += @('--thinking', $effThinking) }

    $wsId = if ($wtWs) { $wtWs } else { Find-Workspace $runDir }
    if ($wsId) { $cliArgs += @('--workspace', $wsId) } else { $cliArgs += @('--new-workspace', 'local') }
    $cliArgs += $prompt

    $runInfo = [ordered]@{
      agentId = $null; name = $Name; role = $Role; project = $projName; cwd = $runDir; reportPath = $reportFile
      inboxDir = $inboxDir; workspaceId = $wsId; taskId = $effTaskId; issueKey = $(if ($IssueKey) { $IssueKey } else { $null }); origin = $Origin; provider = $effProvider; model = $effModel
    }
    if ($DryRun -and $Json) { $runInfo['dryRun'] = $true; ($runInfo | ConvertTo-Json -Compress); break }
    if ($DryRun) {
      Write-Host "[DryRun] Role=$Role Provider=$effProvider Model=$effModel Mode=$effMode Thinking=$effThinking Inbox=$($ib.Mode)($($ib.Source)) Rigour=$Rigour TaskId=$effTaskId IssueKey=$IssueKey Origin=$Origin (source=$($eff.Source))"
      Write-Host "[DryRun] paseo $($cliArgs -join ' | ')"
      break
    }
    if ($taskText) { [IO.File]::WriteAllText($taskFile, $taskText, $Utf8NoBom) }

    $out = Invoke-Paseo $cliArgs
    if ($LASTEXITCODE -ne 0) { throw "paseo run lỗi (exit $LASTEXITCODE): $out" }
    $created = $out.Substring([Math]::Max(0, $out.IndexOf('{'))) | ConvertFrom-Json
    $id = $created.agentId
    $cwd = Normalize-PathForCompare $created.cwd
    if (-not $wsId) {
      $ws = Find-Workspace $runDir
      if ($ws) {
        $wsId = $ws
        $null = Invoke-Paseo @('workspace', 'rename', $ws, "SLP $projName")
      }
    }
    if ($cwd -ne (Normalize-PathForCompare $runDir)) {
      $null = Invoke-Paseo @('stop', $id)
      $null = Invoke-Paseo @('archive', $id)
      throw "Agent $id chạy sai thư mục (cwd='$($created.cwd)', cần '$runDir'). Đã stop + archive, không giao việc."
    }
    $taskRel = if ($knownsTask) { "knowns:$knownsTask" } elseif ($taskFile) { $taskFile.Replace("$Data\", '').Replace("$Data/", '') } else { $effTaskId }
    $agentsFile = Join-Path $state 'agents.md'
    # Session gọi `slp run` từ bên trong Paseo (thường là Lead/nhạc trưởng) được ghi sổ một lần để sau này đọc tiếp / mở lại.
    $caller = $env:PASEO_AGENT_ID
    if ($caller -and $caller -ne $id -and -not (@(Read-AgentRows $agentsFile) | Where-Object { $_.Id -eq $caller })) {
      $callerRow = New-AgentRow $caller 'lead' ('lead-' + (Get-Date -Format 'MMdd-HHmmss')) '' '' 'conductor (tự ghi khi slp run)' 'đang làm'
      Save-AgentRow $agentsFile $callerRow
      Add-SessionEvent $projName ([ordered]@{ event = 'registered'; agentId = $caller; name = $callerRow.Name; role = 'lead'; task = $callerRow.Task; status = $callerRow.Status })
      if (-not $Json) { Write-Host "Đã ghi sổ session gọi lệnh ($caller) làm lead của '$projName'. Sửa bằng: .\slp.ps1 session $projName add $caller -Role <vai-trò> -Name <tên>" }
    }
    Save-AgentRow $agentsFile (New-AgentRow $id $Role $Name $effProvider $effModel $taskRel 'đang làm')
    $createdEvent = [ordered]@{ event = 'created'; agentId = $id; parentId = [string]$env:PASEO_AGENT_ID; name = $Name; role = $Role; provider = $effProvider; model = $effModel; thinking = $effThinking; task = $taskRel; report = $reportFile; cwd = $runDir }
    if ($wsId) { $createdEvent['workspaceId'] = [string]$wsId }
    if ($IssueKey) { $createdEvent['issueKey'] = [string]$IssueKey }
    Add-SessionEvent $projName $createdEvent
    if ($Json) {
      $runInfo['agentId'] = $id; $runInfo['cwd'] = $created.cwd
      if (-not $runInfo['workspaceId'] -and $wsId) { $runInfo['workspaceId'] = $wsId }
      if (-not $runInfo['workspaceId']) { $runInfo['workspaceId'] = Find-Workspace $runDir }
      ($runInfo | ConvertTo-Json -Compress)
      break
    }
    Write-Host "Đã tạo agent '$Name' ($effProvider$(if($effModel){"/$effModel"}), inbox=$($ib.Mode)) cho '$projName' trên Paseo: $id"

    if ($Wait) {
      & $Paseo wait $id | Out-Null
      if (Test-Path $reportFile) { Get-Content $reportFile -Raw -Encoding utf8 } else { Write-Host "Agent đã xong nhưng chưa thấy báo cáo $reportFile" }
    }
    else { $id }
    break
  }
}
