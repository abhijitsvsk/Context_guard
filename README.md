# 🛡️ ContextGuard

> Real-time context-window monitor and dark chalk-doodle telemetry for **Google Antigravity**.

ContextGuard tracks token usage across Antigravity sessions in real time, displays an interactive, draggable chalkboard status badge directly inside the Antigravity UI, warns you before context window exhaustion, and generates structured continuation handoffs with one click.

---

## ⚡ Quick Install (1 Line)

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/abhijitsvsk/Context_guard/main/install.ps1 | iex
```

This single command will:
- Clone (or safely fast-forward update) the plugin into `~/.gemini/config/plugins/contextguard` without deleting local data
- Enable the plugin and plugin-native sidecar (`contextguard/contextguard`) in `~/.gemini/config/config.json`
- Disable any legacy global `contextguard` sidecar entry in `config.json`
- Remove legacy duplicate Windows Startup `.vbs` launchers

> Restart Antigravity after install to launch the single plugin-native sidecar and see the live badge. Or run `/contextguard status` in any chat.

---

## ✨ Features

- **⚡ Real-Time CDP In-DOM Overlay**: Connects directly to Antigravity's internal Chrome DevTools Protocol (CDP) port. Automatically injects and updates a live `♡ ContextGuard: XX% ([ LEVEL ])` badge into your Antigravity window.
- **🎯 Draggable & Position Persistent**: Freely drag the blackboard badge anywhere on your screen (including title bars, auxiliary panels, or margins with edge protection). Your preferred badge coordinates are remembered across sessions in `context_guard_pos.json`.
- **🔄 Instant Tab-Switch Detection**: Hooks into `Page.navigatedWithinDocument` CDP events to detect Single-Page App (SPA) navigation instantly when switching between chat sessions.
- **Expanded Model Info & Manual Refresh**: Click the badge to expand session metadata, the active `Model: <name> (limit: <source>)` row, and a `[ Refresh Telemetry ]` button. Run `/contextguard handoff` (or `node skills/contextguard/contextguard.js handoff`) for a structured continuation handoff summary.
- **🎨 Dark Chalkboard Doodle Aesthetic**: Hand-crafted blackboard chalkboard visual style with chalk doodle typography and vibrant status badges.
- **🛡️ 5-Tier Warning Thresholds**:
  - `[ OK ]` **NORMAL (0–60%)**: `#239B43` Green — Optimal context state.
  - `[ NOTICE ]` **NOTICE (60–75%)**: `#FFD600` Yellow — Moderate context usage.
  - `[ CAUTION ]` **CAUTION (75–85%)**: `#FF9100` Orange — Plan your reset.
  - `[ WARNING ]` **WARNING (85–95%)**: `#FF1744` Red — Prepare a continuation handoff soon.
  - `[ CRITICAL ]` **CRITICAL (95–100%)**: `#FF0235` Bright Red — Context limit reached.
- **📂 Multi-Tier Transcript Resolution**:
  1. `transcript.jsonl` (Active session log)
  2. `transcript_full.jsonl` (Full untruncated transcript)
  3. `overview.txt` (Intermediate fallback)
  4. Encrypted binary archives (`.pb`) detected with clean `[ ENCRYPTED - Usage Unknown ]` state without NaN corruption.
- **Dynamic Model Context Registry**: Auto-syncs model limits from OpenRouter and `models.dev` (with `ETag` caching and offline seed fallback), layered beneath Antigravity platform overrides (`models.overrides.json`) and persistent user overrides (`data/models.user.json`).
- **Single-Owner Native Sidecar**: Runs as a single plugin-native Antigravity sidecar (`sidecars/contextguard/sidecar.json`) guarded by a PID lockfile and atomic JSON writes — no duplicate `node.exe` spawns or history races.

---

## 📁 Repository Structure

```text
Context_guard/
├── install.ps1                     # 1-line PowerShell installer (safe ff-only updates)
├── plugin.json                     # Antigravity plugin manifest
├── hooks.json                      # Empty legacy placeholder (sidecar is sole writer)
├── contextguard-panel.html         # Interactive HTML widget panel
├── sidecars/
│   └── contextguard/
│       ├── sidecar.json            # Plugin-native Antigravity sidecar manifest
│       └── entry.js                # Explicit entrypoint invoking ContextGuardCDPService
└── skills/
    └── contextguard/
        ├── SKILL.md                # Antigravity skill specification
        ├── atomic-fs.js            # Atomic temp+rename JSON writes & safe reads
        ├── model-registry.js       # 6-tier dynamic model limit resolver & registry sync
        ├── models.overrides.json   # Antigravity platform caps & legacy pins
        ├── models.seed.json        # Bundled offline model-limit snapshot
        ├── engine.js               # Token calculation, 4-state taxonomy & transcript resolver
        ├── cdp-service.js          # Single-owner CDP daemon & in-DOM badge injector
        ├── doodle-ui.js            # Blackboard chalk doodle UI renderer
        ├── contextguard.js         # CLI entry point (status/refresh/handoff/history/sync-models/set-model-limit)
        ├── handoff.js              # Session handoff generator
        ├── history.js              # Historical session scanner
        ├── session-watcher.js      # Latest transcript lookup helper
        └── autostart.js            # Legacy manual launcher (not invoked by hooks)
```

---

## 🚀 Manual Installation

If you prefer manual setup over the 1-line installer:

### 1. Clone

Into your workspace:
```bash
git clone https://github.com/abhijitsvsk/Context_guard.git .agents/plugins/contextguard
```

Or globally:
```bash
git clone https://github.com/abhijitsvsk/Context_guard.git ~/.gemini/config/plugins/contextguard
```

### 2. Enable the Plugin-Native Sidecar (Automatic Launch)

This repo already ships the plugin-native sidecar at `sidecars/contextguard/sidecar.json` (with `entry.js` launching `skills/contextguard/cdp-service.js` directly — no file copying required).

Enable it in `~/.gemini/config/config.json`:
```json
{
  "plugins": {
    "contextguard": {
      "enabled": true
    }
  },
  "sidecars": {
    "contextguard/contextguard": {
      "enabled": true
    }
  }
}
```

Restart Antigravity and it will automatically launch the single `contextguard/contextguard` sidecar (disable any legacy global `"contextguard"` entry if you had one from an older install).

### 3. CLI Commands & Slash Commands

```bash
# Display live chalk doodle telemetry card
node skills/contextguard/contextguard.js status

# Force immediate telemetry refresh
node skills/contextguard/contextguard.js refresh

# Generate a continuation handoff summary for a new chat
node skills/contextguard/contextguard.js handoff

# Display usage history across recent sessions
node skills/contextguard/contextguard.js history

# Sync model context-window registry from OpenRouter / models.dev
node skills/contextguard/contextguard.js sync-models

# Set a persistent custom override for a new or platform-capped model
node skills/contextguard/contextguard.js set-model-limit gemini-helium-high 1048576

# Reset local history database
node skills/contextguard/contextguard.js reset
```

---

## 🗑️ Uninstall

```powershell
# Remove plugin
Remove-Item -Path "$env:USERPROFILE\.gemini\config\plugins\contextguard" -Recurse -Force

# Remove sidecar
Remove-Item -Path "$env:USERPROFILE\.gemini\config\sidecars\contextguard" -Recurse -Force

# Remove startup script
Remove-Item -Path "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\contextguard-autostart.vbs" -Force

# Kill running daemon (matches both Antigravity.exe sidecar and node.exe)
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -like '*cdp-service.js*' -or $_.CommandLine -like '*sidecars*contextguard*entry.js*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

---

## 📜 License

MIT License. Crafted for the Google Antigravity developer ecosystem.
