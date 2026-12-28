$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $Root

$pgBin = 'C:\Program Files\PostgreSQL\18\bin'
$java21 = 'C:\Program Files\Java\jdk-21\bin\java.exe'
$logsDir = Join-Path $Root '.local\logs'
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

function Test-PortListening([int]$Port) {
    return $null -ne (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1)
}

Write-Host '=== Starting NutriGuard AI Local Stack ===' -ForegroundColor Cyan

# 1. PostgreSQL 18 (127.0.0.1:55432)
if (-not (Test-PortListening 55432)) {
    Write-Host '[1/5] Starting PostgreSQL 18 on 127.0.0.1:55432...'
    $pgData = Join-Path $Root '.local\pgdata'
    $pgOut = Join-Path $logsDir 'pg.out.log'
    $pgErr = Join-Path $logsDir 'pg.err.log'
    Start-Process -FilePath "$pgBin\postgres.exe" -ArgumentList @('-D', $pgData) -WindowStyle Hidden -RedirectStandardOutput $pgOut -RedirectStandardError $pgErr
    $pgReady = $false
    for ($i = 0; $i -lt 40; $i++) {
        & "$pgBin\pg_isready.exe" -h 127.0.0.1 -p 55432 -q
        if ($LASTEXITCODE -eq 0) {
            $pgReady = $true
            break
        }
        Start-Sleep -Milliseconds 500
    }
    if (-not $pgReady) {
        if (Test-Path $pgErr) { Get-Content $pgErr -Tail 20 }
        throw 'PostgreSQL 18 failed to become ready on 127.0.0.1:55432 within 20s.'
    }
} else {
    Write-Host '[1/5] PostgreSQL 18 already listening on 55432.'
}

# 2. Keycloak (http://localhost:8080) - invoked directly via JDK 21 to avoid kc.bat findstr hang
if (-not (Test-PortListening 8080)) {
    Write-Host '[2/5] Starting Keycloak (nutriguard-dev) on port 8080...'
    $kcHome = (Resolve-Path (Join-Path $Root '.local\keycloak')).Path
    $kcHomeFwd = $kcHome -replace '\\', '/'
    $kcScript = @"
`$env:KC_BOOTSTRAP_ADMIN_USERNAME = 'admin'
`$env:KC_BOOTSTRAP_ADMIN_PASSWORD = 'admin-dev-password'
`$env:KEYCLOAK_ADMIN = 'admin'
`$env:KEYCLOAK_ADMIN_PASSWORD = 'admin-dev-password'
`$baseArgs = @(
  '-Djava.util.concurrent.ForkJoinPool.common.threadFactory=io.quarkus.bootstrap.forkjoin.QuarkusForkJoinWorkerThreadFactory',
  '-Dprogram.name=kc.bat',
  '-XX:MetaspaceSize=96M', '-XX:MaxMetaspaceSize=256m',
  '-Dfile.encoding=UTF-8', '-Dsun.stdout.encoding=UTF-8', '-Dsun.err.encoding=UTF-8',
  '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8',
  '-XX:+ExitOnOutOfMemoryError', '-XX:+UseG1GC', '-Xms64m', '-Xmx512m',
  '--add-opens=java.base/java.util=ALL-UNNAMED',
  '--add-opens=java.base/java.util.concurrent=ALL-UNNAMED',
  '--add-opens=java.base/java.security=ALL-UNNAMED',
  '--add-opens=java.base/java.lang=ALL-UNNAMED',
  '--enable-native-access=ALL-UNNAMED',
  '-Duser.language=en', '-Duser.country=US',
  "-Dkc.home.dir=$kcHomeFwd",
  "-Djboss.server.config.dir=$kcHome\conf",
  "-Dkeycloak.theme.dir=$kcHome\themes",
  '-Djava.util.logging.manager=org.jboss.logmanager.LogManager',
  '-Dquarkus-log-max-startup-records=10000',
  '-Dpicocli.disable.closures=true',
  '-cp', "$kcHome\lib\quarkus-run.jar",
  'io.quarkus.bootstrap.runner.QuarkusEntryPoint',
  'start-dev', '--import-realm', '--http-port=8080'
)
& '$java21' @baseArgs
if (`$LASTEXITCODE -eq 10) {
  & '$java21' '-Dkc.config.built=true' @baseArgs
}
"@
    $kcRunner = Join-Path $logsDir 'run-keycloak.ps1'
    Set-Content -Path $kcRunner -Value $kcScript -Encoding UTF8
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $kcRunner) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logsDir 'keycloak.out.log') -RedirectStandardError (Join-Path $logsDir 'keycloak.err.log')
} else {
    Write-Host '[2/5] Keycloak already listening on 8080.'
}

# Wait for Keycloak OIDC discovery (use 127.0.0.1 directly to avoid PowerShell IPv6 ::1 2s timeout cliff)
$oidcUrl = 'http://127.0.0.1:8080/realms/nutriguard-dev/.well-known/openid-configuration'
$kcReady = $false
for ($i = 0; $i -lt 45; $i++) {
    try {
        if ((Invoke-WebRequest -Uri $oidcUrl -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200) { $kcReady = $true; break }
    } catch { Start-Sleep -Seconds 2 }
}
if (-not $kcReady) { throw "Keycloak failed to respond at $oidcUrl" }
Write-Host '      Keycloak OIDC ready.' -ForegroundColor Green

# 3. FastAPI Primary (ng_catalog) on 127.0.0.1:8000
if (-not (Test-PortListening 8000)) {
    Write-Host '[3/5] Starting FastAPI (ng_catalog) on 127.0.0.1:8000...'
    $py = Join-Path $Root '.venv\Scripts\python.exe'
    $apiCmd = "`$env:PYTHONUTF8='1'; & '$py' -m backend.scripts.admin_dev"
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-Command', $apiCmd) -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logsDir 'api8000.out.log') -RedirectStandardError (Join-Path $logsDir 'api8000.err.log')
} else {
    Write-Host '[3/5] FastAPI already listening on 8000.'
}

# 4. FastAPI Demo (ng_test) on 127.0.0.1:8001
if (-not (Test-PortListening 8001)) {
    Write-Host '[4/5] Starting FastAPI Demo (ng_test) on 127.0.0.1:8001...'
    $py = Join-Path $Root '.venv\Scripts\python.exe'
    $demoScript = @"
`$env:PYTHONUTF8 = '1'
Get-Content '.env' | ForEach-Object {
    if (`$_ -match '^([A-Za-z0-9_]+)=(.*)$') {
        [Environment]::SetEnvironmentVariable(`$matches[1], `$matches[2], 'Process')
    }
}
`$env:NUTRIGUARD_DATABASE_DSN = `$env:NUTRIGUARD_DATABASE_DSN -replace '/ng_catalog', '/ng_test'
& '$py' -m uvicorn backend.app:app --host 127.0.0.1 --port 8001
"@
    $demoRunner = Join-Path $logsDir 'run-api8001.ps1'
    Set-Content -Path $demoRunner -Value $demoScript -Encoding UTF8
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $demoRunner) -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logsDir 'api8001.out.log') -RedirectStandardError (Join-Path $logsDir 'api8001.err.log')
} else {
    Write-Host '[4/5] FastAPI Demo already listening on 8001.'
}

# 5. Vite Web Admin on http://localhost:5173
if (-not (Test-PortListening 5173)) {
    Write-Host '[5/5] Starting Web Admin (Vite) on http://localhost:5173...'
    Start-Process -FilePath 'npm.cmd' -ArgumentList @('--prefix', 'admin-web', 'run', 'dev') -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logsDir 'web5173.out.log') -RedirectStandardError (Join-Path $logsDir 'web5173.err.log')
} else {
    Write-Host '[5/5] Web Admin already listening on 5173.'
}

# Verify HTTP endpoints
foreach ($group in @(
    @('http://127.0.0.1:8000/health'),
    @('http://127.0.0.1:8001/health'),
    @('http://localhost:5173/', 'http://127.0.0.1:5173/')
)) {
    $ok = $false
    for ($i = 0; $i -lt 20; $i++) {
        foreach ($ep in $group) {
            try {
                if ((Invoke-WebRequest -Uri $ep -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200) { $ok = $true; break }
            } catch {}
        }
        if ($ok) { break }
        Start-Sleep -Seconds 1
    }
    if (-not $ok) { throw "Endpoint not ready: $($group -join ' or ')" }
}

Write-Host ''
Write-Host 'All services are UP!' -ForegroundColor Green
Write-Host '  Web Admin:      http://localhost:5173'
Write-Host '  API (catalog):  http://127.0.0.1:8000  (Swagger: http://127.0.0.1:8000/docs)'
Write-Host '  API (ng_test):  http://127.0.0.1:8001'
Write-Host '  Keycloak:       http://localhost:8080  (admin / admin-dev-password)'
Write-Host '  PostgreSQL 18:  127.0.0.1:55432      (ng_catalog, ng_test)'
Write-Host '  Dev Web Login:  admin-dev / AdminPass!2026'
