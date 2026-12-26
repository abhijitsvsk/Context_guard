const { exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Legacy manual helper — no longer invoked from hooks.json.
// Antigravity's native sidecar manager owns the daemon lifecycle.
const LOCK_FILE = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'contextguard', 'skills', 'contextguard', 'data', 'cdp_service.pid');

function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function isLockHeld() {
  try {
    if (!fs.existsSync(LOCK_FILE)) return false;
    const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim());
    return isProcessAlive(pid);
  } catch (e) {
    return false;
  }
}

function ensureCDPServiceRunning() {
  const serviceScript = path.join(__dirname, 'cdp-service.js');
  if (!fs.existsSync(serviceScript)) return;
  if (isLockHeld()) return;

  // Check across ALL process names (Antigravity.exe sidecar OR node.exe)
  const checkCmd = `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*cdp-service.js*' -or $_.CommandLine -like '*sidecars*contextguard*entry.js*' } | Select-Object -First 1 -ExpandProperty ProcessId"`;
  exec(checkCmd, (err, stdout) => {
    if (err || (stdout && stdout.trim())) return;
    try {
      const launchCmd = `powershell -NoProfile -Command "Start-Process -FilePath '${process.execPath}' -ArgumentList '${serviceScript.replace(/'/g, "''")}' -WorkingDirectory '${__dirname.replace(/'/g, "''")}' -WindowStyle Hidden"`;
      exec(launchCmd, () => {});
    } catch (e) {}
  });
}

if (require.main === module) {
  ensureCDPServiceRunning();
}

module.exports = { ensureCDPServiceRunning, isLockHeld };
