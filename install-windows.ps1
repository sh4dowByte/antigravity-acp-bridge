# Antigravity ACP Bridge Installer for Windows (PowerShell)
# Jalankan di PowerShell: .\install-windows.ps1

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "   Antigravity ACP Bridge Installer for Windows      " -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan

# 1. Check Node.js
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "[ERROR] Node.js tidak ditemukan. Silakan pasang Node.js dari https://nodejs.org/" -ForegroundColor Red
    Exit 1
}
$nodeVersion = node -v
Write-Host "[OK] Node.js terdeteksi: $nodeVersion" -ForegroundColor Green

# 2. Check agy binary
if (-not (Get-Command agy -ErrorAction SilentlyContinue)) {
    Write-Host "[WARNING] Binary 'agy' belum terdeteksi di PATH." -ForegroundColor Yellow
    Write-Host "Pastikan Antigravity CLI terpasang dan sudah login ('agy models')." -ForegroundColor Yellow
} else {
    Write-Host "[OK] Binary agy terdeteksi." -ForegroundColor Green
}

# 3. Setup Install Directory
$installDir = Join-Path $env:USERPROFILE ".antigravity-acp-bridge"
Write-Host "[INFO] Memasang file ke $installDir..." -ForegroundColor Cyan
if (-not (Test-Path $installDir)) {
    New-Item -ItemType Directory -Path $installDir | Out-Null
}

$scriptDir = $PSScriptRoot
Copy-Item "$scriptDir\server.js" "$installDir\server.js" -Force
if (Test-Path "$scriptDir\lib") {
    Copy-Item "$scriptDir\lib" "$installDir\" -Recurse -Force
}
Copy-Item "$scriptDir\package.json" "$installDir\package.json" -Force -ErrorAction SilentlyContinue

# 4. Copy CLI agy-fast
$binDir = Join-Path $installDir "bin"
if (-not (Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir | Out-Null }
Copy-Item "$scriptDir\bin\agy-fast" "$binDir\agy-fast" -Force
Copy-Item "$scriptDir\bin\agy-fast.cmd" "$binDir\agy-fast.cmd" -Force

# Add binDir to User PATH if not present
$userPath = [Environment]::GetEnvironmentVariable("PATH", [EnvironmentVariableTarget]::User)
if ($userPath -notlike "*$binDir*") {
    Write-Host "[INFO] Menambahkan $binDir ke User PATH..." -ForegroundColor Cyan
    [Environment]::SetEnvironmentVariable("PATH", "$userPath;$binDir", [EnvironmentVariableTarget]::User)
    $env:PATH = "$env:PATH;$binDir"
}

# 5. Create Background Startup VBScript
# Agar berjalan silent tanpa jendela console hitam saat Windows start
$vbsPath = Join-Path $installDir "run-silent.vbs"
$nodePath = (Get-Command node).Source
$serverJsPath = Join-Path $installDir "server.js"
$vbsContent = "Set WshShell = CreateObject(`"WScript.Shell`")`nWshShell.Run `"`"`"$nodePath`"`" `"`"$serverJsPath`"`"`", 0, False"
Set-Content -Path $vbsPath -Value $vbsContent

# Register to Windows Startup
$startupDir = [Environment]::GetFolderPath("Startup")
$shortcutPath = Join-Path $startupDir "Antigravity-ACP-Bridge.lnk"

$wsh = New-Object -ComObject WScript.Shell
$shortcut = $wsh.CreateShortcut($shortcutPath)
$shortcut.TargetPath = "wscript.exe"
$shortcut.Arguments = "`"$vbsPath`""
$shortcut.WorkingDirectory = $installDir
$shortcut.Description = "Antigravity ACP Background Bridge"
$shortcut.Save()

Write-Host "[OK] Shortcut startup background berhasil didaftarkan." -ForegroundColor Green

# 6. Start the process now
Start-Process "wscript.exe" -ArgumentList "`"$vbsPath`""
Write-Host "[OK] Daemon berhasil dijalankan di background." -ForegroundColor Green

# 7. Check & Patch OpenCode config
$opencodeConfig = Join-Path $env:USERPROFILE ".config\opencode\opencode.jsonc"
if (-not (Test-Path $opencodeConfig)) {
    $opencodeConfig = Join-Path $env:USERPROFILE ".config\opencode\opencode.json"
}

if (Test-Path $opencodeConfig) {
    $content = Get-Content $opencodeConfig -Raw
    if ($content -like "*antigravity*") {
        Write-Host "[OK] Provider Antigravity sudah terdaftar di $opencodeConfig" -ForegroundColor Green
    } else {
        Write-Host "[INFO] Menambahkan provider Antigravity ke $opencodeConfig..." -ForegroundColor Cyan
        $providerSnippet = @"
    "antigravity": {
      "name": "Antigravity (Official ACP)",
      "package": "aisdk:@ai-sdk/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:4141/v1"
      },
      "models": {
        "gemini-4-hydrogen-high": { "modelID": "gemini-4-hydrogen-high", "name": "Gemini 4 Hydrogen (High)", "limit": { "context": 1048576, "output": 65536 } },
        "gemini-4-hydrogen-medium": { "modelID": "gemini-4-hydrogen-medium", "name": "Gemini 4 Hydrogen (Medium)", "limit": { "context": 1048576, "output": 65536 } },
        "gemini-3.8-flash-high": { "modelID": "gemini-3.8-flash-high", "name": "Gemini 3.8 Flash (High)", "limit": { "context": 1048576, "output": 65536 } },
        "gemini-3.8-flash-medium": { "modelID": "gemini-3.8-flash-medium", "name": "Gemini 3.8 Flash (Medium)", "limit": { "context": 1048576, "output": 65536 } },
        "claude-sonnet-4-6": { "modelID": "claude-sonnet-4-6", "name": "Claude Sonnet 4.6 (Thinking)", "limit": { "context": 200000, "output": 65536 } },
        "claude-opus-4-6-thinking": { "modelID": "claude-opus-4-6-thinking", "name": "Claude Opus 4.6 (Thinking)", "limit": { "context": 200000, "output": 65536 } }
      }
    },
"@
        if ($content -match '"providers": \{') {
            $content = $content -replace '"providers": \{', "`"providers`": {`n$providerSnippet"
            Set-Content -Path $opencodeConfig -Value $content -Encoding UTF8
            Write-Host "[OK] Provider Antigravity berhasil diinjeksi!" -ForegroundColor Green
        }
    }

    if (Get-Command opencode -ErrorAction SilentlyContinue) {
        opencode reload | Out-Null
    }
}

# 8. Test Endpoint
Start-Sleep -Seconds 2
try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:4141/health" -Method Get -TimeoutSec 3
    if ($res.status -eq "ready") {
        Write-Host "[SUCCESS] Bridge siap digunakan di Windows! Status: ready" -ForegroundColor Green
    }
} catch {
    Write-Host "[NOTE] Daemon sedang inisialisasi sesi Google ACP..." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Green
Write-Host "   Pemasangan di Windows Selesai!                    " -ForegroundColor Green
Write-Host "=====================================================" -ForegroundColor Green
Write-Host "1. Uji di PowerShell : agy-fast `"Halo dari Windows`""
Write-Host "2. Buka OpenChamber  : Model Antigravity sudah siap dipilih di dropdown!"
Write-Host "====================================================="
