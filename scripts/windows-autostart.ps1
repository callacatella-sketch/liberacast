<#
.SYNOPSIS
  Windows autostart for LiberaCast: a per-user scheduled task that starts the server hidden at logon.

.DESCRIPTION
  -Install    registers (or updates) the task and starts LiberaCast right away if its ports are free.
              Running it again restarts the instance started by the task (e.g. after an update).
  -Uninstall  stops the instance started by the task and removes the task.
  -Status     shows the task, its processes, an HTTP check and the last lines of the log.
              Exit code 0 when LiberaCast answers over HTTP, 1 otherwise.

  The task runs "conhost.exe --headless node scripts\autostart-run.mjs" in the repository root
  (resolved from this script's location), so no console window appears. The supervisor appends
  the server output to <DATA_DIR>\liberacast.log, restarts the server if it exits and waits while
  the ports are taken by a LiberaCast opened by hand. The task starts at logon plus every 5 minutes
  as a keep-alive (ignored while running), restarts on failure, has no time limit, keeps running on
  battery and runs only while the user is logged on (no password stored, no admin rights needed).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Install
#>
[CmdletBinding()]
param(
  [switch]$Install,
  [switch]$Uninstall,
  [switch]$Status,
  [string]$TaskName = 'LiberaCast'
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$Root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$Runner = Join-Path $PSScriptRoot 'autostart-run.mjs'
$ServerJs = Join-Path $Root 'src\server.js'
$Conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
$UserId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
# Must match the marker built in autostart-run.mjs.
$Marker = 'liberacast-autostart:' + ($TaskName -replace '[^A-Za-z0-9_.-]', '_')

function Say([string]$Text, [string]$Color = 'Gray') { Write-Host $Text -ForegroundColor $Color }
function Fail([string]$Text) { Write-Host "ERRORE: $Text" -ForegroundColor Red; exit 1 }

function Get-SelfCommand([string]$Switch) {
  $cmd = "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 $Switch"
  if ($TaskName -ne 'LiberaCast') { $cmd += " -TaskName `"$TaskName`"" }
  $cmd
}

# Same rules as src/config.js: an environment variable wins over .env, and in .env the first
# KEY=VALUE line wins. The task gets the user's environment from the registry (not from this
# console), so environment variables are read from there.
function Get-Setting([string]$Name) {
  foreach ($scope in 'User', 'Machine') {
    $value = [Environment]::GetEnvironmentVariable($Name, $scope)
    if ($null -ne $value) { return $value }
  }
  $envFile = Join-Path $Root '.env'
  if (Test-Path -LiteralPath $envFile) {
    foreach ($line in [IO.File]::ReadAllLines($envFile)) {
      if ($line -cmatch '^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$' -and $Matches[1] -ceq $Name) {
        return ($Matches[2] -replace '^[''"]|[''"]$', '')
      }
    }
  }
  ''
}

function Get-LcConfig {
  $dataDir = Get-Setting 'DATA_DIR'
  if (-not $dataDir) { $dataDir = 'data' }
  $dataDir = [IO.Path]::GetFullPath([IO.Path]::Combine($Root, $dataDir))
  $port = Get-Setting 'PORT'; if (-not $port) { $port = '8080' }
  $rtmp = Get-Setting 'RTMP_PORT'; if (-not $rtmp) { $rtmp = '1935' }
  $listen = Get-Setting 'HOST'
  $probe = if (-not $listen -or $listen -eq '0.0.0.0' -or $listen -eq '::') { '127.0.0.1' }
           elseif ($listen -match ':') { "[$listen]" } else { $listen }
  $p = 0; $r = 0
  if (-not [int]::TryParse($port, [ref]$p)) { Fail "PORT non valido: '$port' (controlla .env)." }
  if (-not [int]::TryParse($rtmp, [ref]$r)) { Fail "RTMP_PORT non valido: '$rtmp' (controlla .env)." }
  $shown = if ($probe -eq '127.0.0.1') { 'localhost' } else { $probe }
  [pscustomobject]@{
    DataDir  = $dataDir
    Log      = Join-Path $dataDir 'liberacast.log'
    Port     = $p
    RtmpPort = $r
    ProbeUrl = "http://${probe}:$p"
    Url      = "http://${shown}:$p"
  }
}

function Find-Node {
  $cmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return $cmd.Path }
  # This console may have a stale PATH: also look at the registry PATH and the default install folder.
  $dirs = @(([Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
             [Environment]::GetEnvironmentVariable('Path', 'User')) -split ';') + "$env:ProgramFiles\nodejs"
  foreach ($dir in $dirs) {
    if (-not $dir) { continue }
    try {
      $candidate = Join-Path ([Environment]::ExpandEnvironmentVariables($dir.Trim('" '))) 'node.exe'
      if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    } catch { }
  }
  $null
}

function Get-ScheduledTaskOrNull {
  try { Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction Stop } catch { $null }
}

# Processes started by this task: the supervisor (autostart-run.mjs --task <name>) and the server
# (node --title=liberacast-autostart:<name> ...). A LiberaCast started by hand never matches.
function Get-TaskProcesses {
  $nodes = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
             Where-Object { $_.CommandLine })
  $supervisors = @($nodes | Where-Object {
    $_.CommandLine -like '*autostart-run.mjs*' -and
    $_.CommandLine -match '--task\s+(?:"([^"]*)"|(\S+))' -and
    $(if ($Matches.ContainsKey(1)) { $Matches[1] } else { $Matches[2] }) -eq $TaskName
  })
  $servers = @($nodes | Where-Object { $_.CommandLine -match ('--title=' + [regex]::Escape($Marker) + '(?=\s|"|$)') })
  [pscustomobject]@{ Supervisors = $supervisors; Servers = $servers }
}

function Stop-TaskInstance {
  $task = Get-ScheduledTaskOrNull
  if ($task -and $task.State -eq 'Running') {
    try { Stop-ScheduledTask -TaskName $TaskName -TaskPath '\' } catch { }
  }
  $procs = Get-TaskProcesses
  # Supervisor first, so it cannot restart the server in the meantime.
  $all = @($procs.Supervisors) + @($procs.Servers)
  foreach ($p in $all) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  for ($i = 0; $i -lt 20; $i++) {
    $left = Get-TaskProcesses
    if (-not ($left.Supervisors.Count + $left.Servers.Count)) { break }
    Start-Sleep -Milliseconds 500
  }
  $all.Count
}

function Get-ListenerPid([int]$Port) {
  try {
    $c = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop | Select-Object -First 1
    [int]$c.OwningProcess
  } catch { $null }
}

function Test-Http([string]$BaseUrl) {
  try {
    $req = [Net.HttpWebRequest]::Create("$BaseUrl/api/auth/status")
    $req.Proxy = $null
    $req.Timeout = 3000
    $res = $req.GetResponse()
    $code = [int]$res.StatusCode
    $res.Close()
    $code
  } catch [Net.WebException] {
    if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { $null }
  } catch { $null }
}

function Show-LogTail([string]$Log, [int]$Lines = 15) {
  if (Test-Path -LiteralPath $Log) {
    Say "--- ultime righe di $Log ---" DarkGray
    Get-Content -LiteralPath $Log -Tail $Lines -Encoding UTF8 | ForEach-Object { Say "  $_" }
  } else {
    Say "Registro non ancora creato: $Log" DarkGray
  }
}

function Invoke-Install {
  if (-not (Test-Path -LiteralPath $ServerJs)) { Fail "src\server.js non trovato in $Root. Lo script deve restare nella cartella scripts del progetto." }
  if (-not (Test-Path -LiteralPath $Runner)) { Fail "scripts\autostart-run.mjs mancante: scarica di nuovo il progetto." }
  if (-not (Test-Path -LiteralPath $Conhost)) { Fail "conhost.exe non trovato: serve Windows 10 (1809) o successivo." }
  $node = Find-Node
  if (-not $node) { Fail 'Node.js non trovato. Installalo con:  winget install OpenJS.NodeJS.LTS  poi chiudi e riapri il terminale.' }
  $version = "$(& $node --version 2>$null)".Trim()
  if ($version -match '^v(\d+)\.' -and [int]$Matches[1] -lt 22) {
    Fail "serve Node.js 22 o superiore, trovato $version ($node). Aggiorna con:  winget upgrade OpenJS.NodeJS.LTS"
  }
  if (-not (Test-Path -LiteralPath (Join-Path $Root 'node_modules'))) {
    Fail 'dipendenze mancanti. Dalla cartella del progetto esegui prima:  npm install --omit=dev  (oppure avvia una volta avvia-windows.cmd).'
  }
  $cfg = Get-LcConfig

  $stopped = Stop-TaskInstance
  if ($stopped) { Say "Fermata l'istanza avviata in precedenza dall'attività '$TaskName'." }

  $action = New-ScheduledTaskAction -Execute $Conhost -WorkingDirectory $Root `
    -Argument "--headless `"$node`" `"$Runner`" --task `"$TaskName`""
  $atLogon = New-ScheduledTaskTrigger -AtLogOn -User $UserId
  # Keep-alive: conhost.exe exits with code 0 even when its child is killed, so "restart on failure"
  # alone never fires if the supervisor dies. Every 5 minutes this trigger starts the task again;
  # it is ignored while the task is already running (MultipleInstances IgnoreNew).
  $keepAlive = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $keepAlive.Repetition.StopAtDurationEnd = $false   # no duration = repeat forever; never stop the server
  $principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -Priority 5
  try {
    Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Trigger $atLogon, $keepAlive `
      -Principal $principal -Settings $settings -Force `
      -Description "Avvia LiberaCast in background all'accesso ($Root). Gestita da scripts\windows-autostart.ps1." | Out-Null
  } catch {
    Fail "impossibile registrare l'attività pianificata '$TaskName': $($_.Exception.Message)"
  }
  Say "Avvio automatico installato: LiberaCast partirà nascosto a ogni accesso di $UserId." Green
  Say "  Cartella: $Root"
  Say "  Node.js:  $node $version"
  Say "  Registro: $($cfg.Log)"

  # If the ports are taken (e.g. LiberaCast opened by hand) the supervisor waits for them to be free.
  $busy = @()
  for ($i = 0; $i -lt 10; $i++) {
    $busy = @(foreach ($port in $cfg.Port, $cfg.RtmpPort) { $owner = Get-ListenerPid $port; if ($owner) { "$port (PID $owner)" } })
    if (-not $busy.Count -or -not $stopped) { break }
    Start-Sleep -Milliseconds 500   # ports of the instance just stopped are being released
  }
  Start-ScheduledTask -TaskName $TaskName -TaskPath '\'
  if ($busy.Count) {
    Say "Porta $($busy -join ', ') già in uso: probabilmente LiberaCast è già aperto a mano." Yellow
    Say "L'avvio automatico resta in attesa e subentra da solo entro 30 secondi da quando chiudi l'altra istanza." Yellow
    Say "Stato:     $(Get-SelfCommand '-Status')"
    return
  }
  Say 'Avvio in corso...'
  $ok = $false
  for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
    Start-Sleep -Seconds 1
    $ok = [bool](Test-Http $cfg.ProbeUrl)
  }
  if ($ok) {
    Say "LiberaCast è in esecuzione in background: $($cfg.Url)" Green
  } else {
    Say "LiberaCast non risponde dopo 30 secondi su $($cfg.Url). Controlla il registro:" Yellow
    Show-LogTail $cfg.Log 20
  }
  Say "Stato:     $(Get-SelfCommand '-Status')"
  Say "Rimozione: $(Get-SelfCommand '-Uninstall')"
  if (-not $ok) { exit 1 }
}

function Invoke-Uninstall {
  $task = Get-ScheduledTaskOrNull
  $stopped = Stop-TaskInstance
  if ($task) {
    Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false
    Say "Avvio automatico rimosso (attività pianificata '$TaskName' eliminata)." Green
  } else {
    Say "Nessuna attività pianificata '$TaskName' da rimuovere." Yellow
  }
  if ($stopped) { Say "LiberaCast avviato dall'attività è stato fermato." }
  Say "Il registro resta in $((Get-LcConfig).Log). Puoi sempre avviare LiberaCast a mano con avvia-windows.cmd."
}

function Invoke-Status {
  $cfg = Get-LcConfig
  $task = Get-ScheduledTaskOrNull
  Say "LiberaCast - avvio automatico (attività '$TaskName')" Cyan
  if ($task) {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -TaskPath '\'
    $states = @{ Ready = 'pronta'; Running = 'in esecuzione'; Disabled = 'disattivata'; Queued = 'in coda' }
    $state = if ($states.ContainsKey("$($task.State)")) { $states["$($task.State)"] } else { "$($task.State)" }
    $code = [int64]$info.LastTaskResult
    $result = switch ($code) {
      0 { 'completata' }
      0x41301 { 'in esecuzione' }
      0x41303 { 'mai eseguita' }
      0x41306 { "fermata dall'utente" }
      default { 'codice 0x{0:X}' -f $code }
    }
    Say "  Attività:     installata, $state (avvio a ogni accesso di $($task.Principal.UserId), controllo ogni 5 minuti)"
    if ($info.LastRunTime -and $info.LastRunTime.Year -gt 2000) { Say "  Ultimo avvio: $($info.LastRunTime.ToString('G')) ($result)" }
    $arguments = "$($task.Actions[0].Arguments)"
    if (-not $arguments.Contains("`"$Runner`"")) {
      Say "  ATTENZIONE: l'attività avvia un'altra copia del progetto: $arguments" Yellow
      Say "  Per usare questa cartella riesegui:  $(Get-SelfCommand '-Install')" Yellow
    }
    if ($arguments -match '^--headless\s+"([^"]+)"' -and -not (Test-Path -LiteralPath $Matches[1])) {
      Say "  ATTENZIONE: Node.js non è più in $($Matches[1]). Riesegui:  $(Get-SelfCommand '-Install')" Yellow
    }
  } else {
    Say '  Attività:     non installata' Yellow
    Say "  Per installarla:  $(Get-SelfCommand '-Install')"
  }
  $procs = Get-TaskProcesses
  $sup = ($procs.Supervisors | ForEach-Object { $_.ProcessId }) -join ', '
  $srv = ($procs.Servers | ForEach-Object { $_.ProcessId }) -join ', '
  if ($sup -or $srv) {
    Say "  Processi:     supervisore PID $(if ($sup) { $sup } else { '-' }), server PID $(if ($srv) { $srv } else { '-' })"
  } else {
    Say '  Processi:     nessuno avviato da questa attività'
  }
  $owner = Get-ListenerPid $cfg.Port
  $http = Test-Http $cfg.ProbeUrl
  if ($http) {
    $who = if ($owner -and @($procs.Servers | Where-Object { $_.ProcessId -eq $owner }).Count) { "avviato dall'attività" }
           elseif ($owner) { "PID $owner, avviato a mano o da un'altra attività" } else { 'processo sconosciuto' }
    Say "  Dashboard:    $($cfg.Url) risponde (HTTP $http, $who)" Green
  } else {
    Say "  Dashboard:    $($cfg.Url) non risponde" Yellow
  }
  Say "  Registro:     $($cfg.Log)"
  Show-LogTail $cfg.Log
  if ($http) { exit 0 } else { exit 1 }
}

if ($TaskName -notmatch '^[^\\/:*?"<>|]+$') { Fail "nome attività non valido: '$TaskName'." }
$chosen = @($Install, $Uninstall, $Status | Where-Object { $_ }).Count
if ($chosen -ne 1) {
  Say 'Avvio automatico di LiberaCast su Windows. Uso, dalla cartella del progetto:' Cyan
  Say '  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Install'
  Say '  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Status'
  Say '  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Uninstall'
  Say "Opzione: -TaskName <nome> (predefinito 'LiberaCast') per gestire più copie."
  exit 2
}
if ($Install) { Invoke-Install }
elseif ($Uninstall) { Invoke-Uninstall }
else { Invoke-Status }
