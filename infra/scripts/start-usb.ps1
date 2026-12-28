param(
    [switch]$PhoneOnly,
    [switch]$Stop,
    [switch]$SkipInstall,
    [switch]$SkipPhone,
    [switch]$Help,
    [string]$Serial = ''
)

$ErrorActionPreference = 'Stop'
try {
    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    $OutputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
} catch {}

$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $Root

if ($Help) {
    Write-Host 'NutriGuard AI - Khoi chay nhanh he thong + Dien thoai Android USB (ADB)' -ForegroundColor Cyan
    Write-Host ''
    Write-Host 'Cach dung:'
    Write-Host '  start-nutriguard-usb.bat                Khoi chay tat ca + cai APK & ket noi dien thoai USB'
    Write-Host '  start-nutriguard-usb.bat stop           Tat toan bo dich vu (PostgreSQL, Keycloak, API, Web, Metro)'
    Write-Host '  start-nutriguard-usb.bat -SkipInstall   Bo qua buoc cai lai APK (chi reverse port & mo app)'
    Write-Host '  start-nutriguard-usb.bat -SkipPhone     Chi chay Backend + Web Admin + Expo Metro (khong doi USB)'
    Write-Host '  start-nutriguard-usb.bat -Serial <ID>   Chon dung serial ADB khi cam nhieu thiet bi'
    Write-Host '  start-nutriguard-usb.bat --help         Hien thi huong dan nay'
    return
}

if ($Stop) {
    node infra/scripts/mobile-demo.cjs usb stop
    return
}

if (-not $PhoneOnly) {
    $options = @()
    if ($SkipPhone) { $options += '-SkipPhone' }
    if ($SkipInstall) { $options += '-SkipInstall' }
    if ($Serial) { $options += @('-Serial', $Serial) }
    node infra/scripts/mobile-demo.cjs usb start @options
    exit $LASTEXITCODE
}

function Test-PortListening([int]$Port) {
    return $null -ne (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1)
}

function Find-AdbPath {
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @(
        'C:\Program Files (x86)\platform-tools-adb\adb.exe',
        (Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe')
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    return $null
}

function Get-UsbDevices([string]$AdbExe) {
    $lines = & $AdbExe devices -l 2>$null
    $devices = @()
    foreach ($line in $lines) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('List of devices') -or $trimmed.StartsWith('*')) { continue }
        $parts = $trimmed -split '\s+'
        if ($parts.Count -lt 2) { continue }
        $devSerial = $parts[0]
        $state = $parts[1]
        $isUsb = ($devSerial -notmatch '^emulator-') -and ($devSerial -notmatch ':')
        $model = ''
        foreach ($p in $parts) {
            if ($p -match '^model:(.+)$') { $model = $matches[1]; break }
        }
        $devices += [pscustomobject]@{
            Serial = $devSerial
            State  = $state
            IsUsb  = $isUsb
            Model  = $model
        }
    }
    return $devices
}

function Try-ReadSkipKey {
    try {
        if ([Console]::KeyAvailable) {
            $k = [Console]::ReadKey($true)
            if ($k.Key -eq [ConsoleKey]::S) { return $true }
        }
    } catch {}
    return $false
}

function Test-IsInteractive {
    try {
        return (-not [Console]::IsInputRedirected)
    } catch {
        return $false
    }
}

$targetDevice = $null
if (-not $SkipPhone) {
    Write-Host ''
    Write-Host '=== Ket noi dien thoai Android qua USB (ADB) ===' -ForegroundColor Cyan
    $adb = Find-AdbPath
    if (-not $adb) {
        throw 'Khong tim thay adb.exe trong PATH hoac Android SDK.'
    }
    if (-not (Test-PortListening 5037)) {
        Start-Process -FilePath $adb -ArgumentList 'start-server' -WindowStyle Hidden
        for ($j = 0; $j -lt 15; $j++) {
            if (Test-PortListening 5037) { break }
            Start-Sleep -Milliseconds 500
        }
    }

    $interactive = Test-IsInteractive
    $warnedMissing = $false
    $warnedUnauth = $false
    $deadline = (Get-Date).AddSeconds(5)

    while ($true) {
        $all = Get-UsbDevices -AdbExe $adb
        $candidate = $null

        if ($Serial) {
            $candidate = $all | Where-Object { $_.Serial -eq $Serial } | Select-Object -First 1
        } else {
            $candidate = $all | Where-Object { $_.IsUsb -and $_.State -eq 'device' } | Select-Object -First 1
            if (-not $candidate) {
                $candidate = $all | Where-Object { $_.IsUsb } | Select-Object -First 1
            }
        }

        if ($candidate -and $candidate.State -eq 'device') {
            $targetDevice = $candidate
            break
        }

        if ($candidate -and $candidate.State -eq 'unauthorized') {
            if (-not $warnedUnauth) {
                Write-Host "Da thay thiet bi ($($candidate.Serial)) nhung dang 'unauthorized'." -ForegroundColor Yellow
                Write-Host '-> Hay mo khoa man hinh dien thoai va bam "Cho phep go loi USB" (Allow USB debugging).' -ForegroundColor Yellow
                if ($interactive) {
                    Write-Host '   Nhan phim [S] de bo qua buoc dien thoai.' -ForegroundColor DarkGray
                }
                $warnedUnauth = $true
            }
        } else {
            if (-not $warnedMissing) {
                Write-Host 'Chua phat hien dien thoai Android cam qua USB.' -ForegroundColor Yellow
                Write-Host '-> Hay cam cap USB (che do Truyen tep / File Transfer) va bat Go loi USB (USB Debugging) trong Tuy chon nha phat trien.' -ForegroundColor Yellow
                if ($interactive) {
                    Write-Host '   Dang cho cam dien thoai... Nhan phim [S] de bo qua buoc dien thoai.' -ForegroundColor DarkGray
                }
                $warnedMissing = $true
            }
        }

        if ($interactive -and (Try-ReadSkipKey)) {
            Write-Host 'Da bo qua buoc ket noi dien thoai theo yeu cau.' -ForegroundColor Yellow
            break
        }
        if (-not $interactive -and (Get-Date) -ge $deadline) {
            Write-Host 'Canh bao: Khong co dien thoai USB trong che do khong tuong tac; da bo qua buoc cai & mo app tren dien thoai.' -ForegroundColor Yellow
            break
        }
        Start-Sleep -Seconds 2
    }

    if ($targetDevice) {
        $devLabel = if ($targetDevice.Model) { "$($targetDevice.Model) ($($targetDevice.Serial))" } else { $targetDevice.Serial }
        Write-Host "Da ket noi dien thoai: $devLabel" -ForegroundColor Green

        # 3. Reverse-forward ports over USB
        Write-Host 'Dang mo cong nguoc USB (adb reverse) cho 18000, 18081, 8081...'
        foreach ($p in @(18000, 18081, 8081)) {
            & $adb -s $targetDevice.Serial reverse "tcp:$p" "tcp:$p" | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "adb reverse tcp:$p that bai" }
        }
        Write-Host 'Danh sach adb reverse:'
        & $adb -s $targetDevice.Serial reverse --list

        # 4. Auto-install app-debug.apk
        $pkg = 'vn.nutriguard.ai'
        if (-not $SkipInstall) {
            $apkPath = Join-Path $Root 'mobile\android\app\build\outputs\apk\debug\app-debug.apk'
            if (Test-Path -LiteralPath $apkPath) {
                & $adb -s $targetDevice.Serial install -r $apkPath
                if ($LASTEXITCODE -ne 0) { throw 'Cai APK that bai. Da giu nguyen du lieu app cu.' }
            } elseif (-not (& $adb -s $targetDevice.Serial shell pm path $pkg)) {
                throw 'Can cai NutriGuard Development Build SDK 54 tren dien thoai.'
            }
        } else {
            Write-Host 'Da bo qua cai dat APK (-SkipInstall).' -ForegroundColor DarkGray
        }

        # 5. Launch app connected directly to Metro
        Write-Host 'Dang mo ung dung NutriGuard AI tren dien thoai va ket noi Metro...'
        $deepLink = 'nutriguard://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081'
        & $adb -s $targetDevice.Serial shell am start -a android.intent.action.VIEW -d $deepLink $pkg 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Host 'Fallback: mo launcher app...' -ForegroundColor Yellow
            & $adb -s $targetDevice.Serial shell monkey -p $pkg -c android.intent.category.LAUNCHER 1 2>&1 | Out-Null
        }
        Write-Host 'Da mo app tren dien thoai!' -ForegroundColor Green
    }
}

Write-Host ''
