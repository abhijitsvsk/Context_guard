# Changelog

## v2.1.0 — 2026-12-26
### Added
- **6-tier dynamic model registry** (`model-registry.js`, `models.overrides.json`, `models.seed.json`) resolving limits in priority order: runtime/transcript field → `data/models.user.json` → platform overrides (`gemini-4-neon` capped at 512K) → auto-synced OpenRouter / `models.dev` cache (`ETag` `304`, first-party provider precedence, offline seed fallback) → honest `UNKNOWN_LIMIT`.
- CLI commands `sync-models` and `set-model-limit <model> <tokens>`.
- Atomic temp+rename JSON writes and safe reads (`atomic-fs.js`) preventing history wipeouts on concurrent/partial reads.
- Single plugin-native sidecar (`sidecars/contextguard/sidecar.json` + explicit `entry.js`).
- MIT `LICENSE`, `PRIVACY.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, issue/PR templates, Dependabot, and GitHub Actions CI workflow.
- Expanded unit test suite (18 tests) and isolated Python tier scripts using temp `CONTEXTGUARD_DATA_DIR`.

### Fixed
- Eliminated dual-daemon race condition (`Antigravity.exe` sidecar vs `node.exe` hook spawn) using a non-crash-looping PID lockfile (`data/cdp_service.pid`).
- Stopped mislabeling non-encrypted `UNKNOWN_LIMIT` sessions as `ENCRYPTED` and stopped classifying sessions with tokens but no `model` field as `NO DATA`.
- Updated `handoff.js` to track modern `write_file` and `edit_file` tool calls alongside legacy tool names.
- Fixed `formatTokenLimit` so `524288` renders as `512K` while `128000` renders as `128K`.
- Fixed WebSocket reconnect timer overlap and throttled idle CDP port-discovery logs.
- Upgraded live DOM badge to `doodle_black_v4` with a `Model: <name> (limit: <source>)` row.
