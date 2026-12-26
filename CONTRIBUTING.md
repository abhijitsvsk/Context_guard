# Contributing to ContextGuard

Thanks for helping improve ContextGuard!

## Local Verification
ContextGuard has **zero npm dependencies** — you only need Node.js 20+.

```sh
node tests/test_contextguard_unit.js
```

All tests run in isolated temporary directories via `CONTEXTGUARD_DATA_DIR` so your live Antigravity data is never touched.

## Before Opening a PR
- Keep changes focused and dependency-free.
- Never commit anything under `skills/contextguard/data/` (except `.gitkeep`), logs, or personal paths.
- Update or add tests in `tests/test_contextguard_unit.js` for any behavior change.
- For new platform-specific model caps, add them to `skills/contextguard/models.overrides.json` with an official doc reference.
