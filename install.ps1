<#
  ContextGuard Installer for Google Antigravity
  1-line install: irm https://raw.githubusercontent.com/abhijitsvsk/Context_guard/main/install.ps1 | iex
#>

$ErrorActionPreference = "Stop"

# --- Configuration ---
$repoUrl    = "https://github.com/abhijitsvsk/Context_guard.git"
$geminiRoot = Join-Path $env:USERPROFILE ".gemini"
$configRoot = Join-Path $geminiRoot "config"
$pluginDir  = Join-Path $configRoot "plugins\contextguard"
$oldSidecar = Join-Path $configRoot "sidecars\contextguard"
$configJson = Join-Path $configRoot "config.json"
$startupDir = [System.Environment]::GetFolderPath("Startup")

Write-Host ""
Write-Host "  ============================================" -ForegroundColor DarkGray
Write-Host "    Context Guard  -  Installer v2.1" -ForegroundColor White
Write-Host "    Real-time context monitor for Antigravity" -ForegroundColor Gray
Write-Host "  ============================================" -ForegroundColor DarkGray
Write-Host ""

# --- Step 1: Clone or safely update plugin (never delete user data!) ---
Write-Host "[1/3] Installing plugin..." -ForegroundColor Cyan
if (Test-Path $pluginDir) {
    if (Test-Path (Join-Path $pluginDir ".git")) {
        Write-Host "      Plugin directory exists. Updating with fast-forward pull..." -ForegroundColor Yellow
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        git -C $pluginDir pull --ff-only origin main
        $pullCode = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        if ($pullCode -ne 0) {
            Write-Host "      ERROR: git pull --ff-only failed (exit $pullCode)." -ForegroundColor Red
            Write-Host "      Existing installation and user data in '$pluginDir\skills\contextguard\data' were preserved." -ForegroundColor Yellow
            Write-Host "      Check network access or resolve local changes in '$pluginDir', then re-run." -ForegroundColor Yellow
            exit 1
        }
    } else {
        Write-Host "      ERROR: '$pluginDir' exists but is not a git repository." -ForegroundColor Red
        Write-Host "      Refusing to overwrite it automatically so local files/data are preserved." -ForegroundColor Yellow
        Write-Host "      Back up '$pluginDir\skills\contextguard\data' (if present), move '$pluginDir', and re-run." -ForegroundColor Yellow
        exit 1
    }
} else {
    $parentDir = Split-Path -Parent $pluginDir
    if (-not (Test-Path $parentDir)) { New-Item -ItemType Directory -Path $parentDir -Force | Out-Null }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    git clone $repoUrl $pluginDir
    $cloneCode = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($cloneCode -ne 0) {
        Write-Host "      ERROR: git clone failed (exit $cloneCode). Check your internet connection." -ForegroundColor Red
        exit 1
    }
}

if (-not (Test-Path (Join-Path $pluginDir "plugin.json"))) {
    Write-Host "      ERROR: plugin.json missing at '$pluginDir'." -ForegroundColor Red
    exit 1
}
Write-Host "      Plugin installed at: $pluginDir" -ForegroundColor Green

# --- Step 2: Enable plugin & plugin-native sidecar in config.json ---
Write-Host "[2/3] Enabling plugin-native sidecar in Antigravity config..." -ForegroundColor Cyan

if (Test-Path $configJson) {
    $cfg = Get-Content $configJson -Raw | ConvertFrom-Json
} else {
    $cfg = [PSCustomObject]@{}
}

if (-not $cfg.plugins) {
    $cfg | Add-Member -MemberType NoteProperty -Name "plugins" -Value ([PSCustomObject]@{}) -Force
}
$cfg.plugins | Add-Member -MemberType NoteProperty -Name "contextguard" -Value ([PSCustomObject]@{ enabled = $true }) -Force

if (-not $cfg.sidecars) {
    $cfg | Add-Member -MemberType NoteProperty -Name "sidecars" -Value ([PSCustomObject]@{}) -Force
}
# Safely disable legacy global sidecar if present (even if it lacks an 'enabled' property)
if ($cfg.sidecars.PSObject.Properties.Name -contains "contextguard" -and $null -ne $cfg.sidecars.contextguard) {
    $cfg.sidecars.contextguard | Add-Member -MemberType NoteProperty -Name "enabled" -Value $false -Force
}
$cfg.sidecars | Add-Member -MemberType NoteProperty -Name "contextguard/contextguard" -Value ([PSCustomObject]@{ enabled = $true }) -Force

$newJson = $cfg | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($configJson, $newJson)
Write-Host "      Enabled contextguard/contextguard in config.json" -ForegroundColor Green

# --- Step 3: Clean up legacy duplicate launchers ---
Write-Host "[3/3] Removing legacy duplicate startup scripts..." -ForegroundColor Cyan
foreach ($vbs in @("contextguard-autostart.vbs", "ContextGuardCDP.vbs")) {
    $vbsPath = Join-Path $startupDir $vbs
    if (Test-Path $vbsPath) {
        Remove-Item -Path $vbsPath -Force -ErrorAction SilentlyContinue
        Write-Host "      Removed: $vbsPath" -ForegroundColor Yellow
    }
}
if (Test-Path $oldSidecar) {
    Write-Host "      NOTE: Legacy global sidecar directory still exists at $oldSidecar (disabled in config.json)." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "  ============================================" -ForegroundColor DarkGray
Write-Host "    ContextGuard installed successfully!" -ForegroundColor Green
Write-Host "  ============================================" -ForegroundColor DarkGray
Write-Host "  Restart Antigravity to activate the single plugin-native sidecar." -ForegroundColor White
Write-Host ""
