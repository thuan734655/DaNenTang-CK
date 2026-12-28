param(
    [string]$Mode = '',
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ApiPorts = @(8000, 8001, 8080)
$MetroPort = 8081
$AllPorts = @($ApiPorts + $MetroPort)

function Show-Usage {
    Write-Host ''
    Write-Host 'NutriGuard AI - USB Offline/Online Network Toggle (ADB Reverse)' -ForegroundColor Cyan
    Write-Host 'Su dung:'
    Write-Host '  toggle-offline-usb.bat            -> Mo menu tuong tac (bat/tat/xem trang thai)'
    Write-Host '  toggle-offline-usb.bat off        -> Cat API (8000, 8001, 8080), giu Metro 8081'
    Write-Host '  toggle-offline-usb.bat on         -> Bat lai API (8000, 8001, 8080) + Metro 8081'
    Write-Host '  toggle-offline-usb.bat status     -> Kiem tra trang thai ADB reverse & port PC'
    Write-Host ''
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

function Resolve-ReadyUsbDevice([string]$AdbExe) {
    $allDevices = @(Get-UsbDevices -AdbExe $AdbExe)
    $usbDevices = @($allDevices | Where-Object { $_.IsUsb })
    if ($usbDevices.Count -eq 0) {
        throw 'Khong tim thay dien thoai Android nao ket noi qua USB ADB. Hay cam cap USB va bat USB Debugging.'
    }
    $ready = @($usbDevices | Where-Object { $_.State -eq 'device' })
    if ($ready.Count -eq 0) {
        $states = ($usbDevices | ForEach-Object { "$($_.Serial) [$($_.State)]" }) -join ', '
        throw "Dien thoai USB chua san sang ($states). Hay mo khoa man hinh va chap nhan USB Debugging."
    }
    return $ready[0]
}

function Get-ReversePorts([string]$AdbExe, [string]$Serial) {
    $lines = & $AdbExe -s $Serial reverse --list 2>$null
    $mapped = @()
    foreach ($line in $lines) {
        $trimmed = $line.Trim()
        if ($trimmed -match '\btcp:(\d+)\s+tcp:(\d+)') {
            $mapped += [int]$matches[1]
        }
    }
    return @($mapped | Sort-Object -Unique)
}

function Show-Status([string]$AdbExe, $Device) {
    $mapped = @(Get-ReversePorts -AdbExe $AdbExe -Serial $Device.Serial)
    $apiMappedCount = @($ApiPorts | Where-Object { $mapped -contains $_ }).Count
    $hasMetro = $mapped -contains $MetroPort

    if ($apiMappedCount -eq $ApiPorts.Count -and $hasMetro) {
        $modeLabel = 'ONLINE (API 8000/8001/8080 + Metro 8081 dang bat)'
        $modeColor = 'Green'
    }
    elseif ($apiMappedCount -eq 0 -and $hasMetro) {
        $modeLabel = 'OFFLINE TEST (da cat API 8000/8001/8080, Metro 8081 van giu)'
        $modeColor = 'Yellow'
    }
    else {
        $modeLabel = 'TRANG THAI LECH (mot phan tunnel dang bat/tat)'
        $modeColor = 'Magenta'
    }

    $devLabel = if ($Device.Model) { "$($Device.Serial) ($($Device.Model))" } else { $Device.Serial }
    Write-Host ''
    Write-Host "Thiet bi USB : $devLabel" -ForegroundColor Cyan
    Write-Host "Che do mang  : $modeLabel" -ForegroundColor $modeColor

    Write-Host 'ADB Reverse  :'
    foreach ($p in $AllPorts) {
        $role = switch ($p) {
            8000 { 'Backend API' }
            8001 { 'Demo API   ' }
            8080 { 'Keycloak   ' }
            8081 { 'Metro/Expo ' }
        }
        $revState = if ($mapped -contains $p) { 'ON ' } else { 'OFF' }
        $pcState = if (Test-PortListening -Port $p) { 'PC:LISTEN' } else { 'PC:CLOSED' }
        $color = if ($mapped -contains $p) { 'Green' } else { 'DarkGray' }
        Write-Host ("  - tcp:{0} ({1}) -> Tunnel: {2} | {3}" -f $p, $role, $revState, $pcState) -ForegroundColor $color
    }

    if (-not (Test-PortListening -Port 8000)) {
        Write-Host '[LUU Y] Cong 8000 (Backend API) tren PC hien khong lang nghe. Khi bat Online, API se van loi cho den khi khoi dong backend.' -ForegroundColor Yellow
    }
    Write-Host ''
}

function Set-OfflineMode([string]$AdbExe, $Device) {
    Write-Host '[1/2] Dang ngat tunnel API (8000, 8001, 8080) tren USB...' -ForegroundColor Yellow
    foreach ($p in $ApiPorts) {
        & $AdbExe -s $Device.Serial reverse --remove "tcp:$p" 2>$null | Out-Null
    }
    Write-Host '[2/2] Dang dam bao Metro/Expo (8081) van hoat dong de giu app debug...' -ForegroundColor Cyan
    & $AdbExe -s $Device.Serial reverse "tcp:$MetroPort" "tcp:$MetroPort" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Khong the giu tunnel Metro tcp:$MetroPort."
    }
    $global:LASTEXITCODE = 0
    Write-Host '[OK] Da chuyen sang che do OFFLINE TEST.' -ForegroundColor Yellow
    Show-Status -AdbExe $AdbExe -Device $Device
}

function Set-OnlineMode([string]$AdbExe, $Device) {
    Write-Host '[1/1] Dang mo lai toan bo tunnel API + Metro (8000, 8001, 8080, 8081)...' -ForegroundColor Green
    foreach ($p in $AllPorts) {
        & $AdbExe -s $Device.Serial reverse "tcp:$p" "tcp:$p" | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Khong the thiet lap adb reverse tcp:$p."
        }
    }
    $global:LASTEXITCODE = 0
    Write-Host '[OK] Da khoi phuc ket noi mang ONLINE.' -ForegroundColor Green
    Show-Status -AdbExe $AdbExe -Device $Device
}

try {
    if ($Help) {
        Show-Usage
        exit 0
    }

    $adbExe = Find-AdbPath
    if (-not $adbExe) {
        throw 'Khong tim thay adb.exe trong PATH hoac thu muc Android SDK.'
    }

    $normalized = ($Mode | Out-String).Trim().ToLowerInvariant()
    switch ($normalized) {
        'off' {
            $device = Resolve-ReadyUsbDevice -AdbExe $adbExe
            Set-OfflineMode -AdbExe $adbExe -Device $device
            exit 0
        }
        'on' {
            $device = Resolve-ReadyUsbDevice -AdbExe $adbExe
            Set-OnlineMode -AdbExe $adbExe -Device $device
            exit 0
        }
        'status' {
            $device = Resolve-ReadyUsbDevice -AdbExe $adbExe
            Show-Status -AdbExe $adbExe -Device $device
            exit 0
        }
        '' {
            $device = Resolve-ReadyUsbDevice -AdbExe $adbExe
            while ($true) {
                Show-Status -AdbExe $adbExe -Device $device
                Write-Host '================ MENU TEST OFFLINE ================' -ForegroundColor Cyan
                Write-Host ' [1] Tat mang API (Offline test - giu Metro 8081)'
                Write-Host ' [2] Bat lai mang API (Online)'
                Write-Host ' [3] Xem lai trang thai'
                Write-Host ' [0] Thoat'
                Write-Host '===================================================' -ForegroundColor Cyan
                $choice = Read-Host 'Chon thao tac (0-3)'
                switch ($choice.Trim()) {
                    '1' { Set-OfflineMode -AdbExe $adbExe -Device $device }
                    '2' { Set-OnlineMode -AdbExe $adbExe -Device $device }
                    '3' { }
                    '0' { exit 0 }
                    default { Write-Host 'Lua chon khong hop le, vui long nhap 0, 1, 2 hoac 3.' -ForegroundColor Red }
                }
            }
        }
        default {
            Show-Usage
            throw "Tham so khong hop le: '$Mode'. Chi ho tro: off, on, status."
        }
    }
}
catch {
    Write-Host ''
    Write-Host "[LOI] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
