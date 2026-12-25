#Requires -Version 3
<#
    把 mt5gateway.exe 装成开机自启、不依赖登录会话的后台任务。

    解决的问题:gateway 现在跑在远程桌面的前台窗口里,RDP 一断线或机器一重启
    就死,所有 Gateway 直连用户集体掉线,得人工远程进去重新敲命令。

    为什么用任务计划程序而不是 nssm:
      · 不需要下载任何第三方程序到这台跑着 MT5 管理员连接的机器上
      · Windows 自带,零信任成本
      · 开机自启、不依赖登录、崩溃自愈这三件事它都能做

    唯一不如 nssm 的地方是崩溃后的恢复速度(最快约 2 分钟,nssm 是秒级)。
    但本次要治的主症是"RDP 断线/重启就死",这一点两者完全等效。

    用法(必须用管理员身份打开 PowerShell):
        .\install-service.ps1              安装并启动
        .\install-service.ps1 -Status      只看状态,不改任何东西
        .\install-service.ps1 -Stop        停下来(为了重新编译)
        .\install-service.ps1 -Start       重新启动
        .\install-service.ps1 -Uninstall   卸载,回到手工前台运行

    ** 改了 .cs 要重新编译时,必须走这个顺序: **
        .\install-service.ps1 -Stop
        .\build.ps1
        .\install-service.ps1 -Start

    原因:程序跑着的时候 mt5gateway.exe 被占用,csc 写不进去,编译会报
    CS0016。而且光 Stop-ScheduledTask 不够——看门狗每 2 分钟会把它拉起来,
    可能在编译中途重新锁住文件。所以 -Stop 是"禁用任务 + 停实例 + 杀进程"
    三件事一起做,-Start 再把任务重新启用。

    安装后验证方式见脚本结尾的输出。
#>

[CmdletBinding()]
param(
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$Stop,
    [switch]$Start
)

$ErrorActionPreference = "Stop"

$TaskName = "PRISMX-Gateway"
$ExeName  = "mt5gateway.exe"

# ---------------------------------------------------------------- helpers

function Write-Step($msg)  { Write-Host "`n>> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)    { Write-Host "   [OK] $msg" -ForegroundColor Green }
function Write-Bad($msg)   { Write-Host "   [!!] $msg" -ForegroundColor Red }
function Write-Note($msg)  { Write-Host "   $msg" -ForegroundColor DarkGray }

# 把任务计划程序的结果码翻译成人话。
#
# 最容易吓人的是 0x800710E0:看门狗每 2 分钟触发一次,发现实例还跑着就按
# MultipleInstances=IgnoreNew 拒绝启动新的——这是**设计如此、说明看门狗正常
# 工作**,但界面上只显示一个 8 位数字,太容易被当成故障。
# 刻意按**十六进制字符串**比较,不要写成 `switch ([uint32]$code) { 0x800710E0 {...} }`。
# PowerShell 把最高位为 1 的十六进制字面量解析成负的 Int32(经典坑:0xFFFFFFFF 等于 -1),
# 于是 0x800710E0 变成 -2147020576,永远匹配不上 [uint32] 的 2147946720 —— 这个分支会
# 静默失效、落进 default。字符串比较没有符号问题。
function Format-TaskResult($code) {
    $hex = "0x{0:X}" -f [uint32]$code
    switch ($hex) {
        "0x0"        { return "$hex (上次运行成功)" }
        "0x41300"    { return "$hex (任务尚未运行过)" }
        "0x41301"    { return "$hex (正在运行)" }
        "0x41302"    { return "$hex (任务已禁用)" }
        "0x41303"    { return "$hex (还没有触发过)" }
        "0x800710E0" { return "$hex (看门狗触发时实例已在跑,按 IgnoreNew 拒绝新实例 —— 这是正常的,说明看门狗在工作)" }
        default      { return "$hex (未知,可查 Task Scheduler 文档)" }
    }
}

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$id).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
}

# 从 gateway.ini 里读监听地址,读不到就按默认 127.0.0.1:8800。
# 注意 Config.cs 是忽略 [section] 的,所以这里也只按 key 匹配。
# 主机部分:`+` / `*` / `0.0.0.0`(监听全部地址)在本机用 127.0.0.1 探活;
# 写了具体 IP(比如 WireGuard 隧道的 10.66.0.2,见 WIREGUARD.md)就打那个 IP——
# 网关只听隧道地址时,127.0.0.1 上根本没有它,老写法会把好好的网关误报成"无响应"。
function Get-ListenAddress($iniPath) {
    $listenHost = "127.0.0.1"; $port = 8800
    if (Test-Path $iniPath) {
        foreach ($line in [System.IO.File]::ReadAllLines($iniPath)) {
            $t = $line.Trim()
            if ($t.StartsWith("#") -or $t.StartsWith(";")) { continue }
            if ($t -match '^\s*listen\s*=\s*(.+?)\s*$') {
                $url = $matches[1]
                if ($url -match '://([^/:]+):(\d+)') {
                    $h = $matches[1]; $port = [int]$matches[2]
                    if ($h -ne "+" -and $h -ne "*" -and $h -ne "0.0.0.0") { $listenHost = $h }
                } elseif ($url -match ':(\d+)') { $port = [int]$matches[1] }
            }
        }
    }
    return "$($listenHost):$port"
}

# /health 必须是合法 JSON 且 ok=true 才算通过。只看能不能连上不够:2026-11-11 /health
# 写出了非法 JSON(对象提前闭合),旧检查照样"通过",后端探活却解析失败,把所有网关账户
# 判成离线约 20 分钟。不合法时记在 $script:HealthInvalid 里,失败提示据此说明原因。
# /health must parse as JSON with ok=true. On 2026-11-11 it emitted invalid JSON, the
# old check still "passed" while the backend's probe failed to parse it and showed every
# gateway account offline for ~20 minutes.
$script:HealthInvalid = $null
function Confirm-HealthJson($body) {
    if (-not $body) { return $null }
    try {
        $o = $body | ConvertFrom-Json -ErrorAction Stop
    } catch {
        $script:HealthInvalid = "返回内容不是合法 JSON(后端会因此把网关账户全部判为离线)"
        return $null
    }
    if (-not ($o.ok -eq $true)) {
        $script:HealthInvalid = "返回的 ok 不是 true"
        return $null
    }
    $script:HealthInvalid = $null
    return $body
}

function Test-Health($listen) {
    try {
        $wc = New-Object System.Net.WebClient
        $wc.Encoding = [System.Text.Encoding]::UTF8
        return Confirm-HealthJson ($wc.DownloadString("http://$listen/health"))
    } catch {
        return $null
    }
}

function Write-HealthFailure($listen) {
    if ($script:HealthInvalid) {
        Write-Bad "健康检查失败:$listen/health 有响应,但$($script:HealthInvalid)"
    } else {
        Write-Bad "健康检查失败:$listen 无响应(按 gateway.ini 的 listen 探活)"
    }
}

# ---------------------------------------------------------------- paths

$GatewayDir = $PSScriptRoot
$ExePath    = Join-Path $GatewayDir $ExeName
$IniPath    = Join-Path $GatewayDir "gateway.ini"
$Port       = Get-ListenAddress $IniPath   # host:port

# ---------------------------------------------------------------- stop helpers

# 读 gateway.ini 里一个 key 的值(与 Config.cs 一样忽略 [section]),读不到回 $null。
# Read one key from gateway.ini (sections ignored, like Config.cs); $null if absent.
function Get-IniValue($iniPath, $key) {
    if (-not (Test-Path $iniPath)) { return $null }
    $val = $null
    foreach ($line in [System.IO.File]::ReadAllLines($iniPath)) {
        $t = $line.Trim()
        if ($t.StartsWith("#") -or $t.StartsWith(";")) { continue }
        if ($t -match ('^\s*' + [regex]::Escape($key) + '\s*=\s*(.*?)\s*$')) { $val = $matches[1] }
    }
    return $val
}

# 只认路径等于本目录 mt5gateway.exe 的进程。以前按进程名杀,同机另一份网关
# (别的目录、别的端口,比如测试实例)会被一起杀掉。
# Only processes whose Path is this folder's mt5gateway.exe. Killing by name also took
# down any other gateway copy on the box (another folder/port, e.g. a test instance).
function Get-GatewayProcesses {
    $full = [System.IO.Path]::GetFullPath($ExePath)
    Get-Process -Name ($ExeName -replace '\.exe$','') -ErrorAction SilentlyContinue |
        Where-Object {
            $p = $null
            try { $p = $_.Path } catch { }
            $p -and ([string]::Equals([System.IO.Path]::GetFullPath($p), $full,
                [System.StringComparison]::OrdinalIgnoreCase))
        }
}

# 优雅停止:先在本机 POST /admin/shutdown(带 api_token),网关不再接新请求、等在途
# 交易做完再自己退出;最多等 dealer_timeout_ms + 15 秒,还在才 Stop-Process -Force。
# 计划任务以 SYSTEM、无控制台运行,Ctrl+C 到不了,以前只能硬杀,在途交易被拦腰截断。
# 注意:必须在 Stop-ScheduledTask 之前调——那一步会直接结束任务进程。
# Graceful stop: POST /admin/shutdown on loopback (with api_token); the gateway takes
# no new requests, drains in-flight trades and exits by itself. Wait up to
# dealer_timeout_ms + 15s, then fall back to Stop-Process -Force. Must run before
# Stop-ScheduledTask, which terminates the task's process outright.
function Stop-GatewayGracefully {
    $procs = @(Get-GatewayProcesses)
    if ($procs.Count -eq 0) {
        Write-Note "没有正在运行的进程"
        return
    }

    $dealerMs = 60000
    $d = Get-IniValue $IniPath "dealer_timeout_ms"
    if ($d -match '^\d+$') { $dealerMs = [int]$d }
    $waitMs = $dealerMs + 15000

    $token = Get-IniValue $IniPath "api_token"
    $portNum = ($Port -split ':')[-1]
    $hostPart = ($Port -replace ':\d+$', '')
    # 只能从回环调用:监听具体网卡 IP 时用那个 IP 连,源地址不是回环,网关会拒绝。
    # Loopback only: connecting via a specific NIC IP gives a non-loopback source.
    if ($hostPart -ne "127.0.0.1" -and $hostPart -ne "localhost" -and $hostPart -ne "[::1]") {
        $hostPart = "127.0.0.1"
    }
    $url = "http://$($hostPart):$portNum/admin/shutdown"

    $asked = $false
    if ($token) {
        try {
            $req = [System.Net.HttpWebRequest]::Create($url)
            $req.Method = "POST"
            $req.Timeout = 5000
            $req.ContentType = "application/json"
            $req.Headers.Add("X-Gateway-Token", $token)
            $bytes = [System.Text.Encoding]::UTF8.GetBytes("{}")
            $req.ContentLength = $bytes.Length
            $rs = $req.GetRequestStream(); $rs.Write($bytes, 0, $bytes.Length); $rs.Close()
            $resp = $req.GetResponse()
            $resp.Close()
            $asked = $true
            Write-Ok "已请求网关优雅停止(不接新请求,等在途交易完成,最多等 $([int]($waitMs / 1000)) 秒)"
        } catch {
            Write-Bad "优雅停止请求失败($($_.Exception.Message)),将直接结束进程"
        }
    } else {
        Write-Bad "gateway.ini 里读不到 api_token,无法优雅停止,将直接结束进程"
    }

    if ($asked) {
        $deadline = [DateTime]::UtcNow.AddMilliseconds($waitMs)
        foreach ($p in $procs) {
            $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
            if ($left -lt 0) { $left = 0 }
            try { [void]$p.WaitForExit($left) } catch { }
        }
    }

    $still = @(Get-GatewayProcesses)
    if ($still.Count -gt 0) {
        if ($asked) { Write-Bad "等满 $([int]($waitMs / 1000)) 秒仍未退出,强制结束" }
        $still | Stop-Process -Force -ErrorAction SilentlyContinue
        Write-Ok "进程已强制停止 (PID $($still.Id -join ','))"
    } else {
        Write-Ok "进程已自行退出 (PID $($procs.Id -join ','))"
    }
}

# ---------------------------------------------------------------- status

if ($Status) {
    Write-Step "当前状态"
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
        $info = Get-ScheduledTaskInfo -TaskName $TaskName
        Write-Note "计划任务      : 已安装,State=$($task.State)"
        Write-Note "上次结果      : $(Format-TaskResult $info.LastTaskResult)"
        Write-Note "上次运行      : $($info.LastRunTime)"
        # 任务被禁用是个静默陷阱:进程可能还跑着,看起来一切正常,但开机自启和
        # 看门狗都已失效——多半是上次 -Stop 之后忘了 -Start。必须显式报出来。
        if ($task.State -eq "Disabled") {
            Write-Bad "任务处于【已禁用】状态:开机自启与看门狗当前都不生效!"
            Write-Note "  多半是上次 -Stop 后忘了 -Start。执行:  .\install-service.ps1 -Start"
        }
        # 把看门狗触发器的重复设置打出来。以前看不到这一项,而它恰恰可能静默失效:
        # Duration 若不是"无限"(Interval 有值而 Duration 为空 = 无限),自愈只在
        # 那段时间内有效,任务却一直显示 Ready。
        # Print the repetition settings: a non-infinite duration silently ends the
        # self-healing while the task still shows as Ready.
        foreach ($t in $task.Triggers) {
            $rep = $t.Repetition
            if ($null -ne $rep -and $rep.Interval) {
                $dur = if ($rep.Duration) { $rep.Duration } else { "无限(Duration 为空)" }
                Write-Note "看门狗重复    : 每 $($rep.Interval),持续 $dur"
                # 安装时给的是 10 年(见下文为什么不用 MaxValue),一年以上都按"无限"算
                $finite = $false
                if ($rep.Duration) {
                    try { $finite = ([Xml.XmlConvert]::ToTimeSpan($rep.Duration)).TotalDays -lt 365 }
                    catch { $finite = $true }
                }
                if ($finite) {
                    Write-Bad "  看门狗重复时长不是「无限」!到点后进程消失将不再自愈。请重跑安装以修正。"
                }
            }
        }
    } else {
        Write-Note "计划任务      : 未安装"
    }
    $proc = Get-Process -Name ($ExeName -replace '\.exe$','') -ErrorAction SilentlyContinue
    if ($proc) {
        Write-Note "进程          : 运行中 (PID $($proc.Id -join ','))"
    } else {
        Write-Note "进程          : 未运行"
    }
    $health = Test-Health $Port
    if ($health) { Write-Ok "健康检查      : $health" }
    elseif ($script:HealthInvalid) { Write-Bad "健康检查      : $Port/health 有响应,但$($script:HealthInvalid)" }
    else         { Write-Bad "健康检查      : $Port 无响应(按 gateway.ini 的 listen 探活)" }
    return
}

# ---------------------------------------------------------------- guards

if (-not (Test-Admin)) {
    Write-Bad "需要管理员权限。请右键 PowerShell -> 以管理员身份运行,再执行本脚本。"
    exit 1
}

if ($Stop) {
    Write-Step "停止(为重新编译做准备)"
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        Write-Note "计划任务未安装,只尝试停进程"
    } else {
        # 顺序很重要:先禁用再停。只 Stop 的话,看门狗触发器最快 2 分钟后就会
        # 把它重新拉起来,可能正好卡在 csc 写 exe 的中间,编译再次失败。
        Disable-ScheduledTask -TaskName $TaskName | Out-Null
        Write-Ok "任务已禁用(看门狗不会再把它拉起来)"
    }

    # 先优雅停(等在途交易),再 Stop-ScheduledTask:后者会直接结束任务进程。
    # Graceful first (drains trades), then Stop-ScheduledTask, which kills outright.
    Stop-GatewayGracefully
    if ($task) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }

    # 确认 exe 真的没被占用了,否则编译还是会报 CS0016
    Start-Sleep -Seconds 2
    $locked = $false
    if (Test-Path $ExePath) {
        try {
            $fs = [System.IO.File]::Open($ExePath, 'Open', 'ReadWrite', 'None')
            $fs.Close()
        } catch {
            $locked = $true
        }
    }
    if ($locked) {
        Write-Bad "$ExeName 仍被占用,现在编译会失败。等几秒再试,或看是谁占着:"
        Write-Note "  Get-Process | Where-Object { `$_.Path -eq '$ExePath' }"
        exit 1
    }

    Write-Host ""
    Write-Ok "已停止且文件未被占用,现在可以编译"
    Write-Host "  下一步:  .\build.ps1" -ForegroundColor Yellow
    Write-Host "  编译完:  .\install-service.ps1 -Start" -ForegroundColor Yellow
    Write-Host ""
    Write-Bad "注意:此刻 Gateway 通道处于离线状态,记得 -Start 回来。"
    if ($task) {
        # 任务保持禁用是刻意的(防止看门狗在编译中途拉起进程),但它不会自己恢复。
        # The task stays disabled on purpose (no restart mid-build), but nothing re-enables it.
        Write-Bad "警告:计划任务【保持禁用】——开机自启与看门狗自愈都不生效,直到执行  .\install-service.ps1 -Start"
    }
    return
}

if ($Start) {
    Write-Step "启动"
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        Write-Bad "计划任务不存在。请先执行不带参数的  .\install-service.ps1  完成安装。"
        exit 1
    }

    Enable-ScheduledTask -TaskName $TaskName | Out-Null
    Start-ScheduledTask -TaskName $TaskName

    Write-Step "验证(最多等 30 秒)"
    $health = $null
    for ($i = 0; $i -lt 15; $i++) {
        Start-Sleep -Seconds 2
        $health = Test-Health $Port
        if ($health) { break }
    }

    if ($health) {
        Write-Ok "健康检查通过: $health"
        if ($health -notmatch '"mt5Connected"\s*:\s*true') {
            Write-Bad "注意:mt5Connected 不是 true,起来了但没连上券商。看 logs\ 下当天日志。"
        }
    } else {
        Write-HealthFailure $Port
        Write-Note "看日志:  Get-Content logs\gateway-$(Get-Date -Format yyyyMMdd).log -Tail 40"
        exit 1
    }
    return
}

if ($Uninstall) {
    Write-Step "卸载计划任务"
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
        # 先禁用,免得看门狗在优雅停止的等待期间又拉起一个。
        # Disable first so the watchdog does not relaunch it while we drain.
        Disable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
    }
    Stop-GatewayGracefully
    if ($task) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Ok "计划任务已删除"
    } else {
        Write-Note "计划任务本来就不存在"
    }
    Write-Note "进程已停止。回到手工模式请执行:  .\$ExeName serve"
    return
}

Write-Step "检查前置条件"

if (-not (Test-Path $ExePath)) {
    Write-Bad "找不到 $ExePath。请先执行 .\build.ps1 编译。"
    exit 1
}
Write-Ok "找到 $ExeName"

if (-not (Test-Path $IniPath)) {
    Write-Bad "找不到 gateway.ini。这是配置文件,没有它 gateway 起不来。"
    exit 1
}
Write-Ok "找到 gateway.ini,监听地址 $Port"

# 记录改造前的健康状态,便于最后对比
$before = Test-Health $Port
if ($before) { Write-Note "改造前健康检查: $before" }
else         { Write-Note "改造前:$Port 无响应(gateway 当前没在跑)" }

# ---------------------------------------------------------------- install

Write-Step "停止现有进程"
$running = @(Get-GatewayProcesses)
if ($running.Count -gt 0) {
    # 旧任务若存在先禁用,免得等待在途交易期间看门狗又拉起一个(下面 Register -Force 会重新启用)。
    # Disable an existing task first so the watchdog cannot relaunch during the drain.
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Disable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
    }
    Stop-GatewayGracefully
    Start-Sleep -Seconds 2
    Write-Note "从现在起 Gateway 通道短暂离线,请尽快完成后续步骤"
} else {
    Write-Note "没有正在运行的进程"
}

Write-Step "创建计划任务"

# 已存在的同名任务不先删:下面用 Register-ScheduledTask -Force 原地覆盖。以前是先
# Unregister 再 Register,新任务注册失败时(比如重复时长被拒收)旧任务已经没了,
# gateway 从此既不开机自启也不自动拉起。-Force 失败时旧任务原样保留。
# Overwrite in place with -Force instead of unregister-then-register: a failed
# registration used to leave no task at all.

# WorkingDirectory 必须设成 gateway 目录:MT5 SDK 按**当前工作目录**建 bases\ 缓存
# 目录,工作目录不对会直接起不来。这是最容易踩的坑。
# (gateway.ini 不受此影响——Program.cs 按 exe 所在目录拼绝对路径找它。)
$action = New-ScheduledTaskAction -Execute $ExePath -Argument "serve" -WorkingDirectory $GatewayDir

# 两个触发器,各管一件事:
#   1) 开机自启 —— 治"VPS 重启后不会自己起来"
#   2) 每 2 分钟重复 —— 看门狗。配合下面的 MultipleInstances=IgnoreNew,
#      进程还活着时新实例直接被忽略,不会起第二份;进程没了才真正拉起。
#      这一条让"进程因任何原因消失"都能在 2 分钟内自愈,不需要第三方工具。
#      -RepetitionDuration 必须显式给。不给的时候,不同 Windows 版本对"重复多久"
#      的默认取值并不一致(「永远」与「1 天」都出现过)。若被解析成 1 天,这个脚本
#      宣称的"进程消失 2 分钟内自愈"会在装好的第二天悄悄失效,而 -Status 看不出来
#      (任务仍然是 Ready)——那正是这个脚本要根治的故障本身。
#      Without an explicit duration, Windows versions disagree on the default
#      ("forever" and "1 day" have both been observed). If it resolves to 1 day, the
#      self-healing this script promises silently stops working on day two, and
#      -Status still shows the task as Ready.
#      但不能给 [TimeSpan]::MaxValue:它序列化成 P99999999DT23H59M59S,这台 VPS 的任务
#      计划程序直接拒收("任务 XML 包含格式不正确或超出范围的值",2026-10-04 装看门狗时
#      实测)。给 10 年,实际等于永远,-Status 也按"10 年以上 = 无限"认。
#      Not [TimeSpan]::MaxValue: Task Scheduler on the VPS rejects its
#      P99999999DT23H59M59S as out of range. Ten years is forever in practice.
$trigAtStartup = New-ScheduledTaskTrigger -AtStartup
$trigWatchdog  = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
                    -RepetitionInterval (New-TimeSpan -Minutes 2) `
                    -RepetitionDuration (New-TimeSpan -Days 3650)

# 以 SYSTEM 身份、最高权限运行 —— 这才是"不依赖任何人登录"的关键,
# 同时不需要在任务里存任何账号密码。
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

# 这几个设置逐条都是必须的,默认值会让长驻程序出问题:
#   ExecutionTimeLimit 0        默认是 3 天,到点会把还在跑的任务杀掉(经典坑)
#   MultipleInstances IgnoreNew 看门狗触发时若已在跑,忽略新实例而不是起第二份
#   RestartCount/Interval       非正常退出时快速重试,比看门狗更快一档
#   DisallowStart/StopIfOnBatteries  VPS 无电池,但默认值在某些虚拟化下会误判
#   StartWhenAvailable          错过触发时间(如休眠恢复)也补跑
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

# Register-ScheduledTask 失败抛的是非终止错误:不写 -ErrorAction Stop 会照样往下走,
# 打出"已创建"。
try {
    Register-ScheduledTask -TaskName $TaskName `
        -Action $action `
        -Trigger @($trigAtStartup, $trigWatchdog) `
        -Principal $principal `
        -Settings $settings `
        -Description "PRISMX MT5 Gateway - 开机自启,不依赖登录会话,进程消失后 2 分钟内自愈" `
        -Force -ErrorAction Stop | Out-Null
} catch {
    Write-Bad "创建计划任务失败:$($_.Exception.Message)"
    Write-Bad "原有的同名任务(如果有)没被改动。"
    # 上面停旧进程前把旧任务禁用了;注册失败时把它重新启用,看门狗才会把旧版本拉回来。
    # The old task was disabled before the drain above; re-enable it so the watchdog
    # brings the old version back.
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Enable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
        Write-Bad "已重新启用原有任务,看门狗 2 分钟内会把旧进程拉起来。"
    }
    exit 1
}

Write-Ok "计划任务 '$TaskName' 已创建"

Write-Step "收紧 gateway.ini、logs\ 与 state\ 的权限"

# 任务以 SYSTEM 运行,但 gateway.ini 明文存着 Manager 账号密码与 api_token
# (Config.cs 读的就是它),默认继承目录 ACL 时本机 Users 组可读。这台机器同时
# 开着 RDP——任何能登上来的账号都能拿到「全券商账号的管理员凭据」+「等同全体
# 客户下单权限的 token」。装的时候就把继承断掉,只留 SYSTEM 与 Administrators。
# logs\ 同理:日志里不打密码,但持仓、成交、账号号码都在里面。
# state\ 是幂等缓存(idempotency.jsonl):账号号码、clientOrderId、每笔交易的结果。
# 网关第一次下单才建它,这里先建好,保证一开始就是收紧过的 ACL。
# state\ holds the idempotency cache (logins, clientOrderIds, trade results). The
# gateway only creates it on the first trade, so create it here with the tight ACL.
# The task runs as SYSTEM, yet gateway.ini holds the manager password and the API
# token in cleartext and inherits a directory ACL that lets local Users read it —
# on a box that also serves RDP. Break inheritance at install time.
$StateDir = Join-Path $GatewayDir 'state'
if (-not (Test-Path $StateDir)) {
    try { New-Item -ItemType Directory -Path $StateDir -ErrorAction Stop | Out-Null }
    catch { Write-Note "创建 $StateDir 失败:$($_.Exception.Message)" }
}

# 整个网关目录也要收紧:mt5gateway.exe 由 SYSTEM 运行,restart-gateway.ps1 会用 build.ps1
# 现编 *.cs、看门狗每 2 分钟拉起一次 exe——目录要是普通用户可写(解压在盘根目录时默认
# Authenticated Users 有修改权),换掉 exe / 源码 / DLL 就等于拿到 SYSTEM(2026-11-10 Strix
# 扫描)。整个目录只留 SYSTEM / Administrators,子项改为继承它。以前还给 Users 留了读与
# 执行,而 bases\ 这类 SDK 缓存目录没被下面的循环单独收紧,普通账号能读到;网关以 SYSTEM
# 运行、维护脚本都要管理员,Users 本来就用不着。放在 C:\Users\Administrator\... 下也不能
# 指望父目录挡着:Windows 默认允许按完整路径穿过父目录。
# The whole folder too: the exe runs as SYSTEM and restart-gateway.ps1 compiles *.cs, so a
# user-writable folder (the default at a volume root) is a path to SYSTEM. Only SYSTEM and
# Administrators keep access and children are reset to inherit that. Users used to keep
# read & execute, which left SDK caches such as bases\ readable; nothing here needs it.
if ((Split-Path $GatewayDir -Parent) -and (Split-Path $GatewayDir -Leaf)) {
    try {
        & icacls.exe $GatewayDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)(F)" "Administrators:(OI)(CI)(F)" /C | Out-Null
        $dirRc = $LASTEXITCODE
        # 旧版脚本给 Users 直接写过一条,/grant:r 只换上面两个名字的,别的显式条目要单独去掉。
        # Older installs left an explicit Users entry that /grant:r does not touch; remove extras.
        (Get-Acl -LiteralPath $GatewayDir).GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) |
            Where-Object { @("S-1-5-18", "S-1-5-32-544") -notcontains $_.IdentityReference.Value } |
            ForEach-Object {
                & icacls.exe $GatewayDir /remove "*$($_.IdentityReference.Value)" | Out-Null
                if ($LASTEXITCODE -ne 0) { $dirRc = $LASTEXITCODE }
            }
        & icacls.exe (Join-Path $GatewayDir '*') /reset /T /C | Out-Null
        if ($dirRc -eq 0 -and $LASTEXITCODE -eq 0) { Write-Ok "已收紧权限:$GatewayDir(整个目录仅 SYSTEM / Administrators)" }
        else { Write-Note "icacls 返回 $dirRc / $LASTEXITCODE,请手工核对 $GatewayDir 的权限" }
    } catch {
        Write-Note "收紧 $GatewayDir 权限失败:$($_.Exception.Message)。请手工执行 icacls。"
    }
} else {
    Write-Note "$GatewayDir 像是盘根目录,跳过目录级权限收紧;请把网关放进子目录"
}

foreach ($target in @($IniPath, (Join-Path $GatewayDir 'logs'), $StateDir)) {
    if (-not (Test-Path $target)) { continue }
    try {
        # 文件夹的授权必须带 (OI)(CI) 往下传:上面刚把里面的旧文件改成只继承文件夹,不带的话它们一条
        # 权限都不剩,连 SYSTEM 都打不开(日志停写、去重记录读不回来,2026-12-26)。
        # Folder grants must inherit: the files inside were just reset to inherit-only, so without
        # (OI)(CI) they end up with an empty ACL that even SYSTEM cannot open.
        $flags = ""
        if (Test-Path $target -PathType Container) { $flags = "(OI)(CI)" }
        & icacls.exe $target /inheritance:r /grant:r "SYSTEM:$flags(F)" "Administrators:$flags(F)" | Out-Null
        $rc = $LASTEXITCODE
        if ($flags -and (Get-ChildItem -LiteralPath $target -Force)) {
            & icacls.exe (Join-Path $target '*') /reset /T /C | Out-Null
            if ($LASTEXITCODE -ne 0) { $rc = $LASTEXITCODE }
        }
        if ($rc -eq 0) { Write-Ok "已收紧权限:$target(仅 SYSTEM / Administrators)" }
        else            { Write-Note "icacls 返回 $rc,请手工核对 $target 的权限" }
    } catch {
        Write-Note "收紧 $target 权限失败:$($_.Exception.Message)。请手工执行 icacls。"
    }
}

Write-Step "启动"
Start-ScheduledTask -TaskName $TaskName

# ---------------------------------------------------------------- verify

Write-Step "验证(最多等 30 秒)"

$health = $null
for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Seconds 2
    $health = Test-Health $Port
    if ($health) { break }
}

$proc = Get-Process -Name ($ExeName -replace '\.exe$','') -ErrorAction SilentlyContinue
if ($proc) { Write-Ok "进程已启动 (PID $($proc.Id -join ','))" }
else       { Write-Bad "进程没起来" }

if ($health) {
    Write-Ok "健康检查通过: $health"
    if ($health -notmatch '"mt5Connected"\s*:\s*true') {
        Write-Bad "注意:mt5Connected 不是 true,gateway 起来了但没连上券商。看 logs\ 下当天日志。"
    }
} else {
    Write-HealthFailure $Port
    Write-Host ""
    Write-Host "排查:" -ForegroundColor Yellow
    Write-Host "  1. 看任务结果:  Get-ScheduledTaskInfo -TaskName $TaskName"
    Write-Host "  2. 看程序日志:  Get-Content logs\gateway-$(Get-Date -Format yyyyMMdd).log -Tail 40"
    Write-Host "  3. 应急回退(先恢复业务,再慢慢查):"
    Write-Host "       .\install-service.ps1 -Uninstall"
    Write-Host "       .\$ExeName serve"
    exit 1
}

# ---------------------------------------------------------------- done

Write-Host ""
Write-Host "================ 安装完成 ================" -ForegroundColor Green
Write-Host ""
Write-Host "接下来请务必做这一步(本次改造的真正目的):" -ForegroundColor Yellow
Write-Host "  直接关掉远程桌面窗口,等 5 分钟,再从后端 VPS 执行:"
Write-Host "      curl -m 5 http://<网关地址>:8800/health     # 走 WireGuard 时是 10.66.0.2,见 WIREGUARD.md"
Write-Host "  改造前这一步必然失败(进程随会话死),现在应该照常返回 JSON。"
Write-Host ""
Write-Host "日常命令:"
Write-Host "  查看状态:  .\install-service.ps1 -Status"
Write-Host "  卸载:      .\install-service.ps1 -Uninstall"
Write-Host ""
Write-Host "改了 .cs 要重新编译时,走这三步(顺序不能变):" -ForegroundColor Yellow
Write-Host "  .\install-service.ps1 -Stop"
Write-Host "  .\build.ps1"
Write-Host "  .\install-service.ps1 -Start"
Write-Host "  (程序跑着时 exe 被占用,直接编译会报 CS0016;"
Write-Host "   而且只停不禁用的话,看门狗 2 分钟内会把它拉起来再次锁住文件)"
Write-Host ""
