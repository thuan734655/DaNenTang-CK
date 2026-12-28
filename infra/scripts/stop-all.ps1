$ErrorActionPreference = 'SilentlyContinue'
$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $Root
$pgBin = 'C:\Program Files\PostgreSQL\18\bin'

Write-Host '=== Stopping NutriGuard AI Local Stack ===' -ForegroundColor Yellow

# Stop wrapper PowerShell processes (Metro / Keycloak runners)
$wrappers = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object {
    $_.CommandLine -match 'run-metro\.ps1|run-keycloak\.ps1'
}
foreach ($w in $wrappers) {
    Write-Host "Stopping wrapper process $($w.ProcessId)..."
    Stop-Process -Id $w.ProcessId -Force -ErrorAction SilentlyContinue
}

foreach ($port in @(8081, 5173, 8001, 8000, 8080)) {
    $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        if ($c.OwningProcess -gt 0) {
            Write-Host "Stopping process $($c.OwningProcess) on port $port..."
            Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
        }
    }
}

$pgData = Join-Path $Root '.local\pgdata'
$pidFile = Join-Path $pgData 'postmaster.pid'
$pgListening = Get-NetTCPConnection -LocalPort 55432 -State Listen -ErrorAction SilentlyContinue

if ($pgListening) {
    Write-Host 'Stopping PostgreSQL 18 on port 55432...'
    Start-Process -FilePath "$pgBin\pg_ctl.exe" -ArgumentList @('-D', $pgData, '-m', 'fast', 'stop') -WindowStyle Hidden -Wait
    $pgRemaining = Get-NetTCPConnection -LocalPort 55432 -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $pgRemaining) {
        if ($c.OwningProcess -gt 0) {
            Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
        }
    }
}

if (Test-Path $pidFile) {
    $stillListening = Get-NetTCPConnection -LocalPort 55432 -State Listen -ErrorAction SilentlyContinue
    if (-not $stillListening) {
        $firstLine = (Get-Content $pidFile -TotalCount 1)
        $oldPid = 0
        if ([int]::TryParse($firstLine, [ref]$oldPid) -and -not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {
            Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
        }
    }
}

Write-Host 'Stopped.' -ForegroundColor Green
